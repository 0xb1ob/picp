/**
 * Retained (P16b): `validateSettingValue` against every owner's schema or loader, the frozen catalog, the import
 * guard, `readOwnerConsistently`'s self-rewriting loader and `loadBudgetConfig`'s ContractError: no e2e reaches them.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { homeToolCallCap, homeWallClockSeconds } from "../src/bounds.ts";
import { loadBudgetConfig } from "../src/budget-config.ts";
import {
	BudgetConfigSchema,
	ContractError,
	DEFAULT_BUDGET_CONFIG,
	DEFAULT_GATE_CONFIG,
	GateConfigSchema,
	LAYOUT,
	MandateDefaultsSchema,
	QualityConfigSchema,
	RoutingConfigSchema,
	ROUTING_DRIVERS,
	SETTING_FIELDS,
	SETTING_KEYS,
	type SettingField,
	type SettingFileOwner,
	type SettingKey,
	validate,
	validateSettingValue,
	publicUrlError,
} from "../src/contracts.ts";
import { SCAFFOLD_MANDATE_DEFAULTS } from "../src/mandate-defaults.ts";
import { operatorBusyDelivery, operatorCompactThreshold, operatorDriverSetting, operatorModelSetting, operatorThinkingSetting } from "../src/operator-compact.ts";
import { parentDriverSetting, parentModelSetting, parentSettings, parentThinkingSetting } from "../src/parent-context.ts";
import { loadCapacityConfig } from "../src/quota.ts";
import { DEFAULT_ROUTING_CONFIG } from "../src/routing.ts";
import { readDaemonConfig } from "../src/service/daemon-files.ts";
import { readUpdateConfig } from "../src/service/update.ts";
import { loadViewerConfig } from "../src/viewer/host-config.ts";
import { publicUrlError as viewerPublicUrlError } from "../src/viewer/public-url.ts";
import { readOwnerConsistently } from "../src/settings.ts";
import { loadNativeConfig } from "../src/worker-driver.ts";
import { createScratchHome, REPO_ROOT } from "./harness/index.ts";

const OWNER_FILE: Record<SettingFileOwner, string> = {
	"mandate-defaults": LAYOUT.mandateDefaultsFile,
	budgets: LAYOUT.budgetsFile,
	"worker-bounds": LAYOUT.workerBoundsFile,
	parent: `${LAYOUT.data}/parent.json`,
	operator: `${LAYOUT.data}/operator.json`,
	gate: LAYOUT.gateConfigFile,
	quality: `${LAYOUT.data}/quality.json`,
	capacity: `${LAYOUT.data}/capacity.json`,
	update: `${LAYOUT.data}/update.json`,
	routing: LAYOUT.routingFile,
	viewer: `${LAYOUT.data}/viewer.json`,
	native: `${LAYOUT.data}/native.json`,
	daemon: `${LAYOUT.data}/daemon.json`,
};
const CAPACITY_MIN = { url: "https://gw.example/", path: "/x" };
const DAEMON_BASE = {
	schema_version: 1, generated_by: "cp-install", backend: "detached", node: "/usr/bin/node", app: "/opt/cp",
	home: "/home/cp", path: "/usr/bin", port: 8766,
};

function scratch(t: TestContext): string {
	const home = createScratchHome();
	t.after(() => home.cleanup());
	mkdirSync(join(home.path, LAYOUT.data), { recursive: true });
	return home.path;
}

const ownerFile = (home: string, owner: SettingFileOwner) => join(home, OWNER_FILE[owner]);
const write = (home: string, owner: SettingFileOwner, body: unknown) =>
	writeFileSync(ownerFile(home, owner), typeof body === "string" ? body : JSON.stringify(body));
const fieldOf = (key: SettingKey) => SETTING_FIELDS.find((field) => field.key === key) as SettingField;
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

test("(a) catalog: 48 unique keys in SETTING_KEYS order, every default valid, everything frozen", () => {
	assert.equal(SETTING_KEYS.length, 48);
	assert.deepEqual(SETTING_FIELDS.map((field) => field.key), [...SETTING_KEYS]);
	assert.equal(new Set(SETTING_KEYS).size, 48);
	assert.ok(Object.isFrozen(SETTING_FIELDS));
	for (const field of SETTING_FIELDS) {
		assert.ok(field.key.startsWith(`${field.section}.`), `${field.key} sits in section ${field.section}`);
		assert.ok(Object.isFrozen(field), `${field.key} is frozen`);
		if (Array.isArray(field.default)) assert.ok(Object.isFrozen(field.default), `${field.key} default is frozen`);
		const checked = validateSettingValue(field.key, field.default);
		assert.ok(checked.ok, `${field.key} default ${JSON.stringify(field.default)} fails its own schema`);
	}
	assert.deepEqual(validateSettingValue("nope.nothing", 1), { ok: false, errors: ["unknown setting nope.nothing"] });
	assert.equal(fieldOf("sessions.tool_call_cap").editable, true);
	assert.ok(!(SETTING_KEYS as readonly string[]).includes("models.allow"), "the retired Allowed models fence is not a setting");
	for (const key of ["models.rubric", "models.parent", "models.operator"] as const) assert.equal(fieldOf(key).editable, true, key);
	const spawn = SETTING_KEYS.indexOf("budgets.spawn_cap");
	assert.deepEqual(SETTING_KEYS.slice(spawn, spawn + 2), ["budgets.spawn_cap", "budgets.claude_max_concurrent"]);
});


/** Boundary probes: in range, just out of range, non-integer, wrong type. */
function probes(field: SettingField): unknown[] {
	switch (field.type) {
		case "integer":
		case "number": {
			const step = field.type === "integer" ? 1 : 0.01;
			const low = field.minimum ?? field.exclusive_minimum ?? 0;
			const out: unknown[] = [low, low - step, low + 0.5, "12", null, true];
			if (field.exclusive_minimum !== undefined) out.push(field.exclusive_minimum + step);
			if (field.maximum !== undefined) out.push(field.maximum, field.maximum + step);
			return out;
		}
		case "nullable_number":
			return [null, 0, -1, 1.5, "abc", true];
		case "boolean":
			return [true, false, "true", 0, null];
		case "enum_list": {
			const one = field.enum?.[0] as string;
			return [[], [one], ["bogus"], Array(field.max_items ?? 1).fill(one), Array((field.max_items ?? 1) + 1).fill(one), one];
		}
		case "string_list":
			return [[], ["a/b"], [""], ["x".repeat(field.max_length ?? 1)], ["x".repeat((field.max_length ?? 1) + 1)], Array((field.max_items ?? 1) + 1).fill("a"), 5];
		case "model_ref":
			return [null, "a/b", "anthropic/claude-opus-5-5", "ab", "a/", "/b", "a b/c", "", `a/${"x".repeat(126)}`, `a/${"x".repeat(127)}`, 5, true];
		case "thinking_level":
			return [null, "off", "max", "high", "huge", "", 5, true];
		case "rubric": {
			const row = { id: "r1", role: "implementer", model: "a/b" };
			return [
				[], [row], [{ ...row, thinking: "high", fallbacks: ["c/d"], scope: ["S"], risk: "low", note: "n" }], [{ ...row, model: "" }], [{ ...row, extra: 1 }],
				[{ ...row, role: "researcher" }], [{ ...row, thinking: "huge" }], [{ ...row, fallbacks: Array(5).fill("c/d") }], Array((field.max_items ?? 1) + 1).fill(row), "x", null,
			];
		}
		case "url":
			return [null, "https://dash.example.test/", "http://127.0.0.1:8766/p/", "https://u:p@x.test/", "https://@x.test/", "https://x.test/?q=1", "https://x.test/#f", "ftp://x.test/", "/boards", "", 5, true];
		case "driver":
			return ["pi", "claude", "native", "", null, 5, true];
		case "enum":
			return [...(field.enum ?? []), "bogus", "", null, 5, true];
		case "port":
			return [null, 1, 65535, 0, 65536, 1.5, "8767", true];
		case "ip":
			return ["127.0.0.1", "0.0.0.0", "::", "::1", "100.64.0.1", "fd7a:115c:a1e0::1", "FD7A::1", "::ffff:10.0.0.1", "1::",
				"example.com", "1.2.3", "256.1.1.1", "01.2.3.4", "fe80::1%eth0", "[::1]", "1:2", "", null, 5];
	}
}

