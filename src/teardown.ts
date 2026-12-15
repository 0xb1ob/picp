/**
 * `cp_teardown` — give the worktree back, and only then.
 *
 * Teardown is the one place where being wrong destroys work, so every gate is
 * fail-closed and the failure mode is always **keep everything**: the lease
 * stays, the worker stays, the fleet record stays, and the operator gets a
 * message naming the fix.
 *
 * Kind-aware gates, ported from `cmdp teardown`:
 *
 *  - **ship**: clean porcelain, the work on the job branch, AND pushed.
 *    "Pushed" is satisfied by the branch **on the remote** matching HEAD, by an
 *    upstream matching HEAD, or — the trap — by the branch being **merged and
 *    its head auto-deleted**.
 *  - **research**: clean porcelain AND no local commits beyond `origin/<base>`.
 *    Research changes nothing, so a commit is a contract violation, not work.
 *  - **ship, opted in**: after the git facts hold, a job whose pipeline record
 *    has `review.enabled` must also have a resolved diff review for this exact
 *    HEAD. Opt-in only: a job with no pipeline record, or no `review` block, is
 *    invisible to that step and tears down exactly as it always did.
 *
 * The gate is keyed on kind. `delivery:local` is "no PR, and no hold", not "do
 * not publish" — a returned lease recycles the worktree and `projects/<name>`
 * is a disposable cache (T29). Exception: a local ship job with a clean tree
 * and zero commits ahead of the base passes as `nothing_to_push`; it has
 * nothing to put on origin. A local job that committed still must be pushed.
 *
 * The merged-and-absorbed check is the ported recovery, mechanised
 * (`reports/operating-knowledge.md#teardown-merged-auto-deleted-head-branch`):
 * absence from origin reads like "never pushed", and a **three-dot** diff still
 * shows the branch's own changes after a squash merge. The definitive test was
 * the **two-dot tree diff** `git diff <branch> origin/<base>` being empty while
 * the head branch is gone from origin: main already holds this exact content.
 *
 * cp-vk1: "on origin?" is `git ls-remote`, never a remote-tracking ref, and a
 * landing is a merge receipt (`merged`), not ancestry. Forge PR 2: with no
 * exact receipt, the git landing proof (src/landing-proof.ts) looks for HEAD's
 * content in the base's reachable history — `landed_by_git`, never a merge
 * claim; an unknown proof is `landing_unverified`. `force` still claims nothing.
 *
 * Order matters: gates → graceful worker shutdown with an **observed** close →
 * lease return → fleet `done` → ledger close, or reopen for a decision (S10) → artifact cleanup.
 *
 * T17 amendment to the ported order (which returned the lease first): the
 * worker's cwd *is* the worktree, and `treehouse return` terminates lingering
 * processes inside it. Returning first would have treehouse kill our child and
 * turn an observed shutdown into a race. The worker goes first; then the
 * worktree has nothing left in it to terminate.
 */

import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import {
	type Checkpoint,
	CheckpointSchema,
	type DiffVerdict,
	DiffVerdictSchema,
	isoTimestamp,
	isScriptFleetRecord,
	type JobKind,
	paths,
	validate,
} from "./contracts.ts";
import { removeNativeScratch } from "./drivers/claude-followup.ts";
import { removeSiblings } from "./sibling-checkouts.ts";
import { deleteCodexThread } from "./drivers/codex-teardown.ts";
import { deleteCheckpoint } from "./checkpoint-ref.ts";
import { resolveDefaultBase } from "./default-base.ts";
import { isPidAlive, type FleetStore } from "./fleet.ts";
import { capOverrideApproved, resolveFinalFix } from "./final-fix.ts";
import { policyEscalationApproved } from "./review-policy-escalation.ts";
import { readReviewPassVerdict } from "./merge-ask.ts";
import { type JobClaims, type JobOwner, withJobClaim } from "./job-claims.ts";
import { type Lease, leaseFromRecord, type LeaseManager } from "./leases.ts";
import { projectBaseBranch } from "./forge-runtime.ts";
import { type LandingEvidence, remoteTip } from "./landing-proof.ts";
import { PipelineStore } from "./pipeline.ts";
import { parsePrUrl } from "./ci-watch.ts";
import { readMergeReceipt } from "./merges.ts";
import { recordedPrUrl } from "./pr-bind.ts";
import { readStatusFile } from "./run-artifacts.ts";
import {
	acceptedHeadFailure, closeResearchLedgers, closeTornDownLedgers, defaultGit, forcedShutdownFacts, ignoredEntries, jobInFlight, killedUnreportedWakeup, landingGate, landingMoved, leaseReturnFailed, type LedgerCloseOutcome,
	ledgerRowMayChange, recordLedgerStep, retryLedgerStep, tornDownStep, type TeardownCallOptions, type TeardownLedger, unmanagedLiveWorker, unreportedLiveWorker, withdrawHumanReview,
} from "./teardown-head.ts";
import type { RunRegistry } from "./runs.ts";
import type { DurableWakeupInput } from "./wakeup-outbox.ts";
import type { WorkerManager } from "./worker-manager.ts";

