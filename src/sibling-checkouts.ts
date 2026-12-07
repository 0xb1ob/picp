/**
 * Read-only snapshots of the other projects a research job's grant names (docs/contracts.md, Sibling snapshots):
 * `origin/<base>` with no fetch, `.git`, symlinks or secret paths; one refresh per dispatch and revive.
 */
import { execFile } from "node:child_process";
import { appendFileSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { type JobKind, type Mandate, paths, SIBLINGS_DIR_ENV } from "./contracts.ts";
import { type GitRunner, resolveDefaultBase } from "./default-base.ts";
import { hitsNeedle } from "./mandate.ts";
import { projectDenial, SCAFFOLD_MANDATE_DEFAULTS } from "./mandate-defaults.ts";
import type { ProjectRegistry } from "./projects.ts";

const run = promisify(execFile);
const PROTECTED_REPOS: readonly string[] = ["0xb1ob/pi-command-post", "0xb1ob/pi-command-post-system"];
const TAR_TIMEOUT_MS = 120_000;
const GITHUB_REPO = /^(?:https?:\/\/(?:[^@/]+@)?github\.com\/|ssh:\/\/git@github\.com(?::\d+)?\/|git@github\.com:)([^/]+)\/([^/]+?)(?:\.git)?\/?$/i;

export class SiblingsError extends Error {}

type At = "dispatch" | "revive";
type Why = "unregistered" | "protected command-post repo" | "denied by deny_projects" | "archived" | "no canonical clone"
	| "default branch missing in the canonical clone" | "export failed";
export interface SiblingReady { project: string; path: string; ref: string; sha: string; scrubbed: number; links_dropped: number }
export interface SiblingsPrepared { root: string; ready: SiblingReady[]; skipped: Array<{ project: string; why: Why }>; refused?: "inside_git_work_tree"; note: string }
export interface SiblingsInput {
	home: string; jobId: string; kind: JobKind; project: string; grant: Mandate | undefined;
	registry?: Pick<ProjectRegistry, "get" | "pathOf" | "originUrl">; git: GitRunner; at: At;
	record: (kind: "siblings_prepared" | "siblings_removed", payload: Record<string, unknown>) => void;
	/** Writes straight to the run log: the failed-removal event must be on disk before the throw. */
	recordNow: (kind: "siblings_removed", payload: Record<string, unknown>) => void;
}

/** `owner/repo` of a GitHub https, scp-like or ssh remote, lowercased; undefined for anything else. */
export function githubRepoOf(url: string): string | undefined {
	const match = GITHUB_REPO.exec(url.trim());
	return match ? `${match[1]}/${match[2]}`.toLowerCase() : undefined;
}

const protectedRepo = (...urls: Array<string | undefined>): boolean =>
	urls.some((url) => url !== undefined && PROTECTED_REPOS.includes(githubRepoOf(url) ?? ""));

/** `lstat`, so a dangling symlink counts as present and is removed. */
const present = (path: string): boolean => {
	try {
		lstatSync(path);
		return true;
	} catch {
		return false;
	}
};

function logFailure(home: string, jobId: string, project: string, step: string, error: unknown): void {
	const log = join(home, paths.siblingsLog(jobId));
	mkdirSync(dirname(log), { recursive: true });
	appendFileSync(log, `${JSON.stringify({ at: new Date().toISOString(), project, step, error: String(error).slice(0, 2000) })}\n`);
}

/** Removes the snapshot root and any pending or claimed note; undefined when none exists. Never throws. */
export function removeSiblings(home: string, jobId: string): { path: string; removed: boolean; error?: string } | undefined {
	const dir = join(home, paths.siblingsDir(jobId));
	const note = join(home, paths.siblingsNoteFile(jobId));
	if (![dir, note, `${note}.claimed`].some(present)) return undefined;
	try {
		rmSync(dir, { recursive: true, force: true });
		rmSync(note, { force: true });
		rmSync(`${note}.claimed`, { force: true });
		return { path: dir, removed: true };
	} catch (error) {
		return { path: dir, removed: false, error: (error as Error).message };
	}
}

// ignoreBOM keeps a leading U+FEFF, so a BOM-prefixed name and its unprefixed twin stay two names.
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * Drops every symlink and every path a needle matches (a dir is also tested as `<rel>/`). Names are read as bytes and
 * a non-UTF-8 one throws: a lossy decode could alias two entries and leave one of them unexamined.
 */
function scrub(dir: string, rel: string, needles: readonly string[], counts: { scrubbed: number; links_dropped: number }): void {
	for (const raw of readdirSync(dir, { encoding: "buffer" })) {
		let name: string;
		try {
			name = UTF8.decode(raw);
		} catch {
			throw new Error(`file name is not valid UTF-8 under ${rel || "."}`);
		}
		const path = join(dir, name);
		const sub = rel ? `${rel}/${name}` : name;
		const stat = lstatSync(path);
		if (stat.isSymbolicLink()) {
			rmSync(path, { force: true });
			counts.links_dropped++;
		} else if (needles.some((needle) => hitsNeedle(sub, needle) || (stat.isDirectory() && hitsNeedle(`${sub}/`, needle)))) {
			rmSync(path, { recursive: true, force: true });
			counts.scrubbed++;
		} else if (stat.isDirectory()) {
			scrub(path, sub, needles, counts);
		}
	}
}

async function prepareSiblings(input: SiblingsInput): Promise<SiblingsPrepared | undefined> {
	const { home, jobId, grant, registry, git } = input;
	const names = (grant?.projects ?? []).filter((name) => name !== input.project);
	if (!grant || names.length === 0) return undefined;
	const root = join(home, paths.siblingsDir(jobId));
	const log = join(home, paths.siblingsLog(jobId));
	mkdirSync(root, { recursive: true });
	const enclosing = await git(root, ["rev-parse", "--git-dir"]);
	if (enclosing.status === 0) {
		try {
			rmSync(root, { recursive: true, force: true });
		} catch (error) {
			throw new SiblingsError(`${jobId}: could not remove the sibling snapshot root at ${root}: ${(error as Error).message}`);
		}
		logFailure(home, jobId, names.join(","), "refused", `inside a git work tree: ${enclosing.stdout.trim()}`);
		const note = `> **Sibling projects not provided.** Grant ${grant.id} names ${names.join(", ")}, but the snapshot directory is inside a git work tree, so no snapshots were made. Details: \`${log}\`.`;
		return { root, ready: [], skipped: [], refused: "inside_git_work_tree", note };
	}
	const needles = [...new Set([...SCAFFOLD_MANDATE_DEFAULTS.exclude_paths, ...(grant.exclusions?.paths ?? [])])];
	const ready: SiblingReady[] = [];
	const skipped: SiblingsPrepared["skipped"] = [];
	const skip = (project: string, why: Why) => {
		logFailure(home, jobId, project, "skip", why);
		skipped.push({ project, why });
	};
	for (const name of names) {
		const entry = registry?.get(name);
		if (!entry || !registry) { skip(name, "unregistered"); continue; }
		if (protectedRepo(entry.clone_url, registry.originUrl(name))) { skip(name, "protected command-post repo"); continue; }
		if (projectDenial(home, name)) { skip(name, "denied by deny_projects"); continue; }
		if (entry.archived) { skip(name, "archived"); continue; }
		const clone = registry.pathOf(name);
		if (!existsSync(clone)) { skip(name, "no canonical clone"); continue; }
		const base = entry.base_branch ?? await resolveDefaultBase(git, clone);
		const verified = await git(clone, ["rev-parse", "--verify", "--quiet", `origin/${base}^{commit}`]);
		const sha = verified.stdout.trim();
		if (verified.status !== 0 || !sha) { skip(name, "default branch missing in the canonical clone"); continue; }
		const tar = join(root, `.${name}.tar`);
		const dest = join(root, name);
		const counts = { scrubbed: 0, links_dropped: 0 };
		try {
			const archived = await git(clone, ["archive", "--format=tar", "-o", tar, sha]);
			if (archived.status !== 0) throw Object.assign(new Error("git archive failed"), { stderr: archived.stderr });
			mkdirSync(dest);
			await run("tar", ["-xf", tar, "-C", dest], { timeout: TAR_TIMEOUT_MS });
			scrub(dest, "", needles, counts);
		} catch (error) {
			// Removal before diagnostics: a failing log append must never leave a partial snapshot behind.
			try {
				rmSync(dest, { recursive: true, force: true });
			} catch (removal) {
				throw new SiblingsError(`${jobId}: could not remove the partial sibling snapshot at ${dest}: ${(removal as Error).message}`);
			}
			logFailure(home, jobId, name, "export", (error as { stderr?: string }).stderr || error);
			skipped.push({ project: name, why: "export failed" });
			continue;
		} finally {
			rmSync(tar, { force: true });
		}
		ready.push({ project: name, path: dest, ref: `origin/${base}`, sha, ...counts });
	}
	const lines = ready.length
		? [`> **Sibling projects (read-only snapshots).** Grant ${grant.id} also names these projects. Each is a copy of its default branch at the source sha below, with no .git and no symlinks; paths matching ${needles.join(", ")} were removed. Read with read, grep, find and ls. Edits here reach nothing; work only in your own worktree and artifact.`,
			...ready.map((each) => `> - \`${each.project}\`: \`${each.path}\` (${each.ref} @ ${each.sha})`)]
		: [];
	if (skipped.length) lines.push(`> Not provided: ${skipped.map((each) => `\`${each.project}\` (${each.why})`).join(", ")}. Details: \`${log}\`.`);
	return { root, ready, skipped, note: lines.join("\n") };
}

