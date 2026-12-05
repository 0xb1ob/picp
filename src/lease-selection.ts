import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

function names(cwd: string, ...args: string[]): string[] {
	return execFileSync("git", ["-c", "core.fsmonitor=false", ...args], { cwd, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 }).split("\0").filter(Boolean);
}

const staged = (cwd: string) => names(cwd, "diff", "--cached", "--no-renames", "--name-only", "-z");
const untracked = (cwd: string) => names(cwd, "ls-files", "--others", "--exclude-standard", "-z");
const file = (run: string) => join(run, "lease-baseline.json");

export function recordBaseline(cwd: string, run: string): void {
	mkdirSync(run, { recursive: true });
	writeFileSync(file(run), JSON.stringify([...untracked(cwd), ...staged(cwd)]), { mode: 0o600 });
}

export function leaseSelection(cwd: string, run: string, requested?: string[]) {
	const baseline: unknown = JSON.parse(readFileSync(file(run), "utf8"));
	if (!Array.isArray(baseline) || !baseline.every(p => typeof p === "string")) throw new Error("invalid lease baseline");
	const changed = [...new Set([...names(cwd, "diff", "--no-renames", "--name-only", "-z"), ...untracked(cwd)])];
	const preserved = changed.filter(p => baseline.includes(p));
	const paths = requested ?? changed.filter(p => !baseline.includes(p));
	const index = staged(cwd);
	const unexpected = index.filter(p => !paths.includes(p) || baseline.includes(p));
	if (unexpected.length) throw new Error(`unexpected staged paths preserved: ${JSON.stringify(unexpected)}`);
	for (const p of paths) if (baseline.includes(p) || (!changed.includes(p) && !index.includes(p))) throw new Error(`not a selectable changed path: ${JSON.stringify(p)}`);
	return { paths, preserved };
}
