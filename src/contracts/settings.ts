/**
 * Settings catalog (cp-kdow PR1) — the one typed list of the home's per-machine knobs, and the
 * closed shape of the read-only snapshot `readSettings` (src/settings.ts) returns. Import via
 * src/contracts.ts.
 *
 * Every field names its owner file (or env var); the owner's loader stays authoritative. Defaults
 * owned outside `contracts/` are literals here, each pinned against its owning constant by
 * tests/e2e/configuration.test.ts (P16-settings-read).
 */

import { StringEnum } from "./string-enum.ts";
import { type Static, type TSchema, Type } from "typebox";
import { IsoTimestampSchema, type ValidationResult, validate } from "./core.ts";
import { DEFAULT_BUDGET_CONFIG, DEFAULT_JOB_TOOL_CALL_CAP, DEFAULT_JOB_WALL_CLOCK_SECONDS } from "./limits.ts";
import { MANDATE_ACTIONS, MANDATE_ASK_ON } from "./mandates.ts";
import { DEFAULT_QUALITY_THRESHOLD, DEFAULT_QUALITY_VOTERS, GATE_REVIEW_TIMEOUT_MAX_MS, GATE_REVIEW_TIMEOUT_MIN_MS } from "./reviews.ts";
import { ReviewerModelSchema, ROUTING_DRIVERS, RoutingDriverSchema, RoutingRuleSchema, ThinkingLevelSchema } from "./routing.ts";

/** The CLIs a Settings driver field offers: the Codex CLI is set per rule in Model routing (C8b). */
const SETTING_DRIVERS = ["pi", "claude"] as const;

export const SETTING_SECTIONS = [
	"grants", "budgets", "sessions", "models", "review", "capacity", "maintenance", "viewer", "workers", "boards",
] as const;
export type SettingSection = (typeof SETTING_SECTIONS)[number];

/** Owner files in revision order; `env` is the one owner without a file. */
export const SETTING_OWNERS = [
	"mandate-defaults",
	"budgets",
	"worker-bounds",
	"parent",
	"operator",
	"gate",
	"quality",
	"capacity",
	"update",
	"routing",
	"viewer",
	"native",
	"daemon",
	"env",
] as const;
export type SettingOwner = (typeof SETTING_OWNERS)[number];
export type SettingFileOwner = Exclude<SettingOwner, "env">;
export const SETTING_FILE_OWNERS = SETTING_OWNERS.filter((owner): owner is SettingFileOwner => owner !== "env");

export const SETTING_SOURCES = ["file", "env", "code", "none"] as const;
export type SettingSource = (typeof SETTING_SOURCES)[number];

/** ok: applied now; fallback: the loader's value after an invalid input; disabled: feature off now; refused: the consumer refuses. */
export const SETTING_STATUSES = ["ok", "fallback", "disabled", "refused"] as const;
export type SettingStatus = (typeof SETTING_STATUSES)[number];

export const SETTING_OWNER_STATES = ["absent", "valid", "invalid", "unstable"] as const;
export type SettingOwnerState = (typeof SETTING_OWNER_STATES)[number];

export const SETTING_ON_INVALID = ["refuse", "fail_closed", "default", "disable"] as const;
export type SettingOnInvalid = (typeof SETTING_ON_INVALID)[number];

export const SETTING_APPLIES = [
	"next_grant",
	"next_token_raise",
	"next_dispatch",
	"next_spawn",
	"next_compaction_check",
	"next_review_attempt",
	"next_pipeline",
	"next_quota_read",
	"next_update_run",
	"next_parent_start",
	"next_operator_launch",
	"next_viewer_request",
	"next_board_link",
	"boards_listener",
] as const;
export type SettingApplies = (typeof SETTING_APPLIES)[number];

export const SETTING_VALUE_TYPES = [
	"integer", "number", "nullable_number", "boolean", "enum_list", "string_list", "model_ref", "thinking_level", "rubric",
	"url", "driver", "port", "ip", "enum",
] as const;
export type SettingValueType = (typeof SETTING_VALUE_TYPES)[number];

