/** Skip a repeat schema check of a state file whose text has not changed since it last passed (#561 event-loop lag). */
import { readFileSync, statSync } from "node:fs";
import { LEGACY_ROLE_ALIASES, normalizeLegacyRoles, type ValidationResult } from "./contracts.ts";

const passed = new Map<string, string>();
const ALIASES = Object.keys(LEGACY_ROLE_ALIASES).map((alias) => `"${alias}"`);

/** Count of real validations (cache misses); tests read it to prove an unchanged text is not re-checked. */
export const validationStats = { checks: 0 };

/**
 * `validate(parsed)` for `file`'s `text`, or the same answer without re-checking when this exact text passed before.
 * `validate` must be a pure function of the parsed text; a hit still applies the in-place role normalisation.
 */
export function validatedOnce<T>(file: string, text: string, parsed: unknown, validate: (value: unknown) => ValidationResult<T>): ValidationResult<T> {
	if (passed.get(file) === text) {
		return { ok: true, value: (ALIASES.some((alias) => text.includes(alias)) ? normalizeLegacyRoles(parsed) : parsed) as T };
	}
	validationStats.checks++;
	const result = validate(parsed);
	if (result.ok) passed.set(file, text);
	else passed.delete(file);
	return result;
}

/** Record that `text` was just validated and written to `file`, so the next read of it skips the check. */
export function markValidated(file: string, text: string): void {
	passed.set(file, text);
}

/** How long a file must have been unchanged before its identity alone is trusted (see `FileReadCache`). */
const SETTLED_MS = 2_000;

/**
 * Parsed-and-validated reads of state files, re-done only when the file changed. The ledger, the fleet and 1,500+
 * mandate files were each re-read and fully re-checked several times per job on every tick, which froze the parent.
 *
 * A hit is proved one of two ways. The file's identity (inode, size, mtime and ctime) is trusted only when the file was
 * already settled — last changed `SETTLED_MS` before it was cached — because kernel timestamps are coarse (a clock
 * tick, not a nanosecond) and inodes are reused, so two quick atomic rewrites can repeat an identity ("racy git").
 * Otherwise the text is read and compared, which still skips the parse and the schema check.
 */
export class FileReadCache<T> {
	readonly #entries = new Map<string, { key: string; text: string; value: T; settled: boolean }>();
	readonly #now: () => number;
	/** Text reads and parses (misses) so far; tests read them to prove what a hit skipped. */
	readonly stats = { textReads: 0, parses: 0 };

	constructor(options: { now?: () => number } = {}) {
		this.#now = options.now ?? Date.now;
	}

	/**
	 * `parse(text)` of `file`, or the cached value when the file is provably unchanged; undefined when it is missing.
	 * Read and parse errors propagate and are never cached. The value is shared: callers must not change it.
	 */
	read(file: string, parse: (text: string) => T): { value: T } | undefined {
		const stat = statSync(file, { bigint: true, throwIfNoEntry: false });
		if (!stat) {
			this.#entries.delete(file);
			return undefined;
		}
		const key = `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
		const changed = Number((stat.mtimeNs > stat.ctimeNs ? stat.mtimeNs : stat.ctimeNs) / 1_000_000n);
		const settled = this.#now() - changed > SETTLED_MS;
		const hit = this.#entries.get(file);
		if (hit?.key === key && hit.settled) return { value: hit.value };
		this.stats.textReads++;
		const text = readFileSync(file, "utf8");
		if (hit?.text === text) {
			this.#entries.set(file, { ...hit, key, settled });
			return { value: hit.value };
		}
		this.#entries.delete(file);
		this.stats.parses++;
		const value = parse(text);
		this.#entries.set(file, { key, text, value, settled });
		return { value };
	}
}

/** Freeze a value and everything under it, so a shared cached read cannot be changed by a caller. */
export function deepFreeze<T>(value: T): T {
	if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
		Object.freeze(value);
		for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
	}
	return value;
}
