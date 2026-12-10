/**
 * Operator-relay noise gates (cp-b60y B/C): a durable per-job repeat gate for the parent's wake text, and the
 * housekeeping digest that takes unreported/restart-recovery turns off the relay. Both fail open; docs/contracts.md.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CiWatchStore } from "./ci-watch.ts";
import { isScriptFleetRecord, LAYOUT, paths } from "./contracts.ts";
import { EscalationStore } from "./escalation.ts";
import { FleetStore, isPidAlive } from "./fleet.ts";
import { IntegrationHolds } from "./integration-hold.ts";
import { atomicWriteJson } from "./json-store.ts";
import { isResolveStop, wakeRulesEnabled } from "./wake-rules.ts";
import { type WakeupCarrier, wakeupStampOf } from "./wakeups.ts";

const MAX_AGE_MS = 24 * 3_600_000;
type Journal = (event: string, payload: Record<string, unknown>) => void;

/** A trigger's inputs to `routineClass`: `verdict` is a gate's `next` or an accepted envelope's status. */
export interface RoutineInput { trigger: string; verdict?: string; ci?: string[]; durable?: string[]; jobId?: string; job?: { kind: string; delivery: string } }

export interface WakeTrigger { kind: string; durable?: string; keys?: string[]; repeatable: boolean; facts: RoutineInput }

/**
 * Routine (quiet relay): green CI, a `proceed`/`revise` gate, an answer, HELD PR WAITING or a resolve stop, and a done
 * ship+pr or research+pipeline envelope. Pure; any other or unstamped trigger is actionable.
 */
export function routineClass({ trigger, verdict, ci = [], durable = [], job }: RoutineInput): boolean {
	if (trigger === "answered") return true;
	if (trigger === "ci") return ci.length > 0 && ci.every((event) => event === "ci_green");
	if (trigger === "verdict") return verdict === "proceed" || verdict === "revise";
	if (trigger === "recovery") return durable.length > 0 && durable.every((id) => id.startsWith("continuation:window:") || isResolveStop(id));
	if (trigger === "envelope") return verdict === "done" && ((job?.kind === "ship" && job.delivery === "pr") || (job?.kind === "research" && job.delivery === "pipeline"));
	return false;
}

/**
 * Every trigger is `routineClass` with its envelope's fleet job; false with the kill switch off, none, or any error.
 * A ci or `proceed` trigger is actionable if any segment job (not per job) has a hold file: fails toward waking.
 */
export function routineWake(home: string, triggers: readonly WakeTrigger[], jobIds: readonly string[] = []): boolean {
	if (triggers.length === 0 || !wakeRulesEnabled(home)) return false;
	try {
		const ready = triggers.some(({ facts }) => facts.trigger === "ci" || (facts.trigger === "verdict" && facts.verdict === "proceed"));
		// A held PR's green CI or pass is merge-ready for a human. The file, not get(): a drain holds every job.
		if (ready && jobIds.some((id) => existsSync(new IntegrationHolds(home).file(id)))) return false;
		const fleet = new FleetStore({ home });
		return triggers.every(({ facts }) => {
			const record = facts.trigger === "envelope" && facts.jobId ? fleet.get(facts.jobId) : undefined;
			return routineClass({ ...facts, ...(record ? { job: { kind: record.kind, delivery: record.delivery } } : {}) });
		});
	} catch {
		return false;
	}
}

/**
 * One `cp-*` message of a parent turn. Only a green CI fact, a `proceed` verdict, an unkeyed unreported notice and a
 * HELD PR WAITING recovery are repeatable; failure-class and unclassified (unstamped) triggers never are (B1).
 */
export function wakeTrigger(message: WakeupCarrier, durableIds: string[]): WakeTrigger {
	const stamp = wakeupStampOf(message);
	const d = (message.details ?? {}) as Record<string, unknown>;
	const base = { kind: stamp?.kind ?? String(message.customType), ...(durableIds[0] ? { durable: durableIds[0] } : {}), ...(stamp?.keys ? { keys: [...stamp.keys] } : {}) };
	const ci = Array.isArray(d.ci) ? d.ci.map((o) => String((o as { event?: unknown } | null)?.event)) : [];
	const envelope = stamp?.kind === "envelope";
	const verdict = envelope ? (d.accepted === true ? d.status : undefined) : d.next;
	const jobId = typeof d.job_id === "string" ? d.job_id : stamp?.job_id;
	const facts: RoutineInput = { trigger: stamp?.kind ?? "unstamped", ci, durable: [...durableIds],
		...(typeof verdict === "string" ? { verdict } : {}), ...(envelope && jobId ? { jobId } : {}) };
	const repeatable = !stamp ? false
		: stamp.kind === "ci" ? ci.length > 0 && ci.every((event) => event === "ci_green")
		: stamp.kind === "verdict" ? d.next === "proceed"
		: stamp.kind === "unreported" ? !(stamp.keys?.length)
		: stamp.kind === "recovery" ? durableIds.length > 0 && durableIds.every((id) => id.startsWith("continuation:window:"))
		: false;
	return { ...base, repeatable, facts };
}

