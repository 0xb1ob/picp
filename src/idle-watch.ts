/**
 * Idle watch (plan cp-idle-stall-watchdog A–C), one bounded pass in the parent host at startup and each relay tick:
 * recorded actions become quiet notices; ready work with no running worker (B) and an owed job with no progress (C)
 * become actionable warnings. Read-only over every store it watches; `state/idle-watch.json` is a rebuildable
 * projection of cursors, clocks and episodes. Never dispatches.
 */
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { CiWatchStore } from "./ci-watch.ts";
import { type FleetRecord, type Job, LAYOUT, paths, type RunEvent, type RunPhase, type RunStatus } from "./contracts.ts";
import type { BridgeRelay, RelayNotice } from "./cp-bridge.ts";
import { readDrain } from "./drain.ts";
import { EscalationStore } from "./escalation.ts";
import { FleetStore, isPidAlive } from "./fleet.ts";
import { atomicWriteJson } from "./json-store.ts";
import { Ledger } from "./ledger.ts";
import { TORN_DOWN_LABELS } from "./ledger-filter.ts";
import { readMergeReceipt } from "./merges.ts";
import type { RelayFold } from "./operator-outbox.ts";
import { homeQueueWaits } from "./queue-wait-sources.ts";
import { IN_FLIGHT, restartActivity } from "./restart-activity.ts";
import { readStatusFile } from "./run-artifacts.ts";
import { updatePending } from "./update-hold.ts";
import { waitDuration } from "./viewer/queue-wait.ts";

/** Ready work with no running worker for this long wakes the operator (H6); also the missing-status grace. */
export const FLEET_IDLE_MS = 300_000;
/** An owed job with no substantive progress for this long wakes the operator (H1). */
export const JOB_IDLE_MS = 600_000;
/** After an ack, a still-open episode reminds at most this often. */
export const REMIND_MS = 1_800_000;
/** A record stamped this far behind the cursor is still read once: writers stamp before their file lands. */
const CURSOR_SKEW_MS = 300_000;
const LABEL_MAX = 80;
/** The outbox schema's subject cap (src/operator-outbox.ts); the text keeps the total and the oldest. */
const SUBJECTS_MAX = 50;
/** Run-log bytes read per job per pass; the rest is read on the next pass. */
const RUN_READ_MAX = 1_048_576;
const WORD = /^[a-z][a-z_]{0,39}$/;

interface Cursor { at: string; seen: string[] }
interface JobClock { since: string; tools: string; head?: string; progress_at: string; progress: string }
interface Episode {
	opened_at: string; title: string; text: string; subjects: string[]; cause: string; relay_id?: string; reminders: number;
	/** Any generation of its warning was emitted into or acked by an operator session. */
	seen?: boolean;
	/** Open until seen, whatever the stores say (an unreadable projection). */
	sticky?: boolean;
}
interface Resolution { title: string; opened_at: string; cleared_at: string; cause: string; subjects: string[] }
export interface IdleWatchState {
	v: 1;
	baseline_at: string;
	cursors: Record<string, Cursor>;
	/** Per job: the run log's committed byte offset. */
	runs?: Record<string, number>;
	fleet?: { since: string };
	jobs: Record<string, JobClock>;
	/** Live workers whose run status is missing or belongs to another pid, since first seen so. */
	unknown_status?: Record<string, string>;
	/** Unreadable sources, since first failing. */
	faults?: Record<string, string>;
	episodes: Record<string, Episode>;
	/** Quiet resolutions not yet durably enqueued, by relay key. */
	resolutions?: Record<string, Resolution>;
}

export const idleWatchFile = (home: string): string => join(home, LAYOUT.state, "idle-watch.json");

function readState(home: string): IdleWatchState | undefined {
	const file = idleWatchFile(home);
	if (!existsSync(file)) return undefined;
	const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<IdleWatchState>;
	if (parsed?.v !== 1 || typeof parsed.baseline_at !== "string" || !parsed.cursors || !parsed.jobs || !parsed.episodes) throw new Error(`${file} is not an idle-watch projection`);
	return parsed as IdleWatchState;
}

