/**
 * The held-PR continuation (pi-command-post-epic-pr-a-jje.2): what moves a held
 * `delivery:pr` job from "reported" to "merged and closed" when only facts
 * changed — no model turn in between.
 *
 * PR #219 sat green for twelve minutes, two verdict revisions were missed and a
 * PR was torn down on a redelivered do-not-act notice (2026-09-25): every one of
 * those waited on a parent turn to call `cp_integrate`, or acted on a notice
 * instead of on facts. So the parent now continues by itself on four triggers —
 * an accepted envelope, a CI/PR fact the watcher observed for the held head, a
 * diff review that passed, and startup — and each runs the same loop over
 * `Integrator.advance`, the one merge sequence. It inherits every gate that has:
 * each step re-reads the pushed head, CI and GitHub's own merge permission, and
 * nothing here decides to merge, mints an approval or waits for CI.
 *
 *  - **Serial per project**, shared with a manual `cp_integrate`: one merge step
 *    at a time per base, so a second PR's step reads the base the first merge
 *    left instead of racing it.
 *  - **Coalesced per `job|head|event`**, plus the run attempt for a CI fact, and
 *    checked for phase, generation and head *at execution*: a stale or replayed
 *    event acts on nothing, whatever became of the notice that described it.
 *  - **Stops on anything but `advance`.** `wait` is left to the watcher's next
 *    fact; `review` starts one `cp_review` (never while one is pending — its
 *    verdict resumes this); resolve/surface/retry/done leave one durable notice.
 *    An operational fault is never retried here.
 *  - **Respects a drain** (unload-parent PR2): while `state/drain.json` is on disk
 *    (or unreadable) no step is taken and the key is not consumed; the restart's
 *    startup `resume()` re-triggers. A landing (`done`) calls `onLanded`, which
 *    releases dispatches armed on that job (src/dependency-dispatch.ts).
 */

import { combinedPeers } from "./combined-receipts.ts";
import { isWatched } from "./ci-watch.ts";
import type { IntegrationNext } from "./contracts.ts";
import { type DiffReviewStart, isDiffReviewWait } from "./diff-review.ts";
import type { FleetStore } from "./fleet.ts";
import type { IntegrateResult } from "./integrate.ts";
import { shaMatches } from "./merge-ask.ts";
import type { ReviewRuns, ReviewWakeup } from "./review-runs.ts";
import type { RunRegistry } from "./runs.ts";
import { boundedWakeupId } from "./wakeup-outbox.ts";
import type { ReviewMergeWindow } from "./review-merge-window.ts";
import { operatorNotify } from "./parent-session.ts";
import { NativeWaitQueuedError } from "./native-wait-queue.ts";

/** How many handled keys a process remembers before it forgets them all (at worst, one repeat pass). */
const CONTINUATION_KEY_MEMORY = 512;

/** Bounds one trigger: a merge is at most update → merge → finish, so this is slack, not a loop. */
export const CONTINUATION_MAX_STEPS = 6;

export type ContinuationEvent = "envelope" | "startup" | "verdict" | "ci_green" | "ci_failed" | "pr_merged" | "pr_closed";

export interface ContinuationTrigger {
	jobId: string;
	event: ContinuationEvent;
	/** The head the event is about, re-checked at execution against the source that owns it. */
	head?: string;
	/**
	 * The CI run identity a CI fact was observed on (`CiObservation.run_identity`):
	 * a re-run on the same head is a new attempt, not a replay of the one already
	 * acted on (pi-command-post-rerunwake-12z). Absent for non-CI triggers.
	 */
	run?: string;
	/** The envelope generation it is about. */
	generation?: number;
	/** The review attempt a verdict trigger is about. */
	attempt?: number;
}

export type ContinuationAction =
	| "disabled"
	| "coalesced"
	| "stale"
	| "wait"
	| "review_started"
	| "review_pending"
	| "stopped"
	| "done"
	| "draining"
	| "error";

