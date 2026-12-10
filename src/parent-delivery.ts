/**
 * Parent delivery — the bridge's half of the send outbox (`src/parent-outbox.ts`):
 * inject, drain when the parent's turn ends, reconcile against the parent's
 * own transcript after every spawn, attribute replies by landed id, and relay
 * every outcome no tool result carried. Process ownership, relaunch and the
 * relay stream stay in `src/cp-bridge.ts`.
 */
import type { BridgeRelay } from "./cp-bridge.ts";
import {
	frameBatch,
	frameResume,
	landedOutcomes,
	markSpan,
	resumedIdsInTranscript,
	PARENT_SEND_MAX_AGE_HOURS,
	type ParentSendEntry,
	type ParentSendDelegation,
	type ParentSendOutbox,
	type ParentSendReceipt,
	receiptOf,
	sendIdsInText,
	sendRelay,
} from "./parent-outbox.ts";
import { isTransientProviderError, MAX_OUTER_RETRIES, OUTER_RETRY_DELAYS_MS, RESUME_NUDGE } from "./provider-retry.ts";
import type { WorkerProcess, WorkerTranscript } from "./worker-process.ts";

/** A send still not terminal this long after `queued_at` gets one visible notice (cp-6fyl B1). */
export const SEND_NOTICE_SECONDS = 600;
/** The same notice for a send made with a wait below the default: the operator chose not to hold its turn for it. */
export const SHORT_WAIT_NOTICE_SECONDS = 180;

type OuterRetryEvent =
	| "outer_retry_attempt"
	| "outer_retry_succeeded"
	| "outer_retry_exhausted"
	| "outer_retry_reservation_failed"
	| "relay_failed";

/** An operator send must not queue behind fleet follow-ups: it lands at the next tool-batch boundary. */
const PARENT_STREAMING = "steer" as const;

export interface LandedMark {
	id: string;
	/** `texts.length` and `assistantCount` of the run when the marker landed. */
	index: number;
	assistants: number;
	/** Set by `segmentEnd`: where its reply stopped, and that its outcome is already final. */
	end?: number;
	endAssistants?: number;
	settled?: boolean;
}

export interface LandedTurn {
	texts: string[];
	assistantCount: number;
	error?: { message: string };
	landed: LandedMark[];
	/** assistantCount at each clean turn_end (segmentEnd) this run. */
	answers: number[];
}

type SendOutcome = { failed: boolean; reply: string; error: string };

export interface DeliveryHost {
	/** The ready, live parent; undefined while dead, booting, relaunching or stopping. */
	liveProc(): WorkerProcess | undefined;
	emit(relay: BridgeRelay): void;
	/** H1 outer ladder: the wait between resumes, its journal, and once-per-send turn counting. */
	sleep(ms: number): Promise<void>;
	journal(event: OuterRetryEvent, payload: Record<string, unknown>): void;
	countTurn(failed: boolean, error: string): void;
	requestTimeoutMs?: number;
}

export class ParentDelivery {
	readonly outbox: ParentSendOutbox;
	readonly #host: DeliveryHost;
	/** Sync `send()` calls still holding their tool result, by send id. */
	readonly #waiters = new Map<string, (outcome: SendOutcome | undefined) => void>();
	/**
	 * Pending outer-ladder timers by send id (identity only). The retry budget is
	 * `outer_retry_attempts` on the send's record, so a death or restart keeps it.
	 */
	readonly #pending = new Map<string, object>();
	/** The post-ready transcript read failed; retried on the next settle. */
	#reconcilePending = false;
	/** Wake-turn retry ladder (`retryWake`): attempts spent, and whether a nudge timer is pending. */
	#wakeAttempts = 0;
	#wakeTimer: object | undefined;
	/**
	 * Ids injected or landed by the current parent process. A reconcile never
	 * requeues and a resume never nudges one of these: they did not cross a restart.
	 */
	readonly #live = new Set<string>();
	/** Send ids already journaled as relay_failed for this process; cleared once the entry finally relays. */
	readonly #relayFailedJournaled = new Set<string>();

