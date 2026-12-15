/**
 * `cp_send` — the only way a new message reaches a live worker.
 *
 * Three deliveries, one receipt vocabulary (`SendReceipt`):
 *
 *  | mode        | when                      | receipt     |
 *  |-------------|---------------------------|-------------|
 *  | `prompt`    | the worker is idle        | `delivered` (pi started it, or a handler consumed it) |
 *  | `steer`     | mid-run, change course    | `queued` (or `delivered` if an input handler consumed it) |
 *  | `follow_up` | mid-run, queue for after  | `queued` (or `delivered` if an input handler consumed it) |
 *  | `steer` (Codex) | mid-turn, slot open | `delivered` (disposition `steered`) on the CLI's ack, else `queued` |
 *  | `steer` (Claude CLI) | mid-turn, slot open | `queued` (disposition `steer_pending`: live input, echo not yet seen) |
 *
 * Receipts come from pi's per-input `disposition`, never from the busy flag.
 *
 * "delivered" means pi accepted the user message, **not** that the model
 * complied. A bare `prompt` to a busy worker is rejected by pi and reported
 * honestly as `failed` — never dressed up as queued.
 *
 * Promotion policy is ported: promote = same worker, same worktree, **same
 * model**. A cross-model role hop (planner → implementer) is teardown plus a
 * fresh dispatch, and is refused here.
 *
 * One invariant governs the rest: **a worker that can be given work must have
 * a way to report it.** Promoting a job that already filed an envelope reopens
 * its envelope slot first (`src/supersede.ts`), so the promoted run ends in a
 * report instead of in silence; a job whose delivery has landed is refused,
 * naming teardown + fresh dispatch. There is no third outcome: this send never
 * hands out work that could not be reported.
 *
 * A second invariant guards the queue itself (cp-send-idle-steer): a `steer`
 * or `follow_up` is only ever flushed by a turn that is already running, so
 * an explicit request for either against an **idle** worker is refused, not
 * silently accepted and left to sit in an empty queue forever — `auto` never
 * needs this, because it already resolves to `prompt` for an idle worker.
 */

import { featureForJob } from "./feature-plan.ts";
import { resolveFeatureInputs } from "./feature-outputs.ts";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assertNoAuthorityHold } from "./authority-hold.ts";
import { claimSiblingsNote } from "./sibling-checkouts.ts";
import { isScriptFleetRecord, type Risk, type SendReceipt } from "./contracts.ts";
import { assertNativeResume, NATIVE_ACK, nativeDoorRefusal, STEER_AFTER_REPORT } from "./drivers/claude-followup.ts";
import { NativeDriverError } from "./drivers/claude.ts";
import { CODEX_ACK } from "./drivers/codex.ts";
import { waitingLabel } from "./dispatch-queue.ts";
import type { NativeWaitInput } from "./native-wait-queue.ts";
import { borrowerOf, nativeDriverSpec } from "./drivers/registry.ts";
import type { NativeDriver } from "./worker-driver.ts";
import { readTask, type ResolvedTask } from "./dispatch.ts";
import { type BudgetCheck, checkBudget } from "./failures.ts";
import { voidInFlightFinalFix } from "./final-fix.ts";
import { type FleetStore, hasEnvelopeOnDisk } from "./fleet.ts";
import type { MandateStore } from "./mandate.ts";
import { projectDenial } from "./mandate-defaults.ts";
import { assertContinuationTask, continueForJob } from "./mandate-continuity.ts";
import { workIdentity } from "./mandate-accounting.ts";
import { decidePlanSend, recordPlanRevise, vetoedReviseRefusal } from "./plan-followup.ts";
import { inferScopeAndRisk } from "./pipeline.ts";
import { recordedPrReentry } from "./pr-bind.ts";
import { LIVE_PHASES } from "./preflight.ts";
import { assertNotDraining } from "./drain.ts";
import { inferredRiskGate, recordedProvenance, recordedRisk } from "./risk-warning.ts";
import { OPS_PROFILE_NAME } from "./ops-jobs.ts";
import { readStatusFile, rebuildStatus } from "./run-artifacts.ts";
import type { RunRegistry } from "./runs.ts";
import { noteNextGeneration } from "./checkpoint-history.ts";
import { decideReopen, reopenEnvelopeSlot, restoreEnvelopeSlot, type Supersession, type TaskUpdate, updateFrozenTask } from "./supersede.ts";
import { type BudgetSource, resolveBudgetSource } from "./worker-manager.ts";
import { readTaskAddenda, taskAddendaText } from "./task-addenda.ts";
import type { MessageState } from "./worker-messages.ts";
import type { WorkerManager } from "./worker-manager.ts";
import { policyBlockedRefusal, sessionPolicyBlocked } from "./worker-session-policy.ts";

export class SendError extends Error {}

