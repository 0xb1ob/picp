/**
 * Operator relay consumer (cp-6fyl; docs/contracts.md): one `deliverDue` pass rechecks each pending outbox entry, journals
 * every emit/discard, then hands over a `send` outcome alone, routine relays quiet, then actionable ones triggering.
 * Kill switch off: no relay is quiet. An id is due until acked or discarded; never a third hand-off before the ack.
 */
import type { BridgeRelay } from "./cp-bridge.ts";
import { formatBridgeRelay } from "./cp-bridge.ts";
import { DRAIN_PREFIX, staleDrainOutcome } from "./drain.ts";
import { EscalationStore } from "./escalation.ts";
import { FleetStore } from "./fleet.ts";
import { type AckLine, OPERATOR_RELAY_OWNER, OPERATOR_RELAY_PROTOCOL, type OperatorRelayAcks, type OperatorRelayEntry, type OperatorRelayOutbox, pendingRelays, relayIdsOfMessage, relayQuestionsOfMessage } from "./operator-outbox.ts";
import { ParentSendOutbox, receiptOf } from "./parent-outbox.ts";
import { episodeOpen } from "./idle-watch.ts";

/** Wakes, errors and relaunch notices older than this arrive headline-only under `stale — do not act`. */
export const RELAY_STALE_SECONDS = 3_600;
export const RELAY_COALESCE_MAX = 20;
export const RELAY_COALESCE_MAX_CHARS = 24_000;
export const RELAY_TICK_MS = 15_000;
const ESCALATION_ID = /\bes-[a-z0-9]{4,16}\b/g;
/** A worker's final result (`relay-scope.ts`): a wake carrying one always delivers. */
const ENVELOPE_LINE = /\nenvelope [A-Za-z0-9_-]+( \([^)\n]*\))?, verbatim: /;
const HEADLINE_MAX = 200;

export type RelayVerdict = { deliver: BridgeRelay } | { discard: string };

export interface RelayMessage {
	content: string;
	/** `questions`: relay id → escalation id for each escalation whose own question this message carries. */
	details: { relay_ids: string[]; send_id?: string; questions?: Record<string, string> };
	/** The relays in this message, for the caller's own bookkeeping (the backstop ledger). */
	relays: BridgeRelay[];
	/** Every relay is routine (`routineRelay`); the caller appends it without a turn and acks it on hand-off. */
	quiet?: boolean;
}

export interface RelayConsumerPorts {
	outbox(): OperatorRelayOutbox;
	acks(): OperatorRelayAcks;
	sessionFile(): string | undefined;
	recheck(relay: BridgeRelay, queuedAt: string): RelayVerdict;
	send(message: RelayMessage): void;
	status(line: string): void;
	now?(): Date;
	owner?: string;
	/** True while the operator session compacts: nothing is rechecked, journaled or handed off; the port's owner pokes once it ends. */
	busy?(): boolean;
	/** The kill switch (`data/wake-rules.json`), read on every pass; false ignores every enqueue-time flag: no quiet relay. */
	quietRelays?(): boolean;
}

/**
 * Quiet at delivery: never an overdue relay; age never quiets. An escalation only when an ack recorded its own question
 * entering context (`delivered`); one answered, retired or withdrawn is already discarded by the recheck. Else a flag.
 */
export function routineRelay(relay: BridgeRelay, overdue: boolean, delivered: boolean): boolean {
	if (overdue) return false;
	if (relay.kind === "escalation") return delivered;
	return relay.routine === true || relay.informational === true;
}

interface Due { id: string; relay: BridgeRelay; queuedAt: string; overdue: boolean; direct: boolean; reclaim: boolean; delivered?: boolean }

/**
 * cp-nbxo: a reason only when the text names an `es-` id, every named escalation was answered, superseded or
 * withdrawn strictly after `queuedAt`, and every named job (stamp, `job_ids`, fleet ids in the text) is known and
 * not `failed`. An `envelope … verbatim:` line, an unknown ref or an unreadable store: `undefined` (deliver).
 */