	constructor(outbox: ParentSendOutbox, host: DeliveryHost) {
		this.outbox = outbox;
		this.#host = host;
	}

	/**
	 * On disk first, then injected. An outcome inside `timeoutMs` is the tool
	 * result; a later one arrives as a `send` relay with the same id (`pending`).
	 */
	async send(text: string, timeoutMs: number, delegation: ParentSendDelegation = {}, shortWait = false): Promise<ParentSendReceipt> {
		const entry = this.outbox.enqueue(text, delegation, shortWait);
		const pending = { send_id: entry.id, pending: entry.id };
		const proc = this.#host.liveProc();
		if (!proc) return { level: null, reached: [], ...pending };
		let finish: (outcome: SendOutcome | undefined) => void = () => undefined;
		const outcome = new Promise<SendOutcome | undefined>((resolve) => (finish = resolve));
		this.#waiters.set(entry.id, finish); // before the write: the settle can precede the RPC response
		const refused = await this.#inject(proc, [entry]);
		if (refused !== undefined) {
			this.#waiters.delete(entry.id);
			return { level: null, reached: [], ...pending, error: `${refused}; kept queued, delivered once by id when the parent is ready` };
		}
		const timer = setTimeout(() => finish(undefined), timeoutMs);
		const result = await outcome;
		clearTimeout(timer);
		this.#waiters.delete(entry.id);
		if (!result) return { level: "injected", reached: ["injected"], ...pending };
		this.outbox.markObserved(entry.id);
		if (result.failed) {
			return { level: "turn_failed", reached: ["injected", "turn_settled", "turn_failed"], error: result.error, send_id: entry.id };
		}
		return { level: "owner_observed", reached: ["injected", "turn_settled", "owner_observed"], reply: result.reply, send_id: entry.id };
	}

	/** A parent user message: record every send whose marker it carries as landed in this run. */
	landed(text: string, turn: LandedTurn): void {
		const ids = sendIdsInText(text);
		if (ids.length === 0) return;
		let landed: string[] = [];
		try {
			landed = this.outbox.markLanded(ids);
		} catch {
			// Unreadable outbox: status reports it.
		}
		for (const id of landed) {
			this.#live.add(id);
			if (!turn.landed.some((mark) => mark.id === id)) {
				turn.landed.push({ id, index: turn.texts.length, assistants: turn.assistantCount });
			}
		}
	}

	/**
	 * A clean `turn_end` (`cleanSegmentEnd`): every landed send not yet settled
	 * whose span holds an answer is final now, not at `agent_settled` — its
	 * waiter, relay and turn count happen here, once. A failed span waits for the settle.
	 * A send whose span had no finished answer before the next landing rides on to this one.
	 */
	segmentEnd(turn: LandedTurn): void {
		turn.answers.push(turn.assistantCount);
		for (const { id, ...outcome } of landedOutcomes(turn)) {
			const mark = turn.landed.find((each) => each.id === id) as LandedMark;
			if (mark.settled || outcome.failed) continue;
			const { end, endAssistants } = markSpan(turn, mark);
			Object.assign(mark, { end, endAssistants, settled: true });
			this.#finish(id, outcome);
		}
	}

	/**
	 * The run settled: a transient failure is resumed under the same id (the
	 * entry stays `landed`, its waiter keeps waiting); every final outcome goes
	 * to its waiter, or out as one relay, and counts once toward the relaunch cap.
	 * A send `segmentEnd` already settled is skipped.
	 */
	settle(turn: LandedTurn): void {
		for (const { id, ...outcome } of landedOutcomes(turn)) {
			if (turn.landed.some((mark) => mark.id === id && mark.settled)) continue;
			if (outcome.failed && this.#scheduleResume(id, outcome.error)) continue;
			this.#finish(id, outcome);
		}
	}

	#finish(id: string, outcome: SendOutcome): void {
		let attempts = 0;
		try {
			attempts = this.outbox.get(id)?.outer_retry_attempts ?? 0;
		} catch {
			// Unreadable outbox: attribution only; the settle below reports it.
		}
		this.#pending.delete(id);
		if (attempts > 0 && !outcome.failed) this.#host.journal("outer_retry_succeeded", { send_id: id, afterAttempts: attempts });
		if (attempts >= MAX_OUTER_RETRIES && outcome.failed) {
			this.#host.journal("outer_retry_exhausted", { send_id: id, attempts, message: outcome.error });
		}
		let entry: ParentSendEntry | undefined;
		try {
			if (this.outbox.settle(id, outcome.failed ? { error: outcome.error } : { reply: outcome.reply })) entry = this.outbox.get(id);
		} catch {
			// The waiter still gets the outcome; an unwritable outbox shows in status.
		}
		const waiter = this.#waiters.get(id);
		this.#waiters.delete(id);
		if (waiter) waiter(outcome);
		else if (entry) this.relay(entry);
		this.#host.countTurn(outcome.failed, outcome.error);
	}

