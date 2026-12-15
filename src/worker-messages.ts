/** The run journal owns message identity. Only a proven delivery can supersede an uncertain observation. */
import { createHash, randomUUID } from "node:crypto";
import type { RunEvent, SendReceipt } from "./contracts.ts";
import type { DeliveryMode, SendMode, SendRequest, SendResult } from "./send.ts";

export type MessageState = "submitted" | "queued" | "accepted" | "recorded" | "unconfirmed" | "rejected" | "cancelled";
export type WorkerMessage = {
	message_id: string;
	retry_id?: string;
	correlation_id?: string;
	sender: "parent";
	recipient: string;
	generation: number;
	driver: string;
	intent: SendMode;
	mode?: DeliveryMode;
	busy_before?: boolean;
	state: MessageState;
	submitted_at: string;
	updated_at: string;
	transport_at?: string;
	receipt?: SendReceipt;
	disposition?: string;
	evidence?: string;
	recorded_at?: string;
	late?: boolean;
	waiting?: boolean;
	fingerprint: string;
	wire_hash?: string;
};

const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const timestamp = () => new Date().toISOString();
const unresolved = (row: WorkerMessage) => ["submitted", "queued", "accepted"].includes(row.state);
export const MESSAGE_KEY = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/;

export function workerMessage(event: RunEvent): WorkerMessage | undefined {
	if (event.source !== "cp" || event.type !== "worker_message") return undefined;
	const row = event.payload as WorkerMessage;
	if (!row?.message_id || row.recipient !== event.job_id) throw new Error("invalid worker message in run journal");
	return row;
}

export class WorkerMessages {
	readonly #rows = new Map<string, WorkerMessage>();
	readonly #write: (record: WorkerMessage) => void;

	constructor(write: (record: WorkerMessage) => void) {
		this.#write = write;
	}

	restore(event: RunEvent): void {
		const row = workerMessage(event);
		if (row) this.#rows.set(row.message_id, row);
	}