export { formatTeardown } from "./teardown-head.ts";
export type { TeardownCallOptions, TeardownLedger } from "./teardown-head.ts";

export class TeardownError extends Error {}

export const GATE_CODES = [
	"worktree_missing",
	"dirty",
	"unpushed",
	"research_commits",
	"detached",
	"no_head",
	/** delivery:local: the work is not reachable from the clone's own refs. */
	"unreachable_work",
	/** review opt-in, but no diff-review verdict exists for this job at all. */
	"review_missing",
	/** A verdict exists but is not final for this HEAD: revise, or reviewed at another commit. */
	"review_pending",
	/** The diff review escalated and no human has authorized shipping it anyway. */
	"review_escalated",
	/** A failed/waiting ship job has no accepted report or merge receipt for HEAD. */
	"unreported_head",
	/** issue #2: a live or mid-turn worker with no report for this generation. */
	"unreported_live_worker",
	/** An unowned worker with a live pid: nothing here can observe its close (cp-t9yr F1). */
	"unmanaged_live_worker",
	/**
	 * cp-vk1: origin could not be asked at all (no remote, no network, no
	 * permission), so nothing is known about whether this work is off the machine.
	 * A remote-tracking ref is NOT accepted as a substitute — that is precisely the
	 * stale-ref false pass this code exists to prevent.
	 */
	"remote_unverified",
	/** Forge PR 2: no receipt matches and the git landing proof could not be completed (missing history, objects or a budget). */
	"landing_unverified",
	/** cp-a9fq: automatic recovery (or another teardown) owns this job right now. */
	"job_in_flight",
	/** cp-a9fq: treehouse did not confirm the return; the lease is kept and the job is not done. */
	"lease_return_failed",
	/** awaiting_merge: no lease or worker is held and the recorded worktree may be another job's; nothing is touched. */
	"job_parked",
] as const;
export type GateCode = (typeof GATE_CODES)[number];

export interface GateFailure {
	code: GateCode;
	message: string;
	fix: string;
}

export type GateOutcome = { ok: true; reason: GatePassReason; landing?: LandingEvidence } | { ok: false; failure: GateFailure };

export type GatePassReason =
	| "pushed"
	| "upstream"
	/** A merge receipt (cp_merged) says the forge merged this exact head. */
	| "merged"
	| "merged_head_deleted"
	/** Forge PR 2: HEAD's content is in the base's reachable history (src/landing-proof.ts); no merge is claimed. */
	| "landed_by_git"
	/** delivery:local, clean tree, zero commits ahead of the base (picp-9g8). */
	| "nothing_to_push"
	| "clean_research";

export interface TeardownResult {
	job_id: string;
	torn_down: boolean;
	reason?: GatePassReason;
	/** The git proof behind a `landed_by_git` pass. */
	landing?: LandingEvidence;
	worktree: string;
	branch: string;
	/** The observed exit of the worker, when there was one to shut down. */
	exit_code?: number | null;
	lease_returned: boolean;
	artifacts_removed: boolean;
	failure?: GateFailure;
	/** Force ended a live worker that never reported (issue #2). */
	killed_unreported?: true;
	/** No report was ever filed: a pass reason proves the tree, not a result. */
	unreported?: true;
	/** The research/answer ledger close failed; a re-run teardown retries it. */
	ledger_close_error?: string;
	/** A re-run teardown of a done job closed its ledger row. */
	ledger_closed?: true;
	/** S10: a ship with a recorded, unmerged GitHub PR keeps its ledger row open; this resumes it on the PR head. */
	reentry?: string;
	/** S10: a blocked, unreported or unparseable-PR ship's row went back to `open` for a decision; its comment. */
	ledger_reopened?: string;
	/** cp-c1ur N18: gitignored paths the returned worktree still holds (dependency installs excepted). */
	ignored?: string[];
	/** Why those entries could not be listed. */
	ignored_error?: string;
}

export interface TeardownOptions {
	home: string;
	fleet: FleetStore;
	leases: LeaseManager;
	manager: WorkerManager;
	runs: RunRegistry;
	git?: GitRunner;
	now?: () => Date;
	/** Remove `state/artifacts/<job-id>` on success. Default false: the gate module and the operator still want it. */
	removeArtifacts?: boolean;
	/** Built per call by the caller, like integrate. Absent: skip the ledger close (tests that only exercise gates). */
	ledger?: () => TeardownLedger;
	/** Durable wake-up port (CommandPost#journalDurable); absent in gate-only tests. */
	journal?: (input: DurableWakeupInput) => void;
	/** cp-a9fq: shared with BoundedRecovery so a teardown and a revive never interleave on one job. */
	claims?: JobClaims;
	/** The project's configured base branch; defaults to the registry's `base_branch`. */
	projectBase?: (project: string) => string | undefined;
}