export function handledWake(home: string, relay: BridgeRelay, queuedAt: string): string | undefined {
	if (ENVELOPE_LINE.test(relay.text)) return undefined;
	const escIds = [...new Set([...relay.text.matchAll(ESCALATION_ID)].map((match) => match[0]))];
	const queued = Date.parse(queuedAt);
	if (escIds.length === 0 || Number.isNaN(queued)) return undefined;
	let escalations, jobs;
	try {
		escalations = new EscalationStore({ home }).read().items;
		jobs = new FleetStore({ home }).read().jobs;
	} catch {
		return undefined;
	}
	const after = (stamp: string | undefined): boolean => stamp !== undefined && Date.parse(stamp) > queued;
	const reasons: string[] = [];
	const named = new Set([...(relay.jobId ? [relay.jobId] : []), ...(relay.jobIds ?? [])]);
	for (const id of escIds) {
		const record = escalations.find((item) => item.id === id);
		const decidedAt = record?.status === "answered" ? record.answered_at
			: record?.status === "superseded" ? record.superseded_at
			: record?.status === "withdrawn" ? record.withdrawn_at : undefined;
		if (!record || !after(decidedAt)) return undefined;
		reasons.push(`${id} ${record.status} ${decidedAt}`);
		for (const jobId of record.job_ids) named.add(jobId);
	}
	const tokens = new Set(relay.text.split(/[^A-Za-z0-9_-]+/));
	for (const job of jobs) if (tokens.has(job.job_id)) named.add(job.job_id);
	for (const jobId of named) {
		const job = jobs.find((each) => each.job_id === jobId);
		if (!job || job.phase === "failed") return undefined;
	}
	return reasons.join("; ");
}

/** Recheck at delivery: an escalation no longer open, a send outcome a tool result already returned, or an already-handled wake is retired. */
export function recheckRelay(home: string, sendsFile: string, relay: BridgeRelay, queuedAt?: string): RelayVerdict {
	// A notice is never consumed by a send reply or an answered es- id it names: only its own episode retires it.
	if (relay.notice) return relay.notice.type === "warning" && episodeOpen(home, relay.notice.key) === false ? { discard: "resolved before delivery" } : { deliver: relay };
	if (relay.kind === "send" && relay.sendId) {
		try {
			const entry = new ParentSendOutbox({ file: sendsFile }).get(relay.sendId);
			if (entry && receiptOf(entry).level === "owner_observed") return { discard: "returned in tool result" };
		} catch {
			// An unreadable sends file never hides an outcome: deliver it.
		}
	}
	// cp-ukqv: a drain outcome re-reads the live state/drain.json; a stale one is one line with nothing to stop, hold or defer.
	const staleDrain = relay.drainId ? staleDrainOutcome(home, relay.drainId) : undefined;
	if (staleDrain) return { deliver: { ...relay, stale: true, text: `${DRAIN_PREFIX}stale notice ${relay.drainId}: ${staleDrain}; nothing to act on.`, paths: [] } };
	if (relay.kind === "wake" && !relay.drainId && queuedAt) {
		const handled = handledWake(home, relay, queuedAt);
		if (handled) return { discard: `already handled: ${handled}` };
	}
	if (!relay.escalationId) return { deliver: relay };
	try {
		const current = new EscalationStore({ home }).get(relay.escalationId);
		return current && current.status !== "open" ? { discard: `superseded: ${current.status}` } : { deliver: relay };
	} catch (error) {
		return { deliver: { kind: "error", stale: false, text: `Could not verify escalation ${relay.escalationId}: ${(error as Error).message}`, receipt: relay.receipt, paths: [] } };
	}
}

export class OperatorRelayConsumer {
	readonly #ports: RelayConsumerPorts;
	readonly #owner: string;
	#running = false;
	readonly #replied = new Set<string>();
	/** Backstop and legacy-host relays: delivered through this path, never written to the host's outbox. */
	readonly #direct = new Map<string, { relay: BridgeRelay; overdue: boolean; at: string }>();
	readonly #directSeen = new Set<string>();
	readonly #ackedHere = new Set<string>();
	/** picp-75g: ids this instance already re-emitted on an idle settle in this session: never a second reclaim before the ack. */
	readonly #reclaimed = new Set<string>();
	#retired: string[] = [];

	constructor(ports: RelayConsumerPorts) {
		this.#ports = ports;
		this.#owner = ports.owner ?? OPERATOR_RELAY_OWNER;
	}

