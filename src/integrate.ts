/**
 * `cp_integrate`: the merge sequence as a resumable, parent-owned state machine (cp-uug); at most one mutating step per
 * call. Its gates, holds, authority, rescue refs and main-red pause are specified in docs/contracts.md, Integration.
 */

import { cooperativeDelivery, retireContributions, verifyDelivery } from "./delivery-proof.ts";
import { execFile } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import {
	AWAITING_DECISION_MAX_CHARS,
	type DiffVerdict,
	DiffVerdictSchema,
	type IntegrationNext,
	type IntegrationRecord,
	IntegrationRecordSchema,
	type IntegrationStep,
	INTEGRATE_MAX_RESOLVE,
	isoTimestamp,
	type MergeAuthority,
	type MergeStrategy,
	paths,
	REVIEW_MAX_ATTEMPTS,
	SALVAGE_PRUNE_MAX,
	SALVAGE_REF_PREFIX,
	SCHEMA_VERSION,
	validate,
} from "./contracts.ts";
import { awaitingId } from "./awaiting.ts";
import { noteCombinedMove } from "./combined-receipts.ts";
import { combinedGate, featureStep } from "./combined-validation.ts";
import { readLiveReport } from "./supersede.ts";
import { CheckpointStore } from "./checkpoint.ts";
import { type CiConfiguredVerdict, ghWorkflowsArgs, readCiConfigured } from "./ci-configured.ts";
import { CI_READ_NEEDED, CI_UNREADABLE_LABEL, ciReadDenied } from "./ci-access.ts";
import type { InfraRerunInput, InfraRerunOutcome } from "./ci-infra-rerun.ts";
import type { FleetStore } from "./fleet.ts";
import { branchHolder } from "./pr-bind.ts";
import { finalFixGate, finalFixMergeRefusal, voidCapOverrides } from "./final-fix.ts";
import { atomicWriteJson } from "./json-store.ts";
import { IntegrationHolds } from "./integration-hold.ts";
import { advanceHeld } from "./integrate-held.ts";
import { firstLine, hexSha, readsDraft, readyOnce } from "./integrate-ready.ts";
import { GITLAB_HELD_LEAD, observeGitlabMr } from "./integrate-gitlab.ts";
import { changeRequestObserver, projectForge } from "./forge-runtime.ts";
import { parseChangeRequestUrl } from "./forge-url.ts";
import type { ForgeObserver } from "./forges/adapter.ts";
import { type HandoffPort, reviewThenHandoff } from "./human-handoff.ts";
import { ghCiRuns, readCiForHead, readReviewPassVerdict, shaMatches } from "./merge-ask.ts";
import { type ActionsRun, readOlderBranchRuns, retryTransientRead, statusRunner } from "./actions-ci.ts";
import { requiredCheckGate } from "./required-checks.ts";
import { ciRunRef, formatRunRef } from "./ci-run-ref.ts";
import { readDrain } from "./drain.ts";
import { MAIN_RED_MOVED, type MainCiScope, mainRedHold, readMainTipRuns } from "./main-ci.ts";
import {
	type BranchRule,
	evaluateMergePermission,
	ghBranchRulesArgs,
	type MergePermissionVerdict,
	parseBranchRules,
	rulesRequireUpToDate,
} from "./merge-permission.ts";
import type { CommandRunner, MergeStore, RecordMergeResult } from "./merges.ts";
import { EscalationStore, raiseMergeRefused } from "./escalation.ts";
import type { RunRegistry } from "./runs.ts";
import type { TeardownResult } from "./teardown.ts";
import { readReviewMergeWindow } from "./review-merge-window.ts";
import { policyReviewHold } from "./review-policy-escalation.ts";

/**
 * Just enough of `AwaitingStore` for the "merge pending" reminder (cp-e0c).
 * Injected as a thunk (not a value) because the composition root builds the
 * integrator before the awaiting store; declared as `type: "approval"`, never
 * `"authorization"` — a reminder is answerable and withdrawable, not a
 * checkpoint.
 */
export interface AwaitingLike {
	declareGated(input: {
		type: "approval";
		decision: string;
		why: string;
		blocks: string;
		job_id?: string;
		subject?: string;
		options?: string[];
	}): Promise<{ item: { id: string }; raised: boolean }>;
	withdraw(id: string): Promise<unknown>;
}

export class IntegrateError extends Error {}

/** The `gh pr view --json` fields this module asks for, and nothing else. */
export const GH_PR_INTEGRATION_FIELDS = [
	"number",
	"url",
	"state",
	"mergeable",
	"mergeStateStatus",
	"headRefName",
	"headRefOid",
	"baseRefName",
	"reviewDecision",
	"isDraft",
	"autoMergeRequest",
] as const;

interface GhPrView {
	number?: number;
	url?: string;
	state?: string;
	mergeable?: string;
	mergeStateStatus?: string;
	headRefName?: string;
	headRefOid?: string;
	baseRefName?: string;
	reviewDecision?: string;
	isDraft?: boolean;
	autoMergeRequest?: unknown;
}

/** Just enough of `Teardown` to run the gate; injected so tests stay hermetic. */
export interface TeardownLike {
	teardown(jobId: string, options?: { force?: boolean }): Promise<TeardownResult>;
}

/** Just enough of `Ledger` to close one issue with a reason. */
export interface LedgerLike {
	close(id: string, reason: string): Promise<unknown>;
	show?(id: string): Promise<{ status: string; close_reason?: string }>;
}

/** `cp_send`, as the one call this module makes on it; `superseded` is the filed generation it reopened, if any. */
export type IntegrateSender = (jobId: string, message: string, options?: { finalFix?: true; repairStage?: "ci" | "conflict" }) => Promise<{ receipt: string; error?: string; superseded?: number }>;

export interface IntegratorOptions {
	home: string;
	fleet: FleetStore;
	merges: MergeStore;
	teardown: TeardownLike;
	/** Built per call by the caller, like every other ledger consumer. */
	ledger: () => LedgerLike;
	/** Where `gh` and `git` run: the job's canonical project clone, resolved by
	 * the caller (which knows the registry and the worktree fallback). */
	projectDir: (project: string, worktree: string) => string;
	runs?: RunRegistry;
	/** Promote the job's own implementer. Absent means "cannot resolve, surface". */
	send?: IntegrateSender;
	/** Injected so tests never touch a real `gh` or `git`. */
	run?: CommandRunner;
	/** Forge PR 3: the observer for a GitLab MR ref (tests); defaults to the job project's forge. */
	observer?: (ref: string, cwd: string) => ForgeObserver;
	now?: () => Date;
	/**
	 * The "merge pending" reminder (cp-e0c). A thunk because the composition root
	 * builds `AwaitingStore` after this module. Absent means the reminder is
	 * skipped — the merge is still never forced either way.
	 */
	awaiting?: () => AwaitingLike;
	handoff?: HandoffPort;
	/** unload-parent PR2: one rerun of an infra-only failure (src/ci-infra-rerun.ts); absent resolves every red head. */
	infraRerun?: (input: InfraRerunInput) => Promise<InfraRerunOutcome | undefined>;
	/** k52/cp-oc0m: whether a main-CI latch for this project is enforced (active mandate + readable gh login); absent fails open. */
	mainCiScope?: (project: string) => Promise<MainCiScope>;
}

export interface IntegrateRequest {
	jobId: string;
	/** PR url or number. Defaults to the job's own `pr` receipt. */
	pr?: string;
	/** Recorded on the receipt. This repo squash-merges everything. */
	strategy?: MergeStrategy;
	/** The branch a PR must be merged into for the base to count as current. */
	base?: string;
}

export interface IntegrateResult {
	job_id: string;
	branch: string;
	step: IntegrationStep;
	next: IntegrationNext;
	/** What was observed, in the order it was observed. Headlines only. */
	facts: string[];
	/** One operator-facing line. */
	reason: string;
	record: IntegrationRecord;
	pr_url?: string;
	head_sha?: string;
	review_resume_at?: string; // transient deadline, derived from the durable review pass
	/** Present when this call recorded (or re-read) the merge receipt. */
	merge?: RecordMergeResult;
	/** Present when this call ran the teardown gate. */
	teardown?: TeardownResult;
	/** Present when this call promoted the implementer. */
	resolve_receipt?: string;
	resolve_error?: string;
	/** The three end-state facts §Decision 6 asks the parent to check. */
	end_state?: EndState;
}

/**
 * The parent's whole verification after delegation: a record that could only
 * exist if the sequence happened. Cheap local reads, no network.
 */
export interface EndState {
	/** `state/runs/<job-id>/merge.json` exists and validates. */
	merge_receipt: boolean;
	/** Fleet: `phase: done`, `closed_reason: gated` (never `forced`), pr receipt `merged`. */
	fleet_done: boolean;
	closed_reason?: string;
	pr_receipt_status?: string;
	/** The job was closed with a reason by this tool. */
	br_closed: boolean;
}

const DEFAULT_BASE = "main";

export class Integrator {
	readonly #options: IntegratorOptions;
	readonly #resolving = new Set<string>();

	constructor(options: IntegratorOptions) {
		this.#options = options;
	}

	/** True while this integrator is promoting the job's implementer (HeldRelease never releases it then). */
	promoting(jobId: string): boolean {
		return this.#resolving.has(jobId);
	}