/** Stale removal, then (research only) fresh snapshots from the current grant; `env` is set only when one was made. */
export async function refreshSiblings(input: SiblingsInput): Promise<{ prepared?: SiblingsPrepared; note?: string; env: Record<string, string> }> {
	const { home, jobId, at } = input;
	const stale = removeSiblings(home, jobId);
	if (stale && !stale.removed) {
		input.recordNow("siblings_removed", { ...stale, at });
		throw new SiblingsError(`${jobId}: could not remove stale sibling snapshots at ${stale.path}: ${stale.error}`);
	}
	if (stale) input.record("siblings_removed", { ...stale, at });
	const prepared = input.kind === "research" ? await prepareSiblings(input) : undefined;
	if (prepared) {
		const { note: _note, ...payload } = prepared;
		input.record("siblings_prepared", { ...payload, at });
	}
	const removed = stale && at === "revive"
		? `> **Sibling snapshots removed.** The current grant names no other projects, so earlier snapshots under ${stale.path} were deleted.`
		: undefined;
	const note = prepared?.note || removed;
	return { ...(prepared ? { prepared } : {}), ...(note ? { note } : {}), env: prepared?.ready.length ? { [SIBLINGS_DIR_ENV]: prepared.root } : {} };
}

export function writeSiblingsNote(home: string, jobId: string, note: string): void {
	writeFileSync(join(home, paths.siblingsNoteFile(jobId)), note, { flag: "wx" }); // never through a planted link
}