	#now(): Date {
		return this.#ports.now?.() ?? new Date();
	}

	started(): void {
		this.#running = true;
	}

	/** `idle && !pending`: pi holds nothing, so this session's own unacked emits are due again. */
	settled(state: { idle: boolean; pending: boolean } = { idle: false, pending: true }): void {
		this.#running = false;
		this.deliverDue(state.idle && !state.pending);
	}

	poke(): void {
		this.deliverDue();
	}

	/** A new process or session: record the consumer, compact an oversized journal, deliver. */
	sessionStarted(): void {
		this.#reclaimed.clear(); // a new session file re-arms one reclaim
		try {
			const acks = this.#ports.acks();
			acks.append([{ type: "consumer", owner: this.#owner, pid: process.pid, ...this.#session(), at: this.#now().toISOString(), protocol: OPERATOR_RELAY_PROTOCOL }]);
			let keep = new Set<string>();
			try { keep = new Set(this.#ports.outbox().read().entries.map((entry) => entry.id)); } catch { /* an unreadable outbox compacts nothing */ }
			if (keep.size > 0) acks.compact(keep);
		} catch (error) {
			this.#ports.status(`cp-relays: journal write failed (${(error as Error).message})`);
		}
		this.deliverDue();
	}

	/** `message_start` / `context`: every relay id this message carries is now in context. */
	ack(message: unknown): void {
		const ids = relayIdsOfMessage(message).filter((id) => !this.#ackedHere.has(id));
		if (ids.length === 0) return;
		const at = this.#now().toISOString();
		const questions = relayQuestionsOfMessage(message);
		try {
			this.#ports.acks().append(ids.map((id) => ({ type: "ack" as const, id, at, ...(questions[id] ? { escalation: questions[id] } : {}) })));
			for (const id of ids) {
				this.#ackedHere.add(id);
				this.#reclaimed.delete(id);
				this.#direct.delete(id);
			}
		} catch (error) {
			this.#ports.status(`cp-relays: ack write failed (${(error as Error).message}); those relays may arrive again`);
		}
	}

	/** Escalation ids named in a send reply the operator already has. */
	replied(text: string | undefined): void {
		for (const match of text?.matchAll(ESCALATION_ID) ?? []) this.#replied.add(match[0]);
	}

	/** A relay that is not in the host's outbox (backstop `overdue`, or a frame from an older host): same path, same acks. */
	direct(relay: BridgeRelay, id: string, overdue = false): void {
		if (this.#directSeen.has(id)) return;
		this.#directSeen.add(id);
		this.#direct.set(id, { relay, overdue, at: this.#now().toISOString() });
		this.deliverDue();
	}

	#session(): { session?: string } {
		const session = this.#ports.sessionFile();
		return session ? { session } : {};
	}

	deliverDue(reclaim = false): void {
		if (this.#running) return;
		if (this.#ports.busy?.()) return;
		let fold;
		try {
			fold = this.#ports.acks().fold();
		} catch (error) {
			return this.#ports.status(`cp-relays: acks unreadable (${(error as Error).message}); nothing delivered`);
		}
		for (const id of this.#reclaimed) if (fold.acked.has(id) || fold.discarded.has(id)) this.#reclaimed.delete(id);
		const { session } = this.#session();
		const due = new Map<string, Due>();
		let entries: OperatorRelayEntry[] = [];
		try {
			entries = pendingRelays(this.#ports.outbox().read(), fold);
		} catch (error) {
			this.#ports.status(`cp-relays: outbox unreadable (${(error as Error).message})`);
		}
		for (const entry of entries) {
			const emit = fold.emits.get(entry.id);
			const ours = emit !== undefined && emit.owner === this.#owner && emit.session === session;
			if (ours && (!reclaim || this.#reclaimed.has(entry.id))) continue;
			due.set(entry.id, { id: entry.id, relay: entry.relay, queuedAt: entry.queued_at, overdue: false, direct: false, reclaim: ours });
		}
		for (const [id, item] of this.#direct) {
			if (fold.acked.has(id) || fold.discarded.has(id)) this.#direct.delete(id);
			else due.set(id, { id, relay: item.relay, queuedAt: item.at, overdue: item.overdue, direct: true, reclaim: false });
		}
		if (due.size === 0) return;
		// Only an ack naming the escalation proves its question entered context; an ack of an error under the id does not.
		const held = new Set(fold.questions.values());
		for (const item of due.values()) item.delivered = held.has(item.relay.escalationId ?? "");
		// A send reply settles after the escalations raised in its turn: read it first.
		for (const item of due.values()) if (item.relay.kind === "send") this.replied(item.relay.text);
		const at = this.#now();
		const lines: AckLine[] = [];
		const deliver: Due[] = [];
		const stale: Due[] = [];
		for (const item of due.values()) {
			const verdict: RelayVerdict = item.relay.escalationId && this.#replied.has(item.relay.escalationId) && !item.overdue
				? { discard: "named in send reply" }
				: this.#ports.recheck(item.relay, item.queuedAt);
			if ("discard" in verdict) {
				lines.push({ type: "discard", id: item.id, reason: verdict.discard, at: at.toISOString() });
				this.#retired.push(`${item.id} (${verdict.discard})`);
				this.#direct.delete(item.id);
				continue;
			}
			const old = !item.relay.notice && ["wake", "error", "relaunch"].includes(item.relay.kind) && at.getTime() - Date.parse(item.queuedAt) > RELAY_STALE_SECONDS * 1_000;
			(old ? stale : deliver).push({ ...item, relay: verdict.deliver });
		}
		const messages = this.#messages(deliver, stale);
		for (const message of messages) for (const id of message.details.relay_ids) lines.push({ type: "emit", id, owner: this.#owner, ...(session ? { session } : {}), at: at.toISOString() });
		try {
			this.#ports.acks().append(lines);
		} catch (error) {
			return this.#ports.status(`cp-relays: journal write failed (${(error as Error).message}); nothing delivered`);
		}
		for (const message of messages) {
			try {
				this.#ports.send(message);
				for (const id of message.details.relay_ids) {
					this.#direct.delete(id);
					if (due.get(id)?.reclaim) this.#reclaimed.add(id);
				}
			} catch (error) {
				try {
					this.#ports.acks().append(message.details.relay_ids.map((id) => ({ type: "emit_failed" as const, id, owner: this.#owner, at: at.toISOString() })));
				} catch { /* left reserved: the next session or idle settle re-emits it */ }
				this.#ports.status(`cp-relays: delivery failed (${(error as Error).message}); due again`);
			}
		}
		const retired = messages.length > 0 ? this.#retired.splice(0) : this.#retired;
		if (retired.length > 0 || messages.length > 0) {
			const count = messages.reduce((sum, message) => sum + message.details.relay_ids.length, 0);
			this.#ports.status(`cp-relays: ${count} delivered${retired.length > 0 ? `, ${retired.length} retired (${retired.join(", ")})` : ""}`);
		}
	}

	/** One `send` outcome alone, then the rest coalesced (capped; the remainder goes on the next pass): routine first. */
	#messages(deliver: Due[], stale: Due[]): RelayMessage[] {
		const out: RelayMessage[] = [];
		const on = this.#ports.quietRelays?.() ?? true;
		const quiet = (item: Due) => on && routineRelay(item.relay, item.overdue, item.delivered === true);
		const send = deliver.find((item) => item.relay.kind === "send");
		const retiredLine = this.#retired.length > 0 ? `\n\nretired: ${this.#retired.join("; ")}` : "";
		if (send) out.push({ content: formatBridgeRelay(send.relay), details: { relay_ids: [send.id], ...(send.relay.sendId ? { send_id: send.relay.sendId } : {}) }, relays: [send.relay], ...(quiet(send) ? { quiet: true } : {}) });
		const rest: Due[] = [];
		let chars = 0;
		for (const item of [...deliver.filter((each) => each.relay.kind !== "send"), ...stale]) {
			const size = stale.includes(item) ? HEADLINE_MAX : formatBridgeRelay(item.relay).length;
			if (rest.length > 0 && (rest.length >= RELAY_COALESCE_MAX || chars + size > RELAY_COALESCE_MAX_CHARS)) break;
			rest.push(item);
			chars += size;
		}
		// Notices travel in their own messages: the viewer reads a batch's first header, and a routine batch never hides one.
		const split = (items: Due[]) => [items.filter((item) => !item.relay.notice), items.filter((item) => item.relay.notice)];
		const parts = [...split(rest.filter(quiet)), ...split(rest.filter((item) => !quiet(item)))];
		for (const part of parts.filter((each) => each.length > 0)) {
			const fresh = part.filter((item) => !stale.includes(item));
			const old = part.filter((item) => stale.includes(item));
			const body = fresh.map((item) => formatBridgeRelay(item.relay)).join("\n\n---\n\n");
			const staleBody = old.length > 0
				? `stale — do not act (older than ${RELAY_STALE_SECONDS / 60} min; headlines only):\n${old.map((item) => `- [${item.relay.kind}${item.relay.jobId ? ` job=${item.relay.jobId}` : ""}] ${headline(item.relay.text)}`).join("\n")}`
				: "";
			const questions = Object.fromEntries(fresh.flatMap((item) => (item.relay.kind === "escalation" && item.relay.escalationId ? [[item.id, item.relay.escalationId]] : [])));
			const details = { relay_ids: part.map((item) => item.id), ...(Object.keys(questions).length > 0 ? { questions } : {}) };
			out.push({ content: [body, staleBody].filter(Boolean).join("\n\n"), details, relays: fresh.map((item) => item.relay), ...(quiet(part[0]!) ? { quiet: true } : {}) });
		}
		const last = out[out.length - 1];
		if (last && retiredLine) last.content += retiredLine;
		return out;
	}
}

function headline(text: string): string {
	const first = text.split("\n").find((line) => line.trim().length > 0)?.trim() ?? "";
	return first.length > HEADLINE_MAX ? `${first.slice(0, HEADLINE_MAX - 1)}…` : first;
}