	file(jobId: string): string {
		return join(this.#options.home, paths.integrationFile(jobId));
	}

	/** The record, or `undefined`. Total: an unreadable file is "no record". */
	get(jobId: string): IntegrationRecord | undefined {
		let file: string;
		try {
			file = this.file(jobId);
		} catch {
			return undefined;
		}
		if (!existsSync(file)) return undefined;
		try {
			const parsed = validate<IntegrationRecord>(IntegrationRecordSchema, JSON.parse(readFileSync(file, "utf8")));
			return parsed.ok ? parsed.value : undefined;
		} catch {
			return undefined;
		}
	}

	/**
	 * One step, chosen from facts. Never throws for an operational reason: a
	 * `gh` that 403s, a missing binary and a refused teardown all end in a
	 * recorded step with a `next` the caller can act on, because a tool that
	 * throws out of the middle of a merge leaves nobody able to say what state
	 * the merge is in. Contract violations (an unknown job, a job that is not a
	 * `delivery:pr` ship job) still throw: those are caller errors, and nothing
	 * has been touched.
	 */
	async advance(request: IntegrateRequest): Promise<IntegrateResult> {
		return featureStep(this.#options.home, request.jobId, () => this.#advance(request));
	}

	async #advance(request: IntegrateRequest): Promise<IntegrateResult> {
		const { fleet } = this.#options;
		const jobId = request.jobId;
		const record = fleet.get(jobId);
		if (!record) {
			throw new IntegrateError(`no fleet record for ${jobId} — integration is a step in a job this home dispatched`);
		}
		if (record.kind !== "ship" || record.delivery !== "pr") {
			throw new IntegrateError(
				`${jobId} is ${record.kind}/${record.delivery}; cp_integrate merges a delivery:pr ship job's PR and nothing else`,
			);
		}
		const branch = record.branch;
		const cwd = this.#options.projectDir(record.project, record.worktree);
		const facts: string[] = [];
		const target = record.bound_pr?.base ?? record.base;
		if (target && request.base?.trim() && target !== request.base.trim()) {
			return this.#write({ jobId, branch, step: "start", next: "surface", facts, reason: "Authorized target is " + target + ". Refusing conflicting base." });
		}
		if (target) request = { ...request, base: target };
		// Parked: its worktree may be another job's; the batched watch (awaiting-merge-exits.ts) finishes the merge.
		if (record.phase === "awaiting_merge") return this.#write({ jobId, branch, step: "start", next: "wait", facts: [`${jobId} is parked with the team; nothing is touched here`], ...(record.awaiting_merge ? { prUrl: record.awaiting_merge.pr_url } : {}), reason: `${jobId} waits on a team merge: the awaiting_merge watch observes the PR and closes the job without a worktree` });
		// Held entry admits only the existing bounded CI repair; all integration stays paused.
		const hold = this.#readHold(jobId);
		const pr = request.pr?.trim() || prUrlFromReceipts(record.receipts) || branch;
		const forge = projectForge(this.#options.home, record.project);
		const gitlab = parseChangeRequestUrl(pr)?.kind === "gitlab" || (forge?.ok === true && forge.repository.kind === "gitlab");
		if (hold && gitlab) return this.#heldResult(jobId, branch, hold, { facts, prUrl: pr, lead: GITLAB_HELD_LEAD });
		if (hold) return advanceHeld({ jobId, record, cwd, pr, hold }, {
			view: (pr) => this.#viewPr(cwd, pr), run: (dir, bin, args, opts) => this.#run(dir, bin, args, opts),
			merged: () => this.#options.merges.get(jobId), hold: () => this.#readHold(jobId),
			fleet: () => fleet.get(jobId), promoting: () => this.promoting(jobId),
			blocked: (seen) => this.#deliveryBlocked({ jobId, branch, facts: seen.facts, prUrl: seen.prUrl, head: seen.headSha }),
			hazard: () => this.#worktreeHazard(record.worktree),
			wait: (fresh, seen) => this.#heldResult(jobId, branch, fresh, seen),
			surface: (seen, reason) => this.#write({ jobId, branch, step: "ci", next: "surface", ...seen, reason }),
			message: (prUrl, reason) => ciFailedMessage({ jobId, branch, prUrl, reason }),
			resolve: (repair) => this.#resolve({ jobId, branch, step: "ci", ...repair }),
		});

		// --- the fast path: already recorded merged, so only the tail is left ---
		const receipt = this.#options.merges.get(jobId);
		if (receipt) {
			facts.push(`merge receipt: ${receipt.pr_url} merged as ${receipt.merge_commit_sha.slice(0, 12)}`);
			// A base that contradicts the receipt would aim the sync proof at the wrong branch: stop before anything moves.
			if (request.base?.trim() && receipt.base_branch && request.base.trim() !== receipt.base_branch) {
				return this.#write({ jobId, branch, step: "start", next: "surface", facts, prUrl: receipt.pr_url, reason: `${jobId}: the merge receipt says ${receipt.pr_url} landed on ${receipt.base_branch}, not ${request.base.trim()}. Nothing was touched; re-run without base.` });
			}
			// No forge read on this path: the receipt's own base, then the request's, then `main`.
			return this.#finish({ jobId, branch, cwd, facts, prUrl: receipt.pr_url, headSha: receipt.head_sha, ...(receipt.base_branch ? { base: receipt.base_branch } : {}), gitlab, request });
		}

		// Forge PR 3: a GitLab MR is observed, never merged; only a merged MR reaches the tail.
		if (gitlab) {
			const mr = await observeGitlabMr({ jobId, branch, pr, observer: (this.#options.observer ?? ((ref, at) => changeRequestObserver(this.#options.home, record.project, ref, { run: (dir, bin, args) => this.#run(dir, bin, args), cwd: at })))(pr, cwd) });
			noteCombinedMove(this.#options.home, jobId, mr.head, mr.base);
			if (target && (mr.merged || mr.open) && mr.base !== target) return this.#write({ jobId, branch, step: "start", next: "surface", facts, reason: "MR is outside authorized target " + target });
			if (mr.merged) return this.#finish({ jobId, branch, cwd, facts: [...facts, mr.fact], prUrl: mr.prUrl, ...(mr.head ? { headSha: mr.head } : {}), base: mr.base, gitlab, request });
			if (mr.open) {
				if (!mr.head || !mr.prUrl) return this.#write({ jobId, branch, step: "start", next: "surface", facts, reason: "Cannot verify open MR head" });
				const stop = await this.#combined({ jobId, branch, head: mr.head, prUrl: mr.prUrl, facts });
				if (stop) return stop;
			}
			return this.#write({ jobId, branch, step: "start", next: mr.next, facts: [...facts, ...mr.facts], ...(mr.prUrl ? { prUrl: mr.prUrl } : {}), ...(mr.head ? { headSha: mr.head } : {}), reason: mr.reason });
		}

		// --- the PR, as GitHub reports it --------------------------------------
		const view = await this.#viewPr(cwd, pr);
		if (!view.ok) {
			return this.#write({
				jobId,
				branch,
				step: "start",
				next: view.next,
				facts: [...facts, view.detail],
				reason: view.reason,
			});
		}
		const state = (view.value.state ?? "").toUpperCase();
		const prUrl = view.value.url ?? pr;
		// Keep malformed forge values out of schema-bound checkpoint names.
		const head = hexSha(view.value.headRefOid);
		noteCombinedMove(this.#options.home, jobId, head, view.value.baseRefName);
		facts.push(`gh: ${prUrl} is ${state || "in an unknown state"}${head ? ` at ${head.slice(0, 12)}` : ""}`);

		if (target && target !== view.value.baseRefName) {
			return this.#write({ jobId, branch, step: "start", next: "surface", facts, prUrl, reason: "PR target changed or unavailable. Restore authorized target " + target });
		}
		if (view.value.headRefName && view.value.headRefName !== branch) {
			return this.#write({
				jobId,
				branch,
				step: "start",
				next: "surface",
				facts,
				...(prUrl ? { prUrl } : {}),
				reason:
					`${prUrl} merges ${view.value.headRefName}, but ${jobId}'s branch is ${branch} — that PR is not this ` +
					"job's delivery, so nothing was touched. Pass the right PR, or fix the fleet record.",
			});
		}

		// Merged already (by us on an earlier call, or by a human meanwhile): the
		// receipt is the observer either way, so this is a jump, not an error.
		if (state === "MERGED") {
			return this.#finish({
				jobId,
				branch,
				cwd,
				facts,
				prUrl,
				...(head ? { headSha: head } : {}),
				...(view.value.baseRefName?.trim() ? { base: view.value.baseRefName.trim() } : {}),
				request,
			});
		}
		if (state === "CLOSED") {
			return this.#write({
				jobId,
				branch,
				step: "start",
				next: "surface",
				facts,
				prUrl,
				...(head ? { headSha: head } : {}),
				reason:
					`${prUrl} is closed and was never merged. Nothing was recorded and nothing was torn down — ` +
					"reopen it, or decide with the operator whether this job is dropped.",
			});
		}

