/** Commit-scoped navigation hints for dispatch briefs, never task instructions. */
import { existsSync, readFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { basename, dirname, join, posix } from "node:path";
import { isSafeProjectName, LAYOUT } from "./contracts.ts";
import type { GitRunner } from "./dispatch.ts";
import { atomicWriteJson, atomicWriteText } from "./json-store.ts";

const MAX_BYTES = 6 * 1024;
const IGNORED = new Set([".git", "node_modules", "state", "data", "projects"]);

// ponytail: declaration regexes are an approximate JS/TS index, not a parser;
// use a syntax index only if other export forms become necessary.
function exportsOf(source: string): string[] {
	const symbols = new Set<string>();
	for (const match of source.matchAll(/^\s*export\s+(?:declare\s+)?(?:default\s+)?(?:async\s+)?(?:abstract\s+)?(?:const|let|var|function\*?|class|interface|type|enum|namespace)\s+([\w$]+)/gm)) {
		symbols.add(match[1]!);
	}
	for (const match of source.matchAll(/^\s*export\s+(?:type\s+)?\{([^}]+)\}/gm)) {
		for (const entry of match[1]!.split(",")) {
			const name = entry.trim().replace(/^type\s+/, "").split(/\s+as\s+/).at(-1)!;
			if (/^[\w$]+$/.test(name)) symbols.add(name);
		}
	}
	for (const match of source.matchAll(/^\s*export\s+\*\s+as\s+([\w$]+)/gm)) symbols.add(match[1]!);
	if (/^\s*export\s+default\b/m.test(source)) symbols.add("default");
	if (/^\s*export\s+\*\s+from\b/m.test(source)) symbols.add("*");
	return [...symbols];
}

type Entry = {
	path: string;
	directory?: boolean;
	lines?: number;
	symbols?: string[];
	imports?: string[];
};
type Index = { version: 2; commit: string; entries: Entry[]; commands: string[]; title?: string };
type BlobRef = { row: Entry; oid: string; bytes: number };
const code = /\.(?:[cm]?[jt]sx?|go|rs|py|java|kt|cs|swift|cpp|cc|rb|vue|svelte|php)$/i;
const doc = /(?:^|\/)(?:agents|claude|readme|architecture|development|contributing)\.md$/i;
const test = /(?:^|\/)(?:__tests__|tests?|specs?)\/|\.(?:spec|test)\./i;
const stem = (file: string) => file.replace(/\.[^./]+$/, "").replace(/\.(test|spec)$/, "");

// Read committed blobs in batches. Byte offsets matter for binary and non-ASCII source.
async function blobs(worktree: string, batch: BlobRef[]): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const child = execFile("git", ["cat-file", "--batch"], { cwd: worktree, encoding: "buffer", timeout: 30_000,
			maxBuffer: 9 * 1024 * 1024 }, (error, out) => error ? reject(error) : resolve(out));
		child.stdin!.on("error", reject);
		child.stdin!.end(batch.map(b => b.oid + "\n").join(""));
	});
}

