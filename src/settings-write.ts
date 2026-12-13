/**
 * Settings writes (cp-7bsr PR2): one audited, deterministic transaction that changes or restores catalog
 * settings in their **owner files** — no overlay, no projection, no stored copy. The owners' loaders stay
 * authoritative; this module only patches the keys it is asked to and reads the result back through
 * `readSettings`.
 *
 * Synchronous on purpose: between taking `state/settings.lock` and releasing it nothing awaits, so nothing
 * else in the operator's process interleaves. Order: lock → finalise a dangling intent (`recovered`) →
 * snapshot and If-Match (412) → plan and validate every key (400/403/409) → `intent` line → owner writes
 * (rolled back from the prior bytes on failure) → read-back → `applied`/`failed`. The journal
 * `data/settings-audit.jsonl` is a log, never read back as configuration.
 */

import { randomBytes, createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readFileSync, readSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import {
	BudgetConfigSchema,
	DEFAULT_BUDGET_CONFIG,
	DEFAULT_GATE_CONFIG,
	GateConfigSchema,
	isoTimestamp,
	LAYOUT,
	MandateDefaultsSchema,
	QualityConfigSchema,
	SETTING_FIELDS,
	SETTING_FILE_OWNERS,
	SETTING_SECTIONS,
	type SettingField,
	type SettingFileOwner,
	type SettingKey,
	type SettingsSnapshot,
	type SettingValue,
	validate,
	validateSettingValue,
	normalizeLegacyRoles,
	type RoutingConfig,
	RoutingConfigSchema,
	ROUTING_DRIVERS,
	type RoutingDriver,
	type RoutingRule,
} from "./contracts.ts";
import { isNativeModel } from "./drivers/claude.ts";
import { strandedRows } from "./drivers/registry.ts";
import { PACKAGE_ROOT } from "./home.ts";
import { atomicWriteText, durableAppend } from "./json-store.ts";
import { SCAFFOLD_MANDATE_DEFAULTS } from "./mandate-defaults.ts";
import { operatorCompactDefault } from "./operator-compact.ts";
import { claudeEfforts, routingRowRefusals } from "./routing-row-checks.ts";
import { validateDaemonConfig } from "./service/daemon-files.ts";
import { readSettings } from "./settings.ts";
import { acquireSettingsLock } from "./settings-lock.ts";
import {
	CODEX_CLASSES, enabledClis, loadNativeConfig, NATIVE_CLASSES, type NativeConfig, nativeConfigFile, parseNativeConfig,
} from "./worker-driver.ts";

const CODEX_SWITCH_KEYS: readonly string[] = CODEX_CLASSES;

export const settingsAuditFile = (home: string): string => join(home, LAYOUT.data, "settings-audit.jsonl");

/**
 * Restore per key: `delete` where an absent key is the owner's default; `default` writes the catalog default
 * (= the scaffold value) where an absent key refuses or disables; `installer_seed` restores what cp-install
 * seeds on an installed home (`data/daemon.json` generated_by cp-install: enabled true, interval_min 15),
 * else the catalog behaviour (enabled false; interval deleted); `shipped_rubric` puts back the shipped
 * `defaults/routing.default.json` model, fallbacks and thinking on every row whose id matches (other rows untouched).
 */
export const RESTORE_ACTIONS: Readonly<Partial<Record<SettingKey, "delete" | "default" | "installer_seed" | "shipped_rubric">>> = Object.freeze({
	"grants.expiry_hours": "default",
	"grants.spend_usd": "default",
	"grants.spend_tokens": "default",
	"grants.token_ceiling": "default",
	"grants.job_cap": "default",
	"grants.dispatch_parallelism": "default",
	"grants.allowed_actions": "default",
	"grants.ask_on": "default",
	"grants.exclude_paths": "default",
	"budgets.per_job_tokens": "default",
	"budgets.per_job_cost_usd": "default",
	"budgets.warn_ratio": "default",
	"budgets.spawn_cap": "default",
	"budgets.claude_max_concurrent": "delete",
	"sessions.wall_clock_seconds": "default",
	"sessions.tool_call_cap": "default",
	"sessions.parent_compact_at_tokens": "default",
	"sessions.operator_compact_at_tokens": "delete",
	"sessions.native_compact_at_tokens": "delete",
	"sessions.operator_busy_delivery": "delete",
	"models.rubric": "shipped_rubric",
	"models.parent": "delete",
	"models.operator": "delete",
	"models.parent_thinking": "delete",
	"models.operator_thinking": "delete",
	"models.parent_driver": "delete",
	"models.operator_driver": "delete",
	"review.timeout_ms": "delete",
	"review.quality_verify": "delete",
	"review.quality_completeness": "delete",
	"review.quality_voters": "delete",
	"review.quality_threshold": "delete",
	"capacity.five_hour": "delete",
	"capacity.seven_day": "delete",
	"capacity.balance_margin": "delete",
	"maintenance.update_enabled": "installer_seed",
	"maintenance.update_interval_min": "installer_seed",
	"viewer.strict_host": "delete",
	"viewer.public_url": "delete",
	"workers.native_claude_research": "delete",
	"workers.native_codex_research": "delete",
	"workers.native_codex_ship": "delete",
	"workers.native_codex_review": "delete",
	"workers.clis": "default",
	"boards.port": "delete",
	"boards.host": "delete",
	"boards.index": "delete",
	"boards.public_url": "delete",
});

/** What cp-install writes to `data/update.json` (src/service/install.ts step 7). */
export const INSTALLER_UPDATE_SEED = Object.freeze({ enabled: true, interval_min: 15 });

export type SettingsWriteRequest =
	| { mode: "set"; changes: Record<string, unknown> }
	| { mode: "restore"; keys?: string[]; section?: string; all?: true };

export interface SettingsApplyInput {
	request: SettingsWriteRequest;
	/** The `If-Match` revision; null only for a dry run. */
	expected_revision: string | null;
	dry_run: boolean;
	request_id: string;
	peer: string | null;
	actor: "dashboard";
	env?: NodeJS.ProcessEnv;
	now?: () => Date;
}

export interface SettingsWriteSeams {
	writeText?: (file: string, text: string, options: { mode?: number; syncDir: boolean }) => void;
	append?: (file: string, text: string) => void;
	readBack?: (home: string, env: NodeJS.ProcessEnv) => SettingsSnapshot;
	isPidAlive?: (pid: number) => boolean;
	onBeforeReclaim?: () => void;
	/** The shipped routing template a `models.rubric` restore reads. Default: this package's `defaults/routing.default.json`. */
	shippedRouting?: () => unknown;
}

export interface PlannedChange { key: SettingKey; file_key: string; action: "set" | "delete"; old: SettingValue; old_source: string; new: SettingValue }

export interface SettingsApplyResult {
	status: number;
	state: "planned" | "unchanged" | "applied" | "stale" | "refused" | "failed";
	error?: string;
	errors?: string[];
	revision?: string;
	snapshot?: SettingsSnapshot;
	changes?: PlannedChange[];
	audit_warning?: string;
	audit?: string;
	/** A planned or applied `models.parent_driver` / `operator_driver` change: it applies when that session restarts. */
	restart?: "parent" | "operator";
}

type Change = { key: SettingKey; file_key: string; action: "set" | "delete"; old: SettingValue; old_source: string; new: SettingValue; expected: SettingValue };
type Write = { owner: SettingFileOwner; path: string; file: string; prior: Buffer | null; next: string; mode: number | undefined; changes: Change[] };

export type SettingsAuditLine =
	| { v: 1; type: "intent"; id: string; at: string; actor: string; peer: string | null; request_id: string; mode: "set" | "restore"; base_revision: string; writes: Array<{ owner: SettingFileOwner; path: string; prior_sha256: string | null; next_sha256: string; changes: PlannedChange[] }> }
	| { v: 1; type: "applied"; id: string; at: string; revision: string }
	| { v: 1; type: "failed"; id: string; at: string; reason: string; rolled_back: Array<{ owner: SettingFileOwner; ok: boolean; error?: string }> }
	| { v: 1; type: "recovered"; id: string; at: string; owners: Array<{ owner: SettingFileOwner; state: "applied" | "not_written" | "changed_since" }> }
	| { v: 1; type: "refused"; id: null; at: string; actor: string; peer: string | null; request_id: string; status: number; reason: string };

const FIELD = new Map<string, SettingField>(SETTING_FIELDS.map((field) => [field.key, field]));
const AUDIT_TAIL_BYTES = 64 * 1024;
const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const newId = (now: Date) => `st-${now.toISOString().replace(/[-:T]/g, "").slice(0, 14)}-${randomBytes(4).toString("hex")}`;
const clone = <T>(value: T): T => structuredClone(value) as T;

class Refusal extends Error {
	readonly status: number;
	readonly errors?: string[];
	constructor(status: number, reason: string, errors?: string[]) {
		super(reason);
		this.status = status;
		this.errors = errors;
	}
}

/** The base document a `set` builds on when the owner file is absent: the owner's own absent-file behaviour. */
function baseDocument(owner: SettingFileOwner, path: string): Record<string, unknown> {
	switch (owner) {
		case "mandate-defaults":
			return { ...clone(SCAFFOLD_MANDATE_DEFAULTS) };
		case "budgets":
			return { ...DEFAULT_BUDGET_CONFIG };
		case "gate":
			return { ...DEFAULT_GATE_CONFIG };
		case "update":
			return { enabled: false };
		case "parent":
			// A model-only parent.json would read as invalid and turn compaction off: keep the absent-file threshold.
			return { compact_at_tokens: FIELD.get("sessions.parent_compact_at_tokens")?.default };
		case "routing":
			throw new Refusal(409, `${path} is absent: no rubric rows, so every worker route is refused; nothing to edit`);
		case "capacity":
			throw new Refusal(409, `${path} is absent: configure the gateway with cp-install --gateway-url first`);
		case "daemon":
			throw new Refusal(409, `${path} is absent: boards are set on a cp-install home;`
				+ " a hand-run cp-view reads CP_BOARDS_PORT/CP_BOARDS_HOST/CP_BOARDS_INDEX");
		default:
			return {};
	}
}

const OWNER_SCHEMA: Partial<Record<SettingFileOwner, unknown>> = {
	"mandate-defaults": MandateDefaultsSchema,
	budgets: BudgetConfigSchema,
	gate: GateConfigSchema,
	quality: QualityConfigSchema,
	// Checked with legacy role words mapped forward (as `loadRoutingConfig` reads it); written as spelled.
	routing: RoutingConfigSchema,
};

const RULE_FIXED_KEYS = ["id", "role", "project", "scope", "risk", "note"] as const;
const RULE_MODEL_KEYS = ["model", "fallbacks", "thinking", "drivers"] as const;

/**
 * A `models.rubric` set: `submitted` (the snapshot's rows, edited) may change only model, fallbacks, thinking and driver
 * of the existing rows, in place; anything else, or a different count or order, is 400 with one error per row.
 * Empty fallbacks and absent thinking are deleted; a sent `driver` pins (pi too), `driver: null` deletes it (Auto)
 * and an absent one keeps the row's pin. `drivers` (cp-nxpu) works the same way, minus keys no longer in fallbacks.
 */
export function mergeRubric(rawRows: unknown, submitted: readonly Record<string, unknown>[]): unknown[] {
	const raw = Array.isArray(rawRows) ? rawRows : [];
	const errors: string[] = [];
	if (raw.length !== submitted.length) errors.push(`models.rubric: ${submitted.length} rows sent for ${raw.length}; rows cannot be added, removed or reordered here`);
	const merged = raw.map((row, index) => {
		const next = submitted[index];
		const current = normalizeLegacyRoles(clone(row)) as Record<string, unknown>;
		if (!isObject(row) || !next) return row;
		if (RULE_FIXED_KEYS.some((key) => JSON.stringify(current[key]) !== JSON.stringify(next[key]))) {
			errors.push(`row ${String(current.id)}: only model, fallbacks and thinking may change`);
			return row;
		}
		const out = clone(row);
		out.model = next.model;
		if (Array.isArray(next.fallbacks) && next.fallbacks.length) out.fallbacks = clone(next.fallbacks);
		else delete out.fallbacks;
		if (next.thinking !== undefined) out.thinking = next.thinking;
		else delete out.thinking;
		if (next.driver === null) delete out.driver;
		else if (next.driver !== undefined) out.driver = next.driver;
		if (next.drivers === null) delete out.drivers;
		else if (next.drivers !== undefined) out.drivers = clone(next.drivers);
		const kept = Object.entries(isObject(out.drivers) ? out.drivers : {}).filter(([model]) => (out.fallbacks as unknown[] | undefined)?.includes(model));
		if (kept.length) out.drivers = Object.fromEntries(kept);
		else delete out.drivers;
		return out;
	});
	if (errors.length) throw new Refusal(400, "models.rubric: only model, fallbacks and thinking may change on the existing rows", errors);
	return merged;
}

/** The `shipped_rubric` restore: each raw row whose id the template has gets the template's model/fallbacks/thinking; other rows stay. */
export function restoreShippedRubric(rawRows: unknown, template: unknown): unknown[] {
	const shipped = new Map((isObject(template) && Array.isArray(template.rubric) ? template.rubric : []).filter(isObject).map((row) => [row.id, row]));
	return (Array.isArray(rawRows) ? rawRows : []).map((row) => {
		const source = isObject(row) ? shipped.get(row.id) : undefined;
		if (!isObject(row) || !source) return row;
		const out = clone(row);
		for (const key of RULE_MODEL_KEYS) {
			if (key in source) out[key] = clone(source[key]);
			else delete out[key];
		}
		return out;
	});
}

function shippedRouting(seams: SettingsWriteSeams): unknown {
	try {
		const template = (seams.shippedRouting ?? (() => JSON.parse(readFileSync(join(PACKAGE_ROOT, "defaults/routing.default.json"), "utf8"))))();
		if (isObject(template) && Array.isArray(template.rubric)) return template;
	} catch {
		// refused below
	}
	throw new Refusal(409, "the shipped routing defaults (defaults/routing.default.json) are unreadable; nothing restored");
}

/** What the read model shows once a change lands: rubric rows with legacy roles mapped; an unset model falls to its env pin. */
function readBackValue(field: SettingField, action: "set" | "delete", value: SettingValue, env: NodeJS.ProcessEnv): SettingValue {
	if (field.type === "rubric") return normalizeLegacyRoles(clone(value));
	if (field.type === "model_ref" && action === "delete") return env[field.env as string]?.trim() || null;
	if (field.type === "ip" && action === "delete") return field.default; // an unset bind address reads as its default
	return value;
}

function hasAt(doc: Record<string, unknown>, fileKey: string): { found: boolean; value?: unknown } {
	let node: unknown = doc;
	for (const part of fileKey.split(".")) {
		if (!isObject(node) || !(part in node)) return { found: false };
		node = node[part];
	}
	return { found: true, value: node };
}

function setAt(doc: Record<string, unknown>, fileKey: string, value: unknown): void {
	const parts = fileKey.split(".");
	let node = doc;
	for (const part of parts.slice(0, -1)) {
		if (!isObject(node[part])) node[part] = {};
		node = node[part] as Record<string, unknown>;
	}
	node[parts.at(-1) as string] = clone(value);
}

/** Delete a dotted key; a parent object left empty (`quota`) goes too. */
function deleteAt(doc: Record<string, unknown>, fileKey: string): void {
	const parts = fileKey.split(".");
	const parents: Array<[Record<string, unknown>, string]> = [];
	let node = doc;
	for (const part of parts.slice(0, -1)) {
		if (!isObject(node[part])) return;
		parents.push([node, part]);
		node = node[part] as Record<string, unknown>;
	}
	delete node[parts.at(-1) as string];
	for (const [parent, part] of parents.reverse()) {
		if (isObject(parent[part]) && Object.keys(parent[part] as object).length === 0) delete parent[part];
	}
}

/** True on a cp-install home; an unreadable `data/daemon.json` is a refusal, never a guess. */
function installedHome(home: string): boolean {
	const path = join(LAYOUT.data, "daemon.json");
	let text: string;
	try {
		text = readFileSync(join(home, path), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw new Refusal(409, `${path} is unreadable (${(error as NodeJS.ErrnoException).code ?? "error"}); fix it before restoring maintenance settings`);
	}
	try {
		const value: unknown = JSON.parse(text);
		return isObject(value) && value.generated_by === "cp-install";
	} catch {
		throw new Refusal(409, `${path} is not valid JSON; fix it before restoring maintenance settings`);
	}
}

const NATIVE_KEYS: Readonly<Record<"parent" | "operator", readonly SettingKey[]>> = {
	parent: ["models.parent_driver", "models.parent", "models.parent_thinking"],
	operator: ["models.operator_driver", "models.operator", "models.operator_thinking"],
};

/** The worker CLIs a request checks: the set value, or pi alone on restore; undefined when it names no `workers.clis`. */
function plannedClis(request: SettingsWriteRequest, keys: readonly SettingKey[]): RoutingDriver[] | undefined {
	if (!keys.includes("workers.clis")) return undefined;
	const next = request.mode === "set" ? (request.changes["workers.clis"] as RoutingDriver[]) : ["pi"];
	return ROUTING_DRIVERS.filter((cli) => next.includes(cli));
}

/** Only a CLI whose checked state flips is written, so a partly-on class set stays as the operator left it. */
function setClis(doc: Record<string, unknown>, next: readonly RoutingDriver[], was: readonly unknown[]): boolean {
	let changed = false;
	for (const [cli, names] of [["claude", NATIVE_CLASSES], ["codex", CODEX_CLASSES]] as const) {
		if (next.includes(cli) === was.includes(cli)) continue;
		for (const name of names) {
			if (next.includes(cli)) doc[name] = true;
			else delete doc[name];
		}
		changed = true;
	}
	if (next.includes("pi") === (doc.pi_workers !== false)) return changed;
	if (next.includes("pi")) delete doc.pi_workers;
	else doc.pi_workers = false;
	return true;
}

/** No row on a model or effort its CLI refuses or with no checked CLI, and no newly picked model routing refuses. */
function refuseRoutingRows(home: string, config: RoutingConfig, prior: Record<string, unknown>, native: NativeConfig | undefined): void {
	// `config` is legacy-role normalised, so the prior rows are too: `kept` compares like with like.
	const priorRows = (Array.isArray(prior.rubric) ? (normalizeLegacyRoles(clone(prior.rubric)) as unknown[]) : []).filter(isObject);
	const rows = new Map(priorRows.map((row) => [row.id, row]));
	const errors = config.rubric
		.flatMap((row) => routingRowRefusals(home, config, row, rows.get(row.id), native).map((each) => each.message));
	if (errors.length) throw new Refusal(400, "data/routing.json would name a model its driver or role deny refuses", errors);
}

/** The switches data/native.json holds once this write lands: the planned document, else the file; unreadable is undefined. */
function plannedNative(home: string, doc: Record<string, unknown> | undefined): NativeConfig | undefined {
	try {
		return doc ? parseNativeConfig(doc, nativeConfigFile(home)) : loadNativeConfig(nativeConfigFile(home));
	} catch {
		// An unreadable native.json is the native owner's own refusal; dispatch still refuses such rows by name.
		return undefined;
	}
}

/** The `NativeDriverError` rule before the write: a claude parent or operator runs a Claude model and effort. */
function refuseNative(role: "parent" | "operator", doc: Record<string, unknown>, env: NodeJS.ProcessEnv): void {
	if (doc.driver !== "claude") return;
	const model = doc.model !== undefined ? doc.model : env[role === "parent" ? "CP_PARENT_MODEL" : "CP_OPERATOR_MODEL"]?.trim() || undefined;
	const errors: string[] = [];
	// No operator model at all would start nothing on Restart session (nativeOperatorSpawn refuses it).
	if (model === undefined && role === "operator") errors.push("models.operator: the claude operator needs an anthropic/claude-… model; none is set in data/operator.json or CP_OPERATOR_MODEL");
	if (model !== undefined && !(typeof model === "string" && isNativeModel(model))) errors.push(`models.${role}: the claude ${role} runs only an anthropic/claude-… model, not ${JSON.stringify(model)}`);
	const efforts = claudeEfforts();
	if (doc.thinking !== undefined && !(typeof doc.thinking === "string" && efforts.includes(doc.thinking))) {
		const levels = efforts.join(", ");
		errors.push(`models.${role}_thinking: ${JSON.stringify(doc.thinking)} has no Claude effort; use ${levels}`);
	}
	if (errors.length) throw new Refusal(400, `the Claude CLI ${role} needs an anthropic/claude-… model and a Claude effort`, errors);
}

const BOARDS_KEYS = ["boards_port", "boards_host", "boards_index"] as const;

/** `boards_*` last in cp-install's order (its rerun reads the same text); never the dashboard port; a valid file. */
function settleBoards(doc: Record<string, unknown>, path: string): void {
	for (const key of BOARDS_KEYS) {
		if (!(key in doc)) continue;
		const value = doc[key];
		delete doc[key];
		doc[key] = value;
	}
	if (doc.boards_port !== undefined && doc.boards_port === doc.port) {
		const port = String(doc.boards_port);
		const why = `boards.port: ${port} is the dashboard port (its port key); pick another port`;
		throw new Refusal(400, "invalid setting value", [why]);
	}
	try {
		validateDaemonConfig(doc);
	} catch (error) {
		throw new Refusal(400, `${path} would violate its owner schema`, [message(error)]);
	}
}

/** The keys a request names, checked: unknown 400, not editable 403. Section/all skip non-editable fields. */
function resolveKeys(request: SettingsWriteRequest): SettingKey[] {
	if (request.mode === "restore" && request.keys === undefined) {
		if (request.section !== undefined && !(SETTING_SECTIONS as readonly string[]).includes(request.section)) throw new Refusal(400, `unknown section ${request.section}`);
		return SETTING_FIELDS.filter((field) => field.editable && (request.all === true || field.section === request.section)).map((field) => field.key);
	}
	const keys = request.mode === "set" ? Object.keys(request.changes) : (request.keys ?? []);
	const unknown = keys.filter((key) => !FIELD.has(key));
	if (unknown.length) throw new Refusal(400, `unknown setting ${unknown.join(", ")}`, unknown.map((key) => `unknown setting ${key}`));
	const locked = keys.filter((key) => !FIELD.get(key)?.editable);
	if (locked.length) throw new Refusal(403, `not editable here: ${locked.join(", ")}`);
	if (request.mode === "set") {
		const errors = keys.flatMap((key) => {
			const checked = validateSettingValue(key, request.changes[key]);
			return checked.ok ? [] : checked.errors.map((error) => `${key}: ${error}`);
		});
		if (errors.length) throw new Refusal(400, "invalid setting value", errors);
		if ("workers.clis" in request.changes && keys.some((key) => key.startsWith("workers.native_"))) {
			throw new Refusal(400, "workers.clis sets the class switches itself; send one of them");
		}
	}
	return [...new Set(keys)] as SettingKey[];
}

type PlanContext = { env: NodeJS.ProcessEnv; seams: SettingsWriteSeams };

/** One owner's planned writes. Pure apart from reading the owner bytes, `data/daemon.json` and the shipped routing template. */
function planWrites(home: string, snapshot: SettingsSnapshot, request: SettingsWriteRequest, context: PlanContext): Write[] {
	const keys = resolveKeys(request);
	const clis = plannedClis(request, keys);
	// A `workers.clis` restore also puts every rule back to Auto, so no pin is left on an unchecked CLI.
	const unpin = request.mode === "restore" && clis !== undefined;
	const writes: Write[] = [];
	let installed: boolean | undefined;
	// The routing and native owners are checked together once both are planned: a row needs the switches the write stores.
	let routing: { config: RoutingConfig; prior: Record<string, unknown> } | undefined;
	let nativeDoc: Record<string, unknown> | undefined;
	for (const owner of SETTING_FILE_OWNERS) {
		const fields = keys.map((key) => FIELD.get(key) as SettingField).filter((field) => field.owner === owner && field.key !== "workers.clis");
		if (!fields.length && !(owner === "native" && clis) && !(owner === "routing" && unpin)) continue;
		const status = snapshot.owners.find((row) => row.owner === owner);
		if (!status) throw new Refusal(500, `no snapshot row for ${owner}`);
		if (status.state === "invalid" || status.state === "unstable") throw new Refusal(409, `${status.path} is ${status.state}${status.error ? ` (${status.error})` : ""}; fix ${status.path} by hand first`);
		const file = join(home, status.path);
		let prior: Buffer | null;
		try {
			prior = readFileSync(file);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Refusal(409, `${status.path} is unreadable; fix ${status.path} by hand first`);
			prior = null;
		}
		if ((prior === null ? null : sha256(prior)) !== status.sha256) throw new Refusal(409, `${status.path} changed while this request was planned; reload and retry`);
		if (prior === null && request.mode === "restore") continue; // restore never creates an owner file
		let doc: Record<string, unknown>;
		if (prior === null) doc = baseDocument(owner, status.path);
		else {
			let parsed: unknown;
			try {
				parsed = JSON.parse(prior.toString("utf8"));
			} catch {
				parsed = undefined;
			}
			if (!isObject(parsed)) throw new Refusal(409, `${status.path} is not a JSON object; fix ${status.path} by hand first`);
			doc = parsed;
		}
		// The retired `allow` fence (cp-2p0t) leaves the file with the next routing write.
		if (owner === "routing") delete doc.allow;
		const before = JSON.stringify(doc);
		const changes: Change[] = [];
		for (const field of fields) {
			const fileKey = field.file_key as string;
			const view = snapshot.fields.find((row) => row.key === field.key);
			const old = { old: view?.value ?? null, old_source: view?.source ?? "none" };
			const present = hasAt(doc, fileKey);
			let action: "set" | "delete" = "set";
			let value: SettingValue;
			if (request.mode === "set") {
				value = request.changes[field.key] as SettingValue;
				// Unset, never a stored null.
				if (["model_ref", "thinking_level", "url", "port", "ip"].includes(field.type) && value === null) action = "delete";
				// A codex switch off is absent, so a home that turned codex off again holds no codex key (C1).
				if (field.owner === "native" && CODEX_SWITCH_KEYS.includes(fileKey) && value === false) action = "delete";
				if (field.type === "rubric") value = mergeRubric(present.value, value as unknown as Record<string, unknown>[]) as SettingValue;
			} else {
				const restore = RESTORE_ACTIONS[field.key];
				if (restore === "installer_seed") installed ??= installedHome(home);
				if (restore === "default") value = field.default;
				else if (restore === "shipped_rubric") value = restoreShippedRubric(present.value, shippedRouting(context.seams)) as SettingValue;
				else if (restore === "installer_seed" && installed) value = INSTALLER_UPDATE_SEED[fileKey as keyof typeof INSTALLER_UPDATE_SEED];
				else if (restore === "installer_seed" && field.key === "maintenance.update_enabled") value = field.default;
				else {
					action = "delete";
					value = field.default;
				}
			}
			if (action === "delete") {
				if (!present.found) continue;
				deleteAt(doc, fileKey);
			} else {
				if (present.found && JSON.stringify(present.value) === JSON.stringify(value)) continue;
				setAt(doc, fileKey, value);
			}
			changes.push({ key: field.key, file_key: fileKey, action, ...old, new: value, expected: readBackValue(field, action, value, context.env) });
		}
		if (clis && (owner === "native" || (owner === "routing" && unpin))) {
			const view = snapshot.fields.find((row) => row.key === "workers.clis");
			const old = { old: view?.value ?? null, old_source: view?.source ?? "none" };
			const rubric = owner === "routing" && Array.isArray(doc.rubric) ? doc.rubric.filter(isObject).filter((row) => "driver" in row) : [];
			for (const row of rubric) delete row.driver;
			if (owner === "native" ? setClis(doc, clis, Array.isArray(view?.value) ? view.value : []) : rubric.length > 0) {
				const fileKey = owner === "native" ? "claude_*, codex_*, pi_workers" : "rubric[].driver";
				changes.push({ key: "workers.clis", file_key: fileKey, action: owner === "native" ? "set" : "delete", ...old, new: clis, expected: clis });
			}
			// A rubric restore in the same write reads back with the rows unpinned.
			for (const change of changes) if (change.key === "models.rubric") change.expected = normalizeLegacyRoles(clone(doc.rubric)) as SettingValue;
		}
		// The operator's threshold default follows the driver the written file names (`operatorCompactThreshold`).
		for (const change of changes) if (change.key === "sessions.operator_compact_at_tokens" && change.action === "delete") change.new = change.expected = operatorCompactDefault(doc.driver);
		const schema = OWNER_SCHEMA[owner];
		if (schema !== undefined) {
			const checked = validate(schema, owner === "routing" ? normalizeLegacyRoles(clone(doc)) : doc);
			if (!checked.ok) throw new Refusal(400, `${status.path} would violate its owner schema`, checked.errors);
		}
		if (owner === "routing" && changes.length) routing = { config: normalizeLegacyRoles(clone(doc)) as unknown as RoutingConfig, prior: JSON.parse(before) as Record<string, unknown> };
		if (owner === "native" && changes.length) nativeDoc = doc;
		if ((owner === "parent" || owner === "operator") && changes.some((change) => NATIVE_KEYS[owner].includes(change.key))) refuseNative(owner, doc, context.env);
		if (owner === "daemon" && changes.length) settleBoards(doc, status.path);
		if (!changes.length || JSON.stringify(doc) === before) continue;
		let mode: number | undefined;
		try {
			mode = prior === null ? (owner === "update" ? 0o600 : undefined) : statSync(file).mode & 0o777;
		} catch {
			throw new Refusal(409, `${status.path} cannot be stat'ed; fix ${status.path} by hand first`);
		}
		writes.push({ owner, path: status.path, file, prior, next: `${JSON.stringify(doc, null, 2)}\n`, mode, changes });
	}
	const native = plannedNative(home, nativeDoc);
	if (native && !unpin) {
		const was = snapshot.fields.find((row) => row.key === "workers.clis")?.value;
		const next = enabledClis(native);
		// Any write that unchecks a CLI (workers.clis, or a CLI's last class switch) leaves no rule without one.
		if (clis !== undefined || (Array.isArray(was) && was.some((cli) => !next.includes(cli as RoutingDriver)))) {
			const rows = (routing?.config.rubric ?? snapshot.fields.find((row) => row.key === "models.rubric")?.value ?? []) as RoutingRule[];
			const errors = strandedRows(rows, next);
			const what = clis !== undefined ? "workers.clis: unchecking" : "turning off a CLI's last class switch";
			if (errors.length) throw new Refusal(400, `${what} would leave rows with no worker CLI`, errors);
		}
	}
	if (routing) refuseRoutingRows(home, routing.config, routing.prior, native);
	return writes;
}

const publicChanges = (writes: Write[]): PlannedChange[] => writes.flatMap((write) => write.changes.map(({ expected: _expected, ...change }) => change));
const restartFor = (changes: PlannedChange[]): Pick<SettingsApplyResult, "restart"> => {
	const restart = (["parent", "operator"] as const).find((role) => changes.some((change) => change.key === `models.${role}_driver`));
	return restart ? { restart } : {};
};

/** The same planner a dry run and a real apply use: `{state: "planned"}` or the refusal, nothing written. */
export function planSettings(home: string, snapshot: SettingsSnapshot, request: SettingsWriteRequest, context: PlanContext = { env: process.env, seams: {} }): SettingsApplyResult {
	try {
		const changes = publicChanges(planWrites(home, snapshot, request, context));
		return { status: 200, state: "planned", revision: snapshot.revision, changes, ...restartFor(changes) };
	} catch (error) {
		if (error instanceof Refusal) return { status: error.status, state: "refused", error: redact(error.message, home), ...(error.errors ? { errors: error.errors } : {}) };
		throw error;
	}
}

/** The home path never leaves the owner process: every surfaced reason names `<home>` instead. */
export function redact(text: string, home: string): string {
	return text.split(home).join("<home>").slice(0, 1000);
}

/** The last ≤64 KiB of the audit file, as lines (the first may be a fragment when the file is larger). */
function tailLines(file: string): { lines: string[]; partialFirst: boolean } {
	let fd: number;
	try {
		fd = openSync(file, "r");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { lines: [], partialFirst: false };
		throw error;
	}
	try {
		const size = fstatSync(fd).size;
		const length = Math.min(size, AUDIT_TAIL_BYTES);
		const buffer = Buffer.alloc(length);
		readSync(fd, buffer, 0, length, size - length);
		return { lines: buffer.toString("utf8").split("\n").filter((line) => line.trim()), partialFirst: size > length };
	} finally {
		closeSync(fd);
	}
}

/** The newest `max` parseable audit lines, oldest first. A log for the dashboard, never configuration. */
export function readSettingsAudit(home: string, max = 20): SettingsAuditLine[] {
	let tail: ReturnType<typeof tailLines>;
	try {
		tail = tailLines(settingsAuditFile(home));
	} catch {
		return [];
	}
	const lines = tail.partialFirst ? tail.lines.slice(1) : tail.lines;
	const out: SettingsAuditLine[] = [];
	for (const line of lines) {
		try {
			out.push(JSON.parse(line) as SettingsAuditLine);
		} catch {
			// a torn line is skipped here; the writer fails closed on it (recover)
		}
	}
	return out.slice(-max);
}

/** Step 2: a dangling `intent` (the last line, no terminal after it) is finalised once as `recovered`. */
function recover(home: string, append: (line: SettingsAuditLine) => void, at: string): void {
	const { lines } = tailLines(settingsAuditFile(home));
	const last = lines.at(-1);
	if (last === undefined) return;
	let line: SettingsAuditLine;
	try {
		line = JSON.parse(last) as SettingsAuditLine;
	} catch {
		throw new Refusal(503, `${join(LAYOUT.data, "settings-audit.jsonl")} ends in a line that is not JSON; inspect it before any settings write`);
	}
	if (line.type !== "intent") return;
	const owners = line.writes.map((write) => {
		let current: string | null;
		try {
			current = sha256(readFileSync(join(home, write.path)));
		} catch {
			current = null;
		}
		const state = current === write.next_sha256 ? "applied" : current === write.prior_sha256 ? "not_written" : "changed_since";
		return { owner: write.owner, state } as const;
	});
	append({ v: 1, type: "recovered", id: line.id, at, owners });
}

export function applySettings(home: string, input: SettingsApplyInput, seams: SettingsWriteSeams = {}): SettingsApplyResult {
	const env = input.env ?? process.env;
	const now = input.now ?? (() => new Date());
	const at = () => isoTimestamp(now());
	if (input.dry_run) {
		const snapshot = readSettings(home, env);
		return { ...planSettings(home, snapshot, input.request, { env, seams }), snapshot };
	}
	if (input.expected_revision === null) return { status: 428, state: "refused", error: "If-Match is required: send the revision you last read" };
	const auditFile = settingsAuditFile(home);
	const appendText = seams.append ?? ((file: string, text: string) => durableAppend(file, text, { mode: 0o600 }));
	const append = (line: SettingsAuditLine) => appendText(auditFile, `${JSON.stringify(line)}\n`);
	const writeText = seams.writeText ?? ((file: string, text: string, options: { mode?: number; syncDir: boolean }) => atomicWriteText(file, text, options));
	const lock = acquireSettingsLock(home, { isPidAlive: seams.isPidAlive, onBeforeReclaim: seams.onBeforeReclaim, now });
	if (!lock.ok) return { status: 409, state: "refused", error: redact(lock.reason, home) };
	const refused = (status: number, reason: string, extra: Partial<SettingsApplyResult> = {}): SettingsApplyResult => {
		let audit: string | undefined;
		try {
			append({ v: 1, type: "refused", id: null, at: at(), actor: input.actor, peer: input.peer, request_id: input.request_id, status, reason });
		} catch (error) {
			audit = `unwritten: ${redact(message(error), home)}`;
		}
		return { status, state: status === 412 ? "stale" : "refused", error: reason, ...extra, ...(audit ? { audit } : {}) };
	};
	try {
		try {
			recover(home, append, at());
		} catch (error) {
			if (error instanceof Refusal) return { status: error.status, state: "refused", error: error.message };
			return { status: 503, state: "refused", error: `audit unwritable; nothing written (${redact(message(error), home)})` };
		}
		const snapshot = readSettings(home, env);
		if (input.expected_revision !== snapshot.revision) return refused(412, "the settings changed since this page read them; review the fresh snapshot", { revision: snapshot.revision, snapshot });
		let writes: Write[];
		try {
			writes = planWrites(home, snapshot, input.request, { env, seams });
		} catch (error) {
			if (error instanceof Refusal) return refused(error.status, redact(error.message, home), error.errors ? { errors: error.errors } : {});
			throw error;
		}
		if (!writes.length) return { status: 200, state: "unchanged", revision: snapshot.revision, snapshot };
		const id = newId(now());
		try {
			append({
				v: 1, type: "intent", id, at: at(), actor: input.actor, peer: input.peer, request_id: input.request_id, mode: input.request.mode, base_revision: snapshot.revision,
				writes: writes.map((write) => ({ owner: write.owner, path: write.path, prior_sha256: write.prior === null ? null : sha256(write.prior), next_sha256: sha256(write.next), changes: publicChanges([write]) })),
			});
		} catch (error) {
			return { status: 503, state: "refused", error: `audit unwritable; nothing written (${redact(message(error), home)})` };
		}
		const rollback = (touched: Write[]) => touched.map((write) => {
			try {
				if (write.prior === null) rmSync(write.file, { force: true });
				else atomicWriteText(write.file, write.prior.toString("utf8"), { mode: write.mode, syncDir: true });
				return { owner: write.owner, ok: true };
			} catch (error) {
				return { owner: write.owner, ok: false, error: redact(message(error), home) };
			}
		});
		const fail = (status: number, reason: string, touched: Write[]): SettingsApplyResult => {
			const rolled_back = rollback(touched);
			let audit: string | undefined;
			try {
				append({ v: 1, type: "failed", id, at: at(), reason, rolled_back });
			} catch (error) {
				audit = `unwritten: ${redact(message(error), home)}`;
			}
			return { status, state: "failed", error: reason, ...(audit ? { audit } : {}) };
		};
		for (const [index, write] of writes.entries()) {
			try {
				writeText(write.file, write.next, { mode: write.mode, syncDir: true });
			} catch (error) {
				// The failed owner is restored too: its rename may have landed before the directory fsync failed.
				return fail(500, `writing ${write.path} failed: ${redact(message(error), home)}; earlier owners rolled back`, writes.slice(0, index + 1));
			}
		}
		const after = (seams.readBack ?? readSettings)(home, env);
		const mismatch = writes.flatMap((write) => {
			const owner = after.owners.find((row) => row.owner === write.owner);
			const bad = owner?.state === "valid" ? [] : [`${write.path} reads back ${owner?.state ?? "missing"}`];
			for (const change of write.changes) {
				const view = after.fields.find((row) => row.key === change.key);
				if (view?.status !== "ok" || JSON.stringify(view.value) !== JSON.stringify(change.expected)) bad.push(`${change.key} reads back ${JSON.stringify(view?.value ?? null)} (${view?.status ?? "missing"})`);
			}
			return bad;
		});
		if (mismatch.length) return fail(500, `read-back disagrees: ${mismatch.join("; ")}; every owner rolled back`, writes);
		let audit_warning: string | undefined;
		try {
			append({ v: 1, type: "applied", id, at: at(), revision: after.revision });
		} catch (error) {
			audit_warning = `applied, but the audit line is unwritten (${redact(message(error), home)}); the next settings write records it as recovered`;
		}
		const changes = publicChanges(writes);
		return { status: 200, state: "applied", revision: after.revision, snapshot: after, changes, ...restartFor(changes), ...(audit_warning ? { audit_warning } : {}) };
	} finally {
		lock.release();
	}
}