		if (head) voidCapOverrides(this.#options.home, jobId, head); // any observed move voids other heads' cap overrides
		const deliveryBlocked = this.#deliveryBlocked({ jobId, branch, facts, prUrl, ...(head ? { head } : {}) });
		if (deliveryBlocked) return deliveryBlocked;

		// --- open: hazards, freshness, conflict, CI, authorization, merge ------
		const hazard = await this.#worktreeHazard(record.worktree);
		if (hazard) {
			return this.#write({
				jobId,
				branch,
				step: "start",
				next: "surface",
				facts: [...facts, hazard],
				prUrl,
				...(head ? { headSha: head } : {}),
				reason: `${jobId}: ${hazard}. Nothing is automated over a half-finished rebase — finish or abort it first.`,
			});
		}

		// An explicit base wins; otherwise follow the PR's actual target.
		const base = request.base?.trim() || view.value.baseRefName?.trim() || DEFAULT_BASE;

		const mergeable = (view.value.mergeable ?? "").toUpperCase();
		if (mergeable === "CONFLICTING") {
			return this.#resolve({
				jobId,
				branch,
				step: "conflict",
				facts: [...facts, `gh: mergeable=CONFLICTING against ${base}`],
				prUrl,
				...(head ? { headSha: head } : {}),
				message: conflictMessage({ jobId, branch, prUrl, base }),
				reason: `${jobId}: ${prUrl} conflicts with ${base}`,
			});
		}

		// Update a stale base only when GitHub requires it.
		if (!head) {
			return this.#write({
				jobId,
				branch,
				step: "ci",
				next: "retry",
				facts: [...facts, "gh reported no head commit for this PR"],
				prUrl,
				reason: `${jobId}: gh reported no head commit for ${prUrl}, so there is no sha to verify CI or an approval against.`,
			});
		}
		// Option B: a draft's PR jobs skip, so review and the one ready come before main-red or CI is read.
		if (readsDraft(view.value)) return (await this.#reviewRequired({ jobId, branch, facts, prUrl, head, cwd })) ?? this.#ready({ jobId, branch, facts, prUrl, head, cwd });
		const mainCiScope = async (): Promise<MainCiScope> => (await this.#options.mainCiScope?.(record.project)) ?? { enforce: false, reason: "no main-CI scope wired" };
		let observed: Promise<ActionsRun[]> | undefined;
		const readRuns = () => (observed ??= retryTransientRead((timeoutMs) => ghCiRuns({ cwd, timeoutMs, exec: statusRunner((dir, bin, args, opts) => this.#run(dir, bin, args, opts)) })(head)));
		const mainRed = await mainRedHold({ home: this.#options.home, project: record.project, branch, head, prUrl: view.value.url, ancestry: () => this.#ancestry(cwd, branch, "main"), runs: readRuns, scope: mainCiScope, tip: () => readMainTipRuns(cwd, statusRunner((dir, bin, args, opts) => this.#run(dir, bin, args, opts))) });
		if (mainRed.fact) facts.push(mainRed.fact); // k52: a red origin/main pauses every merge path below, the designated fix-forward excepted
		if (mainRed.hold) return this.#write({ jobId, branch, step: "merge", next: "wait", facts: [...facts, mainRed.hold], prUrl, headSha: head, reason: `${jobId}: ${mainRed.hold}` });
		const mainRedMoved = (siteFacts: string[]) => {
			const check = mainRed.changed();
			if (check.fact) siteFacts.push(check.fact);
			return check.moved ? this.#write({ jobId, branch, step: "merge", next: "wait", facts: [...siteFacts, MAIN_RED_MOVED], prUrl, headSha: head, reason: `${jobId}: ${MAIN_RED_MOVED}` }) : undefined;
		};

		// CI, for the head that would merge: every Actions run and attempt job on exactly that sha.
		let runsParsed: ActionsRun[];
		try {
			runsParsed = await readRuns();
		} catch (error) {
			const detail = (error as Error).message.slice(0, 300);
			return this.#write({
				jobId,
				branch,
				step: "ci",
				next: "retry",
				facts: [...facts, detail],
				prUrl,
				headSha: head,
				reason: `${jobId}: could not read CI for ${branch} (${ciReadDenied(detail) ? `${CI_UNREADABLE_LABEL}; needs ${CI_READ_NEEDED}` : detail}). Nothing was merged.`,
			});
		}
		const gate = await requiredCheckGate(cwd, (dir, bin, args) => this.#run(dir, bin, args), head, runsParsed);
		if (gate?.next === "wait" || gate?.next === "retry") return this.#write({ jobId, branch, step: "ci", next: gate.next, facts: [...facts, gate.reason], prUrl, headSha: head, reason: `${jobId}: ${gate.reason}. Nothing was merged.` });
		let ci: ReturnType<typeof readCiForHead> = gate
			? { action: gate.next === "green" ? "raise" : "refuse", ci: gate.next, head, reason: gate.reason }
			: readCiForHead({ branch, headSha: head, runs: runsParsed });
		const older = ci.ci === "unknown" && !runsParsed.length ? await readOlderBranchRuns({ cwd, exec: statusRunner((dir, bin, args, opts) => this.#run(dir, bin, args, opts)), branch, head }).catch((error: Error) => error) : [];
		if (older instanceof Error) facts.push(`ci: branch runs unreadable — ${older.message.slice(0, 200)}`);
		else if (older.length) ci = readCiForHead({ branch, headSha: head, runs: older });
		const failureRuns = gate?.next === "failed" ? gate.runs : runsParsed;
		const runRef = ci.ci === "failed" ? formatRunRef(ciRunRef(failureRuns, head, prUrl)) : "";
		facts.push(`ci: ${ci.ci} — ${ci.reason}${runRef}`);
		/** Set only when the repository itself answered "no workflows" (`src/ci-configured.ts`). */
		let noCi: CiConfiguredVerdict | undefined;
		if (ci.ci === "failed") {
			const rerun = await this.#options.infraRerun?.({ jobId, head, runs: failureRuns, cwd, run: (dir, bin, args, opts) => this.#run(dir, bin, args, opts), project: record.project, prUrl, base });
			if (rerun) facts.push(rerun.fact);
			if (rerun?.rerun || rerun?.wait) return this.#write({ jobId, branch, step: "ci", next: "wait", facts, prUrl, headSha: head, reason: `${jobId}: ${rerun.fact}. Nothing was merged; the new attempt's CI fact resumes this.` });
			return this.#resolve({
				jobId,
				branch,
				step: "ci",
				facts,
				prUrl,
				headSha: head,
				message: ciFailedMessage({ jobId, branch, prUrl, reason: ci.reason + runRef }),
				// cp-gmy's rule, restated as code: a red head is never a merge ask.
				reason: `${jobId}: ${ci.reason}. No merge, and no merge authorization was requested.`,
			});
		}
		if (ci.ci !== "green") {
			// cp-e0c/C7 and cp-no-ci-repo-derived: zero observable runs for this branch
			// is not a transient `retry`, and it is not one condition either. Ask the
			// repository what workflows it *has*, because "no runs" is what an
			// unreadable `gh` looks like too.
			if (ci.ci === "unknown" && runsParsed.length === 0) {
				const configured = readCiConfigured(await this.#run(cwd, "gh", ghWorkflowsArgs()));
				facts.push(`ci configuration: ${configured.state} (${configured.cause}) — ${configured.reason}`);
				if (configured.state !== "none" || older instanceof Error) {
					// (b) CI could not be read — runs may exist and may be red. The per-head
					// human checkpoint is the honest exit, exactly as before: an unreadable
					// signal is never permission.
					return this.#fallback({
						jobId,
						project: record.project,
						branch,
						facts,
						prUrl,
						head,
						evidence: [
							`no CI runs are observable for ${branch}`,
							configured.reason,
							"squash merge, head branch deleted only after teardown",
						],
						reasonPrefix: `${jobId}: no CI runs are observable for ${branch}, so cp_integrate cannot verify green on its own`,
						request,
						mainRedMoved,
						cwd,
					});
				}
				// (a) the repository has no CI configured, established positively: nothing
				// will ever run on this head, so there is no verdict to wait for and none
				// to ask a human to stand in for. Fall through to the repo-derived
				// permission read below — which still refuses everything the repository
				// itself refuses, and still surfaces that refusal as merge pending.
				noCi = configured;
			} else {
				return this.#write({
					jobId,
					branch,
					step: "ci",
					next: ci.ci === "unknown" ? "retry" : "wait",
					facts,
					prUrl,
					headSha: head,
					reason: `${jobId}: ${ci.reason}. Nothing was merged; call cp_integrate again once CI finishes on ${head.slice(0, 12)}.`,
				});
			}
		}
		const ciEvidence = noCi ? `no CI configured: ${noCi.reason}` : `CI ${ci.reason}`;

		// Permission, repo-derived (cp-e0c, answering cp-x7i): read whether GitHub
		// itself would take the merge unforced, re-reading `gh pr view` at the
		// latest possible moment (after CI is seen green) so the head comparison
		// below catches a force-push between the two reads.
		const permView = await this.#viewPr(cwd, pr);
		if (!permView.ok) {
			return this.#write({
				jobId,
				branch,
				step: "permit",
				next: permView.next,
				facts: [...facts, permView.detail],
				prUrl,
				headSha: head,
				reason: permView.reason,
			});
		}
		noteCombinedMove(this.#options.home, jobId, permView.value.headRefOid, permView.value.baseRefName);
		if (target && target !== permView.value.baseRefName) return this.#write({ jobId, branch, step: "permit", next: "surface", facts, prUrl, reason: "PR target changed during permission checks" });
		const permHead = hexSha(permView.value.headRefOid);
		if (!permHead || !shaMatches(permHead, head)) {
			return this.#write({
				jobId,
				branch,
				step: "permit",
				next: "wait",
				facts: [...facts, `head moved to ${permHead ?? "an unresolvable commit"} during the permission check`],
				prUrl,
				...(permHead ? { headSha: permHead } : { headSha: head }),
				reason: `${jobId}: the pushed head moved during the permission check. Nothing was merged; call cp_integrate again to re-verify CI on the new head.`,
			});
		}
		if (permView.value.autoMergeRequest) {
			return this.#write({
				jobId,
				branch,
				step: "permit",
				next: "surface",
				facts: [...facts, "auto-merge is armed on this PR"],
				prUrl,
				headSha: head,
				reason:
					`${jobId}: auto-merge is armed on ${prUrl}. cp_integrate never arms or relies on auto-merge — that would let ` +
					"GitHub merge it later, unattended, which is exactly the standing authority cp-x7i forbids. Disable it " +
					"(gh pr merge --disable-auto) and call cp_integrate again; nothing was re-issued.",
			});
		}

		const mergeStateStatus = (permView.value.mergeStateStatus ?? "").toUpperCase();
		let rules: readonly BranchRule[] | undefined;
		/** A readable rule requires an up-to-date branch, and git says it is not. */
		let ruleRequiresUpdate = false;
		if (mergeStateStatus === "BLOCKED") {
			const rulesResult = await this.#run(cwd, "gh", ghBranchRulesArgs(base));
			if (rulesResult.status === 0) rules = parseBranchRules(rulesResult.stdout);
			if (rulesRequireUpToDate(rules)) {
				// Unreadable ancestry (`undefined`) is never proof: no speculative rebase.
				const fresh = await this.#ancestry(cwd, branch, base);
				facts.push(
					`rules: ${base} requires up-to-date branches; origin/${base} is ${
						fresh === undefined ? "of unreadable ancestry to" : fresh ? "an ancestor of" : "not an ancestor of"
					} origin/${branch}`,
				);
				ruleRequiresUpdate = fresh === false;
			}
		}
		const verdict = evaluateMergePermission({
			branch,
			headSha: head,
			pr: {
				state: permView.value.state,
				isDraft: permView.value.isDraft,
				mergeable: permView.value.mergeable,
				mergeStateStatus: permView.value.mergeStateStatus,
				reviewDecision: permView.value.reviewDecision,
				headRefOid: permView.value.headRefOid,
				autoMergeRequest: permView.value.autoMergeRequest,
			},
			rules,
		});
		facts.push(`permission: ${verdict.permission}${verdict.cause ? ` (${verdict.cause})` : ""} — ${verdict.reason}`);
		this.#event(jobId, "integration_permitted", {
			step: "permit",
			permission: verdict.permission,
			cause: verdict.cause ?? null,
			merge_state_status: verdict.merge_state_status ?? null,
			review_decision: verdict.review_decision ?? null,
			head_sha: head,
		});
		// jje.5: an unreviewed draft is an intentional hold (next: review), never a merge-pending reminder.
		if (verdict.cause === "draft") return (await this.#reviewRequired({ jobId, branch, facts, prUrl, head, cwd })) ?? this.#ready({ jobId, branch, facts, prUrl, head, cwd });
		const handed = verdict.permission === "permitted" || verdict.permission === "pending" ? await this.#options.handoff?.({ jobId, branch, facts, prUrl, head, project: record.project, base: view.value.baseRefName?.trim() || undefined, at: "permit", verdict: ruleRequiresUpdate ? { ...verdict, cause: "behind" } : verdict, review: async () => (await this.#reviewRequired({ jobId, branch, facts, prUrl, head, cwd })) ?? this.#combined({ jobId, branch, facts, prUrl, head }), write: (w) => this.#write(w) }) : undefined;
		if (handed) return handed; // human_handoff: after green (or positively no) CI, before update-branch/retry/pending; a rule-required update counts as behind, as below

		if (verdict.permission === "pending" && (verdict.cause === "behind" || ruleRequiresUpdate)) {
			// `gh pr update-branch --rebase` is server-side: it advances
			// origin/<branch> without touching any worktree, which is what keeps this
			// from being a second writer in the clobber sense.
			const preserve = cooperativeDelivery(this.#options.home, jobId);
			const updated = await this.#run(cwd, "gh", ["pr", "update-branch", ...(preserve ? [] : ["--rebase"]), prUrl]);
			if (updated.status !== 0) {
				return this.#write({
					jobId,
					branch,
					step: "fresh",
					next: "retry",
					facts: [...facts, firstLine(updated)],
					prUrl,
					headSha: head,
					reason: `${jobId}: could not update ${prUrl} onto ${base} (${firstLine(updated)}). Nothing else was touched.`,
				});
			}
			voidCapOverrides(this.#options.home, jobId, null); // the update moved the head: no cap override survives it
			return this.#write({
				jobId,
				branch,
				step: "fresh",
				next: "advance",
				facts: [...facts, `updated ${prUrl} onto ${base} (server-side ${preserve ? "merge" : "rebase"})`],
				prUrl,
				// Deliberately *not* carrying the old head forward: the update moved it, so CI and cp_review must pass
				// again on the new commit. Reading the new head is the next call's first job.
				reason:
					`${jobId}: GitHub requires ${prUrl} to be up to date with ${base}, so it was updated server-side. Its head ` +
					"moved: CI and cp_review must pass on the new commit. Call cp_integrate again.",
			});
		}

		if (verdict.permission === "retry") {
			return this.#write({
				jobId,
				branch,
				step: "permit",
				next: "retry",
				facts,
				prUrl,
				headSha: head,
				reason: `${jobId}: ${verdict.reason} Nothing was merged; call cp_integrate again.`,
			});
		}
		if (verdict.permission === "pending") {
			// The repository itself refuses this merge (cp-x7i): never forced, no
			// checkpoint minted — only a reminder that the merge is pending on the
			// repo's own rules, exactly what the operator asked for.
			await this.#remind(jobId, prUrl, verdict);
			return this.#write({
				jobId,
				branch,
				step: "permit",
				next: "surface",
				facts,
				prUrl,
				headSha: head,
				reason: `${jobId}: ${prUrl} is ready but GitHub will not take the merge yet — ${verdict.reason}`,
			});
		}
		if (verdict.permission === "unreadable") {
			// This home cannot read whether the repo permits the merge: the named
			// fallback is the per-head human checkpoint, exactly as it worked before
			// this rule existed.
			return this.#fallback({
				jobId,
				project: record.project,
				branch,
				facts,
				prUrl,
				head,
				evidence: [
					`currency of ${branch} with ${base} not verified (GitHub's merge verdict is unreadable)`,
					ciEvidence,
					verdict.reason,
					"squash merge, head branch deleted only after teardown",
				],
				reasonPrefix: `${jobId}: ${verdict.reason}`,
				request,
				mainRedMoved,
				cwd,
			});
		}

		const blocked = await this.#reviewRequired({ jobId, branch, facts, prUrl, head, cwd });
		if (blocked) return blocked;

		// permitted: withdraw any open "merge pending" reminder, then merge.
		// Teardown needs the remote branch to prove publication.
		await this.#withdrawReminder(jobId, prUrl);
		const authority: MergeAuthority = {
			kind: "repo_derived",
			head_sha: head,
			...(verdict.merge_state_status ? { merge_state_status: verdict.merge_state_status } : {}),
			...(verdict.review_decision ? { review_decision: verdict.review_decision } : {}),
			...(rules ? { rules_source: `gh api repos/{owner}/{repo}/rules/branches/${base}`, rules: rules.map((rule) => rule.type) } : {}),
			decided_at: isoTimestamp(this.#now()),
		};
		const strategy: MergeStrategy = request.strategy ?? "squash";
		const combined = await this.#combined({ jobId, branch, facts, prUrl, head });
		if (combined) return combined;
		const window = this.#reviewWindowWait({ jobId, branch, facts, prUrl, head });
		if (window) return window;
		const targetCheck = await this.#targetCheck(jobId, branch, cwd, facts, prUrl, head);
		if (targetCheck) return targetCheck;
		const heldBeforeMerge = this.#readHold(jobId);
		if (heldBeforeMerge) return this.#heldResult(jobId, branch, heldBeforeMerge, { facts, prUrl, headSha: head });
		const blockedBeforeMerge = this.#deliveryBlocked({ jobId, branch, facts, prUrl, head }) ?? mainRedMoved(facts);
		if (blockedBeforeMerge) return blockedBeforeMerge;
		const merged = await this.#run(cwd, "gh", [
			"pr", "merge", prUrl, `--${strategy === "unknown" ? "squash" : strategy}`, "--match-head-commit", head,
		]);
		if (merged.status !== 0) {
			return this.#write({
				jobId,
				branch,
				step: "merge",
				next: "retry",
				facts: [...facts, firstLine(merged)],
				prUrl,
				headSha: head,
				reason: `${jobId}: gh refused to merge ${prUrl} (${firstLine(merged)}). Nothing was recorded.`,
			});
		}
		this.#event(jobId, "integration_advanced", { step: "merge", pr_url: prUrl, head_sha: head, strategy });
		return this.#write({
			jobId,
			branch,
			step: "merge",
			next: "advance",
			facts: [...facts, `merged ${prUrl} (${strategy}, head branch kept for teardown)`],
			prUrl,
			headSha: head,
			mergeAuthority: authority,
			reason: `${jobId}: ${prUrl} merged. Call cp_integrate again to record the receipt, tear down and close.`,
		});
	}

	/** No passing `cp_review` on this head (or a recorded patch-equivalent) → stop, mutate nothing. */
	async #reviewRequired(input: {
		jobId: string;
		branch: string;
		facts: string[];
		prUrl: string;
		head: string;
		cwd: string;
	}): Promise<IntegrateResult | undefined> {
		const { jobId, branch, facts, prUrl, head } = input;
		const cleared = async () => {
			try {
				await verifyDelivery(this.#options.home, this.#options.fleet, jobId, head);
			} catch (error) {
				return this.#write({ jobId, branch, step: "review", next: "surface", facts, prUrl, headSha: head, reason: (error as Error).message });
			}
		};
		const pass = readReviewPassVerdict(this.#options.home, jobId, head);
		const job = this.#options.fleet.get(jobId);
		const target = job?.bound_pr?.base ?? job?.base;
		if (pass && (!target || pass.target_branch === target || (!pass.target_branch && !job?.base && !job?.bound_pr?.head_sha))) return cleared();
		if (this.#flaggedDiffAuthorized(jobId, head, target)) return cleared();
		const short = head.slice(0, 12);
		const common = { jobId, branch, step: "review" as const, prUrl, headSha: head };
		// jje.3: at the cap, one operator-approved final fix is the only exit, never a sixth review.
		const git = (args: readonly string[]) => this.#run(input.cwd, "git", args);
		const fix = job ? await finalFixGate(this.#options.home, { job, head, prUrl, facts, now: this.#now(), ...(this.#options.send ? { send: this.#options.send } : {}), reread: () => this.#options.fleet.get(jobId), git }) : undefined;
		if (fix && "admitted" in fix) return cleared();
		const promoted = fix?.promoted;
		if (promoted) this.#event(jobId, "integration_advanced", { step: "review", final_fix: "promoted", capped_head: promoted.capped_head, fix_generation: promoted.fix_generation, decided_by: promoted.decided_by });
		if (fix) return this.#write({ ...common, next: fix.next, facts: [...facts, fix.fact], reason: fix.reason, ...(fix.resolveError ? { resolveError: fix.resolveError } : {}) });
		const policy = await policyReviewHold(this.#options.home, { jobId, head, facts });
		if (policy) return policy === "accepted" ? cleared() : this.#write({ ...common, ...policy });
		return this.#write({
			...common,
			next: "review",
			facts: [...facts, `review: no pass on ${short}`],
			reason: `${jobId}: no passing cp_review on ${short}. Run cp_review on that head, or authorize a flagged escalate via the diff checkpoint; never re-review an unchanged one. Nothing was merged.`,
		});
	}

	async #targetCheck(jobId: string, branch: string, cwd: string, facts: string[], prUrl: string, head: string) {
		const record = this.#options.fleet.get(jobId);
		if (!record) return this.#write({ jobId, branch, step: "permit", next: "surface", facts, prUrl, reason: jobId + " cannot be revalidated at merge issuance. The fleet record is missing." });
		const target = record.bound_pr?.base ?? record.base;
		if (!target) return undefined;
		const fresh = await this.#viewPr(cwd, prUrl);
		if (fresh.ok) noteCombinedMove(this.#options.home, jobId, fresh.value.headRefOid, fresh.value.baseRefName);
		if (fresh.ok && fresh.value.baseRefName === target && fresh.value.headRefName === branch && fresh.value.headRefOid === head) return undefined;
		return this.#write({ jobId, branch, step: "permit", next: "surface", facts, prUrl, reason: "Unable to verify reviewed head and target " + target + " immediately before merge" });
	}

	async #ready(input: { jobId: string; branch: string; facts: string[]; prUrl: string; head: string; cwd: string }): Promise<IntegrateResult> {
		const { jobId, prUrl, head } = input;
		const job = this.#options.fleet.get(jobId);
		const out = await readyOnce({ ...input, target: job?.bound_pr?.base ?? job?.base }, { gh: (args) => this.#run(input.cwd, "gh", args), view: () => this.#viewPr(input.cwd, prUrl), held: () => this.#readHold(jobId) });
		if ("hold" in out) return this.#heldResult(jobId, input.branch, out.hold, { facts: input.facts, prUrl, headSha: head });
		if (out.ready) this.#event(jobId, "integration_advanced", { step: "ready", pr_url: prUrl, head_sha: head, undone: out.ready.undone });
		return this.#write({ jobId, branch: input.branch, step: "permit", next: out.next, facts: [...input.facts, out.fact], prUrl, headSha: out.headSha ?? head, reason: `${jobId}: ${out.fact}. ${out.next === "advance" ? "Call cp_integrate again: CI and merge permission are re-read before any merge." : "Nothing was merged and nothing retries this."}` });
	}

	/** Teardown's clearance: a complete-subject `escalate`/`flagged` on this head plus an approved `kind: "diff"` checkpoint. */
	#flaggedDiffAuthorized(jobId: string, head: string, target?: string): boolean {
		const checkpoint = new CheckpointStore(this.#options.home, { kind: "diff" }).get(jobId);
		if (checkpoint?.decision !== "approved") return false;
		for (let attempt = REVIEW_MAX_ATTEMPTS; attempt >= 1; attempt -= 1) {
			const file = join(this.#options.home, paths.reviewFile(jobId, attempt));
			if (!existsSync(file)) continue;
			try {
				const parsed = validate<DiffVerdict>(DiffVerdictSchema, JSON.parse(readFileSync(file, "utf8")));
				if (!parsed.ok || !shaMatches(parsed.value.head_sha, head)) continue;
				return (!target || parsed.value.target_branch === target) && parsed.value.verdict === "escalate" && parsed.value.cause === "flagged" && !parsed.value.diff_stat.truncated;
			} catch {
				continue;
			}
		}
		return false;
	}

	/**
	 * The fallback path (cp-e0c): this home could not read whether the
	 * repository permits the merge — mergeStateStatus is unreadable, or the CI
	 * state could not be read at all for this branch. The per-head, per-PR human
	 * checkpoint survives exactly as it worked before this rule existed. An
	 * approved checkpoint here still never bypasses a repo refusal: this path is
	 * only reached when the repo's own verdict could not be read at all, never
	 * when it read `pending`.
	 *
	 * cp-no-ci-repo-derived narrowed the CI half of that: a repository that
	 * *positively* reports zero workflows never reaches here, because nothing
	 * will ever run on any head and there is no verdict for a human to stand in
	 * for. Only an **unreadable** CI configuration does.
	 */
	async #fallback(input: {
		jobId: string;
		project: string;
		branch: string;
		facts: string[];
		prUrl: string;
		head: string;
		evidence: string[];
		reasonPrefix: string;
		request: IntegrateRequest;
		cwd: string;
		mainRedMoved: (facts: string[]) => IntegrateResult | undefined;
	}): Promise<IntegrateResult> {
		const { jobId, branch, facts, prUrl, head, request, cwd } = input;
		const held = await reviewThenHandoff(() => this.#reviewRequired({ jobId, branch, facts, prUrl, head, cwd }), this.#options.handoff, { jobId, branch, facts, prUrl, head, project: input.project, at: "fallback", write: (w) => this.#write(w) });
		if (held) return held;
		const checkpoints = this.#checkpoints();
		const scope = scopeOf(head);
		const existing = checkpoints.get(jobId, { scope });
		if (!existing) {
			checkpoints.request({
				jobId,
				scope,
				question: `Merge ${prUrl} for ${jobId} at ${head.slice(0, 12)}?`,
				evidence: input.evidence,
			});
			return this.#write({
				jobId,
				branch,
				step: "authorize",
				next: "surface",
				facts: [...facts, `merge authorization requested for ${head.slice(0, 12)} (pending)`],
				prUrl,
				headSha: head,
				reason:
					`${input.reasonPrefix}. A merge authorization for ${head.slice(0, 12)} is now pending. ` +
					"Only a human answers it (cp_decide, with a mandate or an operator quote) — evidence is not authorization.",
			});
		}
		if (existing.decision !== "approved") {
			return this.#write({
				jobId,
				branch,
				step: "authorize",
				next: "surface",
				facts: [...facts, `merge authorization for ${head.slice(0, 12)} is ${existing.decision}`],
				prUrl,
				headSha: head,
				reason:
					existing.decision === "declined"
						? `${jobId}: the merge of ${head.slice(0, 12)} was declined by ${existing.decided_by ?? "a human"}. Nothing was merged.`
						: `${jobId}: the merge of ${head.slice(0, 12)} is still awaiting a human. Nothing was merged.`,
			});
		}

		// Approved: merge, deliberately without `--delete-branch` (see the
		// permitted path above for why), and record which checkpoint permitted it.
		// `--match-head-commit` is passed here for the same reason as on the
		// permitted path, and it matters more (cp-n1a): the only other thing tying
		// this human's "yes" to a commit is the checkpoint's file name, which a
		// force-push landing after the answer cannot invalidate. The flag makes the
		// binding server-side and atomic, so a moved head is refused by GitHub
		// instead of merging a commit nobody authorized.
		const authority: MergeAuthority = {
			kind: "human_checkpoint",
			head_sha: head,
			checkpoint_file: paths.checkpointFile(jobId, "merge", scope),
			decided_at: existing.decided_at ?? isoTimestamp(this.#now()),
		};
		const strategy: MergeStrategy = request.strategy ?? "squash";
		const combined = await this.#combined({ jobId, branch, facts, prUrl, head });
		if (combined) return combined;
		const window = this.#reviewWindowWait({ jobId, branch, facts, prUrl, head });
		if (window) return window;
		const targetCheck = await this.#targetCheck(jobId, branch, cwd, facts, prUrl, head);
		if (targetCheck) return targetCheck;
		const heldBeforeMerge = this.#readHold(jobId);
		if (heldBeforeMerge) return this.#heldResult(jobId, branch, heldBeforeMerge, { facts, prUrl, headSha: head });
		const blockedBeforeMerge = this.#deliveryBlocked({ jobId, branch, facts, prUrl, head }) ?? input.mainRedMoved(facts);
		if (blockedBeforeMerge) return blockedBeforeMerge;
		const merged = await this.#run(cwd, "gh", [
			"pr", "merge", prUrl, `--${strategy === "unknown" ? "squash" : strategy}`, "--match-head-commit", head,
		]);
		if (merged.status !== 0) {
			return this.#write({
				jobId,
				branch,
				step: "merge",
				next: "retry",
				facts: [...facts, firstLine(merged)],
				prUrl,
				headSha: head,
				approvedHead: head,
				reason:
					`${jobId}: gh refused to merge ${prUrl} at the authorized head ${head.slice(0, 12)} ` +
					`(${firstLine(merged)}). Nothing was merged and nothing was recorded — if the head has moved, ` +
					"the next cp_integrate call re-reads it, re-checks CI and mints a new per-head authorization.",
			});
		}
		this.#event(jobId, "integration_advanced", { step: "merge", pr_url: prUrl, head_sha: head, strategy });
		return this.#write({
			jobId,
			branch,
			step: "merge",
			next: "advance",
			facts: [...facts, `merged ${prUrl} (${strategy}, head branch kept for teardown)`],
			prUrl,
			headSha: head,
			approvedHead: head,
			mergeAuthority: authority,
			reason: `${jobId}: ${prUrl} merged. Call cp_integrate again to record the receipt, tear down and close.`,
		});
	}

	/** Declare (or update) the "merge pending" reminder. Best-effort: an
	 * unwritable awaiting store must never fail a merge decision that already
	 * held. */
	async #remind(jobId: string, prUrl: string, verdict: MergePermissionVerdict): Promise<void> {
		try {
			await raiseMergeRefused(new EscalationStore({ home: this.#options.home }), {
				jobId,
				prUrl,
				reason: verdict.reason,
			});
		} catch {
			// Same as the awaiting reminder: never fail a merge decision that already held.
		}
		const awaiting = this.#options.awaiting?.();
		if (!awaiting) return;
		try {
			await awaiting.declareGated({
				type: "approval",
				subject: `merge-pending pr ${prUrl}`,
				decision: boundedDecision(`merge pending: ${verdict.reason}`),
				why: "cp_integrate never forces a merge the repository refuses (no --admin, no bypass).",
				blocks: `${jobId} cannot land until GitHub accepts the merge`,
				options: ["Satisfied on GitHub — retry the merge", "Leave it pending", "Drop this PR"],
				job_id: jobId,
			});
		} catch {
			// Never fails the surfaced result: the reminder is best-effort, the
			// refusal to merge is not.
		}
	}

	/** Withdraw the "merge pending" reminder once the repo permits the merge. */
	async #withdrawReminder(jobId: string, prUrl: string): Promise<void> {
		const awaiting = this.#options.awaiting?.();
		if (!awaiting) return;
		// Same {job_id,type,subject} identity `declareGated` keys on (cp-nx7), computed
		// directly so withdrawal never has to declare a row just to learn its id.
		const subject = `merge-pending pr ${prUrl}`;
		const id = awaitingId({ type: "approval", job_id: jobId, subject, decision: subject });
		try {
			await awaiting.withdraw(id);
		} catch {
			// No open reminder to withdraw, or the store refused it (e.g. already
			// answered) — either way, a merge that happened must never be undone by a
			// bookkeeping failure.
		}
	}

	// -- the tail: record -> sync -> teardown -> delete head -> close ---------

	/**
	 * Everything after GitHub says MERGED. Order is the contract (cp-vk1 #76 and
	 * the parent's own correction): record, sync the leased worktree, tear down
	 * while origin/<branch> still exists, delete the head, close the issue.
	 */
	async #finish(input: {
		jobId: string;
		branch: string;
		cwd: string;
		facts: string[];
		prUrl?: string;
		headSha?: string;
		/** The PR's own base, when GitHub was asked on this call. */
		base?: string;
		/** A GitLab MR: its strategy is what the forge observed, never assumed squash. */
		gitlab?: boolean;
		request: IntegrateRequest;
	}): Promise<IntegrateResult> {
		const { jobId, branch, cwd, facts } = input;
		const fleet = this.#options.fleet;
		// Same precedence as the open path: an explicit argument wins, then the base
		// GitHub reports for this PR, then `main`. The sync step's losslessness proof
		// needs it, and a wrong guess there can only *refuse* — the proof compares
		// two heads against whatever base it was given, and no match means no reset.
		const base = input.request.base?.trim() || input.base?.trim() || DEFAULT_BASE;

		// 1. record — idempotent by construction (`MergeStore.record` returns
		//    `recorded: false` for an existing receipt), which is what makes the
		//    whole `advance` safely re-runnable. The authority — which rule
		//    permitted this merge — is read back from the `permit` step's own
		//    record, never recomputed: this call may be a parent restart with no
		//    memory of that decision at all, and its absence (a PR merged
		//    externally, or by `cp_merged`) is itself the honest fact.
		const priorAuthority = this.get(jobId)?.merge_authority;
		let merge: RecordMergeResult;
		try {
			merge = await this.#options.merges.record({
				jobId,
				...(input.prUrl ? { pr: input.prUrl } : {}),
				...(input.gitlab ? {} : { strategy: input.request.strategy ?? "squash" }),
				cwd,
				by: "cp_integrate",
				...(priorAuthority ? { authority: priorAuthority } : {}),
			});
		} catch (error) {
			return this.#write({
				jobId,
				branch,
				step: "record",
				next: "retry",
				facts: [...facts, (error as Error).message.split("\n")[0] ?? "merge could not be recorded"],
				...(input.prUrl ? { prUrl: input.prUrl } : {}),
				...(input.headSha ? { headSha: input.headSha } : {}),
				reason: `${jobId}: the merge could not be recorded — ${(error as Error).message.split("\n")[0]}`,
			});
		}
		if (merge.recorded) {
			facts.push(`receipt written: ${paths.mergeFile(jobId)}`);
			this.#event(jobId, "integration_advanced", { step: "record", pr_url: merge.receipt.pr_url });
		}
		if (merge.after_merge) facts.push(merge.after_merge);

		const record = fleet.get(jobId);
		const done = record?.phase === "done";
		// The one place a stored step is read rather than recomputed, and only for
		// the last, non-destructive link: the ledger has no cheap "is it closed?" this module
		// already holds, and re-closing a closed issue is an error, not a no-op. So a
		// second `advance` after a finished integration is a genuine no-op (§Test 2).
		const alreadyClosed = this.get(jobId)?.step === "done";

		// 2. sync — a server-side rebase leaves the leased worktree behind origin,
		//    and the teardown gate compares the *local* HEAD to the remote tip.
		//    cp-vk1 made the remote question honest; it does not move the local tip.
		if (!done && record && isDirectory(record.worktree)) {
			const sync = await this.#syncWorktree({ jobId, worktree: record.worktree, branch, base });
			if (sync.acted) facts.push(sync.detail);
			if (sync.failed) {
				return this.#write({
					jobId,
					branch,
					step: "sync",
					next: "surface",
					facts: [...facts, sync.detail],
					prUrl: merge.receipt.pr_url,
					headSha: merge.receipt.head_sha,
					merge,
					reason:
						`${jobId}: the leased worktree could not be brought back to origin/${branch} (${sync.detail}). ` +
						"Teardown would refuse as unpushed; fix it in place rather than reaching for force.",
				});
			}
		}

		// 3. teardown — while origin/<branch> still exists, so the gate can pass on
		//    the strong `pushed` reason and the receipt is belt-and-braces.
		let teardown: TeardownResult | undefined;
		if (!done) {
			teardown = await this.#options.teardown.teardown(jobId);
			if (teardown.failure) {
				return this.#write({
					jobId,
					branch,
					step: "teardown",
					next: "surface",
					facts: [...facts, `teardown refused: ${teardown.failure.code} — ${teardown.failure.message}`],
					prUrl: merge.receipt.pr_url,
					headSha: merge.receipt.head_sha,
					merge,
					teardown,
					reason: `${jobId}: teardown refused (${teardown.failure.code}). ${teardown.failure.fix}`,
				});
			}
			facts.push(`teardown passed: ${teardown.reason ?? "no reason recorded"}`);
			this.#event(jobId, "integration_advanced", { step: "teardown", reason: teardown.reason ?? null });
		}

		facts.push(...await retireContributions(this.#options.home, fleet, jobId, cwd, merge.receipt.head_sha));
		// 4. delete the head — only now, only if it is still there, and never a
		//    bound PR's branch: the job did not create it (record.bound_pr).
		const bound = record?.bound_pr !== undefined;
		if (bound) facts.push(`origin/${branch} kept: bound PR branch, not created by ${jobId}`);
		const holder = branchHolder(fleet.read().jobs, jobId, branch); // a live continuation (cp_dispatch pr) still pushes there
		if (holder) facts.push(`origin/${branch} kept: ${holder.job_id} (${holder.phase}) continues it`);
		const onRemote = bound || holder ? undefined : await this.#branchOnRemote(cwd, branch);
		if (onRemote === true) {
			const deleted = await this.#run(cwd, "git", ["push", "origin", "--delete", branch]);
			if (deleted.status !== 0) {
				return this.#write({
					jobId,
					branch,
					step: "delete_head",
					next: "retry",
					facts: [...facts, firstLine(deleted)],
					prUrl: merge.receipt.pr_url,
					headSha: merge.receipt.head_sha,
					merge,
					...(teardown ? { teardown } : {}),
					reason:
						`${jobId}: merged and torn down, but origin/${branch} could not be deleted (${firstLine(deleted)}). ` +
						"Everything else stands; retry, or delete it on GitHub.",
				});
			}
			facts.push(`deleted origin/${branch}`);
		} else if (onRemote === false) {
			facts.push(`origin/${branch} is already gone`);
		}

		// 5. close the job, with a reason. Always a reason (AGENTS.md §Backlog).
		let brClosed = alreadyClosed;
		try {
			if (!alreadyClosed) {
				await this.#options.ledger().close(jobId, `merged: ${merge.receipt.pr_url}`);
				brClosed = true;
				facts.push(`job ${jobId} closed: merged: ${merge.receipt.pr_url}`);
			}
		} catch (error) {
			// S10: the teardown above closes a row whose exact head merged; that close is this landing's close.
			const row = await this.#options.ledger().show?.(jobId).catch(() => undefined);
			if (row?.status === "closed" && row.close_reason?.startsWith("torn down ")) {
				brClosed = true;
				facts.push(`job ${jobId} already closed by its teardown: ${row.close_reason}`);
			} else return this.#write({
				jobId,
				branch,
				step: "close",
				next: "retry",
				facts: [...facts, (error as Error).message.split("\n")[0] ?? "job close failed"],
				prUrl: merge.receipt.pr_url,
				headSha: merge.receipt.head_sha,
				merge,
				...(teardown ? { teardown } : {}),
				reason:
					`${jobId}: merged, torn down and the head ${bound ? "kept (bound PR)" : holder ? `kept (${holder.job_id} continues it)` : "deleted"}, but the job is still open ` +
					`(${(error as Error).message.split("\n")[0]}). Retry, or close it by hand with a reason.`,
			});
		}

		// 6. prune the rescue refs the sync step wrote, and only the ones the base
		//    itself now provably carries (cp-wcy5). Read-only unless a commit is an
		//    ancestor of the tip origin names for the base; never fails the
		//    integration, because a ref that could not be pruned is a ref that was
		//    kept, which is the safe outcome.
		facts.push(...(await this.#pruneSalvageRefs({ cwd, base, jobId })));

		const endState = this.endState(jobId, { brClosed });
		this.#event(jobId, "integration_advanced", { step: "done", ...endState });
		return this.#write({
			jobId,
			branch,
			step: "done",
			next: "done",
			facts,
			prUrl: merge.receipt.pr_url,
			headSha: merge.receipt.head_sha,
			merge,
			...(teardown ? { teardown } : {}),
			endState,
			reason:
				`${jobId} integrated: ${merge.receipt.pr_url} merged as ${merge.receipt.merge_commit_sha.slice(0, 12)}, ` +
				`receipt recorded, lease returned, ${bound ? "head kept (bound PR)" : "head deleted"}, job closed.`,
		});
	}

	/**
	 * The three facts §Decision 6 leaves the parent to check, read from disk.
	 * Returned by `advance` so the check is "read the tool's own result" rather
	 * than a re-derivation of the sequence.
	 */
	endState(jobId: string, options: { brClosed?: boolean } = {}): EndState {
		const record = this.#options.fleet.get(jobId);
		const prReceipt = (record?.receipts ?? []).find((entry) => entry.kind === "pr");
		return {
			merge_receipt: this.#options.merges.get(jobId) !== undefined,
			fleet_done: record?.phase === "done" && record.closed_reason !== "forced",
			...(record?.closed_reason ? { closed_reason: record.closed_reason } : {}),
			...(prReceipt?.status ? { pr_receipt_status: prReceipt.status } : {}),
			br_closed: options.brClosed === true,
		};
	}

	// -- the one hand-back path ----------------------------------------------

	/** Wait for active repairs; promote once, then surface a completed failure to the operator. */
	async #resolve(input: {
		jobId: string;
		branch: string;
		step: IntegrationStep;
		facts: string[];
		prUrl?: string;
		headSha?: string;
		message: string;
		reason: string;
	}): Promise<IntegrateResult> {
		const common = {
			jobId: input.jobId,
			branch: input.branch,
			step: input.step,
			...(input.prUrl ? { prUrl: input.prUrl } : {}),
			...(input.headSha ? { headSha: input.headSha } : {}),
		};
		if (this.#resolving.has(input.jobId) || this.#options.fleet.get(input.jobId)?.phase === "waiting") {
			return this.#write({
				...common,
				next: "resolve",
				facts: [...input.facts, "the implementer is already working; no further promotion"],
				reason: `${input.reason} The implementer is already working; wait for its report.`,
			});
		}
		const priorRec = this.get(input.jobId);
		// picp-0lj: one conflict handoff per head; a repeat waits until the branch moves.
		const sameConflictHead = input.step === "conflict" && !!input.headSha && priorRec?.head_sha === input.headSha && priorRec.step === "conflict" && (priorRec.resolve_attempts ?? 0) >= 1 && (priorRec.next === "surface" || priorRec.next === "wait");
		if (sameConflictHead) {
			return this.#write({
				...common,
				next: "wait",
				facts: [...input.facts, "conflict already handed off for this head"],
				reason: `${input.reason} Already handed off for this head; waiting until the branch moves.`,
			});
		}
		// A moved branch does not inherit the previous head's spent promote.
		const prior = input.step === "conflict" && !!input.headSha && priorRec?.head_sha !== input.headSha ? 0 : (priorRec?.resolve_attempts ?? 0);

		if (prior >= INTEGRATE_MAX_RESOLVE) {
			return this.#write({
				...common,
				next: "surface",
				facts: [...input.facts, `the implementer has already been promoted ${prior} time(s) for this`],
				reason: `${input.reason} The implementer was already asked once; this is the operator's call now.`,
			});
		}
		const send = this.#options.send;
		if (!send) {
			return this.#write({
				...common,
				next: "surface",
				facts: [...input.facts, "no sender is wired, so nothing was promoted"],
				reason: `${input.reason} There is no way to promote the implementer from here — surfacing instead.`,
			});
		}
		let receipt: string | undefined;
		let error: string | undefined;
		this.#resolving.add(input.jobId);
		try {
			const outcome = await send(input.jobId, input.message, { repairStage: input.step === "ci" ? "ci" : "conflict" });
			receipt = outcome.receipt;
			if (outcome.error) error = outcome.error;
		} catch (thrown) {
			error = (thrown as Error).message;
		} finally {
			this.#resolving.delete(input.jobId);
		}

		if (error || !receipt) {
			// No live implementer (or a refused delivery): this is the operator's,
			// and a replacement is never dispatched in its place.
			return this.#write({
				...common,
				next: "surface",
				facts: [...input.facts, `promote not delivered: ${error ?? "no receipt"}`],
				resolveError: error ?? "no receipt",
				reason: `${input.reason} The implementer could not be promoted (${error ?? "no receipt"}) — this is the operator's call.`,
			});
		}
		return this.#write({
			...common,
			next: "resolve",
			facts: [...input.facts, `implementer promoted (${receipt})`],
			resolveReceipt: receipt,
			bumpResolve: true,
			reason: `${input.reason} The implementer was promoted to fix it on ${input.branch}; wait for its report.`,
		});
	}

	// -- facts ---------------------------------------------------------------

	async #viewPr(
		cwd: string,
		pr: string,
	): Promise<{ ok: true; value: GhPrView } | { ok: false; next: IntegrationNext; reason: string; detail: string }> {
		const result = await this.#run(cwd, "gh", ["pr", "view", pr, "--json", GH_PR_INTEGRATION_FIELDS.join(",")]);
		if (result.status !== 0) {
			const detail = firstLine(result);
			// A missing binary is not a rate limit: one is the operator's to fix and
			// the other is a retry. `force` is named here as the *honest* exit for a
			// merge this machine cannot observe — never as automation.
			const missing = /ENOENT|command not found|not found/i.test(detail);
			return {
				ok: false,
				next: missing ? "surface" : "retry",
				detail,
				reason: missing
					? `gh is not available in ${cwd} (${detail}). Nothing was touched. Install it (node scripts/install-tools.ts gh); ` +
						"if the merge can never be observed from this machine, cp_teardown force is the honest exit — it proves nothing, and records that."
					: `could not read PR ${pr} with gh in ${cwd} (${detail}). Nothing was mutated; retry.`,
			};
		}
		try {
			return { ok: true, value: JSON.parse(result.stdout) as GhPrView };
		} catch {
			return {
				ok: false,
				next: "retry",
				detail: "gh returned output that is not JSON",
				reason: `gh returned output that is not JSON for PR ${pr}. Nothing was mutated.`,
			};
		}
	}

	/** Is `origin/<base>` already an ancestor of `origin/<branch>`? */
	async #ancestry(cwd: string, branch: string, base: string): Promise<boolean | undefined> {
		const fetched = await this.#run(cwd, "git", ["fetch", "origin", "--prune"]);
		if (fetched.status !== 0) return undefined;
		const result = await this.#run(cwd, "git", [
			"merge-base",
			"--is-ancestor",
			`origin/${base}`,
			`origin/${branch}`,
		]);
		if (result.status === 0) return true;
		if (result.status === 1) return false;
		// Any other exit is "could not ask", and an unanswerable question must
		// never look like "it is fresh" — but it must not trigger a rebase either.
		return undefined;
	}

	async #branchOnRemote(cwd: string, branch: string): Promise<boolean | undefined> {
		const result = await this.#run(cwd, "git", ["ls-remote", "--heads", "origin", branch]);
		if (result.status !== 0) return undefined;
		return result.stdout.trim().length > 0;
	}

	/**
	 * Bring the leased worktree back to the sha origin names for `<branch>` (`git ls-remote`,
	 * never the tracking ref; cp-vk1) after a server-side rebase left it behind. Never pushes.
	 * `reset --hard` is guarded and fails closed: a dirty tree, or unreadable ahead-count, is
	 * never reset; commits origin lacks are reset only if `#absorbedIntoBase` proves their
	 * content is already in the base (cp-8vf6), and only after the head is kept on a rescue ref.
	 */
	async #syncWorktree(input: {
		jobId: string;
		worktree: string;
		branch: string;
		base: string;
	}): Promise<{ acted: boolean; failed: boolean; detail: string }> {
		const { jobId, worktree, branch, base } = input;
		const fetched = await this.#run(worktree, "git", ["fetch", "origin", branch]);
		if (fetched.status !== 0) {
			return { acted: false, failed: false, detail: `could not fetch origin/${branch} in the worktree` };
		}
		const unread = (r: { status: number | null }, what: string, failed: boolean) =>
			r.status === 0 ? null : { acted: false, failed, detail: `${what} (exit ${r.status}), so the worktree was not reset` };
		const localRun = await this.#run(worktree, "git", ["rev-parse", "HEAD"]);
		const remoteRun = await this.#run(worktree, "git", ["ls-remote", "--heads", "origin", branch]);
		let bad = unread(localRun, "could not read the worktree HEAD (git rev-parse)", true) ??
			unread(remoteRun, `origin did not name a tip for ${branch} (git ls-remote)`, false);
		if (bad) return bad; // nonzero = unknown; ls-remote stays failed:false (landing-merge "unreadable worktree status")
		const local = localRun.stdout.trim(), remote = remoteRun.stdout.trim().split(/\s+/)[0] ?? "";
		if (remote.length === 0) {
			// Origin could not be asked, or does not have the branch. That is a
			// refusal, not an invitation to reach for `refs/remotes/origin/<branch>`
			// instead: nothing here is reset without a sha origin itself named.
			return { acted: false, failed: false, detail: `origin did not name a tip for ${branch}, so the worktree was left alone` };
		}
		if (local.length === 0 || shaMatches(local, remote)) {
			return { acted: false, failed: false, detail: "worktree already matches origin" };
		}
		const dirty = await this.#run(worktree, "git", ["status", "--porcelain"]);
		if ((bad = unread(dirty, "could not read the worktree status (git status)", true))) return bad;
		if (dirty.stdout.trim().length > 0) {
			return {
				acted: false,
				failed: true,
				detail: "the worktree is dirty, so it was not reset — uncommitted work is never discarded here",
			};
		}
		// Compared against the sha `ls-remote` just reported, not against a
		// remote-tracking ref: cp-vk1's rule, and the reason this cannot be fooled by
		// a stale `refs/remotes/origin/<branch>`. That ref goes stale on its own, and
		// in this layout every lease is a *linked worktree of one shared clone*, so it
		// can also be moved by another lease's fetch between this one's fetch and its
		// reset.
		const ahead = await this.#run(worktree, "git", ["rev-list", "--count", `${remote}..HEAD`]);
		const count = Number.parseInt(ahead.stdout.trim(), 10);
		if (ahead.status !== 0 || !Number.isFinite(count)) {
			return {
				acted: false,
				failed: true,
				detail: `could not tell whether the worktree holds commits origin/${branch} does not (${firstLine(ahead)}) — it was not reset`,
			};
		}
		let absorbed = "";
		if (count > 0) {
			// The only path on which this function discards a commit. It runs the
			// proof the parent used to run by hand, and every one of its steps fails
			// closed: an unreadable base, a missing merge base, a diff that will not
			// read, an empty diff, a patch-id git declines to give, or two ids that
			// differ all end in the same refusal the code has always made.
			const proof = await this.#absorbedIntoBase({ worktree, base, local, remote });
			if (!proof.proven) {
				return {
					acted: false,
					failed: true,
					detail:
						`the worktree holds ${count} commit(s) origin/${branch} does not, and they could not be proven to be ` +
						`already in ${base} (${proof.why}), so it was not reset — resetting would be the only thing in this ` +
						"system that ever destroyed work",
				};
			}
			// A proven-lossless reset is still reversible: the discarded head is
			// written to a ref *before* the reset and named in the fact, so recovery
			// is `git reset --hard <ref>` rather than reflog archaeology. No ref, no
			// reset — this is the last guard, and it fails closed like the others.
			const salvage = await this.#salvageRef(worktree, jobId, local);
			if (!salvage.ref) {
				return {
					acted: false,
					failed: true,
					detail:
						`the worktree holds ${count} commit(s) origin/${branch} does not; their content is already in ${base}, ` +
						`but ${local.slice(0, 12)} could not be kept on a rescue ref first (${salvage.why}), so it was not reset`,
				};
			}
			absorbed =
				` — ${count} pre-rebase commit(s) were discarded: their cumulative diff is the one ${base} already carries ` +
				`(patch-id ${proof.id.slice(0, 12)}), and ${local.slice(0, 12)} is kept at ${salvage.ref}`;
		}
		// The reset names the verified sha, so the commit the worktree lands on is the
		// one the guard above cleared — and the postcondition teardown checks
		// (`remote.sha === head`, src/teardown.ts) is the same fact. Resetting to the
		// ref would also fail outright in a clone whose refspec does not fetch this
		// branch (`--single-branch`, `--depth`), where `ls-remote` answers fine.
		const reset = await this.#run(worktree, "git", ["reset", "--hard", remote]);
		if (reset.status !== 0) {
			return { acted: false, failed: true, detail: firstLine(reset) };
		}
		return {
			acted: true,
			failed: false,
			detail: `worktree reset to ${remote.slice(0, 12)}, the sha origin names for ${branch}${absorbed}`,
		};
	}

	/**
	 * Is everything the worktree holds already in the base, content-wise? The proof is equal,
	 * non-empty cumulative patch-ids (`git diff <merge-base> <head> | git patch-id --stable`)
	 * for the local head and the sha origin names. It proves content, not history, and refuses
	 * when a server-side rebase resolved a conflict.
	 */
	async #absorbedIntoBase(input: {
		worktree: string;
		base: string;
		local: string;
		remote: string;
	}): Promise<{ proven: true; id: string } | { proven: false; why: string }> {
		const { worktree, base, local, remote } = input;
		// The base tip comes from **origin itself**, exactly as the branch tip does
		// (cp-vk1, cp-p0r): a proof that read `refs/remotes/origin/<base>` would
		// reintroduce the bug PR #71 fixed, one question over, and would be worth
		// less than no proof at all — it decides whether work is discarded.
		const tip = await this.#run(worktree, "git", ["ls-remote", "--heads", "origin", base]);
		const baseTip = hexSha(tip.stdout.trim().split(/\s+/)[0] ?? "");
		if (tip.status !== 0 || !baseTip) {
			return { proven: false, why: `origin did not name a tip for ${base}, so there is nothing to prove it against` };
		}
		// The base's objects have to be present locally for `merge-base` to answer.
		// Asked after ls-remote on purpose: a base that moves in between is fetched
		// *ahead* of the sha being proven against, which keeps that sha resolvable.
		const fetched = await this.#run(worktree, "git", ["fetch", "origin", base]);
		if (fetched.status !== 0) {
			return { proven: false, why: `${base} could not be fetched from origin (${firstLine(fetched)})` };
		}
		const mine = await this.#cumulativePatchId(worktree, baseTip, local);
		if (!mine.id) return { proven: false, why: mine.why ?? "the worktree's cumulative diff could not be identified" };
		const theirs = await this.#cumulativePatchId(worktree, baseTip, remote);
		if (!theirs.id) return { proven: false, why: theirs.why ?? "origin's cumulative diff could not be identified" };
		if (mine.id !== theirs.id) {
			return {
				proven: false,
				why:
					`the worktree's cumulative diff (patch-id ${mine.id.slice(0, 12)}) is not the one origin's tip carries ` +
					`(${theirs.id.slice(0, 12)})`,
			};
		}
		return { proven: true, id: mine.id };
	}

	/** `git diff <merge-base(base, rev)> <rev> | git patch-id --stable`, or why not. */
	async #cumulativePatchId(worktree: string, baseTip: string, rev: string): Promise<{ id?: string; why?: string }> {
		const mergeBase = await this.#run(worktree, "git", ["merge-base", baseTip, rev]);
		const anchor = hexSha(mergeBase.stdout.trim().split(/\s+/)[0] ?? "");
		if (mergeBase.status !== 0 || !anchor) {
			return { why: `${rev.slice(0, 12)} and the tip origin names for the base share no readable merge base` };
		}
		// Every flag here removes a way the diff could describe something other than
		// the bytes: no colour, no external driver, no textconv (which can hide a
		// file's real content), no rename detection (config-dependent), and `--binary`
		// so a binary change is a delta in the patch rather than "files differ".
		const diff = await this.#run(worktree, "git", [
			"diff",
			"--no-color",
			"--no-ext-diff",
			"--no-textconv",
			"--no-renames",
			"--binary",
			anchor,
			rev,
		]);
		if (diff.status !== 0) {
			return { why: `the cumulative diff of ${rev.slice(0, 12)} could not be read (${firstLine(diff)})` };
		}
		if (diff.stdout.trim().length === 0) {
			// Two empty diffs are trivially equal and prove nothing about the commits
			// between them, so an empty one is never half of a proof.
			return { why: `${rev.slice(0, 12)} has an empty cumulative diff against the base, which proves nothing` };
		}
		const patchId = await this.#run(worktree, "git", ["patch-id", "--stable"], { stdin: diff.stdout });
		const id = hexSha(patchId.stdout.trim().split(/\s+/)[0] ?? "");
		if (patchId.status !== 0 || !id) {
			return { why: `git patch-id gave no id for the cumulative diff of ${rev.slice(0, 12)}` };
		}
		return { id };
	}

	/**
	 * Keep the head about to be discarded on a ref, so a wrong proof is undoable.
	 * Pruned only by `#pruneSalvageRefs`, and only once the commit is provably
	 * reachable from the base (cp-wcy5).
	 */
	async #salvageRef(worktree: string, jobId: string, head: string): Promise<{ ref?: string; why?: string }> {
		// `:` is not legal in a ref name, so the timestamp is dashed.
		const stamp = isoTimestamp(this.#now()).replaceAll(":", "-");
		const ref = `${SALVAGE_REF_PREFIX}${jobId}/${stamp}`;
		const written = await this.#run(worktree, "git", ["update-ref", ref, head]);
		if (written.status !== 0) return { why: firstLine(written) };
		return { ref };
	}

	/**
	 * Retention for `refs/cp-salvage/*` (cp-wcy5): delete a rescue ref only once its commit is
	 * provably reachable from the base tip origin names (`ls-remote`, never `origin/<base>`).
	 * Never on age or count; any unreadable answer keeps the ref. `update-ref -d <ref> <sha>`
	 * deletes only if the ref still points at the proven sha; only `isSalvageRef` names are passed.
	 * `SALVAGE_PRUNE_MAX` bounds the work per call; the refname-sorted remainder is kept.
	 */
	async #pruneSalvageRefs(input: { cwd: string; base: string; jobId: string }): Promise<string[]> {
		const { cwd, base, jobId } = input;
		// `--sort=refname` is not cosmetic: the bound below is a slice, so the
		// listing has to be deterministic for "the remainder is examined next time"
		// to mean anything. Refname order is `<job-id>/<utc>`, which is stable across
		// calls and independent of how git happens to store the refs.
		const listed = await this.#run(cwd, "git", [
			"for-each-ref",
			"--format=%(refname) %(objectname)",
			"--sort=refname",
			SALVAGE_REF_PREFIX,
		]);
		if (listed.status !== 0) {
			return [`rescue refs under ${SALVAGE_REF_PREFIX} could not be listed (${firstLine(listed)}), so none was pruned`];
		}
		const all = listed.stdout
			.split("\n")
			.map((line) => line.trim())
			.filter((line) => line.length > 0)
			.map((line) => {
				const [ref, objectName] = line.split(/\s+/);
				return { ref: ref ?? "", sha: hexSha(objectName) };
			})
			.filter((entry): entry is { ref: string; sha: string } => isSalvageRef(entry.ref) && entry.sha !== undefined);
		if (all.length === 0) return [];
		// A bound on the work, never on the retention: the overflow is kept, and
		// because the listing is sorted by refname it is the same remainder the next
		// integration examines — first, and minus whatever it prunes.
		const refs = all.slice(0, SALVAGE_PRUNE_MAX);
		const overflow = all.length - refs.length;

		// The base tip, from origin itself. An unreadable answer keeps everything —
		// the same fail-closed shape as the proof that wrote these refs.
		const tip = await this.#run(cwd, "git", ["ls-remote", "--heads", "origin", base]);
		const baseTip = hexSha(tip.stdout.trim().split(/\s+/)[0] ?? "");
		if (tip.status !== 0 || !baseTip) {
			return [
				`${all.length} rescue ref(s) kept — origin did not name a tip for ${base}, so nothing under ` +
					`${SALVAGE_REF_PREFIX} could be proven reachable and nothing was deleted`,
			];
		}
		// The tip's objects have to be here for `merge-base` to answer; fetched after
		// ls-remote, for the same reason the proof does it in that order.
		const fetched = await this.#run(cwd, "git", ["fetch", "origin", base]);
		if (fetched.status !== 0) {
			return [
				`${all.length} rescue ref(s) kept — ${base} could not be fetched from origin (${firstLine(fetched)}), ` +
					"so reachability could not be established",
			];
		}

		const pruned: string[] = [];
		const kept: string[] = [];
		for (const { ref, sha } of refs) {
			const reachable = await this.#run(cwd, "git", ["merge-base", "--is-ancestor", sha, baseTip]);
			if (reachable.status === 1) {
				kept.push(`${ref} (${sha.slice(0, 12)} is not reachable from ${base})`);
				continue;
			}
			if (reachable.status !== 0) {
				kept.push(`${ref} (reachability could not be read: ${firstLine(reachable)})`);
				continue;
			}
			// Bound to the sha that was proven: git refuses the delete if the ref moved.
			const deleted = await this.#run(cwd, "git", ["update-ref", "-d", ref, sha]);
			if (deleted.status !== 0) {
				kept.push(`${ref} (it could not be deleted: ${firstLine(deleted)})`);
				continue;
			}
			pruned.push(`${ref} -> ${sha.slice(0, 12)}`);
		}

		const facts: string[] = [];
		if (pruned.length > 0) {
			facts.push(
				`${pruned.length} rescue ref(s) pruned — each commit is an ancestor of ${baseTip.slice(0, 12)}, the sha ` +
					`origin names for ${base}: ${pruned.join(", ")}`,
			);
		}
		if (kept.length > 0) {
			facts.push(
				`${kept.length} rescue ref(s) kept — a discarded commit that is not reachable elsewhere may exist only on ` +
					`its rescue ref: ${kept.join(", ")}`,
			);
		}
		if (overflow > 0) {
			facts.push(`${overflow} further rescue ref(s) were not examined this call (bound ${SALVAGE_PRUNE_MAX}) and are kept`);
		}
		if (pruned.length > 0 || kept.length > 0) {
			this.#event(jobId, "integration_advanced", {
				step: "prune_salvage",
				base,
				base_tip: baseTip,
				pruned,
				kept,
				not_examined: overflow,
			});
		}
		return facts;
	}

	/**
	 * A half-finished rebase or merge in the leased worktree. Never automated
	 * over — the same hazard `src/revive.ts` refuses to relaunch through.
	 *
	 * The git directory is resolved rather than assumed: a treehouse worktree's
	 * `.git` is a **file** holding `gitdir: <path>`, so looking for
	 * `<worktree>/.git/rebase-merge` would silently find nothing in exactly the
	 * layout every job actually runs in.
	 */
	#worktreeHazard(worktree: string): string | undefined {
		const gitDir = resolveGitDir(worktree);
		if (!gitDir) return undefined;
		for (const [entry, what] of [
			["rebase-merge", "an interactive rebase is in progress"],
			["rebase-apply", "a rebase is in progress"],
			["MERGE_HEAD", "a merge is in progress"],
			["CHERRY_PICK_HEAD", "a cherry-pick is in progress"],
		] as const) {
			if (existsSync(join(gitDir, entry))) return `${what} in ${worktree}`;
		}
		return undefined;
	}

	#reviewWindowWait(input: { jobId: string; branch: string; facts: string[]; prUrl: string; head: string }): IntegrateResult | undefined {
		const window = readReviewMergeWindow(this.#options.home, input.jobId, input.head, this.#now());
		if (!window) return undefined;
		const reason = `${input.jobId}: review passed on ${input.head.slice(0, 12)}; merge waits until ${window.review_resume_at}. To hold: cp_integrate action:hold job_id:${input.jobId} reason:<reason>.`;
		return this.#write({ ...input, headSha: input.head, step: "merge", next: "wait", facts: [...input.facts, reason], reason, reviewResumeAt: window.review_resume_at });
	}

	// -- record ---------------------------------------------------------------

	#write(input: {
		jobId: string;
		branch: string;
		step: IntegrationStep;
		next: IntegrationNext;
		facts: string[];
		reason: string;
		prUrl?: string;
		headSha?: string;
		reviewResumeAt?: string;
		approvedHead?: string;
		mergeAuthority?: MergeAuthority;
		merge?: RecordMergeResult;
		teardown?: TeardownResult;
		resolveReceipt?: string;
		resolveError?: string;
		bumpResolve?: boolean;
		endState?: EndState;
	}): IntegrateResult {
		if (input.headSha) voidCapOverrides(this.#options.home, input.jobId, input.headSha); // re-read heads too
		const prior = this.get(input.jobId);
		const at = isoTimestamp(this.#now());
		const facts = input.facts.slice(-20).map((fact) => fact.slice(0, 400));
		const record: IntegrationRecord = {
			schema_version: SCHEMA_VERSION,
			job_id: input.jobId,
			branch: input.branch,
			step: input.step,
			next: input.next,
			...(input.prUrl ? { pr_url: input.prUrl } : {}),
			...(input.headSha ? { head_sha: input.headSha } : {}),
			...(input.approvedHead ?? prior?.approved_head ? { approved_head: input.approvedHead ?? prior?.approved_head } : {}),
			...(input.mergeAuthority ?? prior?.merge_authority ? { merge_authority: input.mergeAuthority ?? prior?.merge_authority } : {}),
			resolve_attempts: Math.min((prior?.resolve_attempts ?? 0) + (input.bumpResolve ? 1 : 0), 20),
			facts: facts.length > 0 ? facts : ["no facts recorded"],
			reason: input.reason.slice(0, 600),
			started_at: prior?.started_at ?? at,
			updated_at: at,
		};
		const parsed = validate<IntegrationRecord>(IntegrationRecordSchema, record);
		if (!parsed.ok) {
			throw new IntegrateError(`refusing to write an invalid integration record for ${input.jobId}:\n  ${parsed.errors.join("\n  ")}`);
		}
		atomicWriteJson(this.file(input.jobId), parsed.value);
		if (input.next === "surface") {
			this.#event(input.jobId, "integration_surfaced", { step: input.step, reason: parsed.value.reason });
		}
		return {
			job_id: input.jobId,
			branch: input.branch,
			step: input.step,
			next: input.next,
			facts: parsed.value.facts,
			reason: parsed.value.reason,
			record: parsed.value,
			...(input.prUrl ? { pr_url: input.prUrl } : {}),
			...(input.headSha ? { head_sha: input.headSha } : {}),
			...(input.reviewResumeAt ? { review_resume_at: input.reviewResumeAt } : {}),
			...(input.merge ? { merge: input.merge } : {}),
			...(input.teardown ? { teardown: input.teardown } : {}),
			...(input.resolveReceipt ? { resolve_receipt: input.resolveReceipt } : {}),
			...(input.resolveError ? { resolve_error: input.resolveError } : {}),
			...(input.endState ? { end_state: input.endState } : {}),
		};
	}

	#checkpoints(): CheckpointStore {
		return new CheckpointStore(this.#options.home, { kind: "merge" });
	}

	#event(
		jobId: string,
		kind: "integration_advanced" | "integration_surfaced" | "integration_permitted",
		payload: Record<string, unknown>,
	): void {
		try {
			this.#options.runs?.open(jobId).cp(kind, { job_id: jobId, ...payload });
		} catch {
			// A run log that cannot be written must never fail a merge that happened.
		}
	}

	/** The hold, if any. `probe` is false while draining (or on an unreadable hold): then no process may start. */
	#readHold(jobId: string): { text: string; readable: boolean; probe: boolean; why: string } | undefined {
		let draining: boolean;
		try {
			draining = readDrain(this.#options.home) !== undefined;
		} catch {
			draining = true;
		}
		try {
			const hold = new IntegrationHolds(this.#options.home).get(jobId);
			if (!hold) return undefined;
			return { text: hold.reason, readable: true, probe: !draining, why: "the parent is draining; no process is started" };
		} catch (error) {
			return { text: (error as Error).message, readable: false, probe: false, why: "the hold could not be read" };
		}
	}

	/** A held step: `wait`, with whatever was seen so far. The CI clause leads so the 600-char reason bound never cuts it. */
	#heldResult(jobId: string, branch: string, hold: { text: string; readable: boolean }, seen: { facts: string[]; prUrl?: string; headSha?: string; lead?: string }): IntegrateResult {
		const lead = seen.lead ? `${seen.lead}; ` : "";
		const reason = hold.readable
			? `${jobId}: ${lead}integration held: ${hold.text}. Release the hold before integration continues.`
			: `${jobId}: ${lead}${hold.text}. Integration waits until the hold can be read or explicitly released.`;
		return this.#write({ jobId, branch, step: "merge", next: "wait", facts: [...seen.facts, reason], ...(seen.prUrl ? { prUrl: seen.prUrl } : {}), ...(seen.headSha ? { headSha: seen.headSha } : {}), reason });
	}

	#combined(input: Parameters<typeof combinedGate>[1]) {
		return combinedGate(this.#options.home, input, (cwd, url) => this.#viewPr(cwd, url), stop => this.#write(stop));
	}

	/** picp-03o/N3: active work and a live blocked (or unreadable) report are never merged. Re-read before each merge. */
	#deliveryBlocked(input: { jobId: string; branch: string; facts: string[]; prUrl: string; head?: string }): IntegrateResult | undefined {
		const { jobId, branch, prUrl, head } = input;
		const record = this.#options.fleet.get(jobId);
		const phase = record?.phase;
		const promoting = this.promoting(jobId);
		if (phase === "waiting" || phase === "launching" || promoting) {
			const fact = `worker phase ${phase}${promoting ? "; promotion in flight" : ""}`;
			return this.#write({ jobId, branch, step: "start", next: "resolve", facts: [...input.facts, fact], prUrl, ...(head ? { headSha: head } : {}),
				reason: `${jobId}: ${fact}. The implementer is already working; wait for its report. Nothing was merged and no further promotion was sent.` });
		}
		const fixRefusal = finalFixMergeRefusal(this.#options.home, { jobId, job: record, head, prUrl, facts: input.facts });
		if (fixRefusal) return this.#write({ jobId, branch, step: "review", next: "surface", facts: [...input.facts, "final fix no longer accepted at merge issuance"], prUrl, ...(head ? { headSha: head } : {}), reason: fixRefusal });
		const report = readLiveReport(this.#options.home, jobId);
		if (report.state === "absent" || report.state === "done") return undefined;
		const generation = (record?.supersessions ?? 0) + 1;
		const blockers = report.state === "blocked" ? report.blockers : [];
		const facts = [...input.facts, `envelope generation ${generation}: ${report.state === "blocked" ? "blocked" : `unreadable: ${report.detail}`}`];
		for (const blocker of blockers) facts.push(`blocker: ${blocker}`);
		if (report.state === "blocked" && report.head_sha) facts.push(`blocked report head ${report.head_sha.slice(0, 12)}`);
		const why = report.state === "blocked" ? `reported blocked: ${blockers[0] ?? "no blocker named"}` : `has an unreadable envelope.json (${report.detail})`;
		const reason =
			`${jobId}: generation ${generation} ${why.slice(0, 220)}. A blocked delivery is never merged; nothing was touched. ` +
			`Clear the blocker and cp_send ${jobId} so it reports done, or merge ${prUrl} on GitHub yourself; the next cp_integrate finishes either way.`;
		return this.#write({ jobId, branch, step: "start", next: "surface", facts, prUrl, ...(head ? { headSha: head } : {}), reason: reason.slice(0, 600) });
	}

	#now(): Date {
		return (this.#options.now ?? (() => new Date()))();
	}

	async #run(cwd: string, bin: string, args: readonly string[], options?: { stdin?: string; timeoutMs?: number }) {
		const custom = this.#options.run;
		if (custom) return custom(cwd, bin, args, options);
		return defaultRun(cwd, bin, args, options);
	}
}