export const SETTING_KEYS = [
	"grants.expiry_hours",
	"grants.spend_usd",
	"grants.spend_tokens",
	"grants.token_ceiling",
	"grants.job_cap",
	"grants.dispatch_parallelism",
	"grants.allowed_actions",
	"grants.ask_on",
	"grants.exclude_paths",
	"budgets.per_job_tokens",
	"budgets.per_job_cost_usd",
	"budgets.warn_ratio",
	"budgets.spawn_cap",
	"budgets.claude_max_concurrent",
	"sessions.wall_clock_seconds",
	"sessions.tool_call_cap",
	"sessions.parent_compact_at_tokens",
	"sessions.operator_compact_at_tokens",
	"sessions.native_compact_at_tokens",
	"sessions.operator_busy_delivery",
	"models.rubric",
	"models.parent",
	"models.operator",
	"models.parent_thinking",
	"models.operator_thinking",
	"models.parent_driver",
	"models.operator_driver",
	"review.timeout_ms",
	"review.quality_verify",
	"review.quality_completeness",
	"review.quality_voters",
	"review.quality_threshold",
	"capacity.five_hour",
	"capacity.seven_day",
	"capacity.balance_margin",
	"maintenance.update_enabled",
	"maintenance.update_interval_min",
	"viewer.strict_host",
	"viewer.public_url",
	"workers.native_claude_research",
	"workers.native_codex_research",
	"workers.native_codex_ship",
	"workers.native_codex_review",
	"workers.clis",
	"boards.port",
	"boards.host",
	"boards.index",
	"boards.public_url",
] as const;
export type SettingKey = (typeof SETTING_KEYS)[number];

export const SettingValueSchema = Type.Union([Type.Number(), Type.Boolean(), Type.String(), Type.Array(Type.String()), Type.Array(RoutingRuleSchema), Type.Null()]);
export type SettingValue = Static<typeof SettingValueSchema>;

export interface SettingField {
	key: SettingKey;
	section: SettingSection;
	owner: SettingOwner;
	/** Key in the owner file; dotted for a nested key (`quota.five_hour`). */
	file_key?: string;
	env?: string;
	type: SettingValueType;
	minimum?: number;
	exclusive_minimum?: number;
	maximum?: number;
	enum?: readonly string[];
	min_items?: number;
	max_items?: number;
	/** An `enum_list` that names each value at most once. */
	unique_items?: true;
	max_length?: number;
	default: SettingValue;
	applies: SettingApplies;
	on_invalid: SettingOnInvalid;
	/**
	 * What the Settings write API may write; every field is editable today, the 403 stays for a read-only one.
	 * The PR3 policy keys are owner-file keys outside the catalog, preserved by every write.
	 */
	editable: boolean;
	label: string;
	help: string;
}

type FieldSpec = Omit<SettingField, "key" | "section" | "owner" | "applies" | "on_invalid" | "editable"> & Partial<Pick<SettingField, "applies" | "on_invalid" | "editable">>;

function group(section: SettingSection, owner: SettingOwner, base: Pick<SettingField, "applies" | "on_invalid">, specs: Record<string, FieldSpec>): SettingField[] {
	return Object.entries(specs).map(([name, spec]) => ({ key: `${section}.${name}` as SettingKey, section, owner, editable: true, ...base, ...spec }));
}

function deepFreeze<T>(value: T): T {
	if (value && typeof value === "object") {
		for (const item of Object.values(value)) deepFreeze(item);
		Object.freeze(value);
	}
	return value;
}

const SAFE_MAX = Number.MAX_SAFE_INTEGER;
const CODEX_HELP =
	" run on the installed Codex CLI only when a routing rule (or the dispatch) says driver \"codex\" with an OpenAI GPT model (provider openai, id gpt-…) and this switch is on." +
	" An Auto rule (no driver) on such a model runs there too, and on pi when the Codex CLI refuses it." +
	" Tokens only: cost reads unknown, so token caps are the bound. Off stops new jobs and refuses resumes and revives; they never move to pi.";