/** What a native send did, in its driver's words; none for a failed send. */
function nativeAck(ack: { resumed: string; queued: string; steered?: string; pending?: string }, outcome: { receipt: SendReceipt; disposition?: string }): { native?: string } {
	if (outcome.disposition === "steered" && ack.steered) return { native: ack.steered };
	if (outcome.disposition === "steer_pending" && ack.pending) return { native: ack.pending };
	if (outcome.disposition === "resuming") return { native: ack.resumed };
	return outcome.receipt === "queued" ? { native: ack.queued } : {};
}

export const SEND_MODES = ["auto", "prompt", "steer", "follow_up"] as const;
export type SendMode = (typeof SEND_MODES)[number];
export type DeliveryMode = Exclude<SendMode, "auto">;

export interface SendRequest {
	retryId?: string;
	correlationId?: string;
	/** Native capacity queue only. */
	waitingMessageId?: string;
	jobId: string;
	message: string;
	/** `auto` picks `prompt` when idle and `steer` when busy. */
	mode?: SendMode;
	/**
	 * The model this message assumes it is talking to. When given, it must be
	 * the worker's model: that is the promote rule, checked rather than trusted.
	 */
	model?: string;
	/**
	 * Replace the frozen task a diff reviewer scores against (cp-promote-task-
	 * record) with this text. Accepted only for a genuine promotion of an IDLE
	 * worker — the mode this send resolves to must be `prompt` and the worker
	 * must not be busy — same as dispatch's `task`; never for a `steer` or
	 * `follow_up`, which must not silently rewrite scope. Applied only once the
	 * worker actually took the message (`receipt: "delivered"`); a failed send
	 * leaves the frozen task untouched. Mutually exclusive with `taskFile`.
	 */
	task?: string;
	/**
	 * Same as `task`, from a file (the ported `--task-file` for a promotion).
	 * Read in full, exactly like `DispatchRequest.taskFile`.
	 */
	taskFile?: string;
	/**
	 * `repair`: a fix asked of the job's own implementer (cp_integrate conflict/red CI, a diff-review revise). Gated
	 * as the mandate's `repair` use before delivery; a ship brief (`task`/`taskFile`) is a `promote` instead.
	 */
	purpose?: "repair";
	repairStage?: "ci" | "conflict";
	/** A quota continuation resumes its interrupted round: delivery never restarts the hard wall-clock bound. */
	keepRound?: boolean;
	/** Internal (the wait queue's replay): a full CLI rethrows its refusal instead of queueing again. */
	nativeReplay?: boolean;
	/** Internal: cp_integrate's own final-fix promote; every other delivery voids an in-flight final fix first. */
	finalFixOwner?: boolean;
}

export interface SendResult {
	message_id?: string;
	correlation_id?: string;
	state?: MessageState;
	deduplicated?: boolean;
	job_id: string;
	worker: string;
	mode: DeliveryMode;
	receipt: SendReceipt;
	busy_before: boolean;
	error?: string;
	/** The soft gate's verdict at the moment of delivery. */
	budget?: BudgetCheck;
	/**
	 * Set when this promote reopened a filed envelope slot: the job went back to
	 * `waiting` and the next `report_result` is accepted, not refused.
	 */
	superseded?: Supersession;
	/** Set when this send replaced the frozen task (`task`/`taskFile` given). */
	task_updated?: TaskUpdate;
	/** H6: an inferred-only risk:high against a recorded low promoted under ask_on risk:high; one line naming the keywords. */
	risk_warning?: string;
	/** N3c: what a native send actually did (resumed, queued until the turn ends, or a Codex turn/steer acked, C2b). */
	native?: string;
	/** cp-912x R5: the message waits for this CLI's slot (`state/native-wait.json`), delivered on it when a slot frees */
	waiting?: string;
}

export interface SenderOptions {
	fleet: FleetStore;
	manager: WorkerManager;
	runs: RunRegistry;
	/** Command post home; needed to read a run projection we did not open. */
	home?: string;
	/**
	 * A live value or a getter (cp-sr5). Pass a getter that re-reads
	 * `data/budgets.json` so a raise reaches the very next send — the soft
	 * gate this feeds (`warn_ratio`) must not run on a config snapshot frozen
	 * at construction while the per-job ceiling itself (`record.budget`, set at
	 * dispatch) stays intentionally frozen for the run's lifetime.
	 */
	budgets?: BudgetSource;
	/** When present, a paused/capped mandate or an unauthorized risk:high ship brief refuses this promotion. */
	mandates?: MandateStore;
	/**
	 * A delivered prompt starts a new round: the hard wall-clock
	 * bound restarts (`HardBoundsWatch.rearm`). Never called for a steer, a
	 * follow_up, or a send that failed. Returns whether a watch was rearmed.
	 */
	onPromptDelivered?: (jobId: string) => boolean;
	/** 4b-1: relaunch a job whose idle worker HeldRelease stopped; used only when `released(jobId)` is true. */
	revive?: (jobId: string) => Promise<unknown>;
	/** 4b-1: was this job's process last stopped by HeldRelease (and not revived since)? */
	released?: (jobId: string) => boolean;
	/** awaiting_merge: resume a parked job on a fresh lease (AwaitingMergeResume#resume); its note leads the message. */
	resume?: (jobId: string) => Promise<{ note: string }>;
	/** cp-912x R5: keep a send whose CLI is full waiting for that CLI (NativeWaitQueue.enqueue). */
	wait?: (input: NativeWaitInput) => { entry: { request: { message_file?: string } }; position: number };
}