// ---------------------------------------------------------------------------
// The promote texts — generated in code, never composed by a model
// ---------------------------------------------------------------------------

/**
 * A conflicting PR, handed back to the author who knows both sides: merge, never rebase, reset or force push.
 * A server-side `gh pr update-branch --rebase` may have rewritten origin/<branch>; merging it in carries the same
 * changes on both sides, so it normally merges cleanly and keeps unpushed commits; the plain push fast-forwards.
 */
export function conflictMessage(input: { jobId: string; branch: string; prUrl: string; base: string }): string {
	return [
		`${input.jobId}: ${input.prUrl} conflicts with ${input.base} and cannot be merged.`,
		"",
		`First, \`git fetch origin\`. Only if \`git rev-list --count HEAD..origin/${input.branch}\` is not 0 (the branch moved on the server), ` +
			`\`git merge origin/${input.branch}\` — never a reset: the merge keeps your unpushed commits.`,
		"",
		`Then \`git fetch origin && git merge origin/${input.base}\` and resolve the conflicts so **both sides survive**. Never weaken a test`,
		"or delete code to make a conflict go away; if you cannot keep both, `git merge --abort`, stop and report blocked",
		"with the exact conflict and what you tried. Never rebase.",
		"",
		`Commit the merge, run the project's checks, then a plain \`git push\` to ${input.branch} — never a force push, never a`,
		"second PR, never a new branch. Reply with one line naming the new head sha.",
		"Your envelope slot was reopened when this was delivered, so you may call report_result once more.",
	].join("\n");
}

