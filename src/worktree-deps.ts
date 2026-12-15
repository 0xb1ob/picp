/**
 * A pooled worktree keeps its `node_modules` between jobs, so a dependency bump on main leaves the next
 * job's worker with stale packages. Dispatch calls this after the lease and before the worker starts:
 * `package-lock.json` vs npm's hidden `node_modules/.package-lock.json`, `npm ci` when they differ or
 * node_modules is missing, nothing at all for a project without a lockfile. It never throws: a failed
 * install is an outcome the caller records and tells the worker about.
 */
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";
import { actionsCheckIdentity } from "./actions-ci.ts";
import type { Project } from "./contracts.ts";

export interface DepsPorts {
	/** File text, or undefined when absent. */
	read(path: string): string | undefined;
	/** `npm ci` in `cwd`; `error` is the last line npm said. */
	npmCi(cwd: string): Promise<{ ok: boolean; error?: string }>;
}

export interface DepsOutcome {
	outcome: "installed" | "current" | "skipped" | "failed";
	detail: string;
	/** Present on a failed install: what the worker's brief must say. */
	note?: string;
	/** Set only when `npm ci` ran: why, and its own monotonic duration (nested in the caller's deps stage). */
	reason?: "missing" | "stale";
	install_ms?: number;
}

const run = promisify(execFile);

export const defaultDepsPorts: DepsPorts = {
	read: (path) => {
		try {
			return readFileSync(path, "utf8");
		} catch {
			return undefined;
		}
	},
	npmCi: async (cwd) => {
		try {
			await run("npm", ["ci"], { cwd, timeout: 10 * 60_000, maxBuffer: 16 * 1024 * 1024 });
			return { ok: true };
		} catch (error) {
			const failure = error as { stderr?: string; message?: string };
			return { ok: false, error: (failure.stderr || failure.message || "unknown error").trim().split("\n").at(-1)?.slice(0, 200) };
		}
	},
};

/** A ship job's C1 `required_commands` as dispatch freezes them (host registry only); null when the project names none. */
export type RequiredCommands = NonNullable<Project["required_commands"]> | null;

/** `pushes`: the job's delivery may push its branch (only `pr`), the one way a mapped CI check can run on its work. */
export async function prepareNodeDeps(worktree: string, ports: DepsPorts = defaultDepsPorts, commands: RequiredCommands = null, pushes = false,
	clock: () => number = () => performance.now()): Promise<DepsOutcome> {
	const lock = ports.read(join(worktree, "package-lock.json"));
	if (lock === undefined) return { outcome: "skipped", detail: "no package-lock.json" };
	const installed = ports.read(join(worktree, "node_modules/.package-lock.json"));
	const present = (key: string) => ports.read(join(worktree, key, "package.json")) !== undefined;
	const differs = lockDifference(lock, installed ?? "{}", present);
	if (installed !== undefined && differs === undefined) return { outcome: "current", detail: "node_modules matches package-lock.json" };
	const why = installed === undefined ? `node_modules missing${differs ? `: ${differs}` : ""}` : `node_modules differs from package-lock.json: ${differs}`;
	const reason = installed === undefined ? "missing" : "stale", at = clock();
	const result = await ports.npmCi(worktree);
	const install_ms = Math.max(0, Math.round(clock() - at));
	if (result.ok) return { outcome: "installed", detail: `npm ci (${why})`, reason, install_ms };
	const detail = `npm ci failed (${why}): ${result.error ?? "unknown error"}`;
	const blocked = `hand off at once, reporting status blocked with ${differs ?? "the package-lock.json install"} as the missing prerequisite.`;
	const mapped = (commands ?? []).map(({ argv, cwd, check }) => `${JSON.stringify(argv)} in ${cwd}: ` + (check
		? `CI check ${actionsCheckIdentity(check.workflow, check.job)} (app ${check.app_id}, workflow blob ${check.workflow_revision})`
		: "no approved CI stand-in"));
	// Only the operator's C1 mapping lets a CI check stand in; nothing at integration enforces it until C2 lands.
	const handoff = !commands?.length
		? `No approved command-to-check mapping exists for this project: ${blocked}`
		: `This project's required commands and their approved stand-ins: ${mapped.join("; ")}. ` + (commands.some((c) => !c.check)
			? `A command without a stand-in cannot be proven: ${blocked}`
			: pushes ? "Push and report without waiting on those checks." : `This delivery does not push, so no CI check can stand in: ${blocked}`);
	return {
		outcome: "failed",
		detail, reason, install_ms,
		note: `Dependencies in this worktree may be stale: ${detail}. ${NO_WORKER_INSTALL} ${handoff} ${MERGE_GATING}`,
	};
}

/** No pinned offline install exists (C1 provides none), so a failed host install is never retried by the worker. */
export const NO_WORKER_INSTALL = "The host install failed and no offline install is provided: do not run `npm ci`, `npm install` "
	+ "or any other network-capable install yourself; a local typecheck or test run proves nothing here.";

/** The real merge gate, stated so no brief implies integration enforces a command-to-check mapping. */
export const MERGE_GATING = "Until slice 1's C2 lands, merging is gated only by the default-branch required checks on the exact pushed head; "
	+ "integration does not enforce any command-to-check mapping.";

/**
 * The first pinned package node_modules does not satisfy (version, the lock's integrity digest or, given `present`,
 * its package directory), else undefined. Only an optional lock package may be absent from the hidden lockfile.
 */
export function lockDifference(lock: string, installed: string, present?: (key: string) => boolean): string | undefined {
	try {
		type Entry = { version?: string; integrity?: string; optional?: boolean; devOptional?: boolean };
		const packages = (text: string): Record<string, Entry> => {
			const all = { ...(JSON.parse(text) as { packages?: Record<string, Entry> }).packages };
			delete all[""];
			return all;
		};
		const want = packages(lock);
		const have = packages(installed);
		for (const [key, got] of Object.entries(have)) {
			const pin = want[key];
			if (!pin || pin.version !== got.version) return `${key} ${got.version ?? "?"} installed, lock pins ${pin?.version ?? "nothing"}`;
			if (pin.integrity && pin.integrity !== got.integrity) {
				return `${key} ${got.version} installed ${got.integrity ? "with an integrity digest the lock does not pin" : "without the integrity digest the lock pins"}`;
			}
			if (present && !present(key)) return `${key} ${got.version} recorded as installed but its package directory is missing`;
		}
		const missing = Object.entries(want).find(([key, entry]) => !(key in have) && entry.optional !== true && entry.devOptional !== true);
		return missing ? `${missing[0]}${missing[1].version ? ` ${missing[1].version}` : ""} pinned but not installed` : undefined;
	} catch {
		return "a lockfile is unreadable"; // unreadable either side: reinstall
	}
}

export function sameLock(lock: string, installed: string): boolean {
	return lockDifference(lock, installed) === undefined;
}
