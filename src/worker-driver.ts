/**
 * The worker seam (N3b): what dispatch, intake, the observers and teardown read from a worker. pi's `WorkerProcess`
 * satisfies it; a native driver satisfies it too by running as a child that speaks the same RPC lines
 * (src/drivers/claude.ts). pi stays the default: a worker is native only when `cp_dispatch` names `driver`.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LAYOUT, type RoutingDriver } from "./contracts.ts";
import type { WorkerProcess } from "./worker-process.ts";

export type WorkerDriverHandle = Pick<WorkerProcess, "pid" | "closed" | "exit" | "alive" | "busy" | "settledCount" | "onEvent" | "send" | "getState" | "shutdown" | "kill" | "stderrTail">;

export const NATIVE_DRIVERS = ["claude", "codex"] as const;
export type NativeDriver = (typeof NATIVE_DRIVERS)[number];


export const nativeConfigFile = (home: string): string => join(home, LAYOUT.data, "native.json");

/** The per-class switches (N4f): research, ship implementers and reviewers; each defaults to off. */
export const NATIVE_CLASSES = ["claude_research", "claude_ship", "claude_review"] as const;
export type NativeClass = (typeof NATIVE_CLASSES)[number];
/** The Codex CLI's switches: `codex_research` (C1b), `codex_review` (C6) and `codex_ship` (C7b) each select a class. */
export const CODEX_CLASSES = ["codex_research", "codex_ship", "codex_review"] as const;
export type CodexClass = (typeof CODEX_CLASSES)[number];
/** `pi_workers`: false unchecks pi as a worker CLI; absent is on, so only `false` is ever stored. */
export type NativeConfig = Record<NativeClass | CodexClass | "pi_workers", boolean> & { max_concurrent: number; codex_max_concurrent: number; compact_at_tokens?: number };
const NATIVE_KEYS: readonly string[] = [...NATIVE_CLASSES, "max_concurrent", ...CODEX_CLASSES, "codex_max_concurrent", "pi_workers", "compact_at_tokens"];
/** Each claude process auto-compacts here (pi: reserveTokens 750000 on 1M) unless native.json or the env names another. */
export const NATIVE_COMPACT_AT_TOKENS = 250_000;
// claude 2.1.322 compacts 33000 under CLAUDE_CODE_AUTO_COMPACT_WINDOW (getContextUsage); its window range is 100K–1M.
export const NATIVE_COMPACT_BUFFER = 33_000;
export const nativeCompactAtValid = (value: unknown): value is number =>
	Number.isInteger(value) && (value as number) >= 100_000 - NATIVE_COMPACT_BUFFER && (value as number) <= 1_000_000 - NATIVE_COMPACT_BUFFER;
const MAX_CONCURRENT = 4;
const OFF: NativeConfig = {
	claude_research: false, claude_ship: false, claude_review: false, max_concurrent: 1,
	codex_research: false, codex_ship: false, codex_review: false, codex_max_concurrent: 1, pi_workers: true,
};

/** `data/native.json`: absent means every class off; an unknown key, a non-boolean switch or a bad count throws. */
export function loadNativeConfig(file: string): NativeConfig {
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(file, "utf8"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ...OFF };
		throw new Error(`${file} is unreadable: ${(error as Error).message}`);
	}
	return parseNativeConfig(raw, file);
}

/** `data/native.json`'s parsed value, checked as `loadNativeConfig` checks it; `file` names it in the errors. */
export function parseNativeConfig(raw: unknown, file: string): NativeConfig {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${file} is not a JSON object`);
	const extra = Object.keys(raw).filter((key) => !NATIVE_KEYS.includes(key));
	if (extra.length) throw new Error(`${file} has unknown key ${extra.join(", ")}; the keys are ${NATIVE_KEYS.join(", ")}`);
	const values = raw as Record<string, unknown>;
	for (const key of [...NATIVE_CLASSES, ...CODEX_CLASSES, "pi_workers"]) {
		if (values[key] !== undefined && typeof values[key] !== "boolean") throw new Error(`${file}: ${key} must be true or false`);
	}
	const counts = Object.fromEntries((["max_concurrent", "codex_max_concurrent"] as const).map((key) => {
		const count = values[key] === undefined ? 1 : values[key];
		if (!Number.isInteger(count) || (count as number) < 1 || (count as number) > MAX_CONCURRENT) throw new Error(`${file}: ${key} must be an integer from 1 to ${MAX_CONCURRENT}`);
		return [key, count as number];
	})) as Pick<NativeConfig, "max_concurrent" | "codex_max_concurrent">;
	const compactAt = values.compact_at_tokens;
	if (compactAt !== undefined && !nativeCompactAtValid(compactAt)) throw new Error(`${file}: compact_at_tokens must be an integer from 67000 to 967000`);
	const on = Object.fromEntries([...NATIVE_CLASSES, ...CODEX_CLASSES].map((key) => [key, values[key] === true])) as Record<NativeClass | CodexClass, boolean>;
	return { ...on, ...counts, pi_workers: values.pi_workers !== false, ...(compactAt !== undefined ? { compact_at_tokens: compactAt } : {}) };
}

/** The checked worker CLIs: pi unless `pi_workers` is false, a native CLI when any of its class switches is on. */
export function enabledClis(config: NativeConfig): RoutingDriver[] {
	return [
		...(config.pi_workers ? ["pi" as const] : []),
		...(NATIVE_CLASSES.some((key) => config[key]) ? ["claude" as const] : []),
		...(CODEX_CLASSES.some((key) => config[key]) ? ["codex" as const] : []),
	];
}