	/** A transient provider failure with ladder left: resume later, under the same id. */
	/** A transient provider failure with budget left: resume later, under the same id. */
	#scheduleResume(id: string, error: string): boolean {
		if (!isTransientProviderError(error)) return false;
		if (this.#pending.has(id)) return true; // one timer per send
		let attempt: number | undefined;
		try {
			// On disk before the sleep or the nudge: a death mid-ladder still spends it.
			attempt = this.outbox.reserveOuterRetry(id, MAX_OUTER_RETRIES);
		} catch (reservationError) {
			const message = (reservationError as Error).message ?? String(reservationError);
			this.#host.journal("outer_retry_reservation_failed", { send_id: id, message });
			this.#finish(id, { failed: true, reply: "", error: `outer retry reservation failed: ${message}` });
			return true;
		}
		if (attempt === undefined) return false;
		const timer = {};
		this.#pending.set(id, timer);
		const delayMs = OUTER_RETRY_DELAYS_MS[attempt - 1] as number;
		this.#host.journal("outer_retry_attempt", { send_id: id, attempt, delayMs, message: error });
		void this.#host.sleep(delayMs).then(() => this.#resume(id, timer, error));
		return true;
	}

	/** The resume nudge carries the same id's marker, so its reply settles this send. */
	async #resume(id: string, timer: object, error: string): Promise<void> {
		if (this.#pending.get(id) !== timer) return; // superseded, or dropped by a death/stop
		this.#pending.delete(id);
		const proc = this.#host.liveProc();
		if (!proc) return; // still `landed`: the relaunch's resume nudge answers it
		const sent = await proc.send(frameBatch([{ id, text: RESUME_NUDGE }]), "prompt", PARENT_STREAMING);
		if (sent.receipt === "failed" && this.#host.liveProc() === proc) this.#finish(id, { failed: true, reply: "", error: sent.error ?? error });
	}

	/**
	 * A turn no send owns (a wake or escalation) that ended on a transient provider error is nudged to
	 * resume on the same ladder as a send (the wake is already in its context, so nothing is re-delivered).
	 * True = a resume is scheduled and the error relay waits; `giveUp` relays it once if the nudge cannot go.
	 * shortcut: attempts live in memory, so a bridge restart mid-ladder drops the wake's budget; a stale turn never retries.
	 */
	retryWake(turn: LandedTurn, stale: boolean, giveUp: () => void): boolean {
		const error = turn.error?.message;
		if (!error) {
			this.#wakeTimer = undefined; // recovered: no stale "previous turn failed" nudge
			if (turn.landed.length === 0) this.#wakeAttempts = 0; // a send-owned clean turn proves nothing about the wake ladder
			return false;
		}
		if (turn.landed.length > 0 || stale || !isTransientProviderError(error)) return false;
		if (this.#wakeTimer) return true; // one timer per ladder
		if (this.#wakeAttempts >= MAX_OUTER_RETRIES) {
			this.#host.journal("outer_retry_exhausted", { wake: true, attempts: this.#wakeAttempts, message: error });
			this.#wakeAttempts = 0;
			return false;
		}
		const attempt = ++this.#wakeAttempts;
		const timer = {};
		this.#wakeTimer = timer;
		const delayMs = OUTER_RETRY_DELAYS_MS[attempt - 1] as number;
		this.#host.journal("outer_retry_attempt", { wake: true, attempt, delayMs, message: error });
		void this.#host.sleep(delayMs).then(async () => {
			if (this.#wakeTimer !== timer) return; // cancelled by a clean turn
			this.#wakeTimer = undefined;
			const proc = this.#host.liveProc();
			if (!proc) return giveUp();
			const sent = await proc.send(RESUME_NUDGE, "prompt", PARENT_STREAMING);
			if (sent.receipt === "failed" && this.#host.liveProc() === proc) giveUp();
		});
		return true;
	}

	/** "When the parent's turn ends": queued sends go in now, as one message. */
	afterSettle(): void {
		const proc = this.#host.liveProc();
		if (proc && this.#reconcilePending) void this.afterReady(proc);
		else if (proc) this.#drain(proc);
	}

	/**
	 * After every spawn: `injected` sends from a dead process are checked against
	 * the parent's own transcript (`ParentSendOutbox.reconcile`); landed-unanswered
	 * ones get one resume nudge, never the body, and none when the transcript
	 * already holds that id's nudge from a predecessor; then the queue drains. An
	 * unreadable transcript re-injects nothing and is retried on the next settle.
	 * A call whose process was superseded meanwhile stops.
	 */
	async afterReady(proc: WorkerProcess): Promise<void> {
		this.#reconcilePending = false;
		try {
			// Read before any await: a send this process injects or lands meanwhile
			// is never requeued (a second delivery) nor nudged as "before the restart".
			const crossed = (state: string) =>
				new Set(this.outbox.list().filter((entry) => entry.state === state && !this.#live.has(entry.id)).map((entry) => entry.id));
			const injected = crossed("injected");
			const landed = crossed("landed");
			let transcript: WorkerTranscript | undefined;
			if (injected.size > 0 || landed.size > 0) {
				try {
					transcript = await proc.getEntries(undefined, this.#host.requestTimeoutMs);
				} catch (error) {
					if (injected.size > 0) throw error; // landed-only: an unreadable transcript still nudges once, as before
				}
				if (this.#host.liveProc() !== proc) return; // superseded: the new process reconciles from disk
			}
			if (transcript && injected.size > 0) for (const entry of this.outbox.reconcile(transcript, injected)) this.relay(entry);
			// N5: a predecessor process already sent this id's resume line; a successor never sends it twice.
			const resumed = transcript ? resumedIdsInTranscript(transcript.entries) : new Set<string>();
			const resume = this.outbox
				.list()
				.filter((entry) => entry.state === "landed" && (landed.has(entry.id) || injected.has(entry.id)) && !this.#live.has(entry.id) && !resumed.has(entry.id))
				.map((entry) => entry.id);
			if (resume.length > 0) {
				if (this.#host.liveProc() !== proc) return;
				const sent = await proc.send(frameResume(resume), "prompt", PARENT_STREAMING);
				if (sent.receipt === "failed") throw new Error(sent.error ?? "resume failed");
			}
		} catch {
			if (this.#host.liveProc() === proc) this.#reconcilePending = true;
			return;
		}
		this.#drain(proc);
	}

	/** Outcomes relayed into an operator session that died unseen come back once. */
	relaysDue(): void {
		for (const entry of this.outbox.relaysDue()) this.relay(entry);
	}

	/** `cp_parent stop`: sends that never landed end undeliverable, and landed ones still awaiting a reply end too; each relayed once. */
	discardUnlanded(reason: string): void {
		try {
			const ids = this.outbox.unlanded().map((entry) => entry.id);
			for (const entry of this.outbox.markUndeliverable(ids, reason)) this.relay(entry);
			const landed = this.outbox.list().filter((entry) => entry.state === "landed").map((entry) => entry.id);
			for (const entry of this.outbox.markUndeliverable(landed, "parent stopped before replying")) this.relay(entry);
		} catch {
			// An unreadable outbox is reported by status and the next start.
		}
	}

	/**
	 * cp-6fyl B1, on the host tick whether or not a parent runs: queued sends past their bound expire, a landed
	 * send with no reply 24 h after landing ends, and a send still open 10 min after `queued_at` (3 min for a
	 * `short_wait` one) gets one notice.
	 */
	sweep(now: Date = new Date()): void {
		try {
			for (const entry of this.outbox.expireStale()) this.relay(entry);
			const landed = this.outbox.landedOlderThan(PARENT_SEND_MAX_AGE_HOURS, now).map((entry) => entry.id);
			for (const entry of this.outbox.markUndeliverable(landed, `no reply within ${PARENT_SEND_MAX_AGE_HOURS} h of landing`)) this.relay(entry);
			for (const entry of this.outbox.overdue(SHORT_WAIT_NOTICE_SECONDS, now)) {
				if (!entry.short_wait && now.getTime() - Date.parse(entry.queued_at) <= SEND_NOTICE_SECONDS * 1_000) continue;
				if (!this.outbox.markPendingNotice(entry.id)) continue;
				const proc = this.#host.liveProc();
				const why = !proc ? "parent not running" : entry.state === "landed" ? "landed, awaiting reply" : proc.busy ? "parent busy" : "waiting for the parent";
				const minutes = Math.floor((now.getTime() - Date.parse(entry.queued_at)) / 60_000);
				this.#host.emit({ kind: "error", stale: false, text: `send ${entry.id} still ${entry.state} after ${minutes} min: ${why}. Do not resend; its outcome arrives as a [cp-bridge send send=${entry.id}] message.`, receipt: receiptOf(entry), paths: [] });
			}
		} catch {
			// An unreadable outbox is reported by status and the next start.
		}
	}

	/** The parent died or stopped: each `send()` returns its pending receipt; the sends stay on disk. */
	failWaiters(): void {
		for (const waiter of this.#waiters.values()) waiter(undefined);
		this.#waiters.clear();
		this.#pending.clear(); // timers only: the retry budget stays on disk
		this.#live.clear();
		this.#relayFailedJournaled.clear();
	}

	/**
	 * A throw from `emit` (H3c) must never abort the loop it is called from
	 * (`relaysDue`, the reconcile loop in `afterReady`): journal it so the
	 * failure is never silently dropped, then return without marking the entry
	 * relayed — the next `relaysDue()`/reconcile pass retries the same entry,
	 * so it is relayed exactly once it actually lands, never duplicated.
	 */
	relay(entry: ParentSendEntry): void {
		try {
			this.#host.emit(sendRelay(entry, this.outbox.file));
		} catch (error) {
			if (!this.#relayFailedJournaled.has(entry.id)) {
				this.#relayFailedJournaled.add(entry.id);
				this.#host.journal("relay_failed", { send_id: entry.id, message: (error as Error).message ?? String(error) });
			}
			return;
		}
		this.#relayFailedJournaled.delete(entry.id);
		try {
			this.outbox.markRelayed(entry.id);
		} catch {
			// Unstamped: the next operator process re-emits it once.
		}
	}

	#drain(proc: WorkerProcess): void {
		if (this.#host.liveProc() !== proc) return;
		try {
			for (const entry of this.outbox.expireStale()) this.relay(entry);
			void this.#inject(proc, this.outbox.due()).catch(() => undefined);
		} catch {
			// Unreadable outbox: status reports it; nothing is injected without a record.
		}
	}

	/** Reserve on disk, then one RPC write; a refused write goes back to `queued`. Returns the refusal. */
	// pi, not `proc.busy`, decides start vs queue: prompt + steer starts a run when idle, lands after the current tool batch when busy.
	async #inject(proc: WorkerProcess, entries: readonly ParentSendEntry[]): Promise<string | undefined> {
		if (entries.length === 0) return undefined;
		const ids = entries.map((entry) => entry.id);
		for (const id of ids) this.#live.add(id);
		this.outbox.markInjected(ids);
		const sent = await proc.send(frameBatch(entries), "prompt", PARENT_STREAMING);
		if (sent.receipt !== "failed") return undefined;
		try {
			this.outbox.revertInjected(ids);
		} catch {
			// Left `injected`: the next relaunch reconciles it against the transcript.
		}
		return sent.error ?? "send failed";
	}
}