/** The 48 fields, in `SETTING_KEYS` order. */
export const SETTING_FIELDS: readonly SettingField[] = deepFreeze([
	...group("grants", "mandate-defaults", { applies: "next_grant", on_invalid: "refuse" }, {
		expiry_hours: { file_key: "expiry_hours", type: "number", minimum: 0.1, maximum: 720, default: 8, label: "Grant expiry (hours)", help: "How long a new grant stands before it must be re-issued." },
		spend_usd: { file_key: "spend_usd", type: "number", minimum: 0, default: 100, label: "Grant spend cap (USD)", help: "USD spend cap across every job a new grant covers." },
		spend_tokens: { file_key: "spend_tokens", type: "integer", minimum: 0, default: 10_000_000, label: "Grant token cap", help: "Non-cached token cap across every job a new grant covers." },
		token_ceiling: { file_key: "token_ceiling", type: "integer", minimum: 0, default: 100_000_000, applies: "next_token_raise", on_invalid: "fail_closed", label: "Token ceiling", help: "The highest token cap the parent may raise a grant to on its own; an unreadable defaults file means 0." },
		job_cap: { file_key: "job_cap", type: "integer", minimum: 1, default: 3, label: "Grant job cap", help: "Most jobs a new grant covers (new dispatches only)." },
		dispatch_parallelism: { file_key: "dispatch_parallelism", type: "integer", minimum: 1, maximum: 32, default: 3, label: "Dispatch parallelism", help: "Jobs under a grant that may run at once; 1 is serial." },
		allowed_actions: { file_key: "allowed_actions", type: "enum_list", enum: [...MANDATE_ACTIONS], min_items: 1, max_items: 8, default: [...MANDATE_ACTIONS], label: "Allowed actions", help: "Actions a new grant may auto-decide." },
		ask_on: { file_key: "ask_on", type: "enum_list", enum: [...MANDATE_ASK_ON], max_items: 16, default: ["risk:high"], label: "Ask on", help: "Still ask the operator for these inside an active grant." },
		exclude_paths: { file_key: "exclude_paths", type: "string_list", max_items: 32, max_length: 200, default: ["secrets/", "**/.env*"], label: "Excluded paths", help: "Paths no grant may auto-touch." },
	}),
	...group("budgets", "budgets", { applies: "next_dispatch", on_invalid: "refuse" }, {
		per_job_tokens: { file_key: "per_job_tokens", type: "integer", minimum: 1, default: DEFAULT_BUDGET_CONFIG.per_job_tokens, label: "Per-job token budget", help: "The most non-cached tokens one job may use before you are asked whether it goes on. A profile's own budget can only be lower." },
		per_job_cost_usd: { file_key: "per_job_cost_usd", type: "number", minimum: 0, default: DEFAULT_BUDGET_CONFIG.per_job_cost_usd, label: "Per-job cost budget (USD)", help: "The most one job may spend, in USD, before you are asked whether it goes on. A profile's own budget can only be lower. Jobs already running keep theirs." },
		warn_ratio: { file_key: "warn_ratio", type: "number", minimum: 0, maximum: 1, default: DEFAULT_BUDGET_CONFIG.warn_ratio, label: "Budget warn ratio", help: "Share of a job's budget at which you get one warning (0.8 = at 80%)." },
		spawn_cap: { file_key: "spawn_cap", type: "integer", minimum: 1, maximum: 32, default: DEFAULT_BUDGET_CONFIG.spawn_cap, applies: "next_spawn", label: "Spawn cap", help: "The most workers alive at once on any CLI (pi, Claude CLI, Codex CLI); reviews get 3 extra slots. A job over the cap waits in the queue." },
	}),
	...group("budgets", "native", { applies: "next_dispatch", on_invalid: "refuse" }, {
		claude_max_concurrent: { file_key: "max_concurrent", type: "integer", minimum: 1, maximum: 4, default: 1, label: "Claude CLI workers at once", help: "How many of those workers may run on the Claude CLI at the same time, to protect your Claude subscription limits. Reviews on the Claude CLI count too. The spawn cap is the total on every CLI; this is the Claude CLI's share. With every worker on the Claude CLI, the lower of the two is the real limit, and extra jobs queue until a Claude slot frees (they never move to another CLI)." },
	}),
	...group("sessions", "worker-bounds", { applies: "next_dispatch", on_invalid: "refuse" }, {
		wall_clock_seconds: { file_key: "wall_clock_seconds", env: "CP_JOB_WALL_CLOCK_SECONDS", type: "integer", minimum: 1, default: DEFAULT_JOB_WALL_CLOCK_SECONDS, label: "Job wall clock (seconds)", help: "Hard wall-clock bound per job, frozen at dispatch; the home file beats the env." },
		tool_call_cap: { file_key: "tool_call_cap", env: "CP_JOB_TOOL_CALL_CAP", type: "integer", minimum: 1, default: DEFAULT_JOB_TOOL_CALL_CAP, label: "Job tool-call cap", help: "Hard limit on tool calls per job, frozen at dispatch; a job that reaches it is stopped. The home file beats the env (CP_JOB_TOOL_CALL_CAP)." },
	}),
	...group("sessions", "parent", { applies: "next_compaction_check", on_invalid: "disable" }, {
		parent_compact_at_tokens: { file_key: "compact_at_tokens", type: "integer", minimum: 1, maximum: SAFE_MAX, default: 150000, label: "Parent compaction threshold (tokens)", help: "Context size at which the parent compacts; an invalid file disables it." },
	}),
	...group("sessions", "operator", { applies: "next_compaction_check", on_invalid: "default" }, {
		operator_compact_at_tokens: { file_key: "compact_at_tokens", type: "integer", minimum: 1, maximum: SAFE_MAX, default: 200000, label: "Operator compaction threshold (tokens)", help: "Context size at which the operator session compacts; an invalid value keeps the default, 150000 when the Operator CLI is the Claude CLI." },
	}),
	...group("sessions", "native", { applies: "next_spawn", on_invalid: "refuse" }, {
		native_compact_at_tokens: { file_key: "compact_at_tokens", type: "integer", minimum: 67_000, maximum: 967_000, default: 250_000, label: "Claude CLI worker compaction threshold (tokens)", help: "Context size at which each Claude CLI worker compacts: 67000-967000, so the CLI's window (this + 33000) stays within its 100K-1M. Read when a worker starts; running workers keep theirs. Beats CP_NATIVE_COMPACT_AT_TOKENS in the parent's env." },
	}),
	...group("sessions", "operator", { applies: "next_viewer_request", on_invalid: "default" }, {
		operator_busy_delivery: { file_key: "busy_delivery", type: "enum", enum: ["steer", "queue"], default: "steer", label: "While the operator is busy", help: "steer: a message sent mid-turn joins the running turn at its next tool boundary. queue: it waits until the turn ends, editable until then. Applies to the next message; any other value is steer." },
	}),
	...group("models", "routing", { applies: "next_dispatch", on_invalid: "refuse" }, {
		rubric: { file_key: "rubric", type: "rubric", max_items: 64, default: [], label: "Worker models", help: "Default model, models allowed on failover or on the human's request (each with its CLI), thinking and row CLI; restore puts back the shipped rows." },
	}),
	...group("models", "parent", { applies: "next_parent_start", on_invalid: "default" }, {
		parent: { file_key: "model", env: "CP_PARENT_MODEL", type: "model_ref", default: null, label: "Parent model", help: "Switches the running parent when its current turn ends; else the next start. A later Settings change beats an earlier cp_parent model. Beats CP_PARENT_MODEL and the saved control model. Empty unsets it." },
	}),
	...group("models", "operator", { applies: "next_operator_launch", on_invalid: "default" }, {
		operator: { file_key: "model", env: "CP_OPERATOR_MODEL", type: "model_ref", default: null, label: "Operator model", help: "Switches the running operator session when its current turn ends, and wins again at every session start (resumes and Restart clean included), over --model. An in-session model change lasts until the next start. Beats CP_OPERATOR_MODEL. Empty unsets it." },
	}),
	...group("models", "parent", { applies: "next_parent_start", on_invalid: "default" }, {
		parent_thinking: { file_key: "thinking", type: "thinking_level", default: null, label: "Parent thinking", help: "Switches the running parent when its current turn ends; else the next start. A later Settings change beats an earlier cp_parent start thinking. No env pin. pi clamps a level the model cannot serve. Empty unsets it." },
	}),
	...group("models", "operator", { applies: "next_operator_launch", on_invalid: "default" }, {
		operator_thinking: { file_key: "thinking", type: "thinking_level", default: null, label: "Operator thinking", help: "Switches the running operator session when its current turn ends, and wins again at every session start (resumes and Restart clean included), over --thinking. A shift+tab change lasts until the next start. No env pin. pi clamps a level the model cannot serve. Empty unsets it." },
	}),
	...group("models", "parent", { applies: "next_parent_start", on_invalid: "refuse" }, {
		parent_driver: { file_key: "driver", type: "driver", enum: [...SETTING_DRIVERS], default: "pi", label: "Parent CLI", help: "pi, or the Claude CLI (claude), for the CP parent. Applies at the next parent start: restart the parent to switch. The Claude CLI runs only an Anthropic Claude model (provider anthropic, id claude-…) and the Claude effort levels; a write pairing claude with any other model is refused." },
	}),
	...group("models", "operator", { applies: "next_operator_launch", on_invalid: "refuse" }, {
		operator_driver: { file_key: "driver", type: "driver", enum: [...SETTING_DRIVERS], default: "pi", label: "Operator CLI", help: "pi, or the Claude CLI (claude), for the operator session. Applies at the next operator start: use Restart session. The Claude CLI runs only an Anthropic Claude model and the Claude effort levels." },
	}),
	...group("review", "gate", { applies: "next_review_attempt", on_invalid: "refuse" }, {
		timeout_ms: { file_key: "review_timeout_ms", type: "integer", minimum: GATE_REVIEW_TIMEOUT_MIN_MS, maximum: GATE_REVIEW_TIMEOUT_MAX_MS, default: 300_000, label: "Review timeout (ms)", help: "How long one review attempt may take before it counts as operational." },
	}),
	...group("review", "quality", { applies: "next_pipeline", on_invalid: "refuse" }, {
		quality_verify: { file_key: "verify", type: "boolean", default: false, label: "Quality verify panel", help: "Run cheap voters on a research artifact before the gate." },
		quality_completeness: { file_key: "completeness", type: "boolean", default: false, label: "Quality completeness pass", help: "Ask whether a research artifact covers its task." },
		quality_voters: { file_key: "voters", type: "integer", minimum: 1, maximum: 5, default: DEFAULT_QUALITY_VOTERS, label: "Quality voters", help: "Panel size for the verify pass." },
		quality_threshold: { file_key: "threshold", type: "number", minimum: 0, maximum: 1, default: DEFAULT_QUALITY_THRESHOLD, label: "Quality threshold", help: "Fraction of sound votes the verify pass needs." },
	}),
	...group("capacity", "capacity", { applies: "next_quota_read", on_invalid: "disable" }, {
		five_hour: { file_key: "quota.five_hour", type: "number", minimum: 0, maximum: 100, default: 90, label: "Five-hour quota threshold (%)", help: "Five-hour window utilization at which a provider counts as tight." },
		seven_day: { file_key: "quota.seven_day", type: "number", minimum: 0, maximum: 100, default: 85, label: "Seven-day quota threshold (%)", help: "Seven-day window utilization at which a provider counts as tight." },
		balance_margin: { file_key: "quota.balance_margin", type: "nullable_number", default: 10, label: "Balance margin", help: "Balance margin before a provider counts as tight; applies only among allowed models when the default is unavailable. null turns the balance check off." },
	}),
	...group("maintenance", "update", { applies: "next_update_run", on_invalid: "disable" }, {
		update_enabled: { file_key: "enabled", type: "boolean", default: false, label: "Automatic updates", help: "Whether the daemon updates this home on its own." },
		update_interval_min: { file_key: "interval_min", type: "number", exclusive_minimum: 0, default: 15, label: "Update interval (minutes)", help: "Minutes between automatic update checks." },
	}),
	...group("viewer", "viewer", { applies: "next_viewer_request", on_invalid: "refuse" }, {
		strict_host: { file_key: "strict_host", type: "boolean", default: false, label: "Pin the dashboard Host", help: "Serve the local dashboard only under its exact bind host:port (the DNS-rebinding guard). Off: any name that reaches the port, such as a proxy's, is served with full control; an invalid file pins it." },
		public_url: { file_key: "public_url", type: "url", default: null, applies: "next_board_link", label: "Public URL", help: "Where people reach this dashboard, e.g. a reverse proxy's https URL; board and report links use it. Links only: the bind address and the Host and Origin guards stay as they are. Empty clears it." },
	}),
	...group("workers", "native", { applies: "next_dispatch", on_invalid: "refuse" }, {
		native_claude_research: { file_key: "claude_research", type: "boolean", default: false, label: "Claude CLI research workers", help: "A job runs on the installed Claude CLI only when a routing rule (or the dispatch) says driver \"claude\" and this switch is on. An Auto rule (no driver) on an Anthropic Claude model runs there too, and on pi when the Claude CLI refuses it. Off stops new native jobs and refuses resumes and revives of native ones; they never move to pi. Turning it off then on clears a remembered sign-in, lockdown or no-reset limit block." },
		native_codex_research: { file_key: "codex_research", type: "boolean", default: false, label: "Codex CLI research workers", help: `Planner research (delivery local or answer)${CODEX_HELP}` },
		native_codex_ship: { file_key: "codex_ship", type: "boolean", default: false, label: "Codex CLI ship workers", help: `Implementer ship jobs (delivery pr or local)${CODEX_HELP}` },
		native_codex_review: { file_key: "codex_review", type: "boolean", default: false, label: "Codex CLI reviewers", help: `Gate reviews${CODEX_HELP}` },
		clis: {
			type: "enum_list", enum: [...ROUTING_DRIVERS], min_items: 1, max_items: ROUTING_DRIVERS.length, unique_items: true, default: ["pi"], label: "Worker CLIs",
			help: "The CLIs workers may run on. A rule set to Auto runs on its model's own CLI when checked (the Claude CLI for an Anthropic Claude model, the Codex CLI for an OpenAI GPT model), else on pi;"
				+ " when that CLI is busy, out of quota or signed out it runs on pi with the same model if pi is checked. A rule pinned to a CLI never moves to another."
				+ " Checking a CLI turns its data/native.json class switches on; unchecking turns them off. Unchecking a CLI a rule needs is refused, naming the rule.",
		},
	}),
	...group("boards", "daemon", { applies: "boards_listener", on_invalid: "disable" }, {
		port: {
			file_key: "boards_port", type: "port", minimum: 1, maximum: 65535, default: null, label: "Boards port",
			help: "Empty turns the boards listener off. Must differ from the dashboard port.",
		},
		host: {
			file_key: "boards_host", type: "ip", default: "127.0.0.1", label: "Bind address",
			help: "127.0.0.1: this machine only. 0.0.0.0: every interface, LAN and internet included."
				+ " A Tailscale address (100.x.y.z): only devices on your tailnet.",
		},
		index: {
			file_key: "boards_index", type: "boolean", default: false, label: "Boards index",
			help: "Serve the /boards/ list of every board; off, a board is reachable only by its slug URL.",
		},
	}),
	...group("boards", "viewer", { applies: "next_board_link", on_invalid: "refuse" }, {
		public_url: {
			file_key: "boards_public_url", type: "url", default: null, label: "Boards public URL",
			help: "The origin board and report links use (wins over the tunnel and the dashboard public URL). Empty clears it.",
		},
	}),
]);

