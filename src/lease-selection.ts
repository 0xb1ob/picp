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

// Brotli is not listed: the retired-integration guard forbids its two-letter suffix.
const archiveSuffixes = new Set("tar cpio zip 7z rar gz tgz bz2 xz lz lzma lzo zst z tbz tbz2 txz tzst tlz jar war whl lz4 cab ar deb rpm pax".split(" "));
function artifact(path: string): boolean {
	return /(?:^|\/)\.cp-|\.(?:log|patch|diff)$|transcript|proof|evidence/i.test(path)
		|| basename(path).toLowerCase().split(".").slice(1).some(suffix => archiveSuffixes.has(suffix));
}

export async function leaseSelection(cwd: string, run: string, requested?: string[]) {
	const baseline: unknown = JSON.parse(readFileSync(file(run), "utf8"));
	if (!Array.isArray(baseline) || !baseline.every(p => typeof p === "string")) throw new Error("invalid lease baseline");
	const held = new Set(baseline), index = new Set(await staged(cwd));
	const ref = binding(run);
	const logical = new Set(ref ? verifyGeneration(run, ref.digest).map(f => f.name) : []);
	const preserve = (p: string) => held.has(p) || logical.has(basename(p)) || artifact(p) || p.split("/").includes("approved-inputs");
	const explicit = new Set(requested);
	const unexpected = [...index].filter(p => !explicit.has(p) || preserve(p));
	if (unexpected.length) throw new Error(`unexpected staged paths preserved: ${JSON.stringify(unexpected)}`);
	const fresh = new Set(await untracked(cwd));
	const changed = new Set([...(await names(cwd, "diff", "--no-renames", "--name-only", "-z")), ...fresh]);
	const preserved = [...changed].filter(preserve);
	if (!requested) for (const p of await names(cwd, "ls-files", "--others", "--ignored", "--exclude-standard", "-z")) {
		if (artifact(p) || logical.has(basename(p))) preserved.push(p);
	}
	const paths = requested ?? [...changed].filter(p => !preserve(p));
	for (const p of paths) if (preserve(p) || (!changed.has(p) && !index.has(p))) throw new Error(`not a selectable changed path: ${JSON.stringify(p)}`);
	return { paths, preserved, fresh };
}