/** The job's relay-relevant state; undefined with no fleet record. Throws on an unreadable store. */
function jobWakeKey(home: string, jobId: string, kind: string): string | undefined {
	const r = new FleetStore({ home }).get(jobId);
	if (!r) return undefined;
	let integration: { step?: unknown; next?: unknown; head_sha?: unknown } = {};
	try {
		integration = JSON.parse(readFileSync(join(home, paths.integrationFile(jobId)), "utf8")) as typeof integration;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	// shortcut: corrupt ci-watch.json reads as no CI state; read the file strictly if a corrupt watch ever hides a change
	const ci = new CiWatchStore({ home }).job(jobId);
	const h = isScriptFleetRecord(r) ? r.script_process : r.worker;
	const live = !h ? "none" : h.exited_at ? "exited" : isPidAlive(h.pid) ? "alive" : "dead";
	const open = new EscalationStore({ home }).open().filter((e) => e.job_ids.includes(jobId)).map((e) => e.id).sort();
	return JSON.stringify([kind, r.phase, r.dispatched_at, r.reported_at ?? null, r.supersessions ?? 0, r.closed_at ?? null,
		integration.step ?? null, integration.next ?? null, integration.head_sha ?? null, ci?.head_sha ?? null, ci?.last_ci ?? null, live, open]);
}

/**
 * True (journaled `wake_repeat_deduped`) when every trigger is repeatable and every job's key equals the one stored
 * by its last relayed wake within 24 h. A non-repeatable wake is recorded as never-equal, so the next repeatable wake
 * on that job relays once. A job with no fleet record, any read error or the kill switch relays.
 */
export function jobWakeGate(home: string | undefined, jobIds: readonly string[], triggers: readonly WakeTrigger[], journal: Journal): boolean {
	if (!home || jobIds.length === 0 || !wakeRulesEnabled(home)) return false;
	const kind = [...new Set(triggers.map((t) => t.kind))].sort().join("+") || "none";
	const keys: Record<string, string> = {};
	try {
		for (const jobId of jobIds) {
			const key = jobWakeKey(home, jobId, kind);
			if (key === undefined) return false;
			keys[jobId] = key;
		}
	} catch (error) {
		journal("wake_state_unreadable", { job_ids: jobIds, error: (error as Error).message });
		return false;
	}
	const file = join(home, LAYOUT.state, "parent-wake-state.json");
	let saved: Record<string, { key?: unknown; at?: unknown }> = {};
	try {
		const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) saved = parsed as typeof saved;
		else throw new Error("not an object");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") journal("wake_state_unreadable", { file, error: (error as Error).message });
	}
	const now = Date.now();
	const fresh = (at: unknown) => typeof at === "string" && now - Date.parse(at) < MAX_AGE_MS;
	const repeatable = triggers.length > 0 && triggers.every((t) => t.repeatable);
	if (repeatable && jobIds.every((id) => saved[id]?.key === keys[id] && fresh(saved[id]?.at))) {
		journal("wake_repeat_deduped", { job_ids: jobIds, kind, since: saved[jobIds[0]!]?.at });
		return true;
	}
	const at = new Date(now).toISOString();
	const next = Object.fromEntries(Object.entries(saved).filter(([, entry]) => fresh(entry?.at)));
	for (const jobId of jobIds) next[jobId] = { key: repeatable ? keys[jobId] : `unrepeatable:${keys[jobId]}`, at };
	try {
		atomicWriteJson(file, next);
	} catch (error) {
		journal("wake_state_unwritable", { file, error: (error as Error).message });
	}
	return false;
}

/** A housekeeping-only turn: `unreported` and/or `restart_recovery`; undefined (relay) otherwise or on any error. */
export function housekeepingKind(home: string, triggers: readonly WakeTrigger[], envelopes: readonly unknown[]): string | undefined {
	if (!wakeRulesEnabled(home) || triggers.length === 0 || envelopes.length > 0) return undefined;
	const kinds = new Set<string>();
	try {
		const fleet = new FleetStore({ home });
		for (const t of triggers) {
			if (t.kind === "unreported") { kinds.add("unreported"); continue; }
			if (t.kind !== "recovery" || !t.durable?.startsWith("recovery:")) return undefined;
			const jobs = t.keys ?? t.durable.slice("recovery:".length).split(",");
			if (jobs.some((id) => { const job = fleet.get(id); return !job || job.phase === "failed"; })) return undefined;
			kinds.add("restart_recovery");
		}
	} catch {
		return undefined;
	}
	return [...kinds].sort().join("+");
}

export const housekeepingDir = (home: string): string => join(home, LAYOUT.state, "operator", "housekeeping");

/** The local calendar day of `at`, `YYYY-MM-DD`: one digest file per day the operator lives in. */
export function localDay(at: Date): string {
	return `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`;
}

/** One digest line in today's file; never throws (a failure journals `housekeeping_unwritable`). */
export function appendHousekeeping(home: string, entry: { kind: string; job_ids: string[]; text: string }, journal: Journal): void {
	// shortcut: one file per local day, never pruned; prune when a home keeps years of days
	const now = new Date();
	const text = (entry.text.split("\n").find((line) => line.trim().length > 0) ?? "").slice(0, 400);
	try {
		const dir = housekeepingDir(home);
		mkdirSync(dir, { recursive: true });
		appendFileSync(join(dir, `${localDay(now)}.jsonl`), `${JSON.stringify({ at: now.toISOString(), ...entry, text })}\n`);
	} catch (error) {
		journal("housekeeping_unwritable", { kind: entry.kind, error: (error as Error).message });
	}
}