const MARKER_FOR_MODE: Readonly<Record<DeliveryMode, "prompt_sent" | "steer_sent" | "follow_up_sent">> = Object.freeze({
	prompt: "prompt_sent",
	steer: "steer_sent",
	follow_up: "follow_up_sent",
});

export class Sender {
	readonly #options: SenderOptions;
	/** In-flight sends per job (a counter: two concurrent sends to one job both count). */
	readonly #sending = new Map<string, number>();
	readonly #pending = new Map<string, Promise<SendResult>>();

	constructor(options: SenderOptions) {
		this.#options = options;
	}

	/** True while a send to this job is in flight (HeldRelease never releases it then). */
	sending(jobId: string): boolean {
		return (this.#sending.get(jobId) ?? 0) > 0;
	}

	reconcile(entries: readonly { job_id: string; outcome: string }[]): void {
		const { fleet, runs } = this.#options;
		for (const { job_id: id, outcome } of entries) {
			if (outcome === "live" || outcome === "parked" || outcome === "terminal") continue;
			if (!readStatusFile(fleet.home, id)?.pending_messages?.length) continue;
			const owned = runs.get(id);
			runs.open(id).messages.reconcile("parent recovery");
			if (!owned) runs.close(id);
		}
	}

	async send(request: SendRequest): Promise<SendResult> {
		const { jobId } = request;
		const record = this.#options.fleet.get(jobId);
		if (!record || isScriptFleetRecord(record)) return this.#send(request);
		const run = this.#options.runs.open(jobId);
		const { row, repeat } = run.messages.begin(request, run.generation, record.worker.driver ?? "pi");
		const id = row.message_id;
		if (repeat) {
			const active = this.#pending.get(id);
			if (active) return { ...await active, deduplicated: true };
			return run.messages.repeat(row);
		}
		this.#sending.set(jobId, (this.#sending.get(jobId) ?? 0) + 1);
		try {
			const pending = this.#send({ ...request, waitingMessageId: id }).then((result) => {
				const current = result.waiting ? run.messages.transport(id, result) : run.messages.get(id);
				return { ...result, message_id: id, state: current.state,
					...(row.correlation_id ? { correlation_id: row.correlation_id } : {}) };
			});
			this.#pending.set(id, pending);
			return await pending;
		} catch (error) {
			if (!request.nativeReplay || waitingLabel(error) === undefined) run.messages.refused(id);
			throw error;
		} finally {
			this.#pending.delete(id);
			const left = (this.#sending.get(request.jobId) ?? 1) - 1;
			if (left > 0) this.#sending.set(request.jobId, left);
			else this.#sending.delete(request.jobId);
		}
	}

	async #send(request: SendRequest): Promise<SendResult> {
		const { fleet, manager, runs } = this.#options;
		let message = request.message.trim();
		if (message.length === 0) throw new SendError(`cp_send ${request.jobId}: empty message`);

		// Conversation revise / planner question (cp-command-post-autonomy-programme-cur.3.3):
		// the operator's own words, mapped in AGENTS.md, become this promote's message. Code
		// only enforces the two invariants the AGENTS.md prose cannot: refuse a revise once the
		// plan checkpoint is approved and the implementer is dispatched, and one open revise at a
		// time per job. A message that is neither phrase nor marker is untouched (`ignore`).
		const home = this.#options.home ?? fleet.home;
		const planDecision = decidePlanSend({
			home,
			jobId: request.jobId,
			message,
			implementerDispatched: (shipId) => Boolean(fleet.get(shipId)),
		});
		if (planDecision.kind === "refuse") throw new SendError(planDecision.reason);
		if (planDecision.kind !== "ignore") message = planDecision.message;
		// N4: a veto-forced escalate already spent the one revise; free text must not reopen it.
		const vetoed = vetoedReviseRefusal(home, request.jobId, message);
		if (vetoed) throw new SendError(vetoed);

