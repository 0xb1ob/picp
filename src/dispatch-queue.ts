/**
 * cp-itl4 4b-2: the persisted dispatch queue. A `cp_dispatch` refused only by the
 * spawn cap or a full native slot is kept here (`state/dispatch-queue.json`) and replayed, FIFO, through
 * the ordinary `CommandPost.dispatch` — every gate re-run per entry — when a slot
 * frees. Only the home's lock owner drains (`owns`, read per drain and per entry);
 * nothing drains during a home drain. Every outcome but "still full" wakes the parent.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	DISPATCH_QUEUE_MAX,
	type DispatchQueueEntry,
	type DispatchQueueFile,
	type FleetRecord,
	type Job,
	LAYOUT,
	type QueuedDispatchRequest,
	type ThinkingLevel,
	isoTimestamp,
	validateDispatchQueueFile,
} from "./contracts.ts";
import type { DispatchRequest } from "./dispatch.ts";
import { NativeDriverError } from "./drivers/claude.ts";
import { codexPersistRefusal } from "./drivers/codex.ts";
import { nativeDriverSpec } from "./drivers/registry.ts";
import { assertDispatchOpen, readDrain } from "./drain.ts";
import { UpdateHoldError } from "./update-hold.ts";
import { atomicWriteJson } from "./json-store.ts";
import { MandateError } from "./mandate-accounting.ts";
import { ScheduleAuthorityError } from "./schedule-authority.ts";
import { boundedWakeupId, type DurableWakeupInput } from "./wakeup-outbox.ts";
import { SpawnSafetyError, type WorkerManager } from "./worker-manager.ts";

export class DispatchQueueError extends Error {}

export interface DispatchQueueOptions {
	home: string;
	/** `CommandPost.dispatch`: the full gate set runs per entry. */
	dispatch: (request: DispatchRequest) => Promise<{ state: string }>;
	/** HeldRelease.capacityFree: a slot is free, or a held author can be released for one. */
	capacityFree: () => boolean;
	/** CommandPost's `#ownsHome()`: the real parent-lock read, per call, failing closed. */
	owns: () => boolean;
	ledger: () => { show(id: string): Promise<Job> };
	fleet: { get(id: string): FleetRecord | undefined };
	journal: (input: DurableWakeupInput) => void;
	now?: () => Date;
}

/** A strict native dispatch (explicit `driver: claude` or a locked job) refused only because the slots are full. */
export function nativeOccupied(error: unknown): boolean {
	return error instanceof NativeDriverError && error.category === "occupied";
}

/** The visible status of a job a full CLI keeps waiting (cp-qmry); undefined for any other error. */
export function waitingLabel(error: unknown): string | undefined {
	if (!nativeOccupied(error)) return undefined;
	const driver = (error as NativeDriverError).driver;
	return `waiting for ${driver ? nativeDriverSpec(driver).label : "native CLI"} capacity`;
}

/** The CLI a full-slot refusal parks the job on, recorded on its queue entry; undefined for the spawn cap. */
export function waitingDriver(error: unknown): NativeDriverError["driver"] {
	return nativeOccupied(error) ? (error as NativeDriverError).driver : undefined;
}

/** Still full, or held for a pending update: keep the entry at the head, untouched, and stop the drain. */
export function keepsHead(error: unknown): boolean {
	if (error instanceof UpdateHoldError || nativeOccupied(error)) return true;
	if (error instanceof SpawnSafetyError) return error.code === "spawn_cap";
	return (error instanceof MandateError || error instanceof ScheduleAuthorityError) && error.code === "parallelism_full";
}

