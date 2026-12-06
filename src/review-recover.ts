/**
 * The cp-verdict a decided attempt would have sent, rebuilt from its decision on disk for a parent that died between
 * the decision write and the delivery record (`ReviewRuns` `recover`). Same result shape `gateAndWait` rebuilds.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type DiffVerdict, DiffVerdictSchema, type PendingReview, paths } from "./contracts.ts";
import { diffReviewDirective } from "./diff-review.ts";
import { gateDirective, nextAction, readPriorAttempts, reviewCapExhausted } from "./gate.ts";
import type { ReviewWakeup } from "./review-runs.ts";

/** The caller's own directive died with it; the orphan sweep's directive stands in. */
const DIRECTIVE = "act on next";

/**
 * The attempt's decisions. A file that cannot be read throws (the sweep keeps its marker and retries); a readable one
 * that is not a valid decision never becomes one, so it yields none and nothing is recovered.
 */
function decisionsOf<T>(path: string, read: () => T[]): T[] {
	readFileSync(path);
	try {
		return read();
	} catch {
		return [];
	}
}

/** A gate or diff-review wake from the attempt's decision; the quality panel's report is re-read by its next advance. */
export function recoveredWakeup(home: string, pending: PendingReview): ReviewWakeup | undefined {
	const { job_id: jobId, attempt, model } = pending;
	if (pending.surface === "gate") {
		const path = join(home, paths.gateFile(jobId, attempt));
		const verdict = decisionsOf(path, () => readPriorAttempts(home, jobId).decisions)[attempt - 1];
		if (verdict?.attempt !== attempt) return undefined;
		const result = { verdict, next: nextAction(verdict), path, model };
		return { jobId, surface: "gate", attempt, content: gateDirective(result, DIRECTIVE), details: { ...result } };
	}
	if (pending.surface !== "review") return undefined;
	const path = join(home, paths.reviewFile(jobId, attempt));
	const verdict = decisionsOf(path, () => readPriorAttempts(home, jobId, paths.reviewFile, DiffVerdictSchema, { capExhausted: reviewCapExhausted }).decisions)[attempt - 1] as DiffVerdict | undefined;
	if (verdict?.attempt !== attempt) return undefined;
	const result = { verdict, next: nextAction(verdict), path, model };
	return { jobId, surface: "review", attempt, headSha: verdict.head_sha, content: diffReviewDirective(result, DIRECTIVE), details: { ...result } };
}