		let record = fleet.get(request.jobId);
		if (!record) {
			throw new SendError(`no fleet record for ${request.jobId} — dispatch it first (cp_dispatch)`);
		}
		if (isScriptFleetRecord(record)) throw new SendError(`${request.jobId} is a script job; cp_send cannot promote or replay it`);
		if (featureForJob(home, request.jobId)) {
			if (request.task !== undefined || request.taskFile !== undefined) throw new SendError("the approved feature task is immutable");
			await resolveFeatureInputs(home, fleet, request.jobId);
		}
		const native = record.worker?.driver !== undefined;
		const spec = native ? nativeDriverSpec(record.worker.driver as NativeDriver) : undefined;
		if (spec && !spec.steers && request.mode === "steer") throw new SendError(nativeDoorRefusal(request.jobId, "steer"));
		// A native worker's tool set, policy and env are fixed at spawn: a research worker never takes a ship brief.
		if (native && record.kind === "research" && (request.task !== undefined || request.taskFile !== undefined)) {
			throw new SendError(`${request.jobId} runs on the ${spec?.label} driver as research: a kind-changing promotion (a new brief via task/task_file) is refused, since its tools and policy were fixed at spawn. Tear it down and dispatch a ship job. Nothing was sent.`);
		}
		if (record.phase === "failed") {
			throw new SendError(
				native
					? `${request.jobId} is failed (${record.failure?.class ?? "no class recorded"}); cp_revive ${request.jobId} resumes its ${spec?.label} ${spec?.session} (continue_failed runs as that same plain revive).`
					: `${request.jobId} is failed (${record.failure?.class ?? "no class recorded"}); a brief does not revive it. Continue it on ` +
						`its original lease: cp_revive ${request.jobId} continue_failed:true (plan, then confirm), then cp_send — never a ` +
						"takeover job, a new branch or a force push.",
			);
		}
		const parked = record.phase === "awaiting_merge";
		if (parked && !this.#options.resume) {
			throw new SendError(`${request.jobId} is parked awaiting a team merge (no worker or lease) and this session has no resume path; nothing was sent.`);
		}
		if (!LIVE_PHASES.includes(record.phase) && !parked) {
			throw new SendError(
				`${request.jobId} is ${record.phase}; there is nothing to promote. A finished job is teardown + fresh dispatch ` +
					`(cp_teardown ${request.jobId}, then cp_dispatch a new job id), never a brief to a closed envelope slot` +
					`${record.phase === "done" ? recordedPrReentry(home, record) : ""}.`,
			);
		}

		// P2: a transcript the summarizer marked policy-blocked takes no new work — checked before any wait, restore,
		// envelope reopen or delivery. pi writes the file at the first user message, so an absent one has no marker.
		const sessionFile = record.worker.session_file;
		let policyBlocked: boolean;
		try {
			policyBlocked = existsSync(sessionFile) && (await sessionPolicyBlocked(sessionFile));
		} catch (error) {
			throw new SendError(`cp_send ${request.jobId}: ${(error as Error).message}. Nothing was sent; surface it and keep the lease.`);
		}
		if (policyBlocked) throw new SendError(policyBlockedRefusal(request.jobId, sessionFile));