/** Is a warning's episode still open? Undefined when the projection is absent or unreadable: the caller delivers. */
export function episodeOpen(home: string, key: string): boolean | undefined {
	try {
		const state = readState(home);
		return state ? Object.hasOwn(state.episodes, key) : undefined;
	} catch {
		return undefined;
	}
}

export interface IdleWatchPorts {
	home: string;
	/** The host's publish: the durable relay id, or undefined when the outbox write failed (framed id-less). */
	publish(relay: BridgeRelay): string | undefined;
	fold(): RelayFold;
	now?(): Date;
	log?(line: string): void;
}

interface Action { id: string; at: string; text: string; cause: string; subjects: string[]; run?: { job: string; start: number } }
/** `title` is the project-first headline its quiet resolution repeats. */
interface Condition { key: string; title: string; text: string; cause: string; subjects: string[] }

const iso = (ms: number): string => new Date(ms).toISOString();
const projectOf = (labels: readonly string[]): string | undefined => labels.find((label) => label.startsWith("project:"))?.slice(8);
const bounded = (text: string, max = LABEL_MAX): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const header = (projects: Iterable<string | undefined>): string => {
	const names = [...new Set([...projects].filter((name): name is string => !!name))].sort();
	return names.length ? `[${names.join(", ")}] ` : "";
};
const shaOf = (head: string): string => head.slice(head.lastIndexOf("@") + 1, head.lastIndexOf("@") + 8);

function notice(type: RelayNotice["type"], key: string, cause: string, subjects: string[], text: string): BridgeRelay {
	return { kind: "wake", ...(type === "warning" ? {} : { informational: true }), stale: false, text, receipt: { level: null, reached: [] }, paths: [], notice: { key, type, cause, subjects: subjects.slice(0, SUBJECTS_MAX) } };
}

/** Complete run-log lines from `offset`, at most RUN_READ_MAX bytes; `end` is the offset after the last one. */
function runLines(file: string, offset: number): { lines: Array<{ start: number; text: string }>; end: number } {
	const fd = openSync(file, "r");
	try {
		const size = fstatSync(fd).size;
		const from = size < offset ? 0 : offset; // a replaced or truncated log is read again; ids carry its stamps
		const buffer = Buffer.alloc(Math.min(size - from, RUN_READ_MAX));
		const got = readSync(fd, buffer, 0, buffer.length, from);
		const bytes = buffer.subarray(0, got);
		const last = bytes.lastIndexOf(0x0a);
		const lines: Array<{ start: number; text: string }> = [];
		let start = from;
		for (const line of bytes.subarray(0, last + 1).toString("utf8").split("\n").slice(0, -1)) {
			lines.push({ start, text: line });
			start += Buffer.byteLength(line) + 1;
		}
		return { lines, end: from + last + 1 };
	} finally {
		closeSync(fd);
	}
}

/** One allowlisted line for a run marker the operator should see, or nothing; never message text or errors. */
function runNotice(event: RunEvent): string | undefined {
	const payload = (event.payload ?? {}) as Record<string, unknown>;
	const word = (value: unknown) => (typeof value === "string" && WORD.test(value) ? value : undefined);
	if (["prompt_sent", "steer_sent", "follow_up_sent"].includes(event.type) && payload.receipt === "queued") {
		const disposition = word(payload.disposition);
		return `Message to ${event.job_id} queued as ${event.type.replace(/_sent$/, "").replace("_", "-")}${disposition ? ` (${disposition})` : ""} at ${event.ts}; not yet taken by the worker.`;
	}
	const kind = word(payload.class);
	const of = kind ? ` (${kind})` : "";
	if (event.type === "recovery_attempted") {
		const attempt = Number.isInteger(payload.attempt) ? ` ${payload.attempt}${Number.isInteger(payload.bound) ? `/${payload.bound}` : ""}` : "";
		return `Automatic recovery attempt${attempt} for ${event.job_id}${of}: ${word(payload.action) ?? "revive"} at ${event.ts}.`;
	}
	if (event.type === "recovery_escalated") return `Automatic recovery for ${event.job_id}${of} stopped and was escalated at ${event.ts}.`;
	if (event.type === "recovery_failed") return `Automatic recovery for ${event.job_id}${of} failed at ${event.ts}.`;
	return undefined;
}

