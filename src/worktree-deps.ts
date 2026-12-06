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
import { promisify } from "node:util";
import { actionsCheckIdentity } from "./actions-ci.ts";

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

/** The project's operator-registered `deps_check` (data/projects.json), never a worker-chosen check. */
export interface DepsCheck {
	workflow: string;
	job: string;
}

export async function prepareNodeDeps(worktree: string, ports: DepsPorts = defaultDepsPorts, check?: DepsCheck): Promise<DepsOutcome> {
	const lock = ports.read(join(worktree, "package-lock.json"));
	if (lock === undefined) return { outcome: "skipped", detail: "no package-lock.json" };
	const installed = ports.read(join(worktree, "node_modules/.package-lock.json"));
	const differs = lockDifference(lock, installed ?? "{}");
	if (installed !== undefined && differs === undefined) return { outcome: "current", detail: "node_modules matches package-lock.json" };
	const why = installed === undefined ? `node_modules missing${differs ? `: ${differs}` : ""}` : `node_modules differs from package-lock.json: ${differs}`;
	const result = await ports.npmCi(worktree);
	if (result.ok) return { outcome: "installed", detail: `npm ci (${why})` };
	const detail = `npm ci failed (${why}): ${result.error ?? "unknown error"}`;
	const pin = differs ?? "the package-lock.json install";
	const fallback = check
		? `This project's registered substitute is the Actions check ${actionsCheckIdentity(check.workflow, check.job)}: ` +
			`it must pass on your exact pushed head before you report done; if it does not, report blocked naming ${pin}.`
		: `No CI check is registered as its substitute: if \`npm ci\` still fails for you, report status blocked naming ${pin} as the missing prerequisite.`;
	return { outcome: "failed", detail, note: `Dependencies in this worktree may be stale: ${detail}. Run \`npm ci\` yourself before trusting typecheck or tests. ${fallback}` };
}

/**
 * The first pinned package node_modules does not satisfy (version, or the lock's integrity digest), else undefined.
 * npm's hidden lockfile drops the root and uninstalled packages, so only an optional lock package may be absent.
 */
export function lockDifference(lock: string, installed: string): string | undefined {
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
