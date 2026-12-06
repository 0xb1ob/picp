/**
 * The durable record of a decided cp-verdict whose arrival nobody has observed (`verdict-unacked.json` in its attempt
 * directory): written by `ReviewRuns`, deleted on arrival, replayed by the next parent's startup sweep.
 */
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { isSafeJobId, paths, REVIEW_SURFACES, type ReviewSurface } from "./contracts.ts";
import { atomicWriteJson } from "./json-store.ts";
import type { ReviewWakeup } from "./review-runs.ts";

const UNACKED_VERDICT_FILE = "verdict-unacked.json";
export type AttemptRef = Pick<ReviewWakeup, "jobId" | "surface" | "attempt">;
/**
 * `first_sent_at` starts the suppression lifetime across restarts; `sent`: a transport took it; `attempting`: a send
 * was under way and its outcome never recorded (a crash mid-send), so it may have been taken too.
 */
export type UnackedVerdict = ReviewWakeup & { first_sent_at?: string; sent?: boolean; attempting?: true };
export type UnackedMeta = Pick<UnackedVerdict, "first_sent_at" | "sent" | "attempting">;

/** `gate-2` → gate/2, `review-3` → review/3, `quality-panel` → quality/1; anything else is not an attempt dir. */
export function attemptOfDirName(name: string): { surface: ReviewSurface; attempt: number } | undefined {
	const gate = /^gate-(\d+)$/.exec(name);
	if (gate) return { surface: "gate", attempt: Number(gate[1]) };
	const review = /^review-(\d+)$/.exec(name);
	if (review) return { surface: "review", attempt: Number(review[1]) };
	if (name === paths.reviewAttemptDir("x", "quality", 1).split("/").at(-1)) return { surface: "quality", attempt: 1 };
	return undefined;
}

/** The attempt a delivery key (`job|surface|attempt[|head]`) names, when it is a well-formed one. */
export function attemptOfKey(key: string): AttemptRef | undefined {
	const [jobId = "", surface = "", attempt] = key.split("|");
	const at = { jobId, surface: surface as ReviewSurface, attempt: Number(attempt) };
	return isSafeJobId(jobId) && (REVIEW_SURFACES as readonly string[]).includes(surface) && Number.isInteger(at.attempt) ? at : undefined;
}

function unackedFile(home: string, at: AttemptRef): string {
	return join(home, paths.reviewAttemptDir(at.jobId, at.surface, at.attempt), UNACKED_VERDICT_FILE);
}

/** A transport took it, or may have: never expired as withheld, only ended by its arrival. */
export function mayBeAccepted(stored: UnackedVerdict | undefined): boolean {
	return stored?.sent === true || stored?.attempting === true;
}

/** The record stored for this attempt, when one is readable and names it. */
export function readUnacked(home: string, at: AttemptRef): UnackedVerdict | undefined {
	try {
		const stored = JSON.parse(readFileSync(unackedFile(home, at), "utf8")) as UnackedVerdict;
		const same = stored.jobId === at.jobId && stored.surface === at.surface && stored.attempt === at.attempt;
		return same && typeof stored.content === "string" ? stored : undefined;
	} catch {
		return undefined;
	}
}

/** Write the record with exactly `meta`; false when the write failed (a full disk, an obstructed path). */
export function writeUnacked(home: string, wakeup: ReviewWakeup, meta: UnackedMeta): boolean {
	try {
		const { first_sent_at: _first, sent: _sent, attempting: _attempting, ...plain } = wakeup as UnackedVerdict;
		atomicWriteJson(unackedFile(home, wakeup), { ...plain, ...meta });
		return true;
	} catch {
		return false;
	}
}

/** Remove the record; a path that cannot be removed (never a written record) is left as it is, never thrown. */
export function dropUnacked(home: string, at: AttemptRef): void {
	try {
		rmSync(unackedFile(home, at), { force: true });
	} catch {
		// Only an obstruction the record could never have been written to fails here; nothing is owed through it.
	}
}

/** Every record a job's attempt directories hold, files only. */
export function listUnacked(home: string, jobId: string): UnackedVerdict[] {
	const runDir = join(home, paths.runDir(jobId));
	if (!existsSync(runDir)) return [];
	return readdirSync(runDir, { withFileTypes: true }).flatMap((entry) => {
		const located = entry.isDirectory() ? attemptOfDirName(entry.name) : undefined;
		const stored = located && readUnacked(home, { jobId, ...located });
		return stored ? [stored] : [];
	});
}