const NOTE_MAX_BYTES = 64 * 1024;

/**
 * A singly linked regular file's text, read at most NOTE_MAX_BYTES; anything else (a link, FIFO, socket, oversized
 * file or any open error) is `why` it is unsupported. O_NONBLOCK keeps a writerless FIFO from stalling the parent.
 */
function readNote(file: string): { text: string } | { why: string } {
	let fd: number;
	try {
		fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	} catch (error) {
		return { why: `unsupported note: ${(error as NodeJS.ErrnoException).code ?? String(error)}` };
	}
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.nlink !== 1) return { why: "unsupported note: not a singly linked regular file" };
		const buffer = Buffer.alloc(NOTE_MAX_BYTES + 1);
		let length = 0;
		while (length < buffer.length) {
			const read = readSync(fd, buffer, length, buffer.length - length, null);
			if (read === 0) break;
			length += read;
		}
		if (length > NOTE_MAX_BYTES) return { why: `oversized note: more than ${NOTE_MAX_BYTES} bytes` };
		return { text: buffer.toString("utf8", 0, length) };
	} catch (error) {
		return { why: `unsupported note: ${(error as NodeJS.ErrnoException).code ?? String(error)}` };
	} finally {
		closeSync(fd);
	}
}

/**
 * Takes the pending pi revive note: an atomic rename, so concurrent sends never both carry it. `settle(true)` drops it
 * once delivered; `settle(false)` puts it back. An unsupported note is logged, released and dropped: the send goes on.
 */
export function claimSiblingsNote(home: string, jobId: string): { text: string; settle: (delivered: boolean) => void } | undefined {
	const file = join(home, paths.siblingsNoteFile(jobId));
	const claimed = `${file}.claimed`;
	try {
		renameSync(file, claimed);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	const note = readNote(claimed);
	if ("why" in note) {
		for (const step of [() => logFailure(home, jobId, "-", "note", note.why), () => rmSync(claimed, { recursive: true, force: true })]) {
			try {
				step();
			} catch {
				// Neither a failed log line nor a stuck entry may stop the send; the next refresh removes `.claimed`.
			}
		}
		return undefined;
	}
	const text = note.text;
	return { text, settle: (delivered) => (delivered ? rmSync(claimed, { force: true }) : renameSync(claimed, file)) };
}