test("(c) range agreement: validateSettingValue accepts exactly what the owner schema or loader accepts", (t) => {
	const schemas: Partial<Record<SettingFileOwner, { schema: unknown; base: object }>> = {
		"mandate-defaults": { schema: MandateDefaultsSchema, base: SCAFFOLD_MANDATE_DEFAULTS },
		budgets: { schema: BudgetConfigSchema, base: DEFAULT_BUDGET_CONFIG },
		gate: { schema: GateConfigSchema, base: DEFAULT_GATE_CONFIG },
		quality: { schema: QualityConfigSchema, base: {} },
		routing: { schema: RoutingConfigSchema, base: DEFAULT_ROUTING_CONFIG },
	};
	const home = scratch(t);
	const accepts = (load: () => unknown, expected: unknown) => {
		try {
			return load() === expected;
		} catch {
			return false;
		}
	};
	const loaders: Partial<Record<SettingFileOwner, (field: SettingField, value: unknown) => boolean>> = {
		"worker-bounds": (field, value) =>
			field.file_key === "tool_call_cap"
				? (write(home, "worker-bounds", { tool_call_cap: value }), accepts(() => homeToolCallCap(home), value))
				: (write(home, "worker-bounds", { wall_clock_seconds: value }), accepts(() => homeWallClockSeconds(home), value)),
		parent: (field, value) =>
			field.file_key === "driver"
				? (write(home, "parent", { compact_at_tokens: 200000, driver: value }), accepts(() => parentDriverSetting(home), value))
				: field.file_key === "thinking"
				? (write(home, "parent", { compact_at_tokens: 200000, thinking: value }), parentThinkingSetting(home) === (value ?? undefined))
				: field.file_key === "model"
				? (write(home, "parent", { compact_at_tokens: 200000, model: value }), parentModelSetting(home) === (value ?? undefined))
				: (write(home, "parent", { compact_at_tokens: value }), parentSettings(home).compact_at_tokens === value),
		operator: (field, value) =>
			field.file_key === "driver"
				? (write(home, "operator", { compact_at_tokens: 200000, driver: value }), accepts(() => operatorDriverSetting(ownerFile(home, "operator")), value))
				: field.file_key === "thinking"
				? (write(home, "operator", { compact_at_tokens: 200000, thinking: value }), operatorThinkingSetting(ownerFile(home, "operator")) === (value ?? undefined))
				: field.file_key === "model"
				? (write(home, "operator", { compact_at_tokens: 200000, model: value }), operatorModelSetting(ownerFile(home, "operator")) === (value ?? undefined))
				: field.file_key === "busy_delivery"
				? (write(home, "operator", { busy_delivery: value }), operatorBusyDelivery(ownerFile(home, "operator")) === value)
				: (write(home, "operator", { compact_at_tokens: value }), operatorCompactThreshold(ownerFile(home, "operator")) === value),
		capacity: (field, value) => {
			const key = (field.file_key as string).split(".")[1] as "five_hour";
			write(home, "capacity", { ...CAPACITY_MIN, quota: { [key]: value } });
			return accepts(() => loadCapacityConfig(home).quota[key], value);
		},
		update: (field, value) => {
			write(home, "update", { enabled: true, interval_min: 15, [field.file_key as string]: value });
			const config = readUpdateConfig(join(home, LAYOUT.data));
			return typeof config !== "string" && config[field.file_key as "enabled"] === value;
		},
		viewer: (field, value) => {
			const key = field.file_key as "strict_host" | "public_url" | "boards_public_url";
			write(home, "viewer", { [key]: value });
			return accepts(() => loadViewerConfig(ownerFile(home, "viewer"))[key], value);
		},
		// A null port or bind address is the key's absence, which is how Settings writes it.
		daemon: (field, value) => {
			const key = field.file_key as "boards_port" | "boards_host" | "boards_index";
			const absent = (field.type === "port" || field.type === "ip") && value === null;
			write(home, "daemon", { ...DAEMON_BASE, ...(absent ? {} : { [key]: value }) });
			return accepts(() => readDaemonConfig(ownerFile(home, "daemon"))?.[key] ?? null, value);
		},
		native: (field, value) => (write(home, "native", { [field.file_key as string]: value }), accepts(() => loadNativeConfig(ownerFile(home, "native"))[field.file_key as "claude_research"], value)),
	};
	let compared = 0;
	for (const field of SETTING_FIELDS) {
		if (field.owner === "env") continue;
		const owned = schemas[field.owner];
		const loader = loaders[field.owner];
		for (const value of probes(field)) {
			// workers.clis has no key of its own: it is the set of distinct worker CLIs the class switches derive.
			const expected = field.key === "workers.clis"
				? Array.isArray(value) && value.length > 0 && new Set(value).size === value.length && value.every((cli) => (ROUTING_DRIVERS as readonly unknown[]).includes(cli))
				: owned
				? validate(owned.schema, { ...owned.base, [field.file_key as string]: value }).ok
				: (loader as (field: SettingField, value: unknown) => boolean)(field, value);
			assert.equal(validateSettingValue(field.key, value).ok, expected, `${field.key} = ${JSON.stringify(value)}: catalog and owner disagree`);
			compared++;
		}
	}
	assert.ok(compared > 150, `only ${compared} probes ran`);
});

