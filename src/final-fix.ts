/**
 * One operator-approved final fix at the review cap (pi-command-post-epic-pr-a-jje.3).
 *
 * `REVIEW_MAX_ATTEMPTS` stays five. When the fifth review read the whole subject
 * (a reviewer ran, nothing was truncated) and still asked for revisions, the
 * cap turns it into escalate/policy and no sixth review ever runs. Before this,
 * the only exit from that state was a hand merge.
 *
 * The exit is one scoped human decision, `final_fix`, bound to the job, its PR
 * and the capped head (`state/checkpoints/<id>.final-fix-<head12>.json`):
 *
 *  1. `DiffReview` declares it `pending` with the exact findings as evidence.
 *  2. Only an operator quote approves it (`cp_decide`; `CheckpointStore.decide`
 *     refuses a final-fix approval without one on every surface). A mandate
 *     never can (`evaluateAuthority` refuses the kind, and an answer without a
 *     quote is ignored here). It is bound to the PR it names, and it is only
 *     promoted while the live head is still the capped head.
 *  3. Approved, `cp_integrate` promotes the original implementer **once** with
 *     those findings and records the envelope generation the fix must report
 *     in (`state/runs/<id>/final-fix.json`).
 *  4. That generation's report binds its pushed head. Only that exact head, in
 *     that generation, stands in for a passing review — in `cp_integrate`, in the
 *     pipeline's opt-in review hold and in the deferred merge-ask gate.
 *  5. A later report, a report that did not move the head, or a push after the
 *     report voids it for good.
 *
 * It is operator risk acceptance, not a reviewer pass: red CI, GitHub's own
 * refusal and `--match-head-commit` still decide the merge, and the flagged
 * `diff` authorization keeps its own file and meaning.
 */

import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type Static, Type } from "typebox";
import { bindingFile } from "./approved-inputs.ts";
import { CheckpointStore } from "./checkpoint.ts";
import {
	type Checkpoint,
	checkpointAwaitingId,
	DecisionBasisSchema,
	type DiffVerdict,
	DiffVerdictSchema,
	type FleetRecord,
	type GateReview,
	IsoTimestampSchema,
	isoTimestamp,
	paths,
	REVIEW_MAX_ATTEMPTS,
	SCHEMA_VERSION,
	validate,
} from "./contracts.ts";
import { FleetStore } from "./fleet.ts";
import { atomicWriteJson } from "./json-store.ts";
import { readFiledEnvelope } from "./teardown-head.ts";

