/**
 * The standard `*** Begin Patch` envelope (Add/Update/Delete File, `*** Move to:`, `@@` hunks), applied all-or-nothing.
 * Hunk lines match exactly, then ignoring trailing, then surrounding whitespace; matched context keeps the file's bytes.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { type Role, terminatingToolForRole } from "./contracts.ts";

export const APPLY_PATCH_TOOL = "apply_patch";

/** The tools the worker-reporter extension registers for `role`. */
export function reporterTools(role: Role): string[] {
	return [terminatingToolForRole(role), ...(role === "implementer" ? [APPLY_PATCH_TOOL] : [])];
}

export class PatchError extends Error {}

interface Line {
	mark: " " | "-" | "+";
	text: string;
}

interface Hunk {
	context?: string;
	lines: Line[];
	eof: boolean;
}

type FileOp =
	| { kind: "add"; path: string; lines: string[] }
	| { kind: "delete"; path: string }
	| { kind: "update"; path: string; moveTo?: string; hunks: Hunk[] };

// Directives count only at column zero: a hunk line " *** Delete File: x" is context, never a header.
const HEADER = /^\*\*\* (Add|Delete|Update) File: (.+)$/;
const directive = (line: string): string => line.trimEnd();
const old = (lines: readonly Line[]): string[] => lines.filter((line) => line.mark !== "+").map((line) => line.text);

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
		const header = HEADER.exec(directive(lines[i]!));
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
			const move = /^\*\*\* Move to: (.+)$/.exec(directive(lines[i] ?? ""));
			if (move) {
				op.moveTo = move[1]!.trim();
				i++;
			}
			let hunk: Hunk | undefined;
			for (; i < end && !HEADER.test(directive(lines[i]!)); i++) {
				const line = lines[i]!;
				const at = `${op.path} hunk ${Math.max(op.hunks.length, 1)}, patch line ${i + 1}`;
				if (directive(line) === "*** End of File") {
					if (!hunk) throw new PatchError(`${at}: "*** End of File" before any hunk line`);
					hunk.eof = true;
					hunk = undefined;
				} else if (line.startsWith("@@")) {
					const context = line.slice(2).trim();
					hunk = { ...(context ? { context } : {}), lines: [], eof: false };
					op.hunks.push(hunk);
				} else {
					if (!hunk && op.hunks.length > 0) throw new PatchError(`${at}: a hunk after "*** End of File" must start with "@@"`);
					if (!hunk) op.hunks.push((hunk = { lines: [], eof: false }));
					const mark = line === "" ? " " : line[0];
					if (mark !== " " && mark !== "-" && mark !== "+") throw new PatchError(`${at}: ${JSON.stringify(line)} does not start with " ", "-", "+" or "@@"`);
					hunk.lines.push({ mark, text: line.slice(1) });
				}
			}
			if (op.hunks.length === 0) throw new PatchError(`Update File: ${op.path} has no hunk`);
			const empty = op.hunks.findIndex((each) => each.lines.length === 0);
			if (empty >= 0) throw new PatchError(`${op.path} hunk ${empty + 1} has no " ", "-" or "+" line`);
			ops.push(op);
		}
	}
	if (ops.length === 0) throw new PatchError("the patch names no file");
	return ops;
}

const MATCHERS: Array<(line: string) => string> = [(line) => line, (line) => line.trimEnd(), (line) => line.trim()];

/** First index at or after `start` (only the end with `eof`) where `pattern` matches, else -1. */
function seek(lines: readonly string[], pattern: readonly string[], start: number, eof: boolean): number {
	const last = lines.length - pattern.length;
	const from = eof ? last : start;
	if (from < start) return -1;
	for (const norm of MATCHERS) {
		for (let i = from; i <= last; i++) {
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
		let ops = hunk.lines;
		if (old(ops).length === 0) {
			edits.push([hunk.context !== undefined ? at : lines.length, 0, ops.map((line) => line.text)]);
			return;
		}
		let found = seek(lines, old(ops), at, hunk.eof);
		// A trailing blank context line is often the patch's own final newline.
		if (found < 0 && ops.at(-1)?.mark === " " && ops.at(-1)?.text === "") {
			ops = ops.slice(0, -1);
			found = old(ops).length === 0 ? -1 : seek(lines, old(ops), at, hunk.eof);
		}
		if (found < 0) {
			const where = hunk.eof ? "at the end of the file" : `at or after line ${at + 1}`;
			const missing = old(hunk.lines);
			throw new PatchError(`${label}: these ${missing.length} line(s) were not found ${where}:\n${missing.map((line) => `|${line}`).join("\n")}`);
		}
		const source = lines.slice(found, found + old(ops).length);
		let k = 0;
		const next: string[] = [];
		for (const line of ops) {
			if (line.mark === "+") next.push(line.text);
			else if (line.mark === " ") next.push(source[k++]!);
			else k++;
		}
		edits.push([found, source.length, next]);
		at = found + source.length;
	});
	for (const [start, count, add] of edits.sort((a, b) => b[0] - a[0])) lines.splice(start, count, ...add);
	return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}

const UTF8 = new TextDecoder("utf-8", { fatal: true });

/**
 * Applies `text` under `root`: `refuse` sees every named path before anything is written, and a failed write restores
 * every entry already replaced. Returns the per-file summary; throws a PatchError with the tree unchanged.
 */