		// The invariant, checked before anything is delivered: could a report for
		// this brief still be accepted? A landed delivery cannot be reopened, and
		// that is a refusal with a path, never a silently unreportable promote.
		const reopen = decideReopen(record);
		if (reopen.kind === "refuse") throw new SendError(reopen.reason);
		const denied = projectDenial(home, record.project);
		if (denied) throw new SendError(denied);
		// A new ship-task promotion meets the authority hold before any continuation write, resume, restore or reopen.
		if ((request.task !== undefined || request.taskFile !== undefined) && record.kind === "ship" && this.#options.mandates) {
			const hint = readTask({ jobId: request.jobId, task: request.task, taskFile: request.taskFile }).forInference;
			try {
				assertNoAuthorityHold(this.#options.mandates, { jobId: request.jobId, project: record.project, kind: "ship", pathHints: [hint] });
			} catch (error) {
				throw new SendError((error as Error).message);
			}
		}

		// Mandate permission for a repair comes first: a refused repair never relaunches a released worker.
		// A parked job's resume takes a lease and a spawn, so it needs the same permission whatever the purpose.
		if (this.#options.mandates) {
			await continueForJob(this.#options.mandates, request.jobId, fleet.read().jobs, "promote");
			this.#assertContinuationPermission(request.jobId);
		}
		// PR-B: restoring a released native worker relaunches it, so any send (operator, repair, revise) is gated first.
		const releasedNative = native && !parked && this.#options.released?.(request.jobId) === true;
		if ((parked || releasedNative || (request.purpose === "repair" && request.task === undefined && request.taskFile === undefined)) && this.#options.mandates) {
			try {
				this.#options.mandates.assertPermitted("repair", { jobId: request.jobId, project: record.project, kind: record.kind }, fleet.read().jobs);
			} catch (error) {
				const message = (error as Error).message;
				throw new SendError(releasedNative ? `${request.jobId} stays held and released (its ${spec?.label} slot was given up); nothing was sent or relaunched: ${message}` : message);
			}
		}
		if (parked) {
			assertNotDraining(home, `resume of parked ${request.jobId}`);
			try {
				message = `${(await this.#options.resume!(request.jobId)).note}\n\n${message}`;
			} catch (error) {
				throw new SendError(`${request.jobId}: resume from awaiting_merge refused — ${(error as Error).message}. Nothing was sent.`);
			}
			// Resume rewrote phase, worktree, lease and worker handle: the rest of this send reads the record it left.
			const resumed = fleet.get(request.jobId);
			if (!resumed) throw new SendError(`${request.jobId}: the fleet record vanished after resume; nothing was sent`);
			record = resumed;
		}

		// 4b-1: never deliver into a worker HeldRelease is stopping; wait for its observed exit, then restore it.
		// Draining wins first: waiting out a stop or restoring a released worker would start new work.
		const stopping = manager.whenStopped(request.jobId);
		if (stopping) {
			assertNotDraining(home, `promotion or send to stopping ${request.jobId}`);
			await stopping.catch(() => undefined); // a failed stop is HeldRelease's to report; the re-read below decides
		}
		let managed = manager.get(request.jobId);
		const noLiveWorker = () =>
			`${request.jobId} has no live worker in this session (fleet phase ${record.phase}, pid ${record.worker.pid}). ` +
			`cp_revive ${request.jobId} to relaunch it from ${record.worker.session_file || "its session file"}, or tear the job down.`;
		// A resumed worker was just relaunched; it is never a released one to restore a second time.
		if (!managed && !parked && this.#options.revive && this.#options.released?.(request.jobId)) {
			assertNotDraining(home, `restore of released ${request.jobId}`);
			try {
				await this.#options.revive(request.jobId);
			} catch (error) {
				if (waitingLabel(error) !== undefined) return this.#wait(request, error);
				throw new SendError(`${noLiveWorker()} Restoring the released worker failed: ${(error as Error).message}`);
			}
			managed = manager.get(request.jobId);
		}
		if (!managed || !managed.worker.alive) {
			throw new SendError(noLiveWorker());
		}
		if (request.model && request.model !== managed.model) {
			throw new SendError(
				`${request.jobId} runs ${managed.model}, not ${request.model} — a cross-model role hop is teardown + fresh dispatch, never a promote`,
			);
		}

		// The idle-steer trap (cp-send-idle-steer): `steer` is only flushed "after
		// the current assistant turn", and `follow_up` only "when the agent
		// finishes" — both require a turn that is already running. A settled
		// worker (reported or not) has no such turn, so an explicit steer/follow_up
		// sent to one does not fail, it QUEUES — pi answers `success: true`, this
		// method would return `queued`, and nothing will ever consume it: no new
		// turn starts on its own, so the message (and the job) sits idle forever
		// looking "queued", not stuck. Auto mode never causes this (it already
		// picks `prompt` for an idle worker below), so this only fires when the
		// caller explicitly asked to steer/follow-up a worker that is not busy.
		// Checked before any side effect (budget events, envelope reopen, settle
		// clear) so a refused send changes nothing.
		// A drain lets a running turn settle, so only a steer into a busy worker's run passes. Anything else
		// (a prompt or brief, any send to an idle worker, a follow_up that queues a turn after the settle point)
		// starts or queues new work, and names the drain instead.
		const steerIntoRun = !native && managed.worker.busy && (request.mode === undefined || request.mode === "auto" || request.mode === "steer") && request.task === undefined && request.taskFile === undefined;
		if (!steerIntoRun) assertNotDraining(home, `promotion or ${request.mode ?? "auto"} send to ${managed.worker.busy ? "busy" : "idle"} ${request.jobId}`);
		if ((request.mode === "steer" || request.mode === "follow_up") && !managed.worker.busy) {
			throw new SendError(
				`${request.jobId} is idle, not mid-turn: a "${request.mode}" message queues for a turn that is not ` +
					`running, and pi will never start one on its own to deliver it — it would sit queued forever and the ` +
					`job would look busy when it is not. Send it as mode: "prompt" (or omit mode / use "auto") to reach an ` +
					`idle worker.`,
			);
		}

		const busy = managed.worker.busy;
		// C2b: a steer never reopens a filed report slot; once filed, a busy steering job queues a new turn instead.
		// A native worker's report counts once its envelope is on disk: intake stamps reported_at a moment later.
		const reportFiled = () => fleet.get(request.jobId)?.reported_at !== undefined || (native && hasEnvelopeOnDisk(home, request.jobId));
		const filed = reportFiled();
		if (busy && spec?.steers && filed && request.mode === "steer") {
			throw new SendError(`${request.jobId} has already reported: a steer cannot reopen its report slot; send with mode auto or follow_up to queue a new turn. Nothing was sent.`);
		}
		const nativeBusy = spec?.steers && !filed ? "steer" : "follow_up";
		let mode: DeliveryMode = request.mode && request.mode !== "auto" ? request.mode : busy ? (native ? nativeBusy : "steer") : "prompt";

		// cp-promote-task-record: a scope change only becomes the frozen task a
		// reviewer scores against when it arrives through a genuine promotion of an
		// IDLE worker — the actual promote case, not merely a send that resolved to
		// the word "prompt". An ordinary steer or follow_up is mid-run guidance to a
		// worker already acting on the frozen brief, never a redefinition of it, and
		// an explicit `mode: "prompt"` aimed at a worker that is still busy is not a
		// promotion either — pi will refuse that bare prompt outright, so a task
		// replacement gated only on the mode string would still fire before the
		// worker ever saw the new scope. Validated here (nothing mutated yet); the
		// resolved text is applied below only once `outcome.receipt === "delivered"`,
		// so a failed or refused send — for any reason, including this one — leaves
		// the frozen task exactly as it was.
		let resolvedTask: ResolvedTask | undefined;
		if (request.task !== undefined || request.taskFile !== undefined) {
			if (mode !== "prompt" || busy) {
				throw new SendError(
					`${request.jobId}: task/taskFile is only accepted with a promotion of an idle worker (mode "prompt"); this send ` +
						`resolved to "${mode}"${busy ? " against a busy worker" : ""}. A steer, a follow_up, or a prompt aimed at a worker ` +
						"still mid-turn must never rewrite the frozen task a diff reviewer scores against — wait for it to settle, then promote it.",
				);
			}
			resolvedTask = readTask({ jobId: request.jobId, task: request.task, taskFile: request.taskFile });
		}

		if (resolvedTask && this.#options.mandates) {
			const selected = this.#options.mandates.selection("promote", { jobId: request.jobId, project: record.project, kind: record.kind }, fleet.read().jobs);
			assertContinuationTask(selected?.grant, request.jobId, resolvedTask.forInference, home);
		}
		// risk:high gates this promotion exactly like a direct dispatch
		// (pi-command-post-autonomy-programme-cur.2.4): a promoted ship brief is a
		// fresh implementer brief, and a caller must not be able to bypass the
		// dispatch gate by starting a job low-risk and promoting risky work into it.
		// Checked here \u2014 validated, nothing mutated yet \u2014 from the new brief's own
		// words, the same signal set `cp_dispatch` reads.
		let riskWarning: string | undefined;
		if (resolvedTask && record.kind === "ship" && this.#options.mandates) {
			const assessed = inferScopeAndRisk(resolvedTask.forInference);
			const routing = record.routing;
			const routedFrom = routing?.risk === "high" ? (routing.provenance?.risk ?? "inferred") : assessed.risk ? "inferred" : "defaulted";
			// H6: the risk a parent or planner recorded at dispatch, or the new task's header declares; an inferred-only high then warns, not gates.
			const recorded = recordedRisk({ ...(routing?.risk && recordedProvenance(routing.provenance?.risk) ? { requested: routing.risk } : {}), ...(routing?.recorded_risk ? { fleet: routing.recorded_risk } : {}), taskText: resolvedTask.forInference });
			const gate = inferredRiskGate({
				mandates: this.#options.mandates,
				jobs: fleet.read().jobs,
				job: { jobId: request.jobId, project: record.project, kind: record.kind, pathHints: [resolvedTask.forInference], ops: record.worker.profile === OPS_PROFILE_NAME },
				routed: routing?.risk === "high" ? "high" : (assessed.risk ?? "low"),
				routedFrom,
				...(recorded ? { recorded: recorded.risk, recordedFrom: recorded.from } : {}),
				text: resolvedTask.forInference,
			});
			const risk: Risk = gate.risk;
			riskWarning = gate.warning;
			try {
				await this.#options.mandates.assertDispatchAllowed(
					{
						jobId: request.jobId,
						project: record.project,
						kind: record.kind,
						pathHints: [resolvedTask.forInference],
						risk,
						evidence: [...(assessed.riskReason ? [assessed.riskReason] : []), ...(gate.evidence ? [gate.evidence] : [])],
						promotion: true,
					},
					fleet.read().jobs,
				);
			} catch (error) {
				throw new SendError((error as Error).message);
			}
		}

		message += taskAddendaText(readTaskAddenda(home, request.jobId));

		// Soft budget gate: checked from usage events BEFORE the next message.
		// A breach escalates to the operator and is carried on the receipt, but it
		// never severs parent -> worker delivery: the message that fixes a run
		// (a steer) is the cheapest correction there is, and blocking it does not
		// save a token — the worker keeps running and burning them regardless,
		// just without the correction (cp-d7y). The effective ceiling is also
		// frozen into the run at dispatch, so a mid-run budget edit cannot change
		// it anyway; refusing the send and pointing at data/budgets.json was
		// advice that could not work for the exact situation that triggered it.
		const budget = this.#checkBudget(request.jobId);
		if (budget?.state === "exceeded") {
			runs.open(request.jobId).cp("budget_exceeded", { ...budget });
		}
		if (budget?.state === "warn") {
			runs.open(request.jobId).cp("budget_warning", { ...budget });
		}
		// cp-912x ruling: while its reviewer runs in this author's slot, waking the author would overfill its CLI.
		const borrower = native ? borrowerOf(manager, request.jobId) : undefined;
		if (borrower) {
			const full = new NativeDriverError(`${request.jobId} cannot resume while its reviewer is using the held author's slot (${borrower})`, "occupied", record.worker.driver as NativeDriver);
			return this.#wait(request, full, `its reviewer is using the held author's slot (${borrower})`);
		}
		// N3c: a native send starts or queues a claude process, so it passes the native admission before anything moves.
		if (native) {
			try {
				await assertNativeResume({ home, jobId: request.jobId, what: mode === "steer" ? "steer" : busy ? "queued follow-up" : "resume" });
			} catch (error) {
				return this.#wait(request, error);
			}
			// The admission awaited: a report filed or a drain begun meanwhile wins over a native steer.
			if (mode === "steer") {
				assertNotDraining(home, `steer to busy ${request.jobId}`);
				if (reportFiled()) {
					if (request.mode === "steer") throw new SendError(`${request.jobId} has already reported: a steer cannot reopen its report slot; send with mode auto or follow_up to queue a new turn. Nothing was sent.`);
					mode = "follow_up";
				}
			}
		}

		if (!request.finalFixOwner) voidInFlightFinalFix(home, request.jobId);
		// Reopen BEFORE delivering: for the window between the two, the worker must
		// never be holding work it cannot report (see supersede.ts for the ordering
		// argument). A promote that changes nothing here returns undefined. A native steer never reopens a slot.
		const reopenSlot = () => reopenEnvelopeSlot({
			home: this.#options.home ?? fleet.home,
			fleet,
			runs,
			jobId: request.jobId,
			reason: `promoted with a new brief (cp_send ${request.mode ?? "auto"})`,
		}).then((prior) => {
			if (prior && record.kind === "ship") {
				try { noteNextGeneration(home, record, prior.generation + 1, request.purpose ? request.repairStage ?? "review" : undefined); }
				catch (error) { runs.open(request.jobId).cp("checkpoint_captured", { error: String(error) }); }
			}
			return prior;
		});
		let superseded = native && mode === "steer" ? undefined : await reopenSlot();
		// Same invariant from the other side (cp-settle-without-report): a new brief
		// is a new chance to report, so the settle nudge budget resets with it. A
		// worker that used its one nudge on the previous brief still gets one for
		// this one — the bound is per brief, never per job lifetime.
		await fleet.clearUnreportedSettles(request.jobId);

		this.#assertContinuationPermission(request.jobId);
		// A native worker queues a busy prompt and starts a turn on an idle one, but refuses an idle follow_up:
		// the busy read above can be stale by delivery, so the native follow_up travels as the verb both states take.
		const siblingsNote = native ? undefined : claimSiblingsNote(home, request.jobId); // left by a pi revive
		const messageId = request.waitingMessageId!;
		const run = runs.open(request.jobId);
		const wire = siblingsNote ? `${siblingsNote.text}\n\n${message}` : message;
		run.messages.beforeWrite(messageId, run.generation, mode, busy, wire);
		let outcome = await managed.worker.send(wire, native && mode === "follow_up" ? "prompt" : mode, undefined, messageId)
			.catch((error: unknown) => { siblingsNote?.settle(false); throw error; });
		siblingsNote?.settle(outcome.receipt !== "failed");
		// The worker's report landed after the recheck and it refused the steer, nothing taken: auto queues a new turn.
		if (native && mode === "steer" && request.mode !== "steer" && outcome.error?.includes(STEER_AFTER_REPORT)) {
			mode = "follow_up";
			superseded = await reopenSlot();
			run.messages.beforeWrite(messageId, run.generation, mode, busy, message);
			outcome = await managed.worker.send(message, "prompt", undefined, messageId);
		}
		const uncertain = outcome.receipt === "failed" && /timeout|exited|closed|failed to write/i.test(outcome.error ?? "");
		run.messages.transport(messageId, { receipt: outcome.receipt, mode, busy_before: busy }, uncertain ? "uncertain" : outcome.disposition);
		// A native worker that failed the prompt, for any reason, took no brief: its filed envelope stands again (N4l).
		if (native && superseded && outcome.receipt === "failed") {
			await restoreEnvelopeSlot({ home: this.#options.home ?? fleet.home, fleet, runs, jobId: request.jobId, reason: outcome.error ?? "the native worker failed the prompt", supersession: superseded, phase: record.phase });
		}

		// Same delivered-only rule as the task-replacement below: a revise that was never
		// actually taken by the worker must not close the one-open-revise window.
		if (planDecision.kind === "revise" && outcome.receipt === "delivered") {
			recordPlanRevise(home, planDecision.researchId, planDecision.text, new Date().toISOString());
		}

		const rearmed = (mode === "prompt" || (native && mode === "follow_up")) && outcome.receipt === "delivered" && !request.keepRound && this.#options.onPromptDelivered?.(request.jobId) === true;

		// The marker is written whatever the receipt says: a refused delivery is
		// exactly the kind of fact a run log exists to keep.
		runs.open(request.jobId).cp(MARKER_FOR_MODE[mode], {
			receipt: outcome.receipt,
			message_id: messageId,
			...(outcome.disposition ? { disposition: outcome.disposition } : {}),
			bytes: message.length,
			busy_before: busy,
			// The dashboard's "Implementer · repair" reads this; nothing else recorded which sends were repairs.
			...(request.purpose ? { purpose: request.purpose } : {}),
			...(rearmed ? { wall_clock_rearmed: true } : {}),
			...(superseded ? { superseded_generation: superseded.generation } : {}),
			...(outcome.error ? { error: outcome.error } : {}),
			...(riskWarning ? { risk_warning: riskWarning } : {}),
		});

		// Applied only now, after the worker actually took the brief: a delivery
		// that failed (a race that made the worker busy between the guard above and
		// this send, pi refusing the prompt, anything else) must leave the frozen
		// task exactly as it was, never replaced for a brief nobody received.
		let taskUpdate: TaskUpdate | undefined;
		if (resolvedTask && outcome.receipt === "delivered") {
			const generation = (record.task_generations ?? 0) + 1;
			taskUpdate = updateFrozenTask({
				home: this.#options.home ?? fleet.home,
				jobId: request.jobId,
				generation,
				text: resolvedTask.forInference,
				source: request.taskFile !== undefined ? "task_file" : "task",
			});
			await fleet.mutate((jobs) => {
				const job = jobs.find((candidate) => candidate.job_id === request.jobId);
				if (!job) throw new SendError(`no fleet record for ${request.jobId}`);
				job.task_generations = generation;
			});
			runs.open(request.jobId).cp("original_task_updated", { ...taskUpdate });
		}

		return {
			job_id: request.jobId,
			worker: request.jobId,
			mode,
			receipt: outcome.receipt,
			busy_before: busy,
			...(outcome.error ? { error: outcome.error } : {}),
			...(budget ? { budget } : {}),
			...(superseded ? { superseded } : {}),
			...(taskUpdate ? { task_updated: taskUpdate } : {}),
			...(riskWarning ? { risk_warning: riskWarning } : {}),
			...(native ? nativeAck(record.worker.driver === "codex" ? CODEX_ACK : NATIVE_ACK, outcome) : {}),
		};
	}

	/** cp-912x R5: a full CLI keeps the message waiting for that same CLI; any other refusal names itself. */
	#wait(request: SendRequest, error: unknown, why?: string): SendResult {
		const label = waitingLabel(error);
		const driver = (error as NativeDriverError).driver;
		if (label === undefined || driver === undefined) throw new SendError((error as Error).message);
		if (request.nativeReplay) throw error; // still full: the entry keeps its place
		const status = why ? `${label}: ${why}` : label;
		const plain = request.task === undefined && request.taskFile === undefined && request.model === undefined && request.mode !== "steer";
		if (!this.#options.wait || !plain) throw new SendError(`${request.jobId} is ${status}; a steer or a task/model promotion is never queued — send again once a slot frees. Nothing was sent.`);
		const file = join(this.#options.runs.open(request.jobId).runDir, `waiting-send-${request.waitingMessageId}.md`);
		writeFileSync(file, request.message, { mode: 0o600, flag: "wx" });
		const mode = request.mode === "steer" ? undefined : request.mode;
		let queued: ReturnType<NonNullable<SenderOptions["wait"]>>;
		try {
			queued = this.#options.wait({ kind: "send", job_id: request.jobId, driver, text: status, request: {
				message_file: file, ...(request.repairStage ? { repair_stage: request.repairStage } : {}), message_id: request.waitingMessageId, correlation_id: request.correlationId, ...(mode ? { mode } : {}), ...(request.purpose ? { purpose: request.purpose } : {}), ...(request.keepRound === undefined ? {} : { keep_round: request.keepRound }) } });
		} catch (failure) {
			rmSync(file, { force: true }); // a draining home or a full queue keeps no body behind
			throw new SendError(`${request.jobId} is ${status} and was not queued: ${(failure as Error).message}. Nothing was sent.`);
		}
		if (queued.entry.request.message_file !== file) {
			rmSync(file, { force: true });
			throw new SendError(`${request.jobId} already has a send waiting (position ${queued.position}), ${status}; send again after its wake-up says it was delivered. Nothing was sent.`);
		}
		const cli = nativeDriverSpec(driver).label;
		return { job_id: request.jobId, worker: request.jobId, mode: mode === "follow_up" ? "follow_up" : "prompt", receipt: "queued", busy_before: false, waiting: status,
			native: `queued (position ${queued.position}), ${status}; delivered on the ${cli} when a slot frees, never on another CLI` };
	}

	#assertContinuationPermission(jobId: string): void {
		const store = this.#options.mandates;
		if (!store?.list().some((grant) => workIdentity(grant, jobId) !== jobId || (grant.continuity && grant.job_ids?.includes(jobId)))) return;
		const record = this.#options.fleet.get(jobId);
		if (!record) throw new SendError(`${jobId}: continuation worker record is missing`);
		store.assertPermitted("promote", { jobId, project: record.project, kind: record.kind }, this.#options.fleet.read().jobs);
	}

	/** Usage comes from the run projection; limits from the job's record. */
	#checkBudget(jobId: string): BudgetCheck | undefined {
		const record = this.#options.fleet.get(jobId);
		const limits = record?.budget;
		if (!record || !limits) return undefined;
		const live = this.#options.runs.get(jobId)?.status.usage;
		const usage = live ?? (this.#options.home ? rebuildStatus(this.#options.home, jobId).usage : record.usage);
		return checkBudget(usage, limits, resolveBudgetSource(this.#options.budgets));
	}
}
