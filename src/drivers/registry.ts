/** One spec per native driver (C1b): the route, the spawn guard, the respawn check and the stop wording read it. */
import { codexAvailability, type NativeAvailability, nativeAvailability } from "../native-availability.ts";
import type { WorkerSpawnOptions } from "../worker-process.ts";
import { NATIVE_DRIVERS, type NativeDriver } from "../worker-driver.ts";
import type { RoutingDriver, RoutingRule } from "../contracts.ts";
import type { WorkerManager } from "../worker-manager.ts";
import {
	assertNativeEffort, isNativeModel, nativeMaxConcurrent, nativeModelId, type NativeRefusal, type NativeSelection, nativeSelectionRefusal,
	nativeSlotRefusal, nativeSpawnOptions,
} from "./claude.ts";
import { assertCodexEffort, codexMaxConcurrent, codexModelId, codexSelectionRefusal, codexSpawnOptions, isCodexModel } from "./codex.ts";

type SpawnOptions = Pick<WorkerSpawnOptions, "piBin" | "argv" | "env" | "shutdownGraceMs">;

export interface NativeDriverSpec {
	label: string;
	/** The word a slot refusal leads with: "native concurrency is …" for Claude, "codex concurrency is …" for Codex. */
	noun: string;
	isModel(model: string): boolean;
	modelId(model: string): string;
	assertEffort(level: string | undefined): void;
	selectionRefusal(input: NativeSelection): Promise<{ category: NativeRefusal; why: string } | undefined>;
	maxConcurrent(home: string): number;
	/** The driver's subscription snapshot (S2 Claude, C3 Codex), read before a candidate is selected or resumed. */
	availability?: (home: string, model: string, options?: { now?: number; env?: NodeJS.ProcessEnv; windowsOnly?: boolean }) => Promise<NativeAvailability>;
	/** Whether a busy worker takes a mid-turn steer (Codex `turn/steer`, C2b; Claude live input, slice A). */
	steers: boolean;
	/** What the CLI resumes: a Claude "session", a Codex "thread". */
	session: string;
	/** `skills`: the per-job skill dirs (the Codex sandbox reads them; Claude's brief note and Read serve them). */
	spawnOptions(model: string, env: NodeJS.ProcessEnv, systemPrompt: string, options?: { web?: boolean; profile?: string; skills?: readonly string[] }): SpawnOptions;
}

// Arrow wrappers: the specs are read lazily, so an import cycle through doctor.ts never sees an uninitialised binding.
export const NATIVE_DRIVER_SPECS: Readonly<Record<NativeDriver, NativeDriverSpec>> = {
	claude: {
		label: "Claude CLI", noun: "native", steers: true, session: "session",
		availability: (home, model, options) => nativeAvailability(home, model, options),
		isModel: (model) => isNativeModel(model), modelId: (model) => nativeModelId(model), assertEffort: (level) => assertNativeEffort(level),
		selectionRefusal: (input) => nativeSelectionRefusal(input), maxConcurrent: (home) => nativeMaxConcurrent(home),
		spawnOptions: (model, env, systemPrompt, options) => nativeSpawnOptions(model, env, systemPrompt, options),
	},
	codex: {
		label: "Codex CLI", noun: "codex", steers: true, session: "thread",
		availability: (home, model, options) => codexAvailability(home, model, options),
		isModel: (model) => isCodexModel(model), modelId: (model) => codexModelId(model), assertEffort: (level) => assertCodexEffort(level),
		selectionRefusal: (input) => codexSelectionRefusal(input), maxConcurrent: (home) => codexMaxConcurrent(home),
		spawnOptions: (model, env, systemPrompt, options) => codexSpawnOptions(model, env, systemPrompt, { ...(options?.skills ? { skills: options.skills } : {}) }),
	},
};

export const nativeDriverSpec = (driver: NativeDriver): NativeDriverSpec => NATIVE_DRIVER_SPECS[driver];

/** cp-22tk: the worker CLI a model's provider binds it to (`openai/` the Codex CLI, `anthropic/` the Claude CLI). */
export const providerCli = (model: string): NativeDriver | undefined =>
	model.startsWith("openai/") ? "codex" : model.startsWith("anthropic/") ? "claude" : undefined;