export interface ContinuationOutcome {
	job_id: string;
	key: string;
	action: ContinuationAction;
	next?: IntegrationNext;
	steps: number;
	reason: string;
}

export interface HeldContinuationDeps {
	/** Off: triggers do nothing, and `serialize` still orders a manual `cp_integrate`. */
	enabled: () => boolean;
	fleet: Pick<FleetStore, "get" | "list"> & Partial<Pick<FleetStore, "home">>;
	/** One `Integrator.advance` step — raw, never re-entering `serialize`. */
	advance: (jobId: string) => Promise<IntegrateResult>;
	/** Start one `cp_review` (a revise still goes to the job's own implementer). */
	review: (jobId: string) => Promise<DiffReviewStart>;
	reviews: Pick<ReviewRuns, "pending" | "handBack">;
	/** The head its owning source holds now: the fleet's reported head, or the watcher's observed one. */
	head: (jobId: string, owner: "fleet" | "observed") => string | undefined;
	/** One durable notice; ids repeat for the same outcome, so the outbox delivers it once. */
	notify: (notice: { id: string; job_id: string; content: string; keys?: string[] }) => void;
	/** A landing is relayed to the operator without a parent wake-up. */
	relay?: HeldContinuationDeps["notify"];
	runs?: RunRegistry;
	maxSteps?: number;
	/** True while `state/drain.json` is on disk: no step is taken (no review, merge or rerun); a throw reads as draining. */
	draining?: () => boolean;
	/** A held PR landed (`done`): its dependents may be released (`ArmedDispatches.release`); never throws into the step. */
	onLanded?: (jobId: string) => void;
	/** Local verdict read only; no GitHub calls or authority retained across the deadline. */
	reviewWindow?: (jobId: string, head: string) => ReviewMergeWindow | undefined;
	/** Local integration-hold read (`IntegrationHolds.get`), sampled once per new WAITING notice; a throw reads as unconfirmed. */
	hold?: (jobId: string) => { reason: string } | undefined;
	now?: () => Date;
	/** Returns a cancellation function for one deadline event. */
	schedule?: (delayMs: number, callback: () => void) => () => void;
}

const NEXT_HINT: Readonly<Record<string, string>> = Object.freeze({
	done: "merged, torn down and closed without a parent turn.",
	resolve: "the job's own implementer was promoted to fix it; its next envelope resumes this. Wait — never re-dispatch.",
	surface: "stopped on a human or repository decision: relay it. Nothing retries this automatically.",
	retry:
		"an operational fault; nothing retries automatically. Any step the reason above names as done stands — once the cause " +
		"clears, call cp_integrate: it re-reads the facts and resumes, never starting over.",
});

/** Which source owns a trigger's head: the watcher for a GitHub fact, the fleet's reported head otherwise. */
function headOwner(event: ContinuationEvent): "fleet" | "observed" {
	return event === "ci_green" || event === "ci_failed" || event === "pr_merged" || event === "pr_closed" ? "observed" : "fleet";
}

export function continuationKey(trigger: ContinuationTrigger): string {
	const attempt = trigger.attempt !== undefined ? `:${trigger.attempt}` : "";
	const run = trigger.run !== undefined && trigger.run.length > 0 ? `#${trigger.run}` : "";
	const generation = trigger.generation !== undefined ? `@${trigger.generation}` : "";
	return `${trigger.jobId}|${trigger.head ?? ""}|${trigger.event}${attempt}${run}${generation}`;
}

/** A sampled hold reason is shown, never trusted to be short. */
const HOLD_REASON_MAX = 300;
function bounded(text: string): string {
	return text.length > HOLD_REASON_MAX ? `${text.slice(0, HOLD_REASON_MAX)}… (truncated, ${text.length} chars)` : text;
}

export function formatContinuationNotice(jobId: string, next: string, reason: string, prUrl?: string): string {
	return [
		`HELD PR ${next === "done" ? "LANDED" : "STOPPED"} — ${jobId} (continuation, next: ${next})`,
		`  ${reason}`,
		...(prUrl ? [`  ${prUrl}`] : []),
		`  ${NEXT_HINT[next] ?? NEXT_HINT.surface}`,
	].join("\n");
}