/** New actions past the cursor, oldest first; never one stamped before the install baseline. */
function fresh(cursor: Cursor, baseline: string, actions: Action[]): Action[] {
	const floor = Date.parse(cursor.at) - CURSOR_SKEW_MS, seen = new Set(cursor.seen.map((entry) => entry.slice(entry.indexOf("|") + 1)));
	return actions.filter((action) => action.at >= baseline && Date.parse(action.at) > floor && !seen.has(action.id)).sort((a, b) => a.at.localeCompare(b.at));
}

function advance(cursor: Cursor, published: Action[]): Cursor {
	const at = [cursor.at, ...published.map((action) => action.at)].sort().at(-1)!;
	const floor = Date.parse(at) - CURSOR_SKEW_MS;
	const seen = [...cursor.seen, ...published.map((action) => `${action.at}|${action.id}`)].filter((entry) => Date.parse(entry.slice(0, entry.indexOf("|"))) > floor);
	return { at, seen };
}

/** A CLI slot wait whose recorded count (`(1/2)`) is below its limit: the capacity it waited for has cleared. */
const slotCleared = (reason: string): boolean => {
	const [, used, max] = /\((\d+)\/(\d+)\)/.exec(reason) ?? [];
	return used !== undefined && Number(used) < Number(max);
};