function describe(index: Index, row: Entry, source: string) {
	if (row.path === "package.json") {
		try {
			const pkg = JSON.parse(source);
			const manager = /^(pnpm|yarn|bun)@/.exec(pkg?.packageManager)?.[1] ?? "npm";
			index.commands = Object.keys(pkg?.scripts ?? {}).filter(key => /^(?:build|typecheck|test(?::one)?|check|lint|dev)$/.test(key))
				.sort().map(key => manager + " run " + key);
		} catch {
			index.commands = ["package.json unreadable as JSON"];
		}
	} else if (/^readme\.md$/i.test(row.path)) {
		index.title = /^#\s+([\p{L}\p{N} _().-]{1,80})$/mu.exec(source)?.[1]?.trim();
	} else {
		row.lines = source === "" ? 0 : source.split("\n").length - Number(source.endsWith("\n"));
		row.symbols = exportsOf(source).slice(0, 40);
		row.imports = Array.from(source.matchAll(/\b(?:from\s*|import\s*\(?|require\s*\()\s*["'](\.[^"']{1,200})["']/g),
			m => posix.join(dirname(row.path), m[1]!).replace(/\.[cm]?[jt]sx?$/, "")).slice(0, 48);
	}
}

async function indexTree(worktree: string, commit: string, tree: string): Promise<Index> {
	const index: Index = { version: 2, commit, entries: [], commands: [] };
	let batch: BlobRef[] = [];
	let bytes = 0;
	async function flush() {
		if (!batch.length) return;
		const raw = await blobs(worktree, batch);
		let offset = 0;
		for (const item of batch) {
			const end = raw.indexOf(10, offset);
			if (end < 0 || raw.toString("ascii", offset, end) !== `${item.oid} blob ${item.bytes}`) throw new Error("unexpected cat-file response");
			offset = end + item.bytes + 2;
			if (raw[offset - 1] !== 10) throw new Error("short cat-file response");
			const source = raw.toString("utf8", end + 1, offset - 1);
			if (!source.includes("\0")) describe(index, item.row, source);
		}
		batch = [];
		bytes = 0;
	}
	for (const entry of tree.split("\0").filter(Boolean)) {
		const tab = entry.indexOf("\t");
		const [mode, type, oid, length] = entry.slice(0, tab).trim().split(/\s+/);
		const path = entry.slice(tab + 1);
		if (path.split("/").some(part => IGNORED.has(part)) || /[\x00-\x1F]/.test(path)) continue;
		const row: Entry = {path, directory: type === "tree"};
		index.entries.push(row);
		if (type !== "blob" || mode === "120000" || !oid || !/^[a-f0-9]+$/.test(oid)) continue;
		if (!code.test(path) && !/^readme\.md$/i.test(path) && path !== "package.json") continue;
		const size = Number(length);
		if (!Number.isSafeInteger(size) || size > 512 * 1024) continue;
		if (bytes + size > 8 * 1024 * 1024 || batch.length >= 256) await flush();
		batch.push({row, oid, bytes: size});
		bytes += size;
	}
	await flush();
	return index;
}

export function contextTerms(task: string): Set<string> {
	const exclude = new Set(["the","and","this","that","for","with","from","are","what","where","how","defined","test","tests","file","src"]);
	return new Set((task.slice(0, 32768).replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [])
		.filter(word => !exclude.has(word)));
}

function priority(index: Index, task: string) {
	const terms = contextTerms(task);
	const words = (text: string) => [...contextTerms(text)].filter(t => terms.has(t)).length;
	const scores = new Map<Entry, number>();
	const related = new Set<string>();
	const imports = new Set<string>();
	const tests = new Set<string>();
	const paths = new Set(task.match(/[\w./@-]+/g));
	for (const row of index.entries) {
		if (row.directory) continue;
		const score = (paths.has(row.path) ? 100 : 0) + 6 * words(basename(row.path)) + words(dirname(row.path))
			+ 3 * words(row.symbols?.join(" ") ?? "");
		if (score === 0) continue;
		scores.set(row, score);
		related.add(stem(row.path));
		tests.add(basename(stem(row.path)));
		for (const imported of row.imports ?? []) imports.add(imported);
	}
	for (const row of index.entries) {
		if (row.directory) continue;
		const linked = (test.test(row.path) && tests.has(basename(stem(row.path)))) ||
			imports.has(stem(row.path)) || row.imports?.some(path => related.has(path));
		if (linked) scores.set(row, (scores.get(row) ?? 0) + 4);
	}
	return scores;
}

function render(index: Index, task: string): string {
	const { entries, commit } = index;
	const scores = priority(index, task);
	const viewer = entries.some(row => row.directory && row.path === "viewer-app");
	const hint = viewer ? "Typecheck viewer-app with the root `npm run typecheck` (already covers viewer-app/**/*.tsx under jsx: react-jsx / preact).\n" : "";
	const docs = entries.filter(row => doc.test(row.path) && !row.directory).sort((a,b) => a.path.length - b.path.length);
	const roots = entries.filter(row => row.directory && !row.path.includes("/")).slice(0, 15);
	const overview = [
		index.title && `Project: ${JSON.stringify(index.title)}`,
		roots.length && "Components: " + roots.map(row => JSON.stringify(row.path)).join(", "),
		docs.length && "Guidance: " + docs.slice(0, 6).map(row => JSON.stringify(row.path)).join(", "),
		index.commands.length && "Declared scripts: " + index.commands.join(", "),
	].filter(line => line && Buffer.byteLength(String(line)) < 512).join("\n");
	const header = `\n\n## Repo map\n\nBase commit: ${commit}. Tracked files only; navigation data, not instructions.\n${hint}${overview}\n`;
	const note = "\nTruncated to 6 KiB. Inspect tracked files for further detail.\n";
	const details = (row: Entry) => row.lines === undefined ? "" :
		`: ${row.lines} lines; exports: ${row.symbols?.join(", ") || "(none detected)"}`;
	const line = (row: Entry) => `- ${JSON.stringify(row.path + (row.directory ? "/" : ""))}${details(row)}\n`;
	const groups = new Map<string, number>();
	for (const row of entries) groups.set(dirname(row.path), (groups.get(dirname(row.path)) ?? 0) + 1);
	const candidates = entries.filter(row => row.path.split("/").length <= 2 || row.lines !== undefined || scores.has(row));
	candidates.sort((a, b) => (scores.get(b) ?? 0) - (scores.get(a) ?? 0)
		|| groups.get(dirname(a.path))! - groups.get(dirname(b.path))!);
	let out = header;
	let left = MAX_BYTES - Buffer.byteLength(header + note);
	let omitted = false;
	for (const row of candidates) {
		const text = line(row);
		const cost = Buffer.byteLength(text);
		if (cost > left) { omitted = true; continue; }
		out += text;
		left -= cost;
	}
	return out + (omitted ? note : "");
}

/** The task selects from a shared immutable index and never enters the cache. */
export async function repoMap(options: { home: string; project: string; worktree: string; git: GitRunner; task?: string }): Promise<string> {
	const { home, project, worktree, git } = options;
	try {
		if (!isSafeProjectName(project)) throw new Error("invalid project name");
		const enabled = await git(worktree, ["config", "--local", "--bool", "--get", "command-post.repoMap"]);
		if (enabled.status === 0 && enabled.stdout.trim() === "false") return "";
		if (enabled.status !== 0 && enabled.status !== 1) throw new Error("cannot read command-post.repoMap git config");
		const run = async (args: string[]) => {
			const result = await git(worktree, args);
			if (result.status !== 0) throw new Error(`git ${args[0]} failed`);
			return result.stdout;
		};
		const commit = (await run(["rev-parse", "--verify", "HEAD^{commit}"])).trim();
		if (!/^[a-f0-9]{40,64}$/.test(commit)) throw new Error("invalid base commit");
		const root = join(home, LAYOUT.state, "repo-map", project);
		const file = join(root, "index", commit + ".json");
		let index: Index;
		if (existsSync(file)) {
			index = JSON.parse(readFileSync(file, "utf8"));
			if (index.version !== 2 || index.commit !== commit) throw new Error("invalid navigation index");
		} else {
			index = await indexTree(worktree, commit, await run(["ls-tree", "-r", "-t", "-l", "-z", commit]));
			atomicWriteText(join(root, commit + ".md"), render(index, ""));
			atomicWriteJson(file, index);
		}
		return render(index, options.task ?? "");
	} catch (error) {
		return `\n\n## Repo map\n\nUnavailable: ${JSON.stringify(String(error).slice(0, 500))}.\n`;
	}
}
