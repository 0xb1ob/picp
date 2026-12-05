/**
 * The standard `*** Begin Patch` envelope (Add/Update/Delete File, `*** Move to:`, `@@` hunks), applied all-or-nothing.
 * Hunk lines match exactly, then ignoring trailing, then surrounding whitespace; never fuzzier than that.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { type Role, terminatingToolForRole } from "./contracts.ts";

export const APPLY_PATCH_TOOL = "apply_patch";

/** The tools the worker-reporter extension registers for `role`. */
export function reporterTools(role: Role): string[] {
	return [terminatingToolForRole(role), ...(role === "implementer" ? [APPLY_PATCH_TOOL] : [])];
}

export class PatchError extends Error {}

interface Hunk {
	context?: string;
	old: string[];
	new: string[];
	eof: boolean;
}

type FileOp =
	| { kind: "add"; path: string; lines: string[] }
	| { kind: "delete"; path: string }
	| { kind: "update"; path: string; moveTo?: string; hunks: Hunk[] };

const HEADER = /^\*\*\* (Add|Delete|Update) File: (.+)$/;

/** Parses the envelope; a malformed one is a PatchError naming the patch line. */
export function parsePatch(text: string): FileOp[] {
	const lines = text.replace(/\r\n/g, "\n").split("\n");
	while (lines.length > 0 && lines[0]!.trim() === "") lines.shift();
	while (lines.length > 0 && lines.at(-1)!.trim() === "") lines.pop();
	if (lines[0]?.trim() !== "*** Begin Patch") throw new PatchError('the first line must be "*** Begin Patch"');
	if (lines.at(-1)!.trim() !== "*** End Patch") throw new PatchError('the last line must be "*** End Patch"');
	const end = lines.length - 1;
	const ops: FileOp[] = [];
	let i = 1;
	while (i < end) {
		const header = HEADER.exec(lines[i]!.trim());
		if (!header) throw new PatchError(`patch line ${i + 1}: expected "*** Add File:", "*** Delete File:" or "*** Update File:", got ${JSON.stringify(lines[i])}`);
		const path = header[2]!.trim();
		i++;
		if (header[1] === "Delete") {
			ops.push({ kind: "delete", path });
		} else if (header[1] === "Add") {
			const body: string[] = [];
			while (i < end && lines[i]!.startsWith("+")) body.push(lines[i++]!.slice(1));
			ops.push({ kind: "add", path, lines: body });
		} else {
			const op: FileOp & { kind: "update" } = { kind: "update", path, hunks: [] };
			const move = /^\*\*\* Move to: (.+)$/.exec(lines[i]?.trim() ?? "");
			if (move) {
				op.moveTo = move[1]!.trim();
				i++;
			}
			let hunk: Hunk | undefined;
			for (; i < end && !HEADER.test(lines[i]!.trim()); i++) {
				const line = lines[i]!;
				const at = `${op.path} hunk ${Math.max(op.hunks.length, 1)}, patch line ${i + 1}`;
				if (line.trim() === "*** End of File") {
					if (!hunk) throw new PatchError(`${at}: "*** End of File" before any hunk line`);
					hunk.eof = true;
					hunk = undefined;
				} else if (line.startsWith("@@")) {
					const context = line.slice(2).trim();
					hunk = { ...(context ? { context } : {}), old: [], new: [], eof: false };
					op.hunks.push(hunk);
				} else {
					if (!hunk && op.hunks.length > 0) throw new PatchError(`${at}: a hunk after "*** End of File" must start with "@@"`);
					if (!hunk) op.hunks.push((hunk = { old: [], new: [], eof: false }));
					const mark = line[0];
					if (line === "" || mark === " ") {
						hunk.old.push(line.slice(1));
						hunk.new.push(line.slice(1));
					} else if (mark === "-") hunk.old.push(line.slice(1));
					else if (mark === "+") hunk.new.push(line.slice(1));
					else throw new PatchError(`${at}: ${JSON.stringify(line)} does not start with " ", "-", "+" or "@@"`);
				}
			}
			if (op.hunks.length === 0) throw new PatchError(`Update File: ${op.path} has no hunk`);
			const empty = op.hunks.findIndex((each) => each.old.length + each.new.length === 0);
			if (empty >= 0) throw new PatchError(`${op.path} hunk ${empty + 1} has no " ", "-" or "+" line`);
			ops.push(op);
		}
	}
	if (ops.length === 0) throw new PatchError("the patch names no file");
	return ops;
}

const MATCHERS: Array<(line: string) => string> = [(line) => line, (line) => line.trimEnd(), (line) => line.trim()];

/** First index at or after `start` (at the end with `eof`) where `pattern` matches, else -1. */
function seek(lines: readonly string[], pattern: readonly string[], start: number, eof: boolean): number {
	const last = lines.length - pattern.length;
	const from = eof ? last : start;
	for (const norm of MATCHERS) {
		for (let i = Math.max(from, 0); i <= last; i++) {
			if (pattern.every((line, k) => norm(lines[i + k]!) === norm(line))) return i;
		}
	}
	return -1;
}