/** One pass. Each source read is isolated: a failing one is a diagnostic episode and never reads as all clear. */
export function runIdleWatch(ports: IdleWatchPorts): void {
	const { home } = ports;
	const log = ports.log ?? ((line: string) => console.error(`idle watch: ${line}`));
	const nowMs = (ports.now?.() ?? new Date()).getTime(), now = iso(nowMs);
	const blank = (): IdleWatchState => ({ v: 1, baseline_at: now, cursors: {}, jobs: {}, episodes: {} });
	let state: IdleWatchState;
	try {
		state = readState(home) ?? blank();
	} catch (error) {
		const aside = `${idleWatchFile(home)}.unreadable-${nowMs}`;
		renameSync(idleWatchFile(home), aside);
		log(`${(error as Error).message}; kept as ${aside}, observation restarts from now`);
		state = blank();
		state.episodes[`diag:projection:${nowMs}`] = { opened_at: now, title: "idle watch projection unreadable", cause: "watch_unreadable", subjects: [], reminders: 0, sticky: true,
			text: `The idle watch could not read its projection (kept as ${aside}); it restarts observation from now, so a stall already under way is timed from this moment.` };
	}
	state.runs ??= {};
	state.unknown_status ??= {};
	state.faults ??= {};
	state.resolutions ??= {};
	const { runs, faults, resolutions } = state;
	const unknownStatus = state.unknown_status;
	const failing = new Map<string, string>();
	const unknown = new Set<string>();
	/** Runs one read; a throw marks `source` failing and the episode prefixes it feeds unknown. */
	const read = <T>(source: string, prefixes: string[], fallback: T, fn: () => T): T => {
		try {
			return fn();
		} catch (error) {
			const message = bounded((error as Error).message, 160);
			if (!faults[source]) log(`${source} unreadable: ${message}`);
			failing.set(source, message);
			for (const prefix of prefixes) unknown.add(prefix);
			return fallback;
		}
	};
	const STALLS = ["fleet:", "job:", "status:"];

	const records = read("fleet", STALLS, [] as FleetRecord[], () => new FleetStore({ home }).list());
	const ledger = new Ledger({ home });
	const jobs = read("ledger", STALLS, [] as Job[], () => (existsSync(ledger.file) ? ledger.read().jobs : []));
	const byId = new Map(jobs.map((job) => [job.id, job]));
	const projects = new Map(jobs.map((job) => [job.id, projectOf(job.labels)]));
	const recordOf = (id: string) => records.find((record) => record.job_id === id);
	const project = (id: string) => projects.get(id) ?? recordOf(id)?.project;
	const torn = new Set(jobs.filter((job) => job.labels.some((label) => (TORN_DOWN_LABELS as readonly string[]).includes(label))).map((job) => job.id));
	const live = (record: FleetRecord) => !!record.worker && !record.worker.exited_at && isPidAlive(record.worker.pid);
	/** The run status of the record's current worker; another pid's status says nothing about this one. */
	const statusOf = (record: FleetRecord): RunStatus | undefined => {
		const status = readStatusFile(home, record.job_id);
		return status && record.worker && status.pid !== undefined && status.pid !== record.worker.pid ? undefined : status;
	};

	// Actions, each source behind its own cursor; merges are read from run dirs, which outlive teardown.
	const actions: Array<[string, Action[]]> = [];
	const runEnds = new Map<string, number>();
	const sources: Record<string, () => Action[]> = {
		merges: () => {
			const dir = join(home, LAYOUT.runs);
			if (!existsSync(dir)) return [];
			const floor = Date.parse((state.cursors.merges ?? { at: state.baseline_at }).at) - CURSOR_SKEW_MS;
			return readdirSync(dir).flatMap((id) => {
				const file = join(dir, id, "merge.json");
				if (!existsSync(file) || statSync(file).mtimeMs < floor) return [];
				const receipt = readMergeReceipt(home, id);
				if (!receipt) return [];
				return [{ id: `merge:${id}:${receipt.merge_commit_sha}`, at: receipt.recorded_at, cause: "merge", subjects: [id],
					text: `${header([project(id)])}PR merged: ${receipt.pr_url} — merge ${receipt.merge_commit_sha.slice(0, 7)}, recorded ${receipt.recorded_at} via ${bounded(receipt.recorded_by)} (${id}).` }];
			});
		},
		decisions: () => new EscalationStore({ home }).read().items.flatMap((item) => {
			if (item.status !== "answered" || !item.answered_at) return [];
			const option = item.options.find((each) => each.id === item.answer);
			const choice = option ? bounded(option.label) : "an answer outside the listed options";
			return [{ id: `decision:${item.id}`, at: item.answered_at, cause: "decision", subjects: [item.id, ...item.job_ids],
				text: `${header(item.job_ids.map(project))}Decision ${item.id} (${item.kind}) recorded: ${choice} — by ${bounded(item.answered_by ?? "unknown")} at ${item.answered_at}.` }];
		}),
		dispatches: () => records.map((record) => ({ id: `dispatch:${record.job_id}:${record.dispatched_at}`, at: record.dispatched_at, cause: "dispatch", subjects: [record.job_id],
			text: `${header([record.project])}Worker started for ${record.job_id} (${record.kind}, ${record.delivery}) at ${record.dispatched_at}.` })),
		runs: () => records.flatMap((record) => {
			const id = record.job_id, file = join(home, paths.eventsFile(id));
			if (!existsSync(file)) return [];
			const { lines, end } = runLines(file, runs[id] ?? 0);
			runEnds.set(id, end);
			return lines.flatMap(({ start, text: line }) => {
				let event: RunEvent;
				try { event = JSON.parse(line) as RunEvent; } catch { return []; }
				const text = event.source === "cp" && typeof event.ts === "string" ? runNotice(event) : undefined;
				return text ? [{ id: `run:${id}:${event.seq}:${event.ts}`, at: event.ts, cause: event.type, subjects: [id], text: `${header([record.project])}${text}`, run: { job: id, start } }] : [];
			});
		}),
		closures: () => jobs.flatMap((job) => job.status === "closed" && job.closed_at ? [{ id: `close:${job.id}:${job.closed_at}`, at: job.closed_at, cause: "closure", subjects: [job.id],
			text: `${header([projectOf(job.labels)])}Job ${job.id} ${(job.close_reason ?? "").startsWith("dropped:") ? "dropped" : "closed"} at ${job.closed_at}.` }] : []),
	};
	for (const [name, list] of Object.entries(sources)) {
		const cursor = state.cursors[name] ?? { at: state.baseline_at, seen: [] };
		state.cursors[name] = cursor;
		const found = read(name, [], undefined as Action[] | undefined, list);
		if (found) actions.push([name, fresh(cursor, state.baseline_at, found)]);
	}
	if (!failing.has("fleet")) for (const id of Object.keys(runs)) if (!recordOf(id)) delete runs[id];

	const conditions: Condition[] = [];
	const waits = read("queue", ["fleet:", "job:"], new Map() as ReturnType<typeof homeQueueWaits>, () => homeQueueWaits(home, nowMs));
	// An unreadable drain is unknown, never a pause: a pause would clear every clock and episode.
	const paused = read("drain", ["fleet:", "job:"], undefined as string | undefined, () => {
		const drain = readDrain(home);
		return drain ? `draining since ${drain.started_at}` : updatePending(home, nowMs) ? "an auto-update holds new dispatch" : undefined;
	});
	const openEscalated = read("escalations", ["fleet:", "job:"], new Set<string>(), () => new Set(new EscalationStore({ home }).open().flatMap((item) => item.job_ids)));
	const eligible = [...waits].filter(([id]) => !torn.has(id) && !openEscalated.has(id));

	// A live worker whose status is missing counts as working (fails closed), and is reported on its own after a grace.
	if (!unknown.has("status:")) {
		for (const record of records) {
			const missing = IN_FLIGHT.includes(record.phase) && live(record) && !statusOf(record);
			if (!missing) { delete unknownStatus[record.job_id]; continue; }
			const since = (unknownStatus[record.job_id] ??= now);
			if (nowMs - Date.parse(since) < FLEET_IDLE_MS) continue;
			const head = header([project(record.job_id)]);
			conditions.push({ key: `status:${record.job_id}:${since}`, cause: "status_unknown", subjects: [record.job_id], title: `${head}${record.job_id} run status unknown`,
				text: `${head}${record.job_id}: worker pid ${record.worker!.pid} is alive but its run status has been missing for ${waitDuration((nowMs - Date.parse(since)) / 1_000)} (since ${since}), so whether it is working is unconfirmed; fleet idle timing treats it as working. Inspect /watch ${record.job_id}.` });
		}
		for (const id of Object.keys(unknownStatus)) if (!recordOf(id)) delete unknownStatus[id];
	}

	// B: ready work and nothing working, timed from the first qualifying sample whatever the ready list does meanwhile.
	if (!unknown.has("fleet:")) {
		const phase = (id: string): RunPhase | undefined => {
			const record = recordOf(id);
			return record ? statusOf(record)?.phase : undefined;
		};
		const activity = restartActivity(records, phase);
		const ready = eligible.filter(([, wait]) => wait.kind === "ready" || wait.kind === "worker_slot" || (wait.kind === "cli_slot" && slotCleared(wait.reason)))
			.sort(([, a], [, b]) => a.queued_at.localeCompare(b.queued_at));
		if (paused || activity.scripts.length > 0 || activity.working.length > 0 || ready.length === 0) delete state.fleet;
		else {
			state.fleet ??= { since: now };
			const idle = nowMs - Date.parse(state.fleet.since);
			if (idle >= FLEET_IDLE_MS) {
				const [oldestId, oldest] = ready[0]!;
				const head = header(ready.map(([id]) => project(id)));
				conditions.push({ key: `fleet:${state.fleet.since}`, cause: "fleet_idle", subjects: ready.map(([id]) => id), title: `${head}ready work with no worker running`,
					text: `${head}${ready.length} ready job${ready.length === 1 ? "" : "s"} and no worker running for ${waitDuration(idle / 1_000)} (since ${state.fleet.since}). Oldest: ${oldestId}, waiting since ${oldest.queued_at}: ${bounded(oldest.reason)}. Next check within a minute. Check cp_next and dispatch eligibility; this notice dispatches nothing.` });
			}
		}
	}

	// C: an owed job's clock runs from its oldest owed item or last real progress, independent of other work.
	if (!unknown.has("job:")) {
		const ci = read("ci", ["job:"], undefined as Map<string, string | undefined> | undefined, () => new Map(new CiWatchStore({ home }).read().jobs.map((job) => [job.job_id, job.head_sha])));
		if (ci) {
			/** The job's cached head on its own branch: a branch change is a new tip, the observation stamp never is. */
			const headOf = (id: string) => {
				const sha = ci.get(id);
				return sha ? `${recordOf(id)?.branch ?? id}@${sha}` : undefined;
			};
			interface Owed { since: string; tools: string; head?: string; what: string; queue?: string }
			const owed = new Map<string, Owed>();
			/** Queue and worker evidence for one job join: the oldest owed stamp and the queue reason survive. */
			const add = (id: string, item: Owed) => {
				const prior = owed.get(id);
				owed.set(id, prior ? { ...item, since: prior.since < item.since ? prior.since : item.since, queue: item.queue ?? prior.queue } : item);
			};
			if (!paused) {
				for (const [id, wait] of eligible) {
					if (!["ready", "worker_slot", "cli_slot", "unknown"].includes(wait.kind)) continue;
					add(id, { since: wait.queued_at, tools: `queue|${wait.queued_at_source}`, head: headOf(id), what: `queued (${wait.queued_at_source.replace(/_/g, " ")})`, queue: wait.reason });
				}
			}
			for (const record of records) {
				const job = byId.get(record.job_id);
				if (!["launching", "waiting"].includes(record.phase) || !live(record) || torn.has(record.job_id) || job?.status === "closed") continue;
				const status = statusOf(record);
				if (!status || status.reported || (status.phase !== "working" && status.phase !== "starting")) continue;
				add(record.job_id, { since: now, tools: `${status.started_at}|${status.tool_calls}|${status.current_tool?.tool_call_id ?? "-"}`, head: headOf(record.job_id), what: "worker observed running" });
			}
			for (const id of Object.keys(state.jobs)) if (!owed.has(id)) delete state.jobs[id];
			for (const [id, item] of owed) {
				const prior = state.jobs[id];
				let clock: JobClock;
				if (!prior) clock = { since: item.since < now ? item.since : now, tools: item.tools, ...(item.head ? { head: item.head } : {}), progress_at: now, progress: item.what };
				else {
					// A first head only starts observation; a moved one is progress.
					const moved = prior.head !== undefined && item.head !== undefined && prior.head !== item.head;
					const tooled = prior.tools !== item.tools && !item.tools.startsWith("queue|");
					const what = moved ? `branch head moved to ${shaOf(item.head!)}` : !tooled ? undefined
						: prior.tools.startsWith("queue|") ? "worker started" : "a tool call started or finished";
					const head = item.head ?? prior.head;
					clock = what ? { since: now, tools: item.tools, ...(head ? { head } : {}), progress_at: now, progress: what }
						: { ...prior, tools: item.tools, ...(head ? { head } : {}) };
				}
				state.jobs[id] = clock;
				const idle = nowMs - Date.parse(clock.since);
				if (idle < JOB_IDLE_MS) continue;
				const queue = item.queue ? ` Queue: ${bounded(item.queue)}.` : " Worker running; rising token counts alone are not progress.";
				const head = header([project(id)]);
				conditions.push({ key: `job:${id}:${clock.since}`, cause: "job_idle", subjects: [id], title: `${head}${id} without progress`,
					text: `${head}${id} made no progress for ${waitDuration(idle / 1_000)} (since ${clock.since}).${queue} Last progress: ${clock.progress} at ${clock.progress_at}; branch head ${clock.head ? shaOf(clock.head) : "unknown"}. Next check within a minute. Inspect /watch ${id} before any retry or resend.` });
			}
		}
	}

	// Source faults are their own episodes, immediate, and outlast the conditions they hold.
	for (const source of Object.keys(faults)) if (!failing.has(source)) delete faults[source];
	for (const [source, message] of failing) {
		const since = (faults[source] ??= now);
		conditions.push({ key: `diag:${source}:${since}`, cause: "source_unreadable", subjects: [], title: `idle watch cannot read ${source}`,
			text: `The idle watch cannot read ${source} since ${since} (${message}). Stall warnings that depend on it are held, not cleared; see state/parent-host.log.` });
	}

	// Episodes are written before their relays, so a consumer rechecking a fresh warning always finds it open.
	const fold = ports.fold();
	const seen = (id: string | undefined) => id !== undefined && (fold.acked.has(id) || fold.emits.has(id));
	const current = new Map(conditions.map((condition) => [condition.key, condition]));
	for (const [key, episode] of Object.entries(state.episodes)) {
		if (seen(episode.relay_id)) episode.seen = true;
		const condition = current.get(key);
		if (condition) Object.assign(episode, { title: condition.title, text: condition.text, subjects: condition.subjects });
		if (condition || (episode.sticky && !episode.seen) || [...unknown].some((prefix) => key.startsWith(prefix))) continue;
		delete state.episodes[key];
		if (episode.seen && !episode.sticky) resolutions[`${key}:resolved`] = { title: episode.title, opened_at: episode.opened_at, cleared_at: now, cause: episode.cause, subjects: episode.subjects };
	}
	for (const { key, title, text, subjects, cause } of conditions) state.episodes[key] ??= { opened_at: now, title, text, subjects, cause, reminders: 0 };
	atomicWriteJson(idleWatchFile(home), state);

	for (const [name, list] of actions) {
		const published: Action[] = [];
		const held = new Map<string, number>();
		for (const action of list) {
			if (ports.publish(notice("action", action.id, action.cause, action.subjects, action.text)) === undefined) {
				for (const rest of list.slice(published.length)) if (rest.run && !held.has(rest.run.job)) held.set(rest.run.job, rest.run.start);
				break;
			}
			published.push(action);
		}
		state.cursors[name] = advance(state.cursors[name]!, published);
		if (name === "runs") for (const [id, end] of runEnds) runs[id] = held.get(id) ?? end;
	}
	for (const [key, episode] of Object.entries(state.episodes)) {
		const acked = episode.relay_id ? fold.acked.get(episode.relay_id) : undefined;
		if (episode.relay_id && !(acked && nowMs - Date.parse(acked) >= REMIND_MS)) continue;
		const reminder = episode.relay_id ? episode.reminders + 1 : 0;
		const text = reminder ? `${episode.text}\nReminder ${reminder}: still unresolved at ${now}.` : episode.text;
		const id = ports.publish(notice("warning", key, episode.cause, episode.subjects, text));
		if (id !== undefined) state.episodes[key] = { ...episode, relay_id: id, reminders: reminder };
	}
	for (const [key, resolution] of Object.entries(resolutions)) {
		const text = `Resolved: ${resolution.title} (open since ${resolution.opened_at}, cleared ${resolution.cleared_at}).`;
		if (ports.publish(notice("resolution", key, resolution.cause, resolution.subjects, text)) !== undefined) delete resolutions[key];
	}
	atomicWriteJson(idleWatchFile(home), state);
}