const FIELD_BY_KEY = new Map<string, SettingField>(SETTING_FIELDS.map((field) => [field.key, field]));

/** A rubric row as a Settings write sends it: `driver: null` is an explicit Auto; an absent `driver` keeps the pin. */
const RubricEditRowSchema = Type.Object(
	{
		...RoutingRuleSchema.properties,
		driver: Type.Optional(Type.Union([RoutingDriverSchema, Type.Null()])),
		drivers: Type.Optional(Type.Union([RoutingRuleSchema.properties.drivers, Type.Null()])),
	},
	{ additionalProperties: false },
);

/** A TypeBox schema for one field's value, built from its descriptor. */
export function settingValueSchema(field: SettingField): TSchema {
	const bounds = {
		...(field.minimum === undefined ? {} : { minimum: field.minimum }),
		...(field.exclusive_minimum === undefined ? {} : { exclusiveMinimum: field.exclusive_minimum }),
		...(field.maximum === undefined ? {} : { maximum: field.maximum }),
	};
	const items = {
		...(field.min_items === undefined ? {} : { minItems: field.min_items }),
		...(field.max_items === undefined ? {} : { maxItems: field.max_items }),
		...(field.unique_items ? { uniqueItems: true } : {}),
	};
	switch (field.type) {
		case "integer":
			return Type.Integer(bounds);
		case "number":
			return Type.Number(bounds);
		case "nullable_number":
			return Type.Union([Type.Number(bounds), Type.Null()]);
		case "boolean":
			return Type.Boolean();
		case "enum_list":
			return Type.Array(StringEnum([...(field.enum ?? [])]), items);
		case "string_list":
			return Type.Array(Type.String({ minLength: 1, ...(field.max_length === undefined ? {} : { maxLength: field.max_length }) }), items);
		case "model_ref":
			return Type.Union([ReviewerModelSchema, Type.Null()]);
		case "thinking_level":
			return Type.Union([ThinkingLevelSchema, Type.Null()]);
		case "rubric":
			return Type.Array(RubricEditRowSchema, items);
		case "url":
			return Type.Union([Type.String(), Type.Null()]);
		case "driver":
		case "enum":
			return StringEnum([...(field.enum ?? [])]);
		case "port":
			return Type.Union([Type.Integer(bounds), Type.Null()]);
		case "ip":
			return Type.Union([Type.String({ minLength: 1, maxLength: 45 }), Type.Null()]);
	}
}