/** A red head, handed back: merge origin only if it moved, never reset, then a plain push (cp-c1ur N6). */
export function ciFailedMessage(input: { jobId: string; branch: string; prUrl: string; reason: string }): string {
	return [
		`${input.jobId}: CI is red on the pushed head of ${input.prUrl} — ${input.reason}.`,
		"",
		`First, \`git fetch origin\`. Only if \`git rev-list --count HEAD..origin/${input.branch}\` is not 0 (someone pushed after you), ` +
			`\`git fetch origin && git merge origin/${input.branch}\` — never a reset: the merge keeps your unpushed commits, which \`git rev-list --count origin/${input.branch}..HEAD\` counts.`,
		"",
		"Then fix the cause on this same branch with one more commit, run the project's checks, and a plain",
		"`git push` — never a force push. Do not wait for or poll CI: the parent verifies it against the sha you report.",
		"Reply with one line naming what you changed and the new head sha.",
		"Your envelope slot was reopened when this was delivered, so you may call report_result once more.",
	].join("\n");
}

/** One relayable block per call. Facts travel; a diff never does. */
export function formatIntegration(result: IntegrateResult): string {
	const lines = [`${result.job_id} integrate: ${result.step} -> ${result.next}`, `  ${result.reason}`];
	for (const fact of result.facts) lines.push(`  - ${fact}`);
	const authority = result.record.merge_authority;
	if (authority) {
		lines.push(
			`  authority: ${authority.kind}` +
				`${authority.merge_state_status ? ` (mergeStateStatus=${authority.merge_state_status})` : ""} at ${authority.head_sha.slice(0, 12)}`,
		);
	}
	if (result.end_state) {
		lines.push(
			`  end state: receipt=${result.end_state.merge_receipt} fleet_done=${result.end_state.fleet_done}` +
				`${result.end_state.closed_reason ? ` (${result.end_state.closed_reason})` : ""} br_closed=${result.end_state.br_closed}`,
		);
	}
	return lines.join("\n");
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/** A checkpoint scope: 12 hex chars of the head sha, lower case. */
function scopeOf(headSha: string): string {
	return headSha.slice(0, 12);
}

/**
 * Is this a ref `cp_integrate`'s retention policy may delete? Only a name
 * strictly under `refs/cp-salvage/`, with no path traversal and no trailing
 * slash — the second guard behind `for-each-ref`'s own scoping, because the
 * argument to a delete must be checked by the code that issues it (cp-wcy5).
 */
export function isSalvageRef(ref: string): boolean {
	return (
		ref.startsWith(SALVAGE_REF_PREFIX) &&
		ref.length > SALVAGE_REF_PREFIX.length &&
		!ref.endsWith("/") &&
		!ref.includes("..") &&
		!/\s/.test(ref)
	);
}

/** `AwaitingItem.decision` is bounded to `AWAITING_DECISION_MAX_CHARS` (100). */
function boundedDecision(text: string): string {
	return text.length <= AWAITING_DECISION_MAX_CHARS ? text : `${text.slice(0, AWAITING_DECISION_MAX_CHARS - 1)}…`;
}

function prUrlFromReceipts(receipts: readonly { kind: string; url?: string }[] | undefined): string | undefined {
	return (receipts ?? []).find((receipt) => receipt.kind === "pr" && receipt.url)?.url;
}

function isDirectory(path: string): boolean {
	try {
		return path.length > 0 && existsSync(path);
	} catch {
		return false;
	}
}

/**
 * The worktree's real git directory: `<worktree>/.git` when it is a directory,
 * and the path inside it when `.git` is the one-line `gitdir:` file every
 * linked worktree (i.e. every leased one) has. `undefined` when there is none.
 */
function resolveGitDir(worktree: string): string | undefined {
	if (!isDirectory(worktree)) return undefined;
	const dotGit = join(worktree, ".git");
	try {
		if (!existsSync(dotGit)) return undefined;
		if (statSync(dotGit).isDirectory()) return dotGit;
		const pointer = readFileSync(dotGit, "utf8").trim();
		const match = pointer.match(/^gitdir:\s*(.+)$/m);
		if (!match?.[1]) return undefined;
		const target = match[1].trim();
		return isAbsolute(target) ? target : join(worktree, target);
	} catch {
		return undefined;
	}
}

function defaultRun(cwd: string, bin: string, args: readonly string[], options?: { stdin?: string; timeoutMs?: number }) {
	return new Promise<{ status: number | null; stdout: string; stderr: string }>((resolvePromise) => {
		const child = execFile(bin, [...args], { cwd, timeout: options?.timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
			const status = typeof error?.code === "number" ? error.code : error ? 1 : 0;
			resolvePromise({ status, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
		});
		if (options?.stdin !== undefined) {
			// A child that exits before reading it all (or one that is not there at
			// all) must not turn into an unhandled EPIPE: the exit status is the
			// answer, and it arrives through the callback above either way.
			child.stdin?.on("error", () => {});
			child.stdin?.end(options.stdin);
		}
	});
}
