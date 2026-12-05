import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { gitEnv } from "./git-env.ts";
import { binding, verifyGeneration } from "./approved-inputs.ts";

function names(cwd: string, ...args: string[]): string[] {
	return execFileSync("git", ["-c", "core.fsmonitor=false", ...args], { cwd, env: gitEnv(process.env), encoding: "utf8", maxBuffer: 8 * 1024 * 1024 }).split("\0").filter(Boolean);
}

const staged = (cwd: string) => names(cwd, "diff", "--cached", "--no-renames", "--name-only", "-z");
const untracked = (cwd: string) => names(cwd, "ls-files", "--others", "--exclude-standard", "-z");
const file = (run: string) => join(run, "lease-baseline.json");

export function recordBaseline(cwd: string, run: string, clone: string, sources: string[]): void {
	mkdirSync(run, { recursive: true });
	const inputs = sources.map(source => {
		const path = relative(clone, resolve(clone, source));
		return path.startsWith("../") ? basename(source) : path;
	});
	writeFileSync(file(run), JSON.stringify([...names(cwd, "ls-files", "--others", "-z"), ...staged(cwd), ...inputs]), { mode: 0o600 });
}

const artifact = /(?:^|\/)\.cp-|\.(?:log|patch|diff|zip|tar|gz|tgz|bz2|tbz2?|xz|txz|zst|tzst|7z|rar|jar|war|lz4|lzma|cab|cpio|ar|deb|rpm|pax)$|(?:transcript|proof|evidence)/i;

export function leaseSelection(cwd: string, run: string, requested?: string[]) {
	const baseline: unknown = JSON.parse(readFileSync(file(run), "utf8"));
	if (!Array.isArray(baseline) || !baseline.every(p => typeof p === "string")) throw new Error("invalid lease baseline");
	const held = new Set(baseline), index = new Set(staged(cwd));
	const ref = binding(run);
	const logical = new Set(ref ? verifyGeneration(run, ref.digest).map(f => f.name) : []);
	const preserve = (p: string) => held.has(p) || logical.has(basename(p)) || artifact.test(p) || p.split("/").includes("approved-inputs");
	const explicit = new Set(requested);
	const unexpected = [...index].filter(p => !explicit.has(p) || preserve(p));
	if (unexpected.length) throw new Error(`unexpected staged paths preserved: ${JSON.stringify(unexpected)}`);
	const fresh = new Set(untracked(cwd));
	const changed = new Set([...names(cwd, "diff", "--no-renames", "--name-only", "-z"), ...fresh]);
	const preserved = [...changed].filter(preserve);
	if (!requested) preserved.push(...names(cwd, "ls-files", "--others", "--ignored", "--exclude-standard", "-z").filter(p => artifact.test(p) || logical.has(basename(p))));
	const paths = requested ?? [...changed].filter(p => !preserve(p));
	for (const p of paths) if (preserve(p) || (!changed.has(p) && !index.has(p))) throw new Error(`not a selectable changed path: ${JSON.stringify(p)}`);
	return { paths, preserved, fresh };
}