const FinalFixRecordSchema = Type.Object(
	{
		schema_version: Type.Integer({ minimum: 1 }),
		job_id: Type.String({ minLength: 1 }),
		capped_head: Type.String({ minLength: 7 }),
		/** The PR the human approved the fix for; a different PR never inherits it. */
		pr_url: Type.String({ minLength: 1 }),
		/** The Awaiting-you id of the answered checkpoint. */
		checkpoint: Type.String({ minLength: 1 }),
		decided_by: Type.String({ minLength: 1 }),
		basis: Type.Optional(DecisionBasisSchema),
		/** The acceptance consumed: a checkpoint answered differently later never inherits this promotion. */
		decided_at: Type.Optional(IsoTimestampSchema),
		/** Set on the pre-delivery claim, cleared once the promote's delivery is confirmed. */
		unconfirmed: Type.Optional(Type.Literal(true)),
		promoted_at: IsoTimestampSchema,
		/** The envelope generation whose report is the fix. */
		fix_generation: Type.Integer({ minimum: 1 }),
		fix_head: Type.Optional(Type.String({ minLength: 7 })),
		bound_at: Type.Optional(IsoTimestampSchema),
		invalidated: Type.Optional(
			Type.Object({ at: IsoTimestampSchema, reason: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
		),
	},
	{ additionalProperties: false },
);
export type FinalFixRecord = Static<typeof FinalFixRecordSchema>;

export type FinalFix =
	| { state: "none" }
	| {
			/** pending/declined/invalid: blocked on a human; promoted: waiting for the fix report; approved: promote due. */
			state: "pending" | "declined" | "approved" | "promoted" | "invalid" | "accepted";
			reason: string;
			capped: DiffVerdict;
			checkpoint: Checkpoint;
			record?: FinalFixRecord;
	  };

/** A final-fix checkpoint is scoped like a merge one: the first 12 hex of the head. */
export function finalFixScope(head: string): string {
	return head.trim().toLowerCase().slice(0, 12);
}

export function finalFixFile(jobId: string): string {
	return `${paths.runDir(jobId)}/final-fix.json`;
}

function prUrlOf(job: FleetRecord): string | undefined {
	return job.receipts?.find((receipt) => receipt.kind === "pr")?.url;
}

function samePr(a: string | undefined, b: string | undefined): boolean {
	const norm = (url: string | undefined) => (url ?? "").trim().toLowerCase().replace(/\/+$/, "");
	return norm(a).length > 0 && norm(a) === norm(b);
}

function same(a: string | undefined, b: string | undefined): boolean {
	const left = (a ?? "").trim().toLowerCase();
	const right = (b ?? "").trim().toLowerCase();
	return left.length >= 7 && right.length >= 7 && (left.startsWith(right) || right.startsWith(left));
}

/**
 * DiffReview, right after persisting a verdict: a fifth, complete review whose
 * reviewer still asked for revisions declares the question. Anything else —
 * a pass, a reviewer's own escalate, a truncated subject, an earlier attempt —
 * declares nothing. Idempotent (`CheckpointStore.request`).
 */
export function requestFinalFix(
	home: string,
	input: { verdict: DiffVerdict; review?: GateReview; prUrl?: string; taskDigest: string; reportGeneration: number },
): Checkpoint | undefined {
	const { verdict, review, prUrl } = input;
	if (
		!prUrl ||
		verdict.attempt !== REVIEW_MAX_ATTEMPTS ||
		review?.verdict !== "revise" ||
		verdict.verdict !== "escalate" ||
		verdict.cause !== "policy" ||
		!verdict.model ||
		verdict.diff_stat.truncated
	) {
		return undefined;
	}
	// The reviewer's own findings, verbatim: at most 10 revisions + 10 reasons (GateReviewSchema),
	// each at most 400 chars: exactly the checkpoint's 20-item evidence bound, so none is ever dropped. The
	// parent's cap/flag notes are not findings and stay on the verdict.
	const findings = [...(review.revisions ?? []), ...review.reasons];
	const head = verdict.head_sha;
	return new CheckpointStore(home, { kind: "final_fix" }).request({
		jobId: verdict.job_id,
		scope: finalFixScope(head),
		prUrl,
		question:
			`One final fix for ${verdict.job_id} (${prUrl}) at capped head ${head.slice(0, 12)}? ` +
			`Review ${verdict.attempt} of ${REVIEW_MAX_ATTEMPTS} still names ${findings.length} finding(s) and no sixth review runs. ` +
			"Approving promotes the original implementer once with exactly these findings; only the head its next report " +
			"names may merge, and only on green CI and GitHub's own permission. A later push or report voids it. " +
			`Operator text only — a mandate cannot grant this. Capped review: ${paths.reviewFile(verdict.job_id, verdict.attempt)} ` +
			`(${verdict.model}); the evidence is every finding, verbatim.`,
		evidence: findings,
		// The packet the capped reviewer read, never the live files at filing time.
		taskDigest: input.taskDigest,
		reportGeneration: input.reportGeneration,
	});
}

/** The report generation the capped review scored; a pre-pinning checkpoint can only vouch for a never-reopened job. */
function reviewedGeneration(checkpoint: Checkpoint): number {
	return checkpoint.report_generation ?? 1;
}

/** The acceptance a review scores: frozen task, authorized addenda and approved-input binding, hashed as bytes. */
export function acceptanceDigest(home: string, jobId: string): string {
	const read = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "");
	const parts = [paths.originalTaskFile(jobId), paths.taskAddendaFile(jobId)].map((file) => read(join(home, file)));
	parts.push(read(bindingFile(join(home, paths.runDir(jobId)))));
	return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

/** Why the checkpoint's acceptance no longer governs this job, if it does not; a legacy one fails closed once amended. */
function acceptanceDrift(home: string, job: FleetRecord, checkpoint: Checkpoint): string | undefined {
	if (checkpoint.task_digest) {
		return checkpoint.task_digest === acceptanceDigest(home, job.job_id) ? undefined : "conflicting acceptance: the task, its addenda or its approved inputs changed after the capped review";
	}
	const amended = (job.task_generations ?? 0) > 0 || existsSync(join(home, paths.taskAddendaFile(job.job_id)));
	return amended ? "the original acceptance cannot be verified: the checkpoint predates task binding and the task was replaced or amended" : undefined;
}

/** The fifth review, when it is a complete, reviewer-decided escalate — the only subject this exception has. */
export function cappedVerdict(home: string, jobId: string): DiffVerdict | undefined {
	const file = join(home, paths.reviewFile(jobId, REVIEW_MAX_ATTEMPTS));
	if (!existsSync(file)) return undefined;
	try {
		const parsed = validate<DiffVerdict>(DiffVerdictSchema, JSON.parse(readFileSync(file, "utf8")));
		if (!parsed.ok) return undefined;
		const verdict = parsed.value;
		return verdict.verdict === "escalate" && verdict.cause === "policy" && verdict.model && !verdict.diff_stat.truncated
			? verdict
			: undefined;
	} catch {
		return undefined;
	}
}

export function readFinalFixRecord(home: string, jobId: string): FinalFixRecord | undefined {
	try {
		const parsed = validate<FinalFixRecord>(FinalFixRecordSchema, JSON.parse(readFileSync(join(home, finalFixFile(jobId)), "utf8")));
		return parsed.ok ? parsed.value : undefined;
	} catch {
		return undefined;
	}
}

function writeRecord(home: string, record: FinalFixRecord): FinalFixRecord {
	const parsed = validate<FinalFixRecord>(FinalFixRecordSchema, record);
	if (!parsed.ok) throw new Error(`refusing to write an invalid final-fix record: ${parsed.errors.join("; ")}`);
	atomicWriteJson(join(home, finalFixFile(record.job_id)), record);
	return record;
}

/**
 * Where this job stands on its one final fix, for the head that would merge.
 * Writes only to bind the fix report's head or to record that it was voided,
 * both once; every other answer is read from the checkpoint, the record, the
 * fleet generation and the filed envelope.
 */
export function resolveFinalFix(
	home: string,
	job: FleetRecord,
	head: string,
	options: { now?: Date; prUrl?: string } = {},
): FinalFix {
	const jobId = job.job_id;
	const now = options.now ?? new Date();
	const pr = options.prUrl ?? prUrlOf(job);
	const capped = cappedVerdict(home, jobId);
	if (!capped) return { state: "none" };
	const scope = finalFixScope(capped.head_sha);
	const checkpoint = new CheckpointStore(home, { kind: "final_fix" }).get(jobId, { scope });
	if (!checkpoint) return { state: "none" };
	const id = checkpointAwaitingId(jobId, "final_fix", scope);
	const at = `${jobId}: one final fix at capped head ${capped.head_sha.slice(0, 12)}`;
	const out = (state: Exclude<FinalFix["state"], "none">, reason: string, record?: FinalFixRecord): FinalFix => ({
		state,
		reason,
		capped,
		checkpoint,
		...(record ? { record } : {}),
	});
	if (checkpoint.decision === "pending") {
		return out("pending", `${at} awaits a human: answer ${id} with an operator quote (cp_decide). No sixth review runs; nothing was merged.`);
	}
	const quoted = checkpoint.basis !== undefined && "operator_quote" in checkpoint.basis;
	if (checkpoint.decision === "declined" || !quoted || (checkpoint.decided_by ?? "").startsWith("mandate:")) {
		return out("declined", `${at} was not granted on an operator quote (${checkpoint.decided_by ?? "?"}: ${checkpoint.decision}). Nothing was merged.`);
	}
	if (!samePr(checkpoint.pr_url, pr)) {
		return out("invalid", `${at} was approved for ${checkpoint.pr_url ?? "no PR"}, not ${pr ?? "an unknown PR"}; another PR never inherits it. Nothing was merged.`);
	}
	const record = readFinalFixRecord(home, jobId);
	const generation = (job.supersessions ?? 0) + 1;
	if (!record || record.capped_head !== capped.head_sha) {
		// Promotion is for the capped head the human read: an unreported push before it is unreviewed code.
		if (!same(head, capped.head_sha)) {
			return out("invalid", `${at} cannot be promoted: the head moved to ${head.slice(0, 12)} before promotion. Nothing was merged.`);
		}
		// A direct send reopened the job: a promote now would share that brief's generation and report.
		if (!job.reported_at) {
			return out("invalid", `${at} cannot be promoted while envelope generation ${generation} is open (a direct send reopened the job); the fix is promoted only from the capped report, never into another brief. Nothing was merged.`);
		}
		const drift = acceptanceDrift(home, job, checkpoint);
		if (drift) return out("invalid", `${at} cannot be promoted: ${drift}. Nothing was merged.`);
		// A competing send that already re-reported leaves reported_at set on a report nobody reviewed.
		if (generation !== reviewedGeneration(checkpoint)) {
			return out("invalid", `${at} cannot be promoted: the filed report is envelope generation ${generation}, not the generation ${reviewedGeneration(checkpoint)} the capped review scored; another brief reported in between. Nothing was merged.`);
		}
		return out("approved", `${at} was approved by ${checkpoint.decided_by ?? "a human"}; the implementer is promoted once.`);
	}
	if (!samePr(record.pr_url, pr)) {
		return out("invalid", `${at} was promoted for ${record.pr_url}, not ${pr ?? "an unknown PR"}. Nothing was merged.`, record);
	}
	if (record.invalidated) return out("invalid", `${at} is void: ${record.invalidated.reason}. Nothing was merged.`, record);
	if (record.unconfirmed) {
		return out("invalid", `${at}: the promote claimed at ${record.promoted_at} was never confirmed delivered (the parent stopped mid-promote, or it is still sending), so no worker is known to hold it. The operator decides: remove ${finalFixFile(jobId)} to promote again, or merge by hand. Nothing was merged.`, record);
	}
	const voided = (reason: string): FinalFix =>
		out("invalid", `${at} is void: ${reason}. Nothing was merged.`, writeRecord(home, { ...record, invalidated: { at: isoTimestamp(now), reason } }));
	// A pre-binding record has no decided_at: its stored answer and quote must still match the checkpoint exactly.
	const answered = record.decided_by === (checkpoint.decided_by ?? "operator") && JSON.stringify(record.basis) === JSON.stringify(checkpoint.basis) && (record.decided_at ?? checkpoint.decided_at) === checkpoint.decided_at;
	if (!answered) return voided(`conflicting acceptance: the checkpoint now reads ${checkpoint.decided_by ?? "?"} at ${checkpoint.decided_at ?? "?"}, not the promoted ${record.decided_by} at ${record.decided_at ?? "?"}`);
	const drift = acceptanceDrift(home, job, checkpoint);
	if (drift) return voided(drift);
	let bound = record;
	if (!bound.fix_head) {
		if (generation > bound.fix_generation) return voided(`envelope generation ${generation} superseded fix generation ${bound.fix_generation} before it reported`);
		if (generation < bound.fix_generation || !job.reported_at) {
			return out("promoted", `${at}: the implementer was promoted; waiting for its fix report (generation ${bound.fix_generation}). Nothing was merged.`, bound);
		}
		const envelope = readFiledEnvelope(home, jobId);
		if (!envelope?.head_sha) return voided(`the fix report (generation ${generation}) named no pushed head`);
		if (same(envelope.head_sha, capped.head_sha)) return voided("the fix report did not move the head");
		bound = writeRecord(home, { ...bound, fix_head: envelope.head_sha, bound_at: isoTimestamp(now) });
	}
	if (generation !== bound.fix_generation) return voided(`envelope generation ${generation} superseded fix generation ${bound.fix_generation}`);
	if (!same(head, bound.fix_head)) return voided(`the head moved to ${head.slice(0, 12)} after the fix report named ${bound.fix_head?.slice(0, 12)}`);
	return out(
		"accepted",
		`review: operator-approved final fix at ${head.slice(0, 12)} (generation ${bound.fix_generation}, capped ${capped.head_sha.slice(0, 12)}, ${bound.decided_by}) — not a reviewer pass`,
		bound,
	);
}

/** The one promote an approved final fix gets: the findings the human approved, verbatim. */
export function finalFixMessage(fix: { capped: DiffVerdict; checkpoint: Checkpoint }): string {
	const { capped, checkpoint } = fix;
	return [
		`One final fix for ${capped.job_id} at capped head ${capped.head_sha.slice(0, 12)}, approved by ${checkpoint.decided_by ?? "a human"}.`,
		`Review ${capped.attempt} of ${REVIEW_MAX_ATTEMPTS} surfaced these findings and no further review will run:`,
		"",
		...(checkpoint.evidence ?? []).map((finding) => `- ${finding}`),
		"",
		`Fix all of them on the same branch (${capped.job_id}) with one more commit and push it — never a second PR, never a`,
		"new branch. Run the project's checks, then call report_result once with the new pushed head_sha. Only that",
		"reported head may merge; a later push or a second report voids this approval.",
	].join("\n");
}

/** The pre-delivery claim: `generation` is the one the promote opens, never a later fleet read. */
export function recordFinalFixPromotion(home: string, job: FleetRecord, fix: { capped: DiffVerdict; checkpoint: Checkpoint }, now: Date, generation: number): FinalFixRecord {
	const { capped, checkpoint } = fix;
	return writeRecord(home, {
		schema_version: SCHEMA_VERSION,
		job_id: job.job_id,
		capped_head: capped.head_sha,
		pr_url: checkpoint.pr_url ?? "",
		checkpoint: checkpointAwaitingId(job.job_id, "final_fix", finalFixScope(capped.head_sha)),
		decided_by: checkpoint.decided_by ?? "operator",
		...(checkpoint.basis ? { basis: checkpoint.basis } : {}),
		...(checkpoint.decided_at ? { decided_at: checkpoint.decided_at } : {}),
		unconfirmed: true,
		promoted_at: isoTimestamp(now),
		fix_generation: generation,
	});
}

type FixSender = (jobId: string, message: string, options: { finalFix: true }) => Promise<{ receipt: string; error?: string; superseded?: number }>;

/**
 * cp_integrate's one promote, from the reviewed report only. The pre-delivery claim lets any other send void it
 * first (`voidInFlightFinalFix`); it is void unless this send reopened exactly that report.
 */
export async function promoteFinalFix(
	home: string,
	input: { job: FleetRecord; fix: { capped: DiffVerdict; checkpoint: Checkpoint }; send?: FixSender; reread: () => FleetRecord | undefined; now: Date },
): Promise<{ error: string } | { record: FinalFixRecord; raced?: string }> {
	const { job, fix, send, now } = input;
	if (!send) return { error: "no sender is wired" };
	const filed = reviewedGeneration(fix.checkpoint);
	if ((job.supersessions ?? 0) + 1 !== filed) return { error: `the filed report is not generation ${filed}, the one the capped review scored` };
	const claim = recordFinalFixPromotion(home, job, fix, now, filed + 1);
	// Non-delivery is established only while the reviewed report's slot was never reopened (or was restored);
	// otherwise the outcome is unknown and the unconfirmed claim stays for the operator.
	const release = (error: string) => {
		const reopened = (input.reread()?.supersessions ?? 0) + 1 !== filed;
		if (reopened) return { error: `${error}; delivery is unknown, so the unconfirmed claim stays for the operator` };
		if (!readFinalFixRecord(home, job.job_id)?.invalidated) rmSync(join(home, finalFixFile(job.job_id)), { force: true });
		return { error };
	};
	let sent: Awaited<ReturnType<FixSender>>;
	try {
		sent = await send(job.job_id, finalFixMessage(fix), { finalFix: true });
	} catch (thrown) {
		return release((thrown as Error).message);
	}
	if (sent.error) return release(sent.error);
	const reread = (input.reread()?.supersessions ?? 0) + 1;
	const raced =
		sent.superseded !== filed ? `the promote did not reopen the capped report (generation ${filed}); a direct send raced it, so its report never stands in for the fix`
		: reread !== filed + 1 ? `the fleet moved to generation ${reread} before the promote into generation ${filed + 1} was confirmed`
		: undefined;
	const current = readFinalFixRecord(home, job.job_id) ?? claim;
	if (current.invalidated) return { record: current, raced: current.invalidated.reason };
	if (raced) return { record: writeRecord(home, { ...current, invalidated: { at: isoTimestamp(now), reason: raced } }), raced };
	const { unconfirmed: _claimed, ...confirmed } = current;
	return { record: writeRecord(home, confirmed) };
}

type Git = (args: readonly string[]) => Promise<{ status: number | null; stdout: string }>;
/** The facts list of each cp_integrate call whose review gate a final fix admitted: merge issuance must revalidate it. */
const admitted = new WeakSet<string[]>();

/** cp_integrate's review gate at the cap: admit, promote or surface; `undefined` when no fix or override applies. */
export async function finalFixGate(
	home: string,
	input: { job: FleetRecord; head: string; prUrl: string; facts: string[]; now: Date; send?: FixSender; reread: () => FleetRecord | undefined; git: Git },
): Promise<undefined | { admitted: true } | { next: "resolve" | "surface"; fact: string; reason: string; resolveError?: string; promoted?: FinalFixRecord }> {
	const { job, head, prUrl, facts, now } = input;
	const fix = resolveFinalFix(home, job, head, { now, prUrl });
	if (fix.state === "accepted") {
		const based = await fixBaseRefusal(home, fix, head, input.git, now);
		if (based) return capOverrideGate(home, { job, head, prUrl, facts, fixReason: based }) ?? { next: "surface", fact: "final fix is not one commit on the capped head", reason: based };
		facts.push(fix.reason);
		admitted.add(facts);
		return { admitted: true };
	}
	if (fix.state === "promoted") return { next: "resolve", fact: "review: promoted final fix", reason: fix.reason };
	if (fix.state !== "approved") {
		// At the capped head a live final fix stays the only exit; a void one leaves the head its own merge override.
		const actionable = fix.state !== "none" && fix.state !== "invalid" && same(head, fix.capped.head_sha);
		const override = actionable ? undefined : capOverrideGate(home, { job, head, prUrl, facts, ...(fix.state === "none" ? {} : { fixReason: fix.reason }) });
		if (override || fix.state === "none") return override;
		return { next: "surface", fact: `review: ${fix.state} final fix`, reason: fix.reason };
	}
	const promoted = await promoteFinalFix(home, { job, fix, ...(input.send ? { send: input.send } : {}), reread: input.reread, now });
	if ("error" in promoted) return { next: "surface", fact: `final fix not promoted: ${promoted.error}`, resolveError: promoted.error, reason: `${fix.reason} The promote failed (${promoted.error}); the operator's call.` };
	if (promoted.raced) return { next: "surface", fact: "final fix consumed void: promotion raced a direct send", reason: `${job.job_id}: the one final fix is void: ${promoted.raced}. Nothing was merged; the operator decides what follows.` };
	const { record } = promoted;
	return { next: "resolve", fact: `final fix promoted once (fix generation ${record.fix_generation})`, reason: `${fix.reason} Wait for its report; only that reported head may merge.`, promoted: record };
}

/** The overrides voided by a head move, journaled before their checkpoint files are removed. */
export function capOverrideVoidFile(jobId: string): string {
	return `${paths.runDir(jobId)}/cap-override-void.jsonl`;
}

/** A cap override is scoped to the full head sha; the 12-hex `final_fix` scope stays the promotion checkpoint's. */
function overrideScope(head: string): string | undefined {
	const full = head.trim().toLowerCase();
	return /^[0-9a-f]{40}$/.test(full) ? full : undefined;
}

/**
 * On every observed PR head (cp_integrate's reads and results, the pipeline's pushed-head read): every other head's
 * override is void for good (journaled, then removed), so a return to an approved sha asks afresh. A non-sha head
 * voids nothing; `null` (a server-side update moved the head to a sha not yet read) voids every override of the job.
 */
export function voidCapOverrides(home: string, jobId: string, head: string | null): void {
	const scope = head === null ? null : overrideScope(head);
	if (scope === undefined) return;
	const store = new CheckpointStore(home, { kind: "final_fix" });
	for (const other of store.list()) {
		if (other.job_id !== jobId || !other.scope || overrideScope(other.scope) !== other.scope || other.scope === scope) continue;
		const reason = `${scope ? `the head moved to ${scope}` : "a server-side update moved the head"} after ${other.scope} was asked`;
		mkdirSync(join(home, paths.runDir(jobId)), { recursive: true });
		appendFileSync(join(home, capOverrideVoidFile(jobId)), `${JSON.stringify({ voided_at: isoTimestamp(), reason, checkpoint: other })}\n`);
		rmSync(store.file(jobId, { scope: other.scope }), { force: true });
	}
}

/** The override scope when `head` can have one: the branch spent its reviews and the head is a full sha. */
function overrideHead(home: string, jobId: string, head: string): string | undefined {
	return existsSync(join(home, paths.reviewFile(jobId, REVIEW_MAX_ATTEMPTS))) ? overrideScope(head) : undefined;
}

/** Past the cap, the head's own full-sha `final_fix` checkpoint, apart from the capped head's 12-hex promotion one. */
function capOverrideCheckpoint(home: string, jobId: string, head: string, raise?: { prUrl: string }): Checkpoint | undefined {
	const scope = overrideHead(home, jobId, head);
	if (!scope) return undefined;
	const store = new CheckpointStore(home, { kind: "final_fix" });
	if (!raise) {
		const checkpoint = store.get(jobId, { scope });
		return checkpoint?.scope === scope ? checkpoint : undefined;
	}
	return store.request({
		jobId,
		scope,
		prUrl: raise.prUrl,
		question:
			`Merge ${jobId} (${raise.prUrl}) at head ${scope} without a review? All ${REVIEW_MAX_ATTEMPTS} reviews are spent, ` +
			"no sixth runs, and this head has no pass and no valid final fix. Approving lets only this exact head merge, on green CI " +
			"and GitHub's own permission; any later push voids it. Operator text only — a mandate cannot grant this.",
		evidence: [`last review: ${paths.reviewFile(jobId, REVIEW_MAX_ATTEMPTS)}`],
	});
}

function operatorApproved(checkpoint: Checkpoint, prUrl: string | undefined): boolean {
	const quoted = checkpoint.basis !== undefined && "operator_quote" in checkpoint.basis && !(checkpoint.decided_by ?? "").startsWith("mandate:");
	return checkpoint.decision === "approved" && quoted && samePr(checkpoint.pr_url, prUrl);
}

/** Teardown, the pipeline hold and merge issuance: this exact head past the cap was approved on an operator quote. */
export function capOverrideApproved(home: string, job: FleetRecord, head: string, prUrl = prUrlOf(job)): boolean {
	const checkpoint = capOverrideCheckpoint(home, job.job_id, head);
	return checkpoint !== undefined && operatorApproved(checkpoint, prUrl);
}

/** The facts list of each cp_integrate call whose review gate a cap override admitted. */
const overridden = new WeakSet<string[]>();

/** cp_integrate past the cap: raise (idempotent) and read the head's override; `undefined` when not capped. */
function capOverrideGate(
	home: string,
	input: { job: FleetRecord; head: string; prUrl: string; facts: string[]; fixReason?: string },
): undefined | { admitted: true } | { next: "surface"; fact: string; reason: string } {
	const { job, head, prUrl, facts } = input;
	const checkpoint = capOverrideCheckpoint(home, job.job_id, head, { prUrl });
	if (!checkpoint) return undefined;
	const id = checkpointAwaitingId(job.job_id, "final_fix", checkpoint.scope);
	const why = input.fixReason ? ` (${input.fixReason.replace(/ Nothing was merged\.$/, "")})` : "";
	const at = `${job.job_id}: head ${checkpoint.scope} is past the review cap with no pass and no valid final fix${why}`;
	if (checkpoint.decision === "pending") {
		return { next: "surface", fact: `review: cap override awaits ${id}`, reason: `${at}; relay ${id} and answer it with cp_decide on an operator quote. No sixth review runs; nothing was merged.` };
	}
	if (!operatorApproved(checkpoint, prUrl)) {
		return { next: "surface", fact: `review: cap override ${checkpoint.decision} by ${checkpoint.decided_by ?? "?"}`, reason: `${at}; ${id} was not approved on an operator quote for ${prUrl}. Nothing was merged.` };
	}
	facts.push(`review: operator-approved cap override at ${checkpoint.scope} (${checkpoint.decided_by}) — not a reviewer pass`);
	overridden.add(facts);
	return { admitted: true };
}

/** The approved fix is one commit whose only parent is the capped head; any other base is unreviewed and voids it. */
async function fixBaseRefusal(home: string, fix: { capped: DiffVerdict; record?: FinalFixRecord }, head: string, git: Git, now: Date): Promise<string | undefined> {
	const { capped, record } = fix;
	await git(["fetch", "--quiet", "origin"]);
	// The commit object's own parent headers: rev-list --parents reports none at a shallow boundary.
	const object = await git(["cat-file", "commit", head]);
	if (object.status !== 0) return `${capped.job_id}: the final fix ${head.slice(0, 12)} cannot be checked against the capped head (git cat-file failed). Nothing was merged.`;
	const headers = object.stdout.split("\n\n")[0] ?? "";
	const parents = headers.split("\n").filter((line) => line.startsWith("parent ")).map((line) => line.slice("parent ".length).trim());
	if (parents.length === 1 && same(parents[0], capped.head_sha)) return undefined;
	const reason = `the reported fix ${head.slice(0, 12)} is not one commit directly on the capped head ${capped.head_sha.slice(0, 12)} (parents: ${parents.map((sha) => sha.slice(0, 12)).join(", ") || "none"}), so an unreviewed base would merge with it`;
	if (record) writeRecord(home, { ...record, invalidated: { at: isoTimestamp(now), reason } });
	return `${capped.job_id}: one final fix at capped head ${capped.head_sha.slice(0, 12)} is void: ${reason}. Nothing was merged.`;
}

/** Merge issuance: a final fix bound to `head`, or one that admitted this call's review gate, must still be accepted. */
export function finalFixMergeRefusal(home: string, input: { jobId: string; job: FleetRecord | undefined; head: string | undefined; prUrl: string; facts: string[] }): string | undefined {
	const { jobId, job, head, prUrl, facts } = input;
	// An override is its own operator answer for this exact head: a voided fix bound to it never vetoes it.
	if (overridden.has(facts)) {
		return job && head && capOverrideApproved(home, job, head, prUrl) ? undefined : `${jobId}: the cap override that admitted ${head?.slice(0, 12) ?? "this merge"} is no longer approved at merge issuance. Nothing was merged.`;
	}
	// Before the review gate: it still answers an overridable head (ask or admit) before any merge.
	if (head && !admitted.has(facts) && overrideHead(home, jobId, head)) return undefined;
	const record = readFinalFixRecord(home, jobId);
	if (!job || !head || !record?.fix_head || !same(record.fix_head, head)) {
		return admitted.has(facts) ? `${jobId}: the final fix that admitted ${head?.slice(0, 12) ?? "this merge"} cannot be revalidated at merge issuance (its fleet row, head or record is missing, unreadable or names another head). Nothing was merged.` : undefined;
	}
	const fix = resolveFinalFix(home, job, head, { prUrl });
	return fix.state === "accepted" ? undefined : fix.state === "none" ? `${job.job_id}: the final fix bound to ${head.slice(0, 12)} no longer resolves. Nothing was merged.` : fix.reason;
}

/** Single owner: any send but cp_integrate's own promote voids an unreported fix before it is delivered. */
export function voidInFlightFinalFix(home: string, jobId: string, now: Date = new Date()): FinalFixRecord | undefined {
	const record = readFinalFixRecord(home, jobId);
	if (!record || record.fix_head || record.invalidated) return undefined;
	const reason = "a direct send reached the fix generation before its report; only the approved findings may be the fix";
	return writeRecord(home, { ...record, invalidated: { at: isoTimestamp(now), reason } });
}

/**
 * The deferred merge-ask gate's reader: a bound fix head counts as reviewed only while
 * `resolveFinalFix` still accepts it against the live fleet generation and PR — a later
 * report (even at the same head) or another PR voids it here, before the gate sees it.
 */
export function acceptedFinalFixHeads(home: string, jobId: string): string[] {
	const record = readFinalFixRecord(home, jobId);
	if (!record?.fix_head || record.invalidated) return [];
	let job: FleetRecord | undefined;
	try {
		job = new FleetStore({ home }).get(jobId);
	} catch {
		return []; // an unreadable fleet proves no generation, so nothing counts as reviewed
	}
	return job && resolveFinalFix(home, job, record.fix_head).state === "accepted" ? [record.fix_head] : [];
}
