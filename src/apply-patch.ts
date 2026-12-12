/**
 * The standard `*** Begin Patch` envelope (Add/Update/Delete File, `*** Move to:`, `@@` hunks), applied all-or-nothing.
 * Hunk lines match exactly, then ignoring trailing, then surrounding whitespace; matched context keeps the file's bytes.
 */
import {
	accessSync, closeSync, constants, existsSync, fchmodSync, fchownSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmdirSync, statSync,
	unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { type Role, terminatingToolForRole } from "./contracts.ts";

export const APPLY_PATCH_TOOL = "apply_patch";
export const WRITE_ARTIFACT_TOOL = "write_artifact";

/** The tools the worker-reporter extension registers for `role`. */
export function reporterTools(role: Role): string[] {
	const extra = role === "implementer" ? [APPLY_PATCH_TOOL] : role === "planner" ? [WRITE_ARTIFACT_TOOL] : [];
	return [terminatingToolForRole(role), ...extra];
}

/** `clean` is false only when a rollback could not restore every entry. */
export class PatchError extends Error {
	readonly clean: boolean;
	constructor(message: string, clean = true) {
		super(message);
		this.clean = clean;
	}
}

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

// ignoreBOM keeps a leading BOM in the text, so it is split off here and written back unchanged.
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const BOM = "\uFEFF";

/**
 * Applies `text` under `root`: `refuse` sees every named path before anything is written, and a failed write restores
 * every entry already replaced. Returns the per-file summary; throws a PatchError (`clean` when the tree is unchanged).
 */
export function applyPatch(text: string, root: string, refuse: (path: string) => string | undefined): string {
	const ops = parsePatch(text);
	const staged = new Map<string, string | undefined>();
	const movedFrom = new Map<string, string>();
	const exists = (abs: string, path: string): boolean => {
		if (staged.has(abs)) return staged.get(abs) !== undefined;
		if (!existsSync(abs)) return false;
		if (!statSync(abs).isFile()) throw new PatchError(`${path} is not a regular file`);
		return true;
	};
	const writable = (abs: string, path: string): void => {
		if (staged.has(abs)) return;
		try {
			accessSync(abs, constants.W_OK);
		} catch {
			throw new PatchError(`${path} is not writable; apply_patch never replaces or deletes a file you cannot write`);
		}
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
		writable(abs, op.path);
		if (op.kind === "delete") {
			staged.set(abs, undefined);
			summary.push(`D ${op.path}`);
			continue;
		}
		const before = textOf(abs, op.path);
		const bom = before.startsWith(BOM) ? BOM : "";
		const after = bom + applyHunks(before.slice(bom.length), op.hunks, op.path);
		const dest = op.moveTo === undefined ? abs : resolve(root, op.moveTo);
		if (dest !== abs) {
			if (exists(dest, op.moveTo as string)) throw new PatchError(`Move to: ${op.moveTo} already exists`);
			staged.set(abs, undefined);
			movedFrom.set(dest, movedFrom.get(abs) ?? abs);
		}
		staged.set(dest, after);
		summary.push(dest === abs ? `M ${op.path}` : `M ${op.path} -> ${op.moveTo}`);
	}
	const files = new Set([...staged].filter(([, content]) => content !== undefined).map(([abs]) => abs));
	for (const file of files) {
		for (let dir = dirname(file); dirname(dir) !== dir; dir = dirname(dir)) {
			if (files.has(dir)) throw new PatchError(`${relative(root, dir)} would be both a file and the directory of ${relative(root, file)}`);
		}
	}
	const leftovers = commit(staged, movedFrom, scratchNames(staged, refuse));
	return [`Success. Updated the following files:\n${summary.join("\n")}`, ...leftovers.map((file) => `(could not remove backup ${file})`)].join("\n");
}

interface Step {
	abs: string;
	temp?: string;
	backup?: string;
	/** The original entry no longer holds `abs`: replaced by the temp, or unlinked. */
	published?: boolean;
	placed?: boolean;
}

/** True when any entry, a dangling link included, holds `path`. */
function occupied(path: string): boolean {
	try {
		lstatSync(path);
		return true;
	} catch {
		return false;
	}
}

/**
 * Gives the staged copy `source`'s owner and group, then its mode (chown may clear setgid). A group it cannot take is
 * refused when the mode grants that group anything: the new file would change who may read or write it.
 */
function keepOwnership(fd: number, source: string): void {
	const original = statSync(source);
	try {
		fchownSync(fd, original.uid, original.gid);
	} catch (error) {
		if (original.mode & 0o070) {
			const mode = (original.mode & 0o7777).toString(8).padStart(4, "0");
			throw new PatchError(`${source} has group ${original.gid} with access (mode ${mode}), and its new copy cannot take that group ` +
				`(${(error as NodeJS.ErrnoException).code}); refused rather than change who can use it`);
		}
	}
	fchmodSync(fd, original.mode & 0o7777);
}

type Reserve =<T>(abs: string, role: string, create: (candidate: string) => T) => [string, T];

/**
 * Bounded `.apply_patch-<pid>-<role><n>` names beside a target, never a staged path or its directory, cleared by `refuse`
 * and owned once `create` (EEXIST on any existing entry, dangling links included) returned; suffixes go on per dir+role.
 */
function scratchNames(staged: ReadonlyMap<string, string | undefined>, refuse: (path: string) => string | undefined): Reserve {
	const taken = new Set<string>();
	for (const target of staged.keys()) {
		for (let path = target; !taken.has(path) && dirname(path) !== path; path = dirname(path)) taken.add(path);
	}
	const next = new Map<string, number>();
	return (abs, role, create) => {
		const key = `${dirname(abs)}\0${role}`;
		for (let n = next.get(key) ?? 0; ; n++) {
			const candidate = join(dirname(abs), `.apply_patch-${process.pid}-${role}${n}`);
			if (taken.has(candidate) || occupied(candidate)) continue;
			const why = refuse(candidate);
			if (why) throw new PatchError(`the scratch file ${candidate} beside ${abs} is refused: ${why}`);
			try {
				const made = create(candidate);
				next.set(key, n + 1);
				return [candidate, made];
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			}
		}
	};
}

/**
 * Writes every new body beside its target, then publishes: a hard-link backup keeps the original entry (inode, mode,
 * bytes) and a rename replaces only the named entry, so other links stay untouched. Returns unremoved backups.
 */
function commit(staged: ReadonlyMap<string, string | undefined>, movedFrom: ReadonlyMap<string, string>, reserve: Reserve): string[] {
	const created: string[] = [];
	const steps: Step[] = [];
	try {
		for (const [abs, content] of staged) {
			const step: Step = { abs };
			steps.push(step);
			if (content === undefined) continue;
			const missing: string[] = [];
			for (let dir = dirname(abs); !existsSync(dir); dir = dirname(dir)) missing.unshift(dir);
			for (const dir of missing) {
				mkdirSync(dir);
				created.push(dir);
			}
			// A moved body keeps its source's mode, even over a destination this patch deletes.
			const modeSource = movedFrom.get(abs) ?? (existsSync(abs) ? abs : undefined);
			// A body copied from an existing file is private (0600) until written; a new file starts at its final mode.
			const [temp, fd] = reserve(abs, "new", (candidate) => openSync(candidate, "wx", modeSource ? 0o600 : 0o666));
			step.temp = temp;
			try {
				writeFileSync(fd, content);
				if (modeSource) keepOwnership(fd, modeSource);
			} finally {
				closeSync(fd);
			}
		}
		for (const step of steps) {
			if (existsSync(step.abs)) [step.backup] = reserve(step.abs, "old", (candidate) => linkSync(step.abs, candidate));
			if (step.temp) {
				renameSync(step.temp, step.abs);
				step.placed = true;
				step.published = step.backup !== undefined;
			} else if (step.backup) {
				unlinkSync(step.abs);
				step.published = true;
			}
		}
	} catch (error) {
		const failed = rollback(steps, created);
		const why = (error as Error).message;
		if (failed.length === 0) throw new PatchError(`a write failed (${why}); every change was undone`);
		throw new PatchError(`a write failed (${why}) and undoing it failed for ${failed.join(", ")}: check those paths`, false);
	}
	const leftovers: string[] = [];
	for (const step of steps) {
		try {
			if (step.backup) unlinkSync(step.backup);
		} catch {
			leftovers.push(step.backup as string);
		}
	}
	return leftovers;
}

/** Undoes published steps newest first; removes only entries this patch made, and its directories only when empty. */
function rollback(steps: readonly Step[], created: readonly string[]): string[] {
	const failed: string[] = [];
	for (const step of [...steps].reverse()) {
		try {
			if (step.published) renameSync(step.backup as string, step.abs);
			else if (step.placed) unlinkSync(step.abs);
			else if (step.backup) unlinkSync(step.backup);
			if (step.temp && !step.placed) unlinkSync(step.temp);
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