export function applyPatch(text: string, root: string, refuse: (path: string) => string | undefined): string {
	const ops = parsePatch(text);
	const staged = new Map<string, string | undefined>();
	const movedFrom = new Map<string, string>();
	const exists =(abs: string, path: string): boolean => {
		if (staged.has(abs)) return staged.get(abs) !== undefined;
		if (!existsSync(abs)) return false;
		if (!statSync(abs).isFile()) throw new PatchError(`${path} is not a regular file`);
		return true;
	};
	const textOf = (abs: string, path: string): string => {
		const known = staged.get(abs);
		if (known !== undefined) return known;
		try {
			return UTF8.decode(readFileSync(abs));
		} catch {
			throw new PatchError(`${path} is not UTF-8 text; apply_patch edits text files only`);
		}
	};
	const summary: string[] = [];
	for (const op of ops) {
		for (const path of op.kind === "update" && op.moveTo ? [op.path, op.moveTo] : [op.path]) {
			const why = refuse(path);
			if (why) throw new PatchError(`${path}: ${why}`);
		}
		const abs = resolve(root, op.path);
		const present = exists(abs, op.path);
		if (op.kind === "add") {
			if (present) throw new PatchError(`Add File: ${op.path} already exists; change it with Update File`);
			staged.set(abs, op.lines.length === 0 ? "" : `${op.lines.join("\n")}\n`);
			summary.push(`A ${op.path}`);
			continue;
		}
		if (!present) throw new PatchError(`${op.kind === "delete" ? "Delete" : "Update"} File: ${op.path} does not exist`);
		if (op.kind === "delete") {
			staged.set(abs, undefined);
			summary.push(`D ${op.path}`);
			continue;
		}
		const after = applyHunks(textOf(abs, op.path), op.hunks, op.path);
		const dest = op.moveTo === undefined ? abs : resolve(root, op.moveTo);
		if (dest !== abs) {
			if (exists(dest, op.moveTo as string)) throw new PatchError(`Move to: ${op.moveTo} already exists`);
			staged.set(abs, undefined);
			movedFrom.set(dest, movedFrom.get(abs) ?? abs);
		}
		staged.set(dest, after);
		summary.push(dest === abs ? `M ${op.path}` : `M ${op.path} -> ${op.moveTo}`);
	}
	const leftovers = commit(staged, movedFrom);
	return [`Success. Updated the following files:\n${summary.join("\n")}`, ...leftovers.map((file) => `(could not remove backup ${file})`)].join("\n");
}

interface Step {
	abs: string;
	temp?: string;
	backup?: string;
	moved?: boolean;
	placed?: boolean;
}

/** A free name beside `abs`, so every rename stays within one directory and one filesystem. */
function sidecar(abs: string, role: string): string {
	for (let n = 0; ; n++) {
		const candidate = join(dirname(abs), `.${basename(abs)}.apply_patch-${process.pid}-${role}${n}`);
		if (!existsSync(candidate)) return candidate;
	}
}

/**
 * Writes every new body beside its target first, then publishes by rename only: an original moves aside (inode, mode
 * and bytes kept) and the new file takes its name, so a hard link elsewhere is untouched. Returns unremoved backups.
 */
function commit(staged: ReadonlyMap<string, string | undefined>, movedFrom: ReadonlyMap<string, string>): string[] {
	const created: string[] = [];
	const steps: Step[] = [];
	try {
		for (const [abs, content] of staged) {
			const step: Step = { abs };
			steps.push(step);
			const had = existsSync(abs);
			if (content !== undefined) {
				const missing: string[] = [];
				for (let dir = dirname(abs); !existsSync(dir); dir = dirname(dir)) missing.unshift(dir);
				for (const dir of missing) {
					mkdirSync(dir);
					created.push(dir);
				}
				step.temp = sidecar(abs, "new");
				writeFileSync(step.temp, content, { flag: "wx" });
				const modeSource = had ? abs : movedFrom.get(abs);
				if (modeSource) chmodSync(step.temp, statSync(modeSource).mode & 0o7777);
			}
			if (had) step.backup = sidecar(abs, "old");
		}
		for (const step of steps) {
			if (step.backup) {
				renameSync(step.abs, step.backup);
				step.moved = true;
			}
			if (step.temp) {
				renameSync(step.temp, step.abs);
				step.placed = true;
			}
		}
	} catch (error) {
		const failed = rollback(steps, created);
		const why = (error as Error).message;
		throw new PatchError(failed.length === 0
			? `a write failed (${why}); every change was undone`
			: `a write failed (${why}) and undoing it failed for ${failed.join(", ")}: those paths may be changed`);
	}
	const leftovers: string[] = [];
	for (const step of steps) {
		try {
			if (step.backup) rmSync(step.backup, { force: true });
		} catch {
			leftovers.push(step.backup as string);
		}
	}
	return leftovers;
}

/** Undoes published steps newest first and removes only the directories this patch made, and only when empty. */
function rollback(steps: readonly Step[], created: readonly string[]): string[] {
	const failed: string[] = [];
	for (const step of [...steps].reverse()) {
		try {
			if (step.placed) unlinkSync(step.abs);
			if (step.moved) renameSync(step.backup as string, step.abs);
			if (step.temp && !step.placed) rmSync(step.temp, { force: true });
		} catch {
			failed.push(step.abs);
		}
	}
	for (const dir of [...created].reverse()) {
		try {
			rmdirSync(dir);
		} catch {
			// Not empty: another process put a file there, and that file is not this patch's to remove.
		}
	}
	return failed;
}
