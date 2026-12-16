/**
 * Idle watch (plan cp-idle-stall-watchdog slices A–C), one bounded pass in the parent host at startup and on each relay
 * tick: recorded actions (merges, decisions, dispatches, closures) become quiet notices; ready work with no running
 * worker (B) and an owed job with no progress (C) become actionable warnings. Read-only over every store it watches;
 * `state/idle-watch.json` is a rebuildable projection of cursors, clocks and open episodes. It never dispatches.
 */
import { existsSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { CiWatchStore } from "./ci-watch.ts";
import { type FleetRecord, type Job, LAYOUT, type RunPhase } from "./contracts.ts";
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
import { restartActivity } from "./restart-activity.ts";
import { readStatusFile } from "./run-artifacts.ts";
import { updatePending } from "./update-hold.ts";
import { waitDuration } from "./viewer/queue-wait.ts";

/** Ready work with no running worker for this long wakes the operator (H6). */
export const FLEET_IDLE_MS = 300_000;
/** An owed job with no substantive progress for this long wakes the operator (H1). */
export const JOB_IDLE_MS = 600_000;
/** After an ack, a still-open episode reminds at most this often. */
export const REMIND_MS = 1_800_000;
/** A record stamped this far behind the cursor is still read once: writers stamp before their file lands. */
const CURSOR_SKEW_MS = 300_000;
const LABEL_MAX = 80;

interface Cursor { at: string; seen: string[] }
interface JobClock { since: string; tools: string; head?: string; progress_at: string; progress: string }
interface Episode { opened_at: string; title: string; text: string; subjects: string[]; cause: string; relay_id?: string; reminders: number }
export interface IdleWatchState {
	v: 1;
	baseline_at: string;
	cursors: Record<string, Cursor>;
	fleet?: { since: string };
	jobs: Record<string, JobClock>;
	episodes: Record<string, Episode>;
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

interface Action { id: string; at: string; text: string; cause: string; subjects: string[] }
/** `title` is the project-first headline its quiet resolution repeats. */
interface Condition { key: string; title: string; text: string; cause: string; subjects: string[] }

const iso = (ms: number): string => new Date(ms).toISOString();
const projectOf = (labels: readonly string[]): string | undefined => labels.find((label) => label.startsWith("project:"))?.slice(8);
const bounded = (text: string): string => (text.length > LABEL_MAX ? `${text.slice(0, LABEL_MAX - 1)}…` : text);
const header = (projects: Iterable<string | undefined>): string => {
	const names = [...new Set([...projects].filter((name): name is string => !!name))].sort();
	return names.length ? `[${names.join(", ")}] ` : "";
};

function notice(type: RelayNotice["type"], key: string, cause: string, subjects: string[], text: string): BridgeRelay {
	return { kind: "wake", ...(type === "warning" ? {} : { informational: true }), stale: false, text, receipt: { level: null, reached: [] }, paths: [], notice: { key, type, cause, subjects } };
}

/** Each source's confirmed actions; a throwing source is logged and keeps its cursor. */
function actionSources(home: string, records: readonly FleetRecord[], projects: Map<string, string | undefined>, jobs: readonly Job[]): Record<string, () => Action[]> {
	const project = (job: string) => projects.get(job) ?? records.find((record) => record.job_id === job)?.project;
	return {
		merges: () => records.flatMap((record) => {
			const receipt = readMergeReceipt(home, record.job_id);
			if (!receipt) return [];
			return [{ id: `merge:${record.job_id}:${receipt.merge_commit_sha}`, at: receipt.recorded_at, cause: "merge", subjects: [record.job_id],
				text: `${header([record.project])}PR merged: ${receipt.pr_url} — merge ${receipt.merge_commit_sha.slice(0, 7)}, recorded ${receipt.recorded_at} via ${bounded(receipt.recorded_by)} (${record.job_id}).` }];
		}),
		decisions: () => new EscalationStore({ home }).read().items.flatMap((item) => {
			if (item.status !== "answered" || !item.answered_at) return [];
			const option = item.options.find((each) => each.id === item.answer);
			const choice = option ? bounded(option.label) : "an answer outside the listed options";
			return [{ id: `decision:${item.id}`, at: item.answered_at, cause: "decision", subjects: [item.id, ...item.job_ids],
				text: `${header(item.job_ids.map(project))}Decision ${item.id} (${item.kind}) recorded: ${choice} — by ${bounded(item.answered_by ?? "unknown")} at ${item.answered_at}.` }];
		}),
		dispatches: () => records.map((record) => ({ id: `dispatch:${record.job_id}:${record.dispatched_at}`, at: record.dispatched_at, cause: "dispatch", subjects: [record.job_id],
			text: `${header([record.project])}Worker started for ${record.job_id} (${record.kind}, ${record.delivery}) at ${record.dispatched_at}.` })),
		closures: () => jobs.flatMap((job) => job.status === "closed" && job.closed_at ? [{ id: `close:${job.id}:${job.closed_at}`, at: job.closed_at, cause: "closure", subjects: [job.id],
			text: `${header([projectOf(job.labels)])}Job ${job.id} ${(job.close_reason ?? "").startsWith("dropped:") ? "dropped" : "closed"} at ${job.closed_at}.` }] : []),
	};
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

/** A CLI slot wait whose recorded count (`(1/2)`) is already below its limit: the capacity it waited for has cleared. */
const slotCleared = (reason: string): boolean => {
	const [, used, max] = /\((\d+)\/(\d+)\)/.exec(reason) ?? [];
	return used !== undefined && Number(used) < Number(max);
};

/** One pass. Store read faults are logged per source; an unreadable source never reads as all clear. */
export function runIdleWatch(ports: IdleWatchPorts): void {
	const { home } = ports;
	const log = ports.log ?? ((line: string) => console.error(`idle watch: ${line}`));
	const nowMs = (ports.now?.() ?? new Date()).getTime(), now = iso(nowMs);
	let state: IdleWatchState;
	try {
		state = readState(home) ?? { v: 1, baseline_at: now, cursors: {}, jobs: {}, episodes: {} };
	} catch (error) {
		const aside = `${idleWatchFile(home)}.unreadable-${nowMs}`;
		renameSync(idleWatchFile(home), aside);
		log(`${(error as Error).message}; kept as ${aside}, observation restarts from now`);
		ports.publish(notice("warning", `idle-watch-unreadable:${nowMs}`, "watch_unreadable", [], `The idle watch could not read its projection (kept as ${aside}); it restarts observation from now, so a stall already under way is timed from this moment.`));
		state = { v: 1, baseline_at: now, cursors: {}, jobs: {}, episodes: {} };
	}
	const fleet = new FleetStore({ home });
	const ledger = new Ledger({ home });
	let records: FleetRecord[] = [];
	const unknown = new Set<string>();
	try { records = fleet.list(); } catch (error) { log(`fleet unreadable: ${(error as Error).message}`); unknown.add("fleet:").add("job:"); }
	const jobs = ((): Job[] => {
		try { return existsSync(ledger.file) ? ledger.read().jobs : []; } catch (error) { log(`ledger unreadable: ${(error as Error).message}`); unknown.add("fleet:").add("job:"); return []; }
	})();
	const projects = new Map(jobs.map((job) => [job.id, projectOf(job.labels)]));

	const actions: Array<[string, Action[]]> = [];
	for (const [name, read] of Object.entries(actionSources(home, records, projects, jobs))) {
		const cursor = state.cursors[name] ?? { at: state.baseline_at, seen: [] };
		state.cursors[name] = cursor;
		try { actions.push([name, fresh(cursor, state.baseline_at, read())]); } catch (error) { log(`${name} unreadable: ${(error as Error).message}`); }
	}

	const conditions: Condition[] = [];
	const waitsOrUnknown = (() => {
		try { return homeQueueWaits(home, nowMs); } catch (error) { log(`queue waits unreadable: ${(error as Error).message}`); return undefined; }
	})();
	let paused: string | undefined;
	try {
		const drain = readDrain(home);
		paused = drain ? `draining since ${drain.started_at}` : updatePending(home, nowMs) ? "an auto-update holds new dispatch" : undefined;
	} catch (error) {
		paused = `drain state unreadable (${(error as Error).message})`;
	}
	let openEscalated = new Set<string>();
	try { openEscalated = new Set(new EscalationStore({ home }).open().flatMap((item) => item.job_ids)); } catch (error) { log(`escalations unreadable: ${(error as Error).message}`); unknown.add("fleet:").add("job:"); }
	const torn = new Set(jobs.filter((job) => job.labels.some((label) => (TORN_DOWN_LABELS as readonly string[]).includes(label))).map((job) => job.id));
	if (!waitsOrUnknown) unknown.add("fleet:").add("job:");
	const waits = waitsOrUnknown ?? new Map();
	const eligible = [...waits].filter(([id]) => !torn.has(id) && !openEscalated.has(id));

	// B: ready work and nothing working, timed from the first qualifying sample whatever the ready list does meanwhile.
	if (!unknown.has("fleet:")) {
		const phases = new Map<string, RunPhase | undefined>();
		const phase = (id: string): RunPhase | undefined => (phases.has(id) ? phases.get(id) : (phases.set(id, readStatusFile(home, id)?.phase), phases.get(id)));
		const activity = restartActivity(records, phase);
		const statusless = activity.working.filter((id) => phase(id) === undefined);
		const ready = eligible.filter(([, wait]) => wait.kind === "ready" || wait.kind === "worker_slot" || (wait.kind === "cli_slot" && slotCleared(wait.reason)));
		if (paused || activity.scripts.length > 0 || activity.working.length > statusless.length || ready.length === 0) delete state.fleet;
		else {
			state.fleet ??= { since: now };
			const idle = nowMs - Date.parse(state.fleet.since);
			if (idle >= FLEET_IDLE_MS) {
				const [oldestId, oldest] = ready.sort(([, a], [, b]) => a.queued_at.localeCompare(b.queued_at))[0]!;
				const unknownNote = statusless.length ? ` Run status is missing for ${statusless.join(", ")}, so it may be working; that is unconfirmed.` : "";
				const title = `${header(ready.map(([id]) => projects.get(id)))}ready work with no worker running`;
				conditions.push({ key: `fleet:${state.fleet.since}`, cause: "fleet_idle", subjects: ready.map(([id]) => id), title,
					text: `${header(ready.map(([id]) => projects.get(id)))}${ready.length} ready job${ready.length === 1 ? "" : "s"} and no worker running for ${waitDuration(idle / 1_000)} (since ${state.fleet.since}). Oldest: ${oldestId}, waiting since ${oldest.queued_at}: ${bounded(oldest.reason)}.${unknownNote} Next check within a minute. Check cp_next and dispatch eligibility; this notice dispatches nothing.` });
			}
		}
	}

	// C: an owed job's clock runs from its oldest owed item or last real progress, independent of other work.
	if (!unknown.has("job:")) {
		const heads = new Map(new CiWatchStore({ home }).read().jobs.map((job) => [job.job_id, job.head_sha]));
		const owed = new Map<string, { since: string; tools: string; head?: string; what: string; queue?: string }>();
		if (!paused) {
			for (const [id, wait] of eligible) {
				if (!["ready", "worker_slot", "cli_slot", "unknown"].includes(wait.kind)) continue;
				owed.set(id, { since: wait.queued_at, tools: `queue|${wait.queued_at_source}`, what: `queued (${wait.queued_at_source.replace(/_/g, " ")})`, queue: wait.reason });
			}
		}
		for (const record of records) {
			if (!["launching", "waiting"].includes(record.phase) || !record.worker || record.worker.exited_at || !isPidAlive(record.worker.pid)) continue;
			const status = readStatusFile(home, record.job_id);
			if (!status || status.reported || (status.phase !== "working" && status.phase !== "starting")) continue;
			owed.set(record.job_id, { since: now, tools: `${status.started_at}|${status.tool_calls}|${status.current_tool?.tool_call_id ?? "-"}`, head: heads.get(record.job_id), what: "worker observed running" });
		}
		for (const id of Object.keys(state.jobs)) if (!owed.has(id)) delete state.jobs[id];
		for (const [id, item] of owed) {
			const prior = state.jobs[id];
			let clock: JobClock;
			if (!prior) clock = { since: item.since < now ? item.since : now, tools: item.tools, ...(item.head ? { head: item.head } : {}), progress_at: now, progress: item.what };
			else {
				const moved = prior.head !== undefined && item.head !== undefined && prior.head !== item.head;
				const tooled = prior.tools !== item.tools && !item.tools.startsWith("queue|");
				const what = moved ? `branch head moved to ${item.head!.slice(0, 7)}` : !tooled ? undefined
					: prior.tools.startsWith("queue|") ? "worker started" : "a tool call started or finished";
				clock = what ? { since: now, tools: item.tools, ...(item.head ? { head: item.head } : {}), progress_at: now, progress: what }
					: { ...prior, tools: item.tools, ...(item.head ? { head: item.head } : {}) };
			}
			state.jobs[id] = clock;
			const idle = nowMs - Date.parse(clock.since);
			if (idle < JOB_IDLE_MS) continue;
			const queue = item.queue ? ` Queue: ${bounded(item.queue)}.` : " Worker running; rising token counts alone are not progress.";
			const head = header([projects.get(id) ?? records.find((record) => record.job_id === id)?.project]);
			conditions.push({ key: `job:${id}:${clock.since}`, cause: "job_idle", subjects: [id], title: `${head}${id} without progress`,
				text: `${head}${id} made no progress for ${waitDuration(idle / 1_000)} (since ${clock.since}).${queue} Last progress: ${clock.progress} at ${clock.progress_at}; branch head ${clock.head?.slice(0, 7) ?? "unknown"}. Next check within a minute. Inspect /watch ${id} before any retry or resend.` });
		}
	}

	// Episodes are written before their relays, so a consumer rechecking a fresh warning always finds it open.
	const fold = ports.fold();
	const live = new Set(conditions.map((condition) => condition.key));
	const resolved: Array<[string, Episode]> = [];
	for (const [key, episode] of Object.entries(state.episodes)) {
		if (live.has(key) || [...unknown].some((prefix) => key.startsWith(prefix))) continue;
		delete state.episodes[key];
		resolved.push([key, episode]);
	}
	for (const { key, title, text, subjects, cause } of conditions) state.episodes[key] ??= { opened_at: now, title, text, subjects, cause, reminders: 0 };
	atomicWriteJson(idleWatchFile(home), state);

	for (const [name, list] of actions) {
		const published: Action[] = [];
		for (const action of list) {
			if (ports.publish(notice("action", action.id, action.cause, action.subjects, action.text)) === undefined) break;
			published.push(action);
		}
		state.cursors[name] = advance(state.cursors[name]!, published);
	}
	for (const [key, episode] of Object.entries(state.episodes)) {
		const acked = episode.relay_id ? fold.acked.get(episode.relay_id) : undefined;
		if (episode.relay_id && !(acked && nowMs - Date.parse(acked) >= REMIND_MS)) continue;
		const reminder = episode.relay_id ? episode.reminders + 1 : 0;
		const text = reminder ? `${episode.text}\nReminder ${reminder}: still unresolved at ${now}.` : episode.text;
		const id = ports.publish(notice("warning", key, episode.cause, episode.subjects, text));
		if (id !== undefined) state.episodes[key] = { ...episode, relay_id: id, reminders: reminder };
	}
	for (const [key, episode] of resolved) {
		const seen = episode.relay_id !== undefined && (fold.acked.has(episode.relay_id) || fold.emits.has(episode.relay_id));
		if (seen) ports.publish(notice("resolution", `${key}:resolved`, episode.cause, episode.subjects, `Resolved: ${episode.title} (open since ${episode.opened_at}, cleared ${now}).`));
	}
	atomicWriteJson(idleWatchFile(home), state);
}