export type GitRunner = (cwd: string, args: readonly string[], options?: { timeoutMs?: number }) => Promise<{ status: number | null; stdout: string; stderr: string }>;

export class Teardown {
	readonly #options: TeardownOptions;

	constructor(options: TeardownOptions) {
		this.#options = options;
	}

	teardown(jobId: string, options: TeardownCallOptions = {}): Promise<TeardownResult> {
		return withJobClaim(this.#options.claims, jobId, "teardown", () => this.#teardown(jobId, options), (holder) => this.#teardown(jobId, options, holder));
	}

	async #teardown(jobId: string, options: TeardownCallOptions, holder?: JobOwner): Promise<TeardownResult> {
		const { fleet, leases, manager, runs } = this.#options;
		const now = this.#options.now ?? (() => new Date());
		const record = fleet.get(jobId);
		if (!record) throw new TeardownError(`no fleet record for ${jobId} — nothing to tear down`);
		if (record.phase === "done") {
			const retry = await retryLedgerStep(this.#options.home, record, this.#options.ledger, this.#options.journal);
			return {
				job_id: jobId,
				torn_down: false,
				worktree: record.worktree,
				branch: record.branch,
				lease_returned: false,
				artifacts_removed: false,
				...(retry.closed.length ? { ledger_closed: true as const } : {}),
				...(retry.reopened?.[0] ? { ledger_reopened: retry.reopened[0].note } : {}),
				...(retry.failed[0] ? { ledger_close_error: retry.failed[0].error } : {}),
			};
		}

		const base: TeardownResult = {
			job_id: jobId,
			torn_down: false,
			worktree: record.worktree,
			branch: record.branch,
			lease_returned: false,
			artifacts_removed: false,
		};
		// Before any git or lease call: a parked job's recorded path is history, possibly another job's lease now.
		if (record.phase === "awaiting_contributions" && (!options.force || (options.requireAuthorization && !options.authorization))) {
			return { ...base, failure: { code: "job_parked", message: `${jobId} retains the feature owner lease`,
				fix: "complete the outstanding contributions before teardown" } };
		}
		if (record.phase === "awaiting_merge") {
			const failure: GateFailure = { code: "job_parked", message: `${jobId} is awaiting a team merge: it holds no lease or worker, and ${record.worktree} may belong to another job`,
				fix: `nothing to tear down while it waits on the team merge; cp_send ${jobId} resumes it on a fresh lease` };
			runs.open(jobId).cp("teardown_refused", { ...failure });
			return { ...base, failure };
		}
		const inFlight = holder ? jobInFlight(jobId, holder) : undefined;
		if (inFlight) {
			runs.open(jobId).cp("teardown_refused", { ...inFlight });
			return { ...base, failure: inFlight };
		}
		if (isScriptFleetRecord(record) && !record.script_process?.exited_at && !record.script_observed_exit?.exited_at) {
			if (record.script_process && isPidAlive(record.script_process.pid)) throw new TeardownError(`${jobId}: script pid ${record.script_process.pid} is still alive with no observed exit; keep the lease and inspect it before teardown`);
			if (!options.force) throw new TeardownError(`${jobId}: script exit is unknown; keep the lease, inspect the worktree, then use --force to close it deliberately`);
		}
		const unowned = unmanagedLiveWorker(this.#options.home, record, manager.get(jobId));
		if (unowned) {
			runs.open(jobId).cp("teardown_refused", { code: unowned.code, message: unowned.message, fix: unowned.fix });
			return { ...base, failure: unowned };
		}
		// issue #2: a live worker with no report is not finished work; force past it is killed_unreported.
		const unreported = options.acceptUnreported ? undefined : unreportedLiveWorker(this.#options.home, record, manager.get(jobId));
		if (unreported && (!options.force || (options.requireAuthorization && !options.authorization))) {
			const failure = options.force ? { ...unreported, fix: `force past this needs operator_quote, a verbatim sentence from an operator message. ${unreported.fix}` } : unreported;
			runs.open(jobId).cp("teardown_refused", { code: failure.code, message: failure.message, fix: failure.fix });
			return { ...base, failure };
		}
		// --- gates (skipped only by an explicit operator force) --------------
		// `force` is operator authorization, not a shortcut: it is recorded, it
		// reports no pass reason (nothing was proven), and it exists only because
		// a job whose worktree vanished must still be closable.
		let outcome: GateOutcome | undefined;
		if (!options.force) {
			outcome = await this.checkGates(record.worktree, record.branch, record.kind, record.job_id);
			if (outcome.ok && record.kind === "ship" && !isScriptFleetRecord(record) &&
				(record.phase === "failed" || record.phase === "waiting")) {
				const head = (await this.#git(record.worktree, ["rev-parse", "HEAD"])).stdout.trim();
				const failure = acceptedHeadFailure(this.#options.home, record, head, outcome.landing);
				if (failure) outcome = { ok: false, failure };
			}
			if (!outcome.ok) {
				// A refusal is not a job failure: nothing broke, the gate held.
				runs.open(jobId).cp("teardown_refused", {
					code: outcome.failure.code,
					message: outcome.failure.message,
					fix: outcome.failure.fix,
				});
				return { ...base, failure: outcome.failure };
			}
		} else {
			runs.open(jobId).cp("shutdown_requested", { job_id: jobId, forced: true, gates: "skipped by operator", ...forcedShutdownFacts(unreported, options) });
		}

		// --- the worker first: its close must be ours, and observed ----------
		let exitCode: number | null | undefined;
		const managed = manager.get(jobId);
		if (managed) {
			runs.open(jobId).cp("shutdown_requested", { job_id: jobId, ...(options.acceptUnreported ? { unreported_accepted: options.acceptUnreported } : {}) });
			const exit = await managed.worker.shutdown();
			exitCode = exit.code;
			await manager.shutdown(jobId);
		} else if (!isScriptFleetRecord(record) && record.worker.exited_at) {
			// It died before we got here; the recorded close is the fact we have.
			exitCode = record.worker.exit_code ?? null;
		}
		// N3c: the kept Claude scratch dir goes only after the native worker's observed exit (or its pid is gone).
		if (!isScriptFleetRecord(record) && record.worker.driver && (exitCode !== undefined || !isPidAlive(record.worker.pid))) {
			// D5: the Codex thread goes first, while the scratch HOME and TMPDIR its delete runs in still exist.
			if (record.worker.driver === "codex") runs.open(jobId).cp("native_thread_deleted", { ...(await deleteCodexThread({ sessionFile: record.worker.session_file })) });
			runs.open(jobId).cp("native_scratch_removed", removeNativeScratch(record.worker.session_file));
		}
		const siblings = removeSiblings(this.#options.home, jobId);
		if (siblings) runs.open(jobId).cp("siblings_removed", { ...siblings, at: "teardown" });

		const ignored = isDirectory(record.worktree) ? await ignoredEntries((c, args) => this.#git(c, args), record.worktree) : undefined;
		// S10: the HEAD a merge receipt must name, read while the worktree is still this job's.
		const head = record.kind === "ship" && isDirectory(record.worktree) ? (await this.#git(record.worktree, ["rev-parse", "HEAD"])).stdout.trim() : "";
		// --- then the lease: nothing is left inside the worktree to terminate -
		const lease: Lease = leaseFromRecord({
			worktree: record.worktree,
			project: record.project,
			...(record.lease_id ? { lease_id: record.lease_id } : {}),
		});
		const moved = outcome?.ok && outcome.landing ? await landingMoved((c, args) => this.#git(c, args), record.worktree, outcome.landing) : undefined;
		if (record.checkpoint_ref && !moved) await deleteCheckpoint((c, args) => this.#git(c, args), record.worktree, record.checkpoint_ref); // missing ref: not a failure
		// cp-a9fq: lease_returned is what treehouse confirmed, never assumed; a failed return (forced or not) keeps the job open.
		const released = moved ? { ok: false as const, error: moved.message } : await leases.release(lease, { ignoreErrors: true });
		if (!released.ok) {
			const failure = moved ?? leaseReturnFailed(jobId, released.error);
			runs.open(jobId).cp("teardown_refused", { ...failure });
			return { ...base, failure, ...(exitCode !== undefined ? { exit_code: exitCode } : {}) };
		}
		if (outcome?.ok && outcome.landing) runs.open(jobId).cp("teardown_landing_proven", { job_id: jobId, ...outcome.landing });

		// --- state last -----------------------------------------------------
		const closedAt = isoTimestamp(now());
		const passed = outcome?.ok ? outcome.reason : undefined;
		// An exact-head merge receipt (job, branch, SHA) counts whatever the gate reason, even with no other PR record.
		const found = record.kind === "ship" ? readMergeReceipt(this.#options.home, jobId) : undefined;
		const receipt = found?.job_id === jobId && found.head_branch === record.branch && head !== "" && found.head_sha === head ? found : undefined;
		const prUrl = record.kind === "ship" ? receipt?.pr_url ?? recordedPrUrl(this.#options.home, record) : undefined;
		const prNumber = prUrl && !receipt ? parsePrUrl(prUrl)?.number : undefined;
		const landed = receipt ? "merged" : passed === "merged_head_deleted" || passed === "landed_by_git" ? passed : undefined;
		const ship = { ...(prUrl ? { prUrl } : {}), ...(prNumber ? { prNumber } : {}), ...(landed ? { landed } : {}) };
		const closedReason = options.force ? "forced" as const : "gated" as const;
		// Resolved (only for a row it may change) and recorded before `done`, so a replay never re-derives it.
		const step = await ledgerRowMayChange(this.#options.ledger, jobId) ? tornDownStep(this.#options.home, { ...record, closed_reason: closedReason }, ship) : undefined;
		const unrecorded = recordLedgerStep(this.#options.home, jobId, closedAt, step);
		// Populate the fleet record's usage from the run status before closing the run.
		const runStatus = readStatusFile(this.#options.home, jobId);
		const closedRecord = await fleet.patch(jobId, {
			phase: "done",
			closed_at: closedAt,
			// cp-8km: a `force` teardown skipped the gates above, so nothing was
			// proven about this job's state — an unmerged PR must never render as
			// Shipped on a record closed this way. Every other teardown proved the
			// gate, so it is marked "gated" rather than left ambiguous by absence.
			closed_reason: closedReason,
			...(isScriptFleetRecord(record) ? {} : { worker: {
				...record.worker,
				exited_at: (!managed && record.worker.exited_at) || (exitCode !== undefined ? closedAt : undefined),
				...(exitCode !== undefined ? { exit_code: exitCode } : {}),
			} }),
			...(runStatus ? { usage: runStatus.usage } : {}),
		});
		runs.close(jobId);
		const ledgerClose = await closeTornDownLedgers(this.#options.home, closedRecord, this.#options.ledger, this.#options.journal, step, unrecorded);
		if (unreported) this.#options.journal?.(killedUnreportedWakeup(this.#options.home, record, closedAt, options.authorization, ledgerClose));
		await withdrawHumanReview(this.#options.home, closedRecord, this.#options.journal); // picp-pvo

		let artifactsRemoved = false;
		if (this.#options.removeArtifacts) {
			const dir = join(this.#options.home, paths.artifactDir(jobId));
			if (existsSync(dir)) {
				rmSync(dir, { recursive: true, force: true });
				artifactsRemoved = true;
			}
		}

		return {
			...base,
			torn_down: true,
			...(outcome?.ok ? { reason: outcome.reason, ...(outcome.landing ? { landing: outcome.landing } : {}) } : {}),
			...(unreported ? { killed_unreported: true as const } : {}),
			...(!isScriptFleetRecord(record) && record.reported_at === undefined ? { unreported: true as const } : {}),
			...(ledgerClose.failed[0] ? { ledger_close_error: ledgerClose.failed[0].error } : {}),
			...(prNumber ? { reentry: `cp_dispatch ${jobId} pr ${prNumber}` } : {}),
			...(ledgerClose.reopened?.[0] ? { ledger_reopened: ledgerClose.reopened[0].note } : {}),
			...(ignored && "error" in ignored ? { ignored_error: ignored.error } : {}),
			...(ignored && "entries" in ignored && ignored.entries.length ? { ignored: ignored.entries } : {}),
			...(exitCode !== undefined ? { exit_code: exitCode } : {}),
			lease_returned: true,
			artifacts_removed: artifactsRemoved,
		};
	}

	/**
	 * Pure-ish: runs git, decides, changes nothing.
	 *
	 * Keyed on **kind**. `delivery` does not relax this gate except a local ship
	 * job with zero commits ahead of the base (`nothing_to_push`, picp-9g8) —
	 * `projects/<name>` is a disposable cache, so committed work must be pushed.
	 * See docs/contracts.md §Teardown.
	 */
	async checkGates(worktree: string, branch: string, kind: JobKind, jobId = branch): Promise<GateOutcome> {
		if (!isDirectory(worktree)) {
			return {
				ok: false,
				failure: {
					code: "worktree_missing",
					message: `worktree ${worktree} is missing`,
					fix: "restore the path or fix the fleet record; never return a lease you cannot inspect",
				},
			};
		}
		const dirty = await this.#git(worktree, ["status", "--porcelain", "--untracked-files=all"]);
		if (dirty.stdout.trim().length > 0) {
			return {
				ok: false,
				failure: {
					code: "dirty",
					message: `dirty worktree ${worktree}; preserved paths:\n${dirty.stdout.trimEnd()}`,
					fix: "keep the lease; commit or clean the tree, then retry teardown",
				},
			};
		}
		const base = this.#options.fleet.get(jobId)?.base ?? await this.#defaultBase(worktree);
		const outcome =
			kind === "research" ? await this.#researchGate(worktree, branch, base) : await this.#shipGate(worktree, branch, base, jobId);
		if (!outcome.ok || kind !== "ship") return outcome;
		// The git facts hold. Only now, and only for a job that opted in, is there a
		// second question: has the diff a human will merge actually been reviewed?
		// It is a separate step on purpose — `#shipGate` stays a question about git.
		return (await this.#reviewGate(worktree, jobId)) ?? outcome;
	}

	// -- gates --------------------------------------------------------------

	/** Research changes nothing: a local commit past origin/<base> is a bug. */
	async #researchGate(worktree: string, branch: string, base: string): Promise<GateOutcome> {
		const ahead = await this.#git(worktree, ["rev-list", "--count", `origin/${base}..HEAD`]);
		const count = Number.parseInt(ahead.stdout.trim() || "0", 10);
		if (ahead.status === 0 && Number.isFinite(count) && count > 0) {
			return {
				ok: false,
				failure: {
					code: "research_commits",
					message: `research branch ${branch} has ${count} local commit(s) past origin/${base}`,
					fix: "keep the lease; research changes nothing — reset the branch (or convert the job to a ship job), then retry",
				},
			};
		}
		return { ok: true, reason: "clean_research" };
	}

	/**
	 * picp-9g8: delivery:local with zero commits ahead of the base has nothing
	 * to publish, so teardown does not require the job branch on origin.
	 */
	async #localNothingToPush(worktree: string, base: string, jobId: string): Promise<boolean> {
		if (this.#options.fleet.get(jobId)?.delivery !== "local") return false;
		const remote = await remoteTip((c, args) => this.#git(c, args), worktree, base);
		// Remote base sha first. A missing object falls through to the local
		// tracking ref — ponytail: a forged origin/<base> could hide commits;
		// fetch that sha before counting if this pass ever loses work.
		const revs = remote.ok && remote.sha ? [remote.sha, `origin/${base}`] : [`origin/${base}`];
		for (const rev of revs) {
			const ahead = await this.#git(worktree, ["rev-list", "--count", `${rev}..HEAD`]);
			if (ahead.status !== 0) continue;
			const count = Number.parseInt(ahead.stdout.trim(), 10);
			if (!Number.isFinite(count)) return false;
			return count === 0;
		}
		return false;
	}

	async #shipGate(worktree: string, branch: string, base: string, jobId: string): Promise<GateOutcome> {
		const head = (await this.#git(worktree, ["rev-parse", "HEAD"])).stdout.trim();
		if (head.length === 0) {
			return {
				ok: false,
				failure: { code: "no_head", message: `cannot read HEAD in ${worktree}`, fix: "keep the lease; inspect the worktree" },
			};
		}

		// Before asking about origin: is the work even on the job branch? A commit
		// on a detached HEAD is lost when the slot is reused, and `unpushed` would
		// have been a misleading way to say so.
		const onBranch = await this.#onJobBranch(worktree, branch, head);
		if (onBranch) return onBranch;

		// The remote itself, never `refs/remotes/origin/<branch>` (cp-vk1): a worker
		// worktree is its own clone, its remote-tracking refs go stale on their own,
		// and a ref left behind by a branch GitHub already deleted is what made two
		// jobs tear down as "(pushed)" with nothing on origin at all.
		const remote = await remoteTip((c, args) => this.#git(c, args), worktree, branch);
		if (!remote.ok) {
			return {
				ok: false,
				failure: {
					code: "remote_unverified",
					message: `${worktree}: cannot ask origin about ${branch} (${remote.error}) — a remote-tracking ref is not evidence`,
					fix: "keep the lease; restore access to origin and retry teardown, or force if this job's delivery cannot be verified at all",
				},
			};
		}
		const record = this.#options.fleet.get(jobId);
		const landing = (remoteSha?: string) => landingGate({
			home: this.#options.home, git: (c, args, options) => this.#git(c, args, options), worktree, head,
			base: record?.bound_pr?.base || record?.base || (record && (this.#options.projectBase ?? ((p) => projectBaseBranch(this.#options.home, p)))(record.project)) || base,
			record: record ?? { job_id: jobId, branch },
			...(remoteSha ? { remoteSha } : {}), ...(this.#options.now ? { now: this.#options.now } : {}),
		});
		if (remote.sha) {
			if (remote.sha === head) return { ok: true, reason: "pushed" };
			return landing(remote.sha);
		}

		// A branch pushed under another name still counts, but the same rule applies:
		// the upstream is resolved to a remote branch and that branch is asked.
		const upstreamOutcome = await this.#upstreamGate(worktree, branch, head);
		if (upstreamOutcome) return upstreamOutcome;

		if (await this.#localNothingToPush(worktree, base, jobId)) return { ok: true, reason: "nothing_to_push" };
		// Nothing is on origin: an exact merge receipt, then the git landing proof (src/teardown-head.ts landingGate).
		return landing();
	}

	/**
	 * The upstream branch, asked of the remote it names. Returns a verdict only
	 * when there is an upstream at all; `undefined` means "carry on".
	 *
	 * An upstream is a *configured* name, not evidence: `@{u}` resolves through
	 * the same stale remote-tracking ref the caller just refused to trust, so the
	 * sha it points at is never compared here — the remote is.
	 */
	async #upstreamGate(worktree: string, branch: string, head: string): Promise<GateOutcome | undefined> {
		const upstream = await this.#git(worktree, ["rev-parse", "--abbrev-ref", "--verify", "--quiet", "@{u}"]);
		const name = upstream.status === 0 ? upstream.stdout.trim() : "";
		if (name.length === 0) return undefined;
		const slash = name.indexOf("/");
		if (slash <= 0) return undefined;
		const remoteName = name.slice(0, slash);
		const remoteBranch = name.slice(slash + 1);
		// `origin/<branch>` was already asked and answered above.
		if (remoteName === "origin" && remoteBranch === branch) return undefined;
		const tip = await remoteTip((c, args) => this.#git(c, args), worktree, remoteBranch, remoteName);
		if (!tip.ok || !tip.sha) return undefined;
		if (tip.sha === head) return { ok: true, reason: "upstream" };
		return {
			ok: false,
			failure: {
				code: "unpushed",
				message: `${worktree} on ${branch}: local ${head.slice(0, 12)} != ${name} (${tip.sha.slice(0, 12)})`,
				fix: "keep the lease; push the branch, then retry teardown",
			},
		};
	}


	/**
	 * Is HEAD the tip of the job branch? Returns a **failure** when it is not, and
	 * `undefined` when all is well (so the caller reads as "stop here, or carry
	 * on").
	 *
	 * Measured (T29): `treehouse return` recycles the worktree — the next lease
	 * gets that same path, reset onto the base — while `refs/heads/<branch>`
	 * survives in the clone. So a commit that no branch points at becomes
	 * unreachable the moment the slot is reused, whatever the delivery. That is a
	 * different failure from "not pushed", and it deserves its own name.
	 */
	async #onJobBranch(worktree: string, branch: string, head: string): Promise<GateOutcome | undefined> {
		const ref = await this.#git(worktree, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
		const tip = ref.stdout.trim();
		if (ref.status !== 0 || tip.length === 0) {
			return {
				ok: false,
				failure: {
					code: "unreachable_work",
					message: `${worktree}: no local branch ${branch}, so HEAD ${head.slice(0, 12)} is reachable from nothing and is lost when the lease is reused`,
					fix: `keep the lease; put the work on ${branch} (git switch -c ${branch}), push it, then retry teardown`,
				},
			};
		}
		if (tip !== head) {
			return {
				ok: false,
				failure: {
					code: "unreachable_work",
					message: `${worktree}: HEAD ${head.slice(0, 12)} is not the tip of ${branch} (${tip.slice(0, 12)}) — a detached commit is lost when the lease is reused`,
					fix: `keep the lease; put the work on ${branch} (git switch ${branch} && git merge --ff-only ${head.slice(0, 12)}), push it, then retry teardown`,
				},
			};
		}
		return undefined;
	}

	/**
	 * The diff-review gate (cp-diffgate Stage C) — opt-in, and invisible to every
	 * job that did not opt in.
	 *
	 * Scope is deliberately narrow: a `kind:ship` job whose pipeline record carries
	 * `review.enabled === true`. A job with no pipeline record, or one whose record
	 * has no `review` block, never reaches the first `existsSync` here and tears
	 * down exactly as it did before this gate existed — verdict on disk or not.
	 * That is what keeps the gate from becoming a blocker nobody asked for.
	 *
	 * The review record is keyed by job id, passed in: a bound PR job's branch is
	 * the PR head, not its job id (`FleetRecord.bound_pr`), and `PipelineStore`
	 * needs only the home this `Teardown` already holds.
	 *
	 * Teardown proceeds when the latest `review-<n>.json` is `pass`, `escalate`/`flagged` with an
	 * **approved** second (diff) checkpoint, or a `policy` escalation whose es- id an operator-quoted
	 * cp_decide approved — a human saying "ship it anyway" is the only thing that clears an escalation,
	 * because evidence is not authorization and neither is its absence.
	 *
	 * Returns `undefined` when there is nothing to refuse (out of scope, or the
	 * review cleared), so the caller reads as "carry on, or stop here".
	 */
	async #reviewGate(worktree: string, branch: string): Promise<GateOutcome | undefined> {
		const home = this.#options.home;
		const pipeline = new PipelineStore(home).findByShipId(branch);
		if (pipeline?.review?.enabled !== true) return undefined;

		const head = (await this.#git(worktree, ["rev-parse", "HEAD"])).stdout.trim();
		const job = this.#options.fleet.get(branch); // jje.3: the one approved final-fix head clears the same hold
		if (head && job && (resolveFinalFix(home, job, head).state === "accepted" || capOverrideApproved(home, job, head))) return undefined;
		const latest = (head ? readReviewPassVerdict(home, branch, head) : undefined) ?? this.#latestReview(branch);
		if (!latest) {
			return {
				ok: false,
				failure: {
					code: "review_missing",
					message: `${branch} opted into diff review (pipeline ${pipeline.research_id}) and no review verdict exists`,
					fix: `keep the lease; run cp_review ${branch}, then retry teardown`,
				},
			};
		}

		// "Has the code changed since the verdict?" — asked before the verdict's own
		// value, because a pass on some other commit is not a pass on this one.
		if (head.length > 0 && latest.head_sha !== head) {
			return {
				ok: false,
				failure: {
					code: "review_pending",
					message: `${branch}: diff review attempt ${latest.attempt} judged ${latest.head_sha.slice(0, 12)}, but HEAD is ${head.slice(0, 12)}`,
					fix: `keep the lease; the branch moved since it was reviewed — run cp_review ${branch} again, then retry teardown`,
				},
			};
		}

		if (latest.diff_stat.truncated) {
			return { ok: false, failure: { code: "review_escalated", message: `${branch}: diff review attempt ${latest.attempt} has a truncated subject — omitted hunks are never review evidence`, fix: "keep the lease; stage smaller PRs and cp_review each head, then retry teardown" } };
		}
		if (latest.verdict === "pass") return undefined;

		if (latest.verdict === "revise") {
			return {
				ok: false,
				failure: {
					code: "review_pending",
					message: `${branch}: diff review attempt ${latest.attempt} asked for revisions and none has been reviewed since`,
					fix: `keep the lease; land the revisions on ${branch}, push, run cp_review ${branch} again, then retry teardown`,
				},
			};
		}

		// escalate/operational is an unfinished review, not a judgment about the
		// diff: the reviewer faulted, so the answer is another attempt.
		if (latest.cause === "operational") {
			return {
				ok: false,
				failure: {
					code: "review_pending",
					message: `${branch}: diff review attempt ${latest.attempt} escalated operationally — nothing was judged`,
					fix: `keep the lease; run cp_review ${branch} again (it picks a different model), then retry teardown`,
				},
			};
		}

		// A flagged escalate is the one an operator can clear: the reviewer found the
		// diff sound apart from the flags it is required to raise.
		if (latest.cause === "flagged" && this.#diffCheckpointApproved(branch)) return undefined;
		if (latest.cause === "policy" && policyEscalationApproved(home, branch, head)) return undefined;

		return {
			ok: false,
			failure: {
				code: "review_escalated",
				message: `${branch}: diff review attempt ${latest.attempt} escalated (cause: ${latest.cause ?? "none"}) and no approval clears it`,
				fix: `keep the lease; this is the operator's call — have the escalation authorized (the diff checkpoint for ${branch}, or cp_decide with an operator quote on the policy escalation's es- id) or fix the diff and run cp_review ${branch} again, then retry teardown`,
			},
		};
	}

	/**
	 * The last `state/runs/<job-id>/review-<n>.json`, by attempt. Read here rather
	 * than through `readPriorAttempts` so a corrupt file is a **refusal** (no
	 * verdict is readable, so none has been given) instead of an exception thrown
	 * out of a gate whose whole contract is to keep everything and name the fix.
	 */
	#latestReview(jobId: string, max = 32): DiffVerdict | undefined {
		let latest: DiffVerdict | undefined;
		for (let attempt = 1; attempt <= max; attempt += 1) {
			const file = join(this.#options.home, paths.reviewFile(jobId, attempt));
			if (!existsSync(file)) break;
			let raw: unknown;
			try {
				raw = JSON.parse(readFileSync(file, "utf8"));
			} catch {
				break;
			}
			const parsed = validate<DiffVerdict>(DiffVerdictSchema, raw);
			if (!parsed.ok) break;
			latest = parsed.value;
		}
		return latest;
	}

	/** The second, post-diff authorization: `state/checkpoints/<ship-id>.diff.json`. */
	#diffCheckpointApproved(jobId: string): boolean {
		const file = join(this.#options.home, paths.checkpointFile(jobId, "diff"));
		if (!existsSync(file)) return false;
		try {
			const parsed = validate<Checkpoint>(CheckpointSchema, JSON.parse(readFileSync(file, "utf8")));
			return parsed.ok && parsed.value.decision === "approved";
		} catch {
			return false;
		}
	}


	async #defaultBase(cwd: string): Promise<string> {
		return resolveDefaultBase((c, args) => this.#git(c, args), cwd);
	}

	async #git(cwd: string, args: readonly string[], options?: { timeoutMs?: number }) {
		const custom = this.#options.git;
		if (custom) return custom(cwd, args, options);
		return defaultGit(cwd, args, options);
	}

	/** Startup retry (CommandPost.reconcile) of research ledger closes a crash or a failure left open; never throws. */
	async retryLedgerCloses(): Promise<LedgerCloseOutcome> {
		try {
			const done = this.#options.fleet.list({ phase: "done", kind: "research" });
			return await closeResearchLedgers(this.#options.home, done, this.#options.ledger, this.#options.journal);
		} catch (error) {
			const detail = (error instanceof Error ? error.message : String(error)).split("\n")[0];
			this.#options.journal?.({ id: "ledger-close-failed:startup", kind: "recovery",
				content: `startup ledger-close retry failed — ${detail}\n  next: cp_teardown <job> retries one job's close, or cp_job close <job> with a reason.` });
			return { closed: [], failed: [] };
		}
	}
}

function isDirectory(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}