type Replayed = Pick<DispatchQueueEntry, "job_id" | "request"> & { queued_at?: string };
export function toDispatchRequest(entry: Replayed): DispatchRequest {
	const r = entry.request;
	return {
		jobId: entry.job_id,
		...(entry.queued_at ? { queuedAt: entry.queued_at } : {}),
		...(r.task === undefined ? {} : { task: r.task }),
		...(r.task_file === undefined ? {} : { taskFile: r.task_file }),
		...(r.attachments ? { attachments: r.attachments } : {}),
		...(r.approved_generation ? { expectedGeneration: r.approved_generation } : {}),
		...(r.scope ? { scope: r.scope } : {}),
		...(r.risk ? { risk: r.risk } : {}),
		...(r.model ? { model: r.model } : {}),
		...(r.model_from ? { modelFrom: r.model_from } : {}),
		...(r.thinking ? { thinking: r.thinking as ThinkingLevel } : {}),
		...(r.profile ? { profile: r.profile } : {}),
		...(r.base ? { base: r.base } : {}),
		...(r.wall_clock_seconds !== undefined ? { wallClockSeconds: r.wall_clock_seconds } : {}),
		...(r.tool_call_cap !== undefined ? { toolCallCap: r.tool_call_cap } : {}),
		...(r.skills ? { skills: [...r.skills] } : {}),
		...(r.pr ? { pr: r.pr } : {}),
		...(r.operator_quote ? { operatorQuote: { ...r.operator_quote } } : {}),
		...(r.driver ? { driver: r.driver } : {}),
		...(r.fetch === false ? { fetch: false } : {}),
	};
}

export class DispatchQueue {
	readonly #options: DispatchQueueOptions;
	readonly #file: string;
	#chain: Promise<void> = Promise.resolve();

	constructor(options: DispatchQueueOptions) {
		this.#options = options;
		this.#file = join(options.home, LAYOUT.dispatchQueueFile);
	}