	#save(row: WorkerMessage): WorkerMessage {
		this.#write(row);
		this.#rows.set(row.message_id, row);
		return row;
	}

	get(id: string): WorkerMessage {
		const row = this.#rows.get(id);
		if (!row) throw new Error(`unknown worker message ${id}`);
		return row;
	}

	begin(request: SendRequest, generation: number, driver: string) {
		const { jobId, retryId, correlationId, message, task, taskFile, purpose, model } = request;
		if ([retryId, correlationId].some((id) => id !== undefined && !MESSAGE_KEY.test(id))) {
			throw new Error("retry_id and correlation_id must be 1-128 identifier characters");
		}
		const intent = request.mode ?? "auto";
		const fingerprint = digest(JSON.stringify([message, intent, correlationId, task, taskFile, purpose, model, request.keepRound]));
		if (request.nativeReplay && request.waitingMessageId) {
			const row = this.get(request.waitingMessageId);
			if (row.fingerprint !== fingerprint) throw new Error(`message ${row.message_id} changed while waiting`);
			// The durable capacity entry can precede its journal receipt. No wire hash proves no send began.
			if (!row.wire_hash && !row.receipt && (row.state === "submitted" ||
				(row.state === "unconfirmed" && row.evidence === "parent recovery"))) {
				const queued = this.#save({ ...row, waiting: true, state: "queued", updated_at: timestamp() });
				return { row: queued, repeat: false };
			}
			if (row.state === "cancelled" || row.state === "rejected") throw new Error(`message ${row.message_id} was ${row.state}`);
			return { row, repeat: !row.waiting || row.state !== "queued" };
		}
		const prior = retryId && [...this.#rows.values()].find((row) => row.retry_id === retryId);
		if (prior) {
			if (prior.fingerprint !== fingerprint) throw new Error(`retry_id ${retryId} already names a different request for ${jobId}`);
			return { row: prior, repeat: true };
		}
		const now = timestamp();
		const row = this.#save({
			sender: "parent", recipient: jobId, generation, driver, intent, fingerprint, submitted_at: now, updated_at: now,
			message_id: `wm-${randomUUID()}`, state: "submitted", ...(retryId ? { retry_id: retryId } : {}),
			...(correlationId ? { correlation_id: correlationId } : {}),
		});
		return { row, repeat: false };
	}

	beforeWrite(id: string, generation: number, mode: DeliveryMode, busy: boolean, message: string): void {
		const row = this.get(id);
		const { receipt: _queued, transport_at: _transport, ...pending } = row;
		this.#save({ ...pending, generation, mode, busy_before: busy, waiting: false, state: "submitted", wire_hash: digest(message), updated_at: timestamp() });
	}

	transport(id: string, result: Pick<SendResult, "receipt" | "mode" | "busy_before" | "waiting">, disposition?: string) {
		const row = this.get(id);
		const now = timestamp();
		const state = result.receipt === "delivered" ? "accepted" : result.receipt === "queued" ? "queued" :
			disposition === "uncertain" ? "unconfirmed" : "rejected";
		return this.#save({ ...row, mode: result.mode, busy_before: result.busy_before, receipt: result.receipt,
			state: unresolved(row) ? state : row.state, waiting: Boolean(result.waiting), transport_at: now, updated_at: now,
			...(disposition ? { disposition } : {}),
		});
	}

	refused(id: string): void {
		const row = this.get(id);
		if (!unresolved(row) || (row.receipt && !row.waiting)) return;
		this.#save({ ...row, state: row.wire_hash ? "unconfirmed" : "rejected", updated_at: timestamp() });
	}

	repeat(row: WorkerMessage): SendResult {
		if (!row.receipt || !row.mode) throw new Error(`message ${row.message_id} is ${row.state}, no transport receipt. Nothing resent.`);
		return { job_id: row.recipient, worker: row.recipient, mode: row.mode, receipt: row.receipt, busy_before: row.busy_before ?? false,
			message_id: row.message_id, state: row.state, deduplicated: true, ...(row.correlation_id ? { correlation_id: row.correlation_id } : {}) };
	}

	#record(row: WorkerMessage, evidence: string, generation: number): void {
		if (row.state === "recorded" || row.state === "rejected") return;
		const now = timestamp();
		this.#save({ ...row, state: "recorded", evidence, generation, recorded_at: now, updated_at: now,
			...(!unresolved(row) || row.generation !== generation ? { late: true } : {}) });
	}

	/** No message is replayed here. The native driver alone owns delivery of an unsent queue claim. */
	reconcile(reason: string, stopped = false): void {
		for (const row of this.#rows.values()) {
			if (!unresolved(row) || (!stopped && (row.waiting || !row.wire_hash && reason !== "parent recovery"))) continue;
			const cancel = stopped && (row.waiting || row.state === "queued" && row.disposition !== "steer_pending");
			this.#save({ ...row, state: cancel ? "cancelled" : "unconfirmed", evidence: reason, updated_at: timestamp() });
		}
	}

	observe(event: RunEvent, generation: number): void {
		if (!this.#rows.size || event.type === "worker_message") return;
		if (event.source === "cp") {
			if (event.type === "shutdown_requested") this.reconcile("shutdown requested", true);
			if (event.type === "process_exit" || event.type === "worker_revived") this.reconcile(event.type);
			return;
		}
		const payload = event.payload as Record<string, unknown>;
		if (event.type === "agent_settled") return this.reconcile("worker settled");
		if (event.type === "native_input_recorded" || event.type === "native_steered") {
			const ids = Array.isArray(payload.message_ids) ? payload.message_ids : [payload.message_id];
			for (const id of ids) {
				const row = typeof id === "string" ? this.#rows.get(id) : undefined;
				if (row && row.driver !== "pi") this.#record(row, row.driver === "claude" ? "Claude echo" :
					event.type === "native_steered" ? "Codex turn/steer" : "Codex turn/start", generation);
			}
			return;
		}
		if (event.type !== "message_start") return;
		const message = payload.message as { role?: string; content?: string | { text?: string }[] } | undefined;
		if (message?.role !== "user" || !message.content) return;
		const hash = digest(typeof message.content === "string" ? message.content : message.content.map((part) => part.text ?? "").join(""));
		// Pi consumes steering before follow-ups and emits a single user message_start per consumed input.
		const matches = [...this.#rows.values()].filter((row) => row.driver === "pi" && row.generation === generation &&
			row.wire_hash === hash && unresolved(row));
		const row = matches.find((match) => match.mode !== "follow_up") ?? matches[0];
		if (row) this.#record(row, "Pi user message", generation);
	}
}