test("(i) readOwnerConsistently: one rewrite mid-load is retried to valid; a file that never settles is unstable", (t) => {
	const home = scratch(t);
	const file = join(home, "owner.json");
	writeFileSync(file, "a");
	let calls = 0;
	const once = readOwnerConsistently(file, () => {
		if (calls++ === 0) writeFileSync(file, "b");
		return readFileSync(file, "utf8");
	});
	assert.deepEqual({ state: once.state, sha256: once.sha256, result: once.result }, { state: "valid", sha256: sha("b"), result: "b" });
	let n = 0;
	const never = readOwnerConsistently(file, () => writeFileSync(file, String(n++)));
	assert.equal(never.state, "unstable");
	assert.match(never.error ?? "", /changed while it was read/);
});

function sourceFiles(dir: string): string[] {
	return readdirSync(join(REPO_ROOT, dir), { recursive: true, encoding: "utf8" })
		.filter((name) => name.endsWith(".ts") && !name.includes("node_modules"))
		.map((name) => join(REPO_ROOT, dir, name));
}

const specifiers = (text: string) => [...text.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map((match) => match[1] as string);

test("(l) import guard: only src/settings-control.ts and src/settings-write.ts import src/settings.ts; the contract imports only siblings", () => {
	const target = join(REPO_ROOT, "src/settings.ts");
	const allowlist: string[] = ["src/settings-control.ts", "src/settings-write.ts"];
	const importers = [...sourceFiles("src"), ...sourceFiles("extensions")].filter((file) =>
		specifiers(readFileSync(file, "utf8")).some((spec) => spec.startsWith(".") && resolve(dirname(file), spec) === target),
	);
	assert.deepEqual(importers.map((file) => relative(REPO_ROOT, file)).sort(), allowlist, "PR2's importers, named explicitly");
	const contract = specifiers(readFileSync(join(REPO_ROOT, "src/contracts/settings.ts"), "utf8"));
	assert.ok(contract.length > 0);
	for (const spec of contract) {
		assert.ok(spec === "typebox" || spec === "@earendil-works/pi-ai" || /^\.\/[\w-]+\.ts$/.test(spec), `src/contracts/settings.ts imports ${spec}`);
	}
});

test("(m) loadBudgetConfig keeps CommandPost.budgets()'s outcomes: default, ContractError, contract violation", (t) => {
	const home = scratch(t);
	assert.equal(loadBudgetConfig(home), DEFAULT_BUDGET_CONFIG);
	write(home, "budgets", "{nope");
	assert.throws(() => loadBudgetConfig(home), ContractError);
	write(home, "budgets", { ...DEFAULT_BUDGET_CONFIG, spawn_cap: 0 });
	assert.throws(() => loadBudgetConfig(home), (error: Error) => !(error instanceof ContractError) && error.message.includes("violates the budget contract"));
});

// cp-board-url-proxy: src/viewer/public-url.ts copies the contract's publicUrlError (the viewer boundary bars
// ../contracts.ts); both copies must return the same reason, or none, for every probe.
test("(n) publicUrlError parity: the viewer copy and the contract agree on every probe", () => {
	const probes: unknown[] = ["https://dash.example.test", "http://127.0.0.1:8766/", "https://dash.example.test/apps/cp/", "https://x.test:8443/p//",
		"", "   ", " https://x.test/", 5, null, true, `https://x.test/${"a".repeat(400)}`, "https://u:p@x.test/", "https://@x.test/",
		"https://x.test/?q=1", "https://x.test/#f", "https://x.test\\evil/", "https://x.test/a\\b", "ftp://x.test/", "/boards", "x.test"];
	for (const value of probes) assert.strictEqual(viewerPublicUrlError(value), publicUrlError(value), JSON.stringify(value));
});