function applyHunks(content: string, hunks: readonly Hunk[], path: string): string {
	const lines = content.split("\n");
	if (lines.at(-1) === "") lines.pop();
	const edits: Array<[number, number, string[]]> = [];
	let at = 0;
	hunks.forEach((hunk, n) => {
		const label = `${path} hunk ${n + 1}${hunk.context ? ` (@@ ${hunk.context})` : ""}`;
		if (hunk.context !== undefined) {
			const found = seek(lines, [hunk.context], at, false);
			if (found < 0) throw new PatchError(`${label}: the @@ context line was not found after line ${at}: ${JSON.stringify(hunk.context)}`);
			at = found + 1;
		}
		if (hunk.old.length === 0) {
			edits.push([hunk.context !== undefined ? at : lines.length, 0, hunk.new]);
			return;
		}
		let [old, next] = [hunk.old, hunk.new];
		let found = seek(lines, old, at, hunk.eof);
		// A trailing blank context line is often the patch's own final newline.
		if (found < 0 && old.at(-1) === "") {
			[old, next] = [old.slice(0, -1), next.at(-1) === "" ? next.slice(0, -1) : next];
			found = old.length === 0 ? -1 : seek(lines, old, at, hunk.eof);
		}
		if (found < 0) {
			const where = hunk.eof ? "at the end of the file" : `at or after line ${at + 1}`;
			throw new PatchError(`${label}: these ${hunk.old.length} line(s) were not found ${where}:\n${hunk.old.map((line) => `|${line}`).join("\n")}`);
		}
		edits.push([found, old.length, next]);
		at = found + old.length;
	});
	for (const [start, count, add] of edits.sort((a, b) => b[0] - a[0])) lines.splice(start, count, ...add);
	return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}

/**
 * Applies `text` under `root`: `refuse` sees every named path before anything is written, and a failed write restores
 * every file already written. Returns the per-file summary; throws a PatchError with the tree unchanged.
 */
export function applyPatch(text: string, root: string, refuse: (path: string) => string | undefined): string {
	const ops = parsePatch(text);
	const original = new Map<string, string | undefined>();
	const staged = new Map<string, string | undefined>();
	const current = (abs: string, path: string): string | undefined => {
		if (staged.has(abs)) return staged.get(abs);
		const value = !existsSync(abs) ? undefined : statSync(abs).isFile() ? readFileSync(abs, "utf8") : null;
		if (value === null) throw new PatchError(`${path} is not a regular file`);
		original.set(abs, value);
		return value;
	};
	const summary: string[] = [];
	for (const op of ops) {
		for (const path of op.kind === "update" && op.moveTo ? [op.path, op.moveTo] : [op.path]) {
			const why = refuse(path);
			if (why) throw new PatchError(`${path}: ${why}`);
		}
		const abs = resolve(root, op.path);
		const before = current(abs, op.path);
		if (op.kind === "add") {
			if (before !== undefined) throw new PatchError(`Add File: ${op.path} already exists; change it with Update File`);
			staged.set(abs, op.lines.length === 0 ? "" : `${op.lines.join("\n")}\n`);
			summary.push(`A ${op.path}`);
			continue;
		}
		if (before === undefined) throw new PatchError(`${op.kind === "delete" ? "Delete" : "Update"} File: ${op.path} does not exist`);
		if (op.kind === "delete") {
			staged.set(abs, undefined);
			summary.push(`D ${op.path}`);
			continue;
		}
		const after = applyHunks(before, op.hunks, op.path);
		const dest = op.moveTo === undefined ? abs : resolve(root, op.moveTo);
		if (dest !== abs) {
			if (current(dest, op.moveTo as string) !== undefined) throw new PatchError(`Move to: ${op.moveTo} already exists`);
			staged.set(abs, undefined);
		}
		staged.set(dest, after);
		summary.push(dest === abs ? `M ${op.path}` : `M ${op.path} -> ${op.moveTo}`);
	}
	commit(staged, original);
	return `Success. Updated the following files:\n${summary.join("\n")}`;
}

function commit(staged: ReadonlyMap<string, string | undefined>, original: ReadonlyMap<string, string | undefined>): void {
	const done: Array<{ abs: string; dir?: string }> = [];
	try {
		for (const [abs, content] of staged) {
			if (content === undefined) {
				// Added and removed again within this patch: nothing on disk to unlink.
				if (original.get(abs) !== undefined) unlinkSync(abs);
				done.push({ abs });
				continue;
			}
			const dir = mkdirSync(dirname(abs), { recursive: true });
			done.push({ abs, ...(dir ? { dir } : {}) });
			writeFileSync(abs, content);
		}
	} catch (error) {
		for (const { abs, dir } of done.reverse()) {
			const before = original.get(abs);
			if (before === undefined) rmSync(dir ?? abs, { recursive: true, force: true });
			else writeFileSync(abs, before);
		}
		throw new PatchError(`a write failed (${(error as Error).message}); every file already written was restored`);
	}
}