const IPV4_OCTET = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
const IPV4 = new RegExp(`^${IPV4_OCTET}(?:\\.${IPV4_OCTET}){3}$`);

/** Why `value` is not a bind IP as `isIP` reads it (no zone id), or undefined; contracts import no `node:net`. */
export function ipAddressError(value: string): string | undefined {
	if (IPV4.test(value)) return undefined;
	if (value.includes(":") && !/[%[\]/]/.test(value) && URL.canParse(`http://[${value}]/`)) return undefined;
	return "must be an IP address (0.0.0.0 or :: binds every interface)";
}

const PUBLIC_URL_MAX = 400;

/** Why `value` is not a usable `viewer.public_url`, or undefined: absolute http(s), no userinfo, query or fragment. */
export function publicUrlError(value: unknown): string | undefined {
	if (typeof value !== "string") return "must be a string";
	if (value.length > PUBLIC_URL_MAX) return `must be at most ${PUBLIC_URL_MAX} characters`;
	let url: URL;
	try { url = new URL(value); } catch { return `${JSON.stringify(value)} is not an absolute URL; use https://host[/prefix]`; }
	if (url.protocol !== "https:" && url.protocol !== "http:") return `${url.protocol} is not allowed; use https:// or http://`;
	if (!/^https?:\/\/[^/?#@\\\s]+(?:\/[^?#\\\s]*)?$/i.test(value)) return "must be http(s)://host[:port][/prefix] with no user name, password, query or fragment";
	return undefined;
}

/** Validate one value against its catalog field; an unknown key is refused. */
export function validateSettingValue(key: string, value: unknown): ValidationResult<SettingValue> {
	const field = FIELD_BY_KEY.get(key);
	if (!field) return { ok: false, errors: [`unknown setting ${key}`] };
	const checked = validate<SettingValue>(settingValueSchema(field), value);
	const why = !checked.ok ? undefined
		: field.type === "url" && value !== null ? publicUrlError(value)
		: field.type === "ip" && value !== null ? ipAddressError(value as string)
		: undefined;
	return why ? { ok: false, errors: [`${key} ${why}`] } : checked;
}

const SHA256_PATTERN = "^[0-9a-f]{64}$";

export const SettingFieldViewSchema = Type.Object(
	{
		key: StringEnum([...SETTING_KEYS]),
		value: SettingValueSchema,
		source: StringEnum([...SETTING_SOURCES]),
		status: StringEnum([...SETTING_STATUSES]),
		diagnostic: Type.Optional(Type.String({ maxLength: 500 })),
	},
	{ additionalProperties: false },
);
export type SettingFieldView = { key: SettingKey; value: SettingValue; source: SettingSource; status: SettingStatus; diagnostic?: string };

export const SettingsOwnerStatusSchema = Type.Object(
	{
		owner: StringEnum([...SETTING_FILE_OWNERS]),
		/** Runtime-root-relative. */
		path: Type.String({ minLength: 1 }),
		state: StringEnum([...SETTING_OWNER_STATES]),
		/** Of the owner file's bytes; null when absent. */
		sha256: Type.Union([Type.String({ pattern: SHA256_PATTERN }), Type.Null()]),
		/** Capped, with the home path redacted to `<home>`. */
		error: Type.Optional(Type.String({ maxLength: 500 })),
	},
	{ additionalProperties: false },
);
export type SettingsOwnerStatus = { owner: SettingFileOwner; path: string; state: SettingOwnerState; sha256: string | null; error?: string };

/** A per-call read model — never written, never cached. `read_at` is outside the revision. */
export const SettingsSnapshotSchema = Type.Object(
	{
		schema_version: Type.Literal(1),
		revision: Type.String({ pattern: SHA256_PATTERN }),
		read_at: IsoTimestampSchema,
		owners: Type.Array(SettingsOwnerStatusSchema, { maxItems: SETTING_FILE_OWNERS.length }),
		fields: Type.Array(SettingFieldViewSchema, { maxItems: SETTING_KEYS.length }),
	},
	{ additionalProperties: false },
);
export type SettingsSnapshot = { schema_version: 1; revision: string; read_at: string; owners: SettingsOwnerStatus[]; fields: SettingFieldView[] };