/** Whether `cli` runs `model` at `thinking`: pi runs any ref; a native CLI needs its model rule and effort list. */
export function runs(cli: RoutingDriver, model: string, thinking?: string): boolean {
	if (cli === "pi") return true;
	const spec = nativeDriverSpec(cli);
	try {
		spec.assertEffort(thinking);
	} catch {
		return false;
	}
	return spec.isModel(model);
}

/** The enabled CLIs that run the pair: native ones in `NATIVE_DRIVERS` order first, then pi. */
export const clisFor = (model: string, thinking: string | undefined, enabled: readonly RoutingDriver[]): RoutingDriver[] =>
	[...NATIVE_DRIVERS, "pi" as const].filter((cli) => enabled.includes(cli) && runs(cli, model, thinking));

/** A row's CLI: its `driver` pin, else (Auto) the first enabled CLI that runs its model and effort, else none. */
export function rowCli(row: Pick<RoutingRule, "model" | "thinking" | "driver">, enabled: readonly RoutingDriver[]): { cli?: RoutingDriver; pinned: boolean } {
	if (row.driver !== undefined) return { cli: row.driver, pinned: true };
	const cli = clisFor(row.model, row.thinking, enabled)[0];
	return cli === undefined ? { pinned: false } : { cli, pinned: false };
}

const cliName = (cli: RoutingDriver): string => (cli === "pi" ? "pi" : nativeDriverSpec(cli).label);

/** One line per row `enabled` leaves with no CLI (a pin on an unchecked CLI, or an Auto row no checked CLI runs), and per
 * allowed model pinned to an unchecked CLI (cp-nxpu). */
export function strandedRows(rows: readonly (Pick<RoutingRule, "id" | "model" | "thinking" | "driver"> & Pick<Partial<RoutingRule>, "drivers">)[], enabled: readonly RoutingDriver[]): string[] {
	return rows.flatMap((row) => [...strandedRow(row, enabled), ...Object.entries(row.drivers ?? {}).filter(([, cli]) => !enabled.includes(cli))
		.map(([model, cli]) => `row ${row.id}: allowed model ${model} is pinned to ${cliName(cli)}; set its CLI to Auto or keep ${cliName(cli)} checked`)]);
}

function strandedRow(row: Pick<RoutingRule, "id" | "model" | "thinking" | "driver">, enabled: readonly RoutingDriver[]): string[] {
	const { cli, pinned } = rowCli(row, enabled);
	if (cli !== undefined && (!pinned || enabled.includes(cli))) return [];
	if (cli !== undefined) return [`row ${row.id} is pinned to ${cli === "pi" ? "pi" : `the ${cliName(cli)}`}; set it to Auto or keep ${cliName(cli)} checked`];
	const runners = clisFor(row.model, row.thinking, [...NATIVE_DRIVERS, "pi"]).map(cliName).join(" or ");
	return [`row ${row.id}: no checked worker CLI runs ${row.model}${row.thinking ? ` at thinking ${row.thinking}` : ""}; check ${runners} or pick another model`];
}

/** The spawn-time check: `holders` of `driver` other than `key` fill its own `max` slots. */
export function nativeWorkerSlotRefusal(home: string, driver: NativeDriver, holders: Iterable<string>, key: string): { category: NativeRefusal; why: string } | undefined {
	const spec = nativeDriverSpec(driver);
	return nativeSlotRefusal(holders, key, spec.maxConcurrent(home), "live", spec.noun);
}

type Lender = Pick<WorkerManager, "active" | "get" | "stopping">;

/** The live reviewer running in `key`'s native slot (cp-912x ruling), if any. */
export const borrowerOf = (manager: Pick<WorkerManager, "active">, key: string): string | undefined =>
	manager.active.find((managed) => managed.borrowsSlotOf === key)?.key;

/** Whether `key`'s slot may be lent: alive, idle, not stopping, and not already lent to another worker. */
export function lendable(manager: Lender, key: string): boolean {
	const managed = manager.get(key);
	return managed !== undefined && managed.worker.alive && !managed.worker.busy && !manager.stopping(key) && borrowerOf(manager, key) === undefined;
}

/** The author a spawn may borrow from, only while still lendable at the spawn itself. */
export const lentSlot = (manager: Lender, key: string | undefined): string | undefined => (key !== undefined && lendable(manager, key) ? key : undefined);