export class HeldContinuation {
	readonly #deps: HeldContinuationDeps;
	readonly #lanes = new Map<string, Promise<unknown>>();
	/** Keys queued, running or handled. A `wait` releases its key so the watch can re-trigger the same fact. */
	readonly #seen = new Set<string>();
	/** Jobs whose continuation is mid-drive (one at a time per lane). */
	readonly #driving = new Set<string>();
	readonly #timers = new Map<string, { identity: string; trigger: ContinuationTrigger; cancel: () => void }>();
	readonly #ciOutcomes = new Map<string, Promise<ContinuationOutcome>>();
	#stopped = false;

	constructor(deps: HeldContinuationDeps) {
		this.#deps = deps;
	}

	stop(): void {
		this.#stopped = true;
		for (const timer of this.#timers.values()) timer.cancel();
		this.#timers.clear();
		this.#ciOutcomes.clear();
	}

	/** True while a continuation step sequence is driving this job (HeldRelease never releases it then). */
	driving(jobId: string): boolean {
		return this.#driving.has(jobId);
	}

	/** Run `fn` after every earlier step on the same project's lane. */
	serialize<T>(jobId: string, fn: () => Promise<T>): Promise<T> {
		const lane = this.#readRecord(jobId)?.project ?? jobId;
		const run = (this.#lanes.get(lane) ?? Promise.resolve()).then(fn);
		const tail = run.then(
			() => undefined,
			() => undefined,
		);
		this.#lanes.set(lane, tail);
		void tail.then(() => {
			if (this.#lanes.get(lane) === tail) this.#lanes.delete(lane);
		});
		return run;
	}

	/** A fleet read before the step's try must not reject the trigger; `#drive` re-reads inside its catch. */
	#readRecord(jobId: string): ReturnType<FleetStore["get"]> {
		try {
			return this.#deps.fleet.get(jobId);
		} catch {
			return undefined;
		}
	}

	/**
	 * Every trigger is snapshotted when observed: the generation, and the head its owning
	 * source holds (unless the event carries its own). Both are its identity and are
	 * required to still match before each step.
	 */
	async trigger(observed: ContinuationTrigger): Promise<ContinuationOutcome> {
		const record = this.#readRecord(observed.jobId);
		const generation = observed.generation ?? (record ? (record.supersessions ?? 0) + 1 : undefined);
		let head = observed.head;
		try {
			head ??= this.#deps.head(observed.jobId, headOwner(observed.event));
		} catch (error) {
			// Fail closed: a head that cannot be read confirms nothing; the next fact re-triggers.
			const reason = `${observed.jobId}: head read failed: ${(error as Error).message.split("\n")[0]}`;
			this.#notice(observed.jobId, `head:${observed.event}`, "retry", reason);
			return { job_id: observed.jobId, key: continuationKey({ ...observed, ...(generation !== undefined ? { generation } : {}) }), action: "error", steps: 0, reason, next: "retry" };
		}
		const trigger: ContinuationTrigger = { ...observed, ...(generation !== undefined ? { generation } : {}), ...(head ? { head } : {}) };
		const key = continuationKey(trigger);
		const skip = (action: ContinuationAction, reason: string): ContinuationOutcome => ({ job_id: trigger.jobId, key, action, steps: 0, reason });
		if (this.#stopped) return skip("stopped", "the continuation was stopped");
		if (!this.#deps.enabled()) return skip("disabled", "the continuation is off in this process");
		// Not added to #seen: the drain ends in a restart, and startup `resume()` owes this job its pass.
		if (this.#draining()) {
			const draining = skip("draining", `${trigger.jobId}: the home is draining for a restart — no review, merge or rerun starts; startup resumes it`);
			this.#journal(trigger, draining);
			return draining;
		}
		if (this.#seen.has(key)) return skip("coalesced", `${key} was already handled or is queued`);
		if (this.#seen.size >= CONTINUATION_KEY_MEMORY) this.#seen.clear();
		this.#seen.add(key);
		const outcome = await this.serialize(trigger.jobId, async () => {
			this.#driving.add(trigger.jobId);
			try {
				return await this.#drive(trigger, key);
			} catch (error) {
				const reason = `${trigger.jobId}: continuation failed: ${(error as Error).message.split("\n")[0]}`;
				this.#notice(trigger.jobId, `error:${key}`, "retry", reason);
				return { ...skip("error", reason), next: "retry" as const };
			} finally {
				this.#driving.delete(trigger.jobId);
			}
		});
		// Re-armed only after it settles: while queued or running the key still coalesces.
		if (outcome.action === "wait" || outcome.action === "draining") this.#seen.delete(key);
		this.#journal(trigger, outcome);
		return outcome;
	}

	onEnvelope(result: { job_id: string; accepted: boolean; already: boolean; next?: string; generation?: number }): void {
		if (!result.accepted || result.already || result.next !== "hold") return;
		void this.trigger({ jobId: result.job_id, event: "envelope", ...(result.generation !== undefined ? { generation: result.generation } : {}) });
		this.#resumeCombined(result.job_id, `report-${result.generation}`);
	}

	onCombinedLanding(jobId: string): void {
		this.#resumeCombined(jobId, "landed");
	}

	#resumeCombined(id: string, event: string): void {
		const home = this.#deps.fleet.home;
		if (!home || !this.#deps.enabled()) return;
		for (const jobId of combinedPeers(home, id)) {
			if (this.#readRecord(jobId)?.phase === "held") {
				void this.trigger({ jobId, event: "envelope", run: `combined-${id}-${event}` });
			}
		}
	}

	onCi(jobId: string, observation: { event: ContinuationEvent; head_sha: string; run_identity?: string; key?: string }): void {
		const run = this.trigger({
			jobId,
			event: observation.event,
			...(observation.head_sha ? { head: observation.head_sha } : {}),
			...(observation.run_identity ? { run: observation.run_identity } : {}),
		});
		if (observation.key) {
			if (this.#ciOutcomes.size >= CONTINUATION_KEY_MEMORY) this.#ciOutcomes.clear();
			this.#ciOutcomes.set(observation.key, run);
		}
	}

	/** The outcome `onCi` produced for a CI watch key, for the CI-green wake rule; undefined when none was recorded. */
	ciOutcome(key: string): Promise<ContinuationOutcome> | undefined {
		return this.#ciOutcomes.get(key);
	}

	/** Right after the verdict's wake-up is sent (`afterWakeup`): only a passing diff review has anything to continue. */
	async onVerdict(wakeup: ReviewWakeup): Promise<void> {
		if (wakeup.surface !== "review" || (wakeup.details as { next?: unknown }).next !== "proceed") return;
		await this.trigger({ jobId: wakeup.jobId, event: "verdict", attempt: wakeup.attempt, ...(wakeup.headSha ? { head: wakeup.headSha } : {}) });
	}

	/** Startup reconciliation: every held PR gets one pass, in its project's lane. */
	async resume(): Promise<ContinuationOutcome[]> {
		if (!this.#deps.enabled()) return [];
		let held;
		try {
			held = this.#deps.fleet.list().filter((record) => record.kind === "ship" && isWatched(record));
		} catch {
			return []; // An unreadable fleet is reconcile's to report; the next fact re-triggers.
		}
		return Promise.all(held.map((record) => this.trigger({ jobId: record.job_id, event: "startup" })));
	}

	/** Why this trigger may not take a step now: `stale` for good, or `wait` when its head cannot be confirmed. */
	#stale(trigger: ContinuationTrigger): { action: "stale" | "wait"; reason: string } | undefined {
		const stale = (reason: string) => ({ action: "stale" as const, reason });
		const record = this.#deps.fleet.get(trigger.jobId);
		if (!record) return stale(`there is no fleet record for ${trigger.jobId}`);
		if (record.kind !== "ship" || !isWatched(record)) {
			return stale(`${trigger.jobId} is no longer a held delivery:pr ship job with an open PR (phase ${record.phase})`);
		}
		const generation = (record.supersessions ?? 0) + 1;
		if (trigger.generation !== undefined && trigger.generation !== generation) {
			return stale(`${trigger.jobId} moved from generation ${trigger.generation} to ${generation}`);
		}
		if (trigger.head) {
			const owner = headOwner(trigger.event);
			const current = this.#deps.head(trigger.jobId, owner);
			// Fail closed: a head nobody can read confirms nothing, so the step waits for the next fact.
			if (!current) {
				return { action: "wait", reason: `${trigger.jobId}: the ${owner} head cannot be read, so ${trigger.head.slice(0, 12)} is unconfirmed — waiting` };
			}
			if (!shaMatches(current, trigger.head)) return stale(`${trigger.jobId} moved from ${trigger.head.slice(0, 12)} to ${current.slice(0, 12)}`);
		}
		return undefined;
	}

	async #drive(trigger: ContinuationTrigger, key: string): Promise<ContinuationOutcome> {
		const { jobId } = trigger;
		const out = (action: ContinuationAction, steps: number, reason: string, next?: IntegrationNext): ContinuationOutcome => ({
			job_id: jobId,
			key,
			action,
			steps,
			reason,
			...(next ? { next } : {}),
		});
		const max = this.#deps.maxSteps ?? CONTINUATION_MAX_STEPS;
		for (let step = 1; step <= max; step += 1) {
			// Before every step, not once: a worker, a push or a promote can land between
			// two awaited steps, and a stale trigger must not keep reviewing or merging.
			if (this.#stopped) return out("stopped", step - 1, "the continuation was stopped");
			if (!this.#deps.enabled()) return out("disabled", step - 1, "the continuation is off in this process");
			const stale = this.#stale(trigger);
			if (stale) return out(stale.action, step - 1, stale.reason, stale.action === "wait" ? "wait" : undefined);
			if (this.#draining()) return out("draining", step - 1, `${jobId}: a drain started mid-sequence — no further step; startup resumes it`);
			const timer = this.#timers.get(jobId);
			if (timer && (timer.trigger.head !== trigger.head || timer.trigger.generation !== trigger.generation)) {
				timer.cancel();
				this.#timers.delete(jobId);
			}
			if (trigger.event === "verdict") {
				const window = trigger.head ? this.#deps.reviewWindow?.(jobId, trigger.head) : undefined;
				if (window) return out("wait", step - 1, this.#arm(trigger, window), "wait");
			}
			const result = await this.#deps.advance(jobId);
			if (this.#stopped) return out("stopped", step, "the continuation was stopped");
			if (!this.#deps.enabled()) return out("disabled", step, "the continuation is off in this process");
			if (this.#draining()) return out("draining", step, `${jobId}: a drain started mid-step; startup resumes it`);
			if (result.next === "advance") continue;
			if (result.next === "wait") {
				// awaiting_merge: the handoff parked the job; one relay, then the batched watch owns it.
				if (this.#deps.fleet.get(jobId)?.phase === "awaiting_merge") return this.#parked(jobId, result, out("wait", step, result.reason, "wait"));
				if (result.review_resume_at && result.head_sha && trigger.head && shaMatches(result.head_sha, trigger.head)) {
					const window = this.#deps.reviewWindow?.(jobId, trigger.head) ?? { head_sha: result.head_sha, attempt: trigger.attempt ?? 0, decided_at: "", review_resume_at: result.review_resume_at };
					if (!this.#stopped) this.#arm(trigger, window);
				}
				return out("wait", step, result.reason, "wait");
			}
			const tag = `${result.head_sha?.slice(0, 12) ?? "-"}:${result.step}`;
			if (result.next === "review") {
				// The awaited step may have outlived the trigger: never spend a review on a stale one.
				// The watcher's head can lag the remote: the head the step itself read decides too.
				const reviewing = result.head_sha && trigger.head && !shaMatches(result.head_sha, trigger.head)
					? { action: "stale" as const, reason: `${jobId} moved from ${trigger.head.slice(0, 12)} to ${result.head_sha.slice(0, 12)} on the remote` }
					: undefined;
				const staleNow = this.#stale(trigger) ?? reviewing;
				if (staleNow) return out(staleNow.action, step, staleNow.reason, staleNow.action === "wait" ? "wait" : undefined);
				if (this.#deps.reviews.pending(jobId, "review")) {
					return out("review_pending", step, `${jobId}: a cp_review is already in flight; its verdict resumes this`, "review");
				}
				let started: DiffReviewStart;
				try {
					started = await this.#deps.review(jobId);
				} catch (error) {
					// A full CLI queued it (cp-912x R3): its verdict resumes this, like an in-flight review.
					if (error instanceof NativeWaitQueuedError) return out("review_pending", step, error.message, "review");
					const reason = `${jobId}: cp_review could not start — ${(error as Error).message.split("\n")[0]}`;
					this.#notice(jobId, `${tag}:review`, "surface", reason, result.pr_url);
					return out("stopped", step, reason, "surface");
				}
				if (isDiffReviewWait(started)) {
					this.#deps.reviews.handBack(started.key);
					return out("review_started", step, `${jobId}: cp_review attempt ${started.attempt} started on ${started.head_sha.slice(0, 12)}`, "review");
				}
				if (started.next === "proceed") {
					const stale = this.#stale(trigger);
					if (stale) return out(stale.action, step, stale.reason);
					if (this.#stopped || !this.#deps.enabled() || this.#draining()) continue; // ordinary guards run before the next step
					const window = trigger.head ? this.#deps.reviewWindow?.(jobId, trigger.head) : undefined;
					if (window) return out("wait", step, this.#arm(trigger, window), "wait");
					continue;
				}
				const reason = `${jobId}: cp_review decided ${started.verdict.verdict}/${started.verdict.cause ?? "none"} without a pass (next ${started.next})`;
				this.#notice(jobId, `${tag}:review`, "surface", reason, result.pr_url);
				return out("stopped", step, reason, "surface");
			}
			this.#notice(jobId, result.next === "done" ? "done" : `${tag}:${result.next}`, result.next, result.reason, result.pr_url);
			if (result.next === "done") this.#landed(jobId);
			return out(result.next === "done" ? "done" : "stopped", step, result.reason, result.next);
		}
		const reason = `${jobId}: ${max} integration steps advanced without settling`;
		this.#notice(jobId, "exhausted", "surface", reason);
		return out("stopped", max, reason, "surface");
	}

	/** A single deadline event releases the lane now and re-enters all ordinary guards later. */
	#arm(trigger: ContinuationTrigger, window: ReviewMergeWindow): string {
		const identity = `${trigger.jobId}@${trigger.generation}|${window.head_sha}|${window.attempt}|${window.review_resume_at}`;
		const reason = `review passed on ${window.head_sha.slice(0, 12)}; merge waits until ${window.review_resume_at}. To hold: cp_integrate action:hold job_id:${trigger.jobId} reason:<reason>.`;
		if (this.#timers.get(trigger.jobId)?.identity === identity) return reason;
		this.#timers.get(trigger.jobId)?.cancel();
		const schedule = this.#deps.schedule ?? ((delay, callback) => {
			const timer = setTimeout(callback, delay);
			timer.unref();
			return () => clearTimeout(timer);
		});
		const cancel = schedule(Math.max(0, Date.parse(window.review_resume_at) - (this.#deps.now?.() ?? new Date()).getTime()), () => {
			if (this.#timers.get(trigger.jobId)?.identity !== identity) return;
			this.#timers.delete(trigger.jobId);
			void this.trigger(trigger).catch((error) => this.#notice(trigger.jobId, `timer:${identity}`, "retry", `deadline continuation failed: ${(error as Error).message.split("\n")[0]}`));
		});
		this.#timers.set(trigger.jobId, { identity, trigger, cancel });
		const lines = [reason, `The continuation re-enters every gate at ${window.review_resume_at} by itself; no cp_integrate advance is needed just to check this wait.`];
		const hold = this.#sampledHold(trigger.jobId);
		if (hold) lines.push(hold);
		this.#deps.notify({ id: boundedWakeupId(`continuation:window:${identity}`), job_id: trigger.jobId, keys: [trigger.jobId], content: `HELD PR WAITING — ${trigger.jobId}\n${lines.map((line) => `  ${line}`).join("\n")}` });
		return reason;
	}

	/** Advisory snapshot for the WAITING notice only; Integrator re-reads the hold before any merge. */
	#sampledHold(jobId: string): string | undefined {
		if (!this.#deps.hold) return undefined;
		try {
			const hold = this.#deps.hold(jobId);
			if (!hold) return "Sampled hold: none recorded when this notice was written.";
			return `Sampled hold (not a fresh CI or permission read): ${bounded(hold.reason)}. It must be released (cp_integrate action:release) before any merge proceeds.`;
		} catch (error) {
			return `Hold state unconfirmed (${bounded((error as Error).message.split("\n")[0] ?? "")}); integration fails closed until it reads.`;
		}
	}

	/** Fail closed: a drain flag that cannot be read is a drain (`readDrain` throws on an unreadable file). */
	#draining(): boolean {
		try {
			return this.#deps.draining?.() === true;
		} catch {
			return true;
		}
	}

	#parked(jobId: string, result: IntegrateResult, outcome: ContinuationOutcome): ContinuationOutcome {
		const deliver = this.#deps.relay ?? ((notice: { content: string }) => operatorNotify(undefined, notice.content));
		try {
			const cycle = this.#deps.fleet.get(jobId)?.awaiting_merge?.cycle ?? 0;
			const lines = [`HELD PR PARKED — ${jobId} (with the team, awaiting_merge cycle ${cycle})`, `  ${result.reason}`, ...(result.pr_url ? [`  ${result.pr_url}`] : [])];
			deliver({ id: boundedWakeupId(`continuation:parked:${jobId}:${cycle}`), job_id: jobId, content: lines.join("\n") });
		} catch {
			// The park already happened and the integration record says so; a lost notice changes nothing.
		}
		return outcome;
	}

	#landed(jobId: string): void {
		try {
			this.#deps.onLanded?.(jobId);
		} catch {
			// The landing already happened; a release fault is the scheduler tick's to retry.
		}
	}

	#notice(jobId: string, tag: string, next: string, reason: string, prUrl?: string): void {
		try {
			let generation = 1;
			try {
				generation = (this.#deps.fleet.get(jobId)?.supersessions ?? 0) + 1;
			} catch {
				// An unreadable fleet must not swallow the notice that reports it.
			}
			const deliver = next === "done" ? (this.#deps.relay ?? ((notice) => operatorNotify(undefined, notice.content))) : this.#deps.notify;
			deliver({
				id: boundedWakeupId(next === "done" ? `continuation:done:${jobId}:${generation}` : `continuation:${jobId}:${generation}:${tag}`),
				job_id: jobId,
				content: formatContinuationNotice(jobId, next, reason, prUrl),
				// A stop is stale once the job is done; the landing notice is about exactly that.
				...(next === "done" ? {} : { keys: [jobId] }),
			});
		} catch {
			// The run-log line below still records the outcome.
		}
	}

	#journal(trigger: ContinuationTrigger, outcome: ContinuationOutcome): void {
		try {
			this.#deps.runs?.open(trigger.jobId).cp("continuation", { event: trigger.event, ...outcome });
		} catch {
			// A run log that cannot be written must never undo a step that happened.
		}
	}
}