	/** Absent reads as empty; a corrupt file throws naming the path (never silently dropped). */
	read(): DispatchQueueFile {
		if (!existsSync(this.#file)) return { schema_version: 1, entries: [] };
		let parsed: unknown;
		try {
			parsed = JSON.parse(readFileSync(this.#file, "utf8"));
		} catch (error) {
			throw new DispatchQueueError(`refusing to read an unparseable ${this.#file}: ${(error as Error).message}`);
		}
		const result = validateDispatchQueueFile(parsed);
		if (!result.ok) throw new DispatchQueueError(`refusing to read an invalid ${this.#file}:\n  ${result.errors.join("\n  ")}`);
		return result.value;
	}

	ids(): string[] {
		return this.read().entries.map((entry) => entry.job_id);
	}

	/** 1-based position, or undefined when not queued. */
	position(jobId: string): number | undefined {
		const index = this.ids().indexOf(jobId);
		return index < 0 ? undefined : index + 1;
	}

	/** Append; refuses a duplicate or a full queue. Returns the new position. */
	enqueue(jobId: string, request: QueuedDispatchRequest, driver?: "claude" | "codex"): number {
		assertDispatchOpen(this.#options.home, `queued dispatch of ${jobId}`); // draining wins: nothing new is queued either
		const codexOff = request.driver === "codex" ? codexPersistRefusal(this.#options.home, `the queued dispatch of ${jobId}`) : undefined;
		if (codexOff !== undefined) throw new DispatchQueueError(codexOff);
		const file = this.read();
		const at = file.entries.findIndex((entry) => entry.job_id === jobId);
		if (at >= 0) throw new DispatchQueueError(`${jobId} is already queued at position ${at + 1} — it starts when a worker slot frees; do not re-dispatch`);
		if (file.entries.length >= DISPATCH_QUEUE_MAX) throw new DispatchQueueError(`the dispatch queue is full (${DISPATCH_QUEUE_MAX} entries) — ${jobId} was not queued`);
		const parked = driver ? { waiting_driver: driver } : {};
		const entry = { job_id: jobId, request, queued_at: isoTimestamp(this.#now()), ...parked, attempts: 0 };
		this.#write({ ...file, entries: [...file.entries, entry] });
		return file.entries.length + 1;
	}

	/** Serialized: a concurrent call waits for the running drain, so each entry is dispatched once. */
	drain(): Promise<void> {
		this.#chain = this.#chain.then(() => this.#drain()).catch((error: unknown) => {
			// Never silent: a failed drain keeps every entry and wakes the parent once per cause.
			const cause = (error instanceof Error ? error.message : String(error)).split("\n")[0]!.slice(0, 300);
			this.#options.journal({ id: boundedWakeupId(`dispatch-queue:failed:${cause}`), kind: "recovery", content: `DISPATCH QUEUE DRAIN FAILED — ${cause}\n  Queued entries are kept; the next freed slot or scheduler tick retries.` });
		});
		return this.#chain;
	}

	/** The current chain: resolves once every drain started so far has finished. */
	settled(): Promise<void> {
		return this.#chain;
	}

	async #drain(): Promise<void> {
		if (!this.#owns()) return;
		try {
			if (readDrain(this.#options.home)) return;
		} catch {
			return; // an unreadable drain record fails closed, like every other gate
		}
		for (let head = this.read().entries[0]; head; head = this.read().entries[0]) {
			if (!this.#owns()) return; // re-read per entry: a lock reclaimed mid-drain stops it
			const dropped = await this.#stale(head);
			if (dropped) {
				this.#finish(head, "dropped", dropped); // a stale head is dropped even when the cap is full
				continue;
			}
			if (!this.#options.capacityFree()) return;
			try {
				const result = await this.#options.dispatch(toDispatchRequest(head));
				if (result.state === "promote") this.#finish(head, "dropped", "the job already has a live worker — promote it (cp_send)");
				else this.#finish(head, "started", result.state);
			} catch (error) {
				if (keepsHead(error)) return;
				this.#finish(head, "dropped", ((error as Error).message ?? String(error)).split("\n")[0]!.slice(0, 300));
			}
		}
	}

	/** Why the head can no longer be dispatched, read before any dispatch; undefined when it can. */
	async #stale(head: DispatchQueueEntry): Promise<string | undefined> {
		if (this.#options.fleet.get(head.job_id)) return "the job is already in the fleet";
		try {
			const job = await this.#options.ledger().show(head.job_id);
			if (job.status === "closed") return `the job is closed${job.close_reason ? ` (${job.close_reason})` : ""}`;
			if (job.script) return "script jobs are never queued";
		} catch (error) {
			return `the job cannot be read: ${(error as Error).message.split("\n")[0]}`;
		}
		return undefined;
	}

	#finish(head: DispatchQueueEntry, outcome: "started" | "dropped", detail: string): void {
		const file = this.read();
		this.#write({ ...file, entries: file.entries.filter((entry) => entry.job_id !== head.job_id) });
		const content =
			outcome === "started"
				? `QUEUED DISPATCH STARTED — ${head.job_id} (${detail}), queued at ${head.queued_at}; a worker slot freed. Its envelope is the next wake-up.`
				: `QUEUED DISPATCH DROPPED: ${detail} — ${head.job_id}, queued at ${head.queued_at}. Nothing was dispatched; cp_next decides what runs next.`;
		// A job that did not start has no fleet record; keys would make its notice stale.
		const keys = outcome === "started" ? { keys: [head.job_id] } : {};
		this.#options.journal({ id: boundedWakeupId(`dispatch-queue:${outcome}:${head.job_id}:${head.queued_at}`), kind: "recovery", job_id: head.job_id, ...keys, content });
	}

	#owns(): boolean {
		try {
			return this.#options.owns();
		} catch {
			return false;
		}
	}

	#now(): Date {
		return this.#options.now?.() ?? new Date();
	}

	/** Validated before it touches disk: one bad entry would otherwise refuse every later read (and every cp_dispatch). */
	#write(file: DispatchQueueFile): void {
		const result = validateDispatchQueueFile(JSON.parse(JSON.stringify(file)));
		if (!result.ok) throw new DispatchQueueError(`refusing to write an invalid ${this.#file}:\n  ${result.errors.join("\n  ")}`);
		atomicWriteJson(this.#file, file);
	}
}

/** Subscribe the queue's drain to "a slot may have freed"; returns the unsubscribe. */
export function wireSlotFree(manager: Pick<WorkerManager, "onSlotFree">, queue: Pick<DispatchQueue, "drain">): () => void {
	return manager.onSlotFree(() => void queue.drain());
}
