import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { gitEnv } from "./git-env.ts";
import { binding, verifyGeneration } from "./approved-inputs.ts";

async function names(cwd: string, ...args: string[]): Promise<string[]> {
	const proc = spawn("git", ["-c", "core.fsmonitor=false", ...args], { cwd, env: gitEnv(process.env), stdio: ["ignore", "pipe", "pipe"] });
	const paths: string[] = [];
	let partial = "", error = "";
	proc.stderr.setEncoding("utf8").on("data", text => { error = (error + text).slice(-1024); });
	proc.stdout.setEncoding("utf8").on("data", text => {
		const parts = (partial + text).split("\0");
		partial = parts.pop()!;
		for (const path of parts) paths.push(path);
	});
	const [code] = await once(proc, "close");
	if (code !== 0 || partial) throw new Error(`incomplete git ${args[0]} listing: ${error || code}`);
	return paths;
}

const staged = (cwd: string) => names(cwd, "diff", "--cached", "--no-renames", "--name-only", "-z");
const untracked = (cwd: string) => names(cwd, "ls-files", "--others", "--exclude-standard", "-z");
const file = (run: string) => join(run, "lease-baseline.json");

export async function recordBaseline(cwd: string, run: string, clone: string, sources: string[]): Promise<void> {
	mkdirSync(run, { recursive: true });
	const inputs = sources.map(source => {
		const path = relative(clone, resolve(clone, source));
		return path.startsWith("../") ? basename(source) : path;
	});
	writeFileSync(file(run), JSON.stringify([...(await names(cwd, "ls-files", "--others", "-z")), ...(await staged(cwd)), ...inputs]), { mode: 0o600 });
}

const artifact = /(?:^|\/)\.cp-|\.tar\.|\.(?:log|patch|diff|zip|tar|gz|tgz|bz2|tbz2?|xz|txz|zst|tzst|tlz|7z|rar|jar|war|whl|lz4|lzma|cab|cpio|ar|deb|rpm|pax)$|(?:transcript|proof|evidence)/i;

export async function leaseSelection(cwd: string, run: string, requested?: string[]) {
	const baseline: unknown = JSON.parse(readFileSync(file(run), "utf8"));
	if (!Array.isArray(baseline) || !baseline.every(p => typeof p === "string")) throw new Error("invalid lease baseline");
	const held = new Set(baseline), index = new Set(await staged(cwd));
	const ref = binding(run);
	const logical = new Set(ref ? verifyGeneration(run, ref.digest).map(f => f.name) : []);
	const preserve = (p: string) => held.has(p) || logical.has(basename(p)) || artifact.test(p) || p.split("/").includes("approved-inputs");
	const explicit = new Set(requested);
	const unexpected = [...index].filter(p => !explicit.has(p) || preserve(p));
	if (unexpected.length) throw new Error(`unexpected staged paths preserved: ${JSON.stringify(unexpected)}`);
	const fresh = new Set(await untracked(cwd));
	const changed = new Set([...(await names(cwd, "diff", "--no-renames", "--name-only", "-z")), ...fresh]);
	const preserved = [...changed].filter(preserve);
	if (!requested) for (const p of await names(cwd, "ls-files", "--others", "--ignored", "--exclude-standard", "-z")) {
		if (artifact.test(p) || logical.has(basename(p))) preserved.push(p);
	}
	const paths = requested ?? [...changed].filter(p => !preserve(p));
	for (const p of paths) if (preserve(p) || (!changed.has(p) && !index.has(p))) throw new Error(`not a selectable changed path: ${JSON.stringify(p)}`);
	return { paths, preserved, fresh };
}
