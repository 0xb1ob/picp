/**
 * Claude CLI follow-ups (N3c): the durable session record that makes a native job resumable, the admission every
 * resume passes before a claude process starts, the busy-send queue, and teardown's scratch removal.
 */
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { isScriptFleetRecord, type JobKind, type Usage } from "../contracts.ts";
import { assertNotDraining } from "../drain.ts";
import { checkBudget } from "../failures.ts";
import { atomicWriteText } from "../json-store.ts";
import { FleetStore } from "../fleet.ts";
import { projectDenial } from "../mandate-defaults.ts";
import { rebuildStatus } from "../run-artifacts.ts";
import type { NativeDriver } from "../worker-driver.ts";
import { NativeDriverError } from "./claude.ts";
import { nativeDriverSpec } from "./registry.ts";

export const NATIVE_SESSION_FILE = "native-claude";
export const NATIVE_FOLLOWUPS_FILE = "native-followups.jsonl";
export const NATIVE_SCRATCH_PREFIX = "cp-claude-native-";
/** C1b: the Codex worker's record and scratch dir, in the same schema (teardown and the viewer read both). */
export const NATIVE_CODEX_SESSION_FILE = "native-codex";
export const NATIVE_CODEX_SCRATCH_PREFIX = "cp-codex-native-";
/** C7b (C1), C8 (c): the file of the revive's unreviewed paths; the revived worker's checkpoint never commits them. */
export const NATIVE_UNREVIEWED_FILE_ENV = "CP_NATIVE_UNREVIEWED_FILE";
export const NATIVE_UNREVIEWED_FILE = "native-unreviewed.json";
/** Both native workers' refusal of a steer after this busy period's report; cp_send queues an auto send on it. */
export const STEER_AFTER_REPORT = "the turn ended after its report; the steer was not delivered or queued";

/** Writes the whole list (0600, tmp + rename) and returns its path; with no list, a stale file is removed. */
export function writeNativeUnreviewed(runDir: string, list: readonly string[] | undefined): string | undefined {
	const file = join(runDir, NATIVE_UNREVIEWED_FILE);
	if (list === undefined || list.length === 0) {
		rmSync(file, { force: true });
		return undefined;
	}
	writeFileSync(`${file}.tmp`, `${JSON.stringify(list)}\n`, { mode: 0o600 });
	renameSync(`${file}.tmp`, file);
	return file;
}

/** The revive's list; a missing or malformed file is an error, never an empty list. */
export function readNativeUnreviewed(file: string): string[] | { error: string } {
	let list: unknown;
	try {
		list = JSON.parse(readFileSync(file, "utf8"));
	} catch (error) {
		return { error: `the unreviewed-path list ${file} is unreadable (${(error as Error).message}); nothing was checkpointed` };
	}
	if (Array.isArray(list) && list.every((path) => typeof path === "string")) return list as string[];
	return { error: `the unreviewed-path list ${file} is not a JSON array of paths; nothing was checkpointed` };
}

const REVIVED = "picp revived this job: your previous native run ended without an accepted report (a crash, a stop or a restart). ";

/** The revive prompt per kind: the resumed session is told why it was resumed and what still ends the job. */
export function nativeRevivePrompt(kind: JobKind): string {
	return REVIVED + (kind === "research"
		? "Continue the research from where the session stopped and call report_result once when you are done."
		: "Continue the implementation from where the session stopped: commit, git_push, open the draft PR with pr_create if it is not open, then call report_result once with head_sha.");
}

/** Why a recorded session must not resume in `worktree`: it started elsewhere (an awaiting_merge re-lease). */
export function nativeSessionMoved(session: NativeSession, worktree: string): string | undefined {
	if (session.cwd === undefined || resolve(session.cwd) === resolve(worktree)) return undefined;
	return `the native session started in ${session.cwd} and the worktree is now ${worktree}; the Claude CLI keys sessions by cwd, so its resume is refused and the job continues on a fresh session`;
}

export const NATIVE_ACK = {
	resumed:
		"resuming: one new Claude CLI process resumes this job's session with the message as its next prompt (run event " +
		"native_run, or the worker's named failure on its observed exit); nothing was steered",
	queued:
		"queued until the current turn ends: a resume after it delivers the message under the same admission and gates " +
		"(run event native_followup_delivered), or native_followup_refused names why not; nothing was steered",
	pending:
		"queued for the running Claude query; replay not yet confirmed: it joins after the next non-report tool batch " +
		"(run event native_steered on the CLI's echo), else waits for the turn end like a follow-up (native_steer_fallback); " +
		"the report slot was not reopened",
} as const;

// `input` includes cache read and write; the split is optional so a pre-N4a record still parses.
const LedgerSchema = Type.Record(Type.String(), Type.Object({
	input: Type.Integer({ minimum: 0 }), output: Type.Integer({ minimum: 0 }),
	cache_read: Type.Optional(Type.Integer({ minimum: 0 })), cache_write: Type.Optional(Type.Integer({ minimum: 0 })),
}, { additionalProperties: false }));

/** `<runDir>/native-claude`, one JSON line. The session id grants nothing: it is only a resume key. */
export const NativeSessionSchema = Type.Object(
	{
		driver: Type.Union([Type.Literal("claude"), Type.Literal("codex")]),
		scratch_dir: Type.String({ minLength: 1 }),
		/** Codex: the thread to delete at teardown (D5), recorded at the first `turn/started`. */
		thread_id: Type.Optional(Type.String({ minLength: 1 })),
		/** Codex: the `CODEX_HOME` path the run passed, for teardown's thread delete; picp never opens it. */
		codex_home: Type.Optional(Type.String({ minLength: 1 })),
		session_id: Type.Optional(Type.String({ minLength: 1 })),
		/** The worktree the session started in; the CLI keys sessions by cwd. Absent on a pre-N4f record. */
		cwd: Type.Optional(Type.String({ minLength: 1 })),
		/** The dispatch base (`CP_BASE_BRANCH`) at the session's first turn, so a revive keeps it (N4i). */
		base: Type.Optional(Type.String({ minLength: 1 })),
		/** The session's cumulative per-model tokens and cost at its last result; absent means a resume is unmeasured. */
		baseline: Type.Optional(Type.Object({ ledger: LedgerSchema, cost_usd: Type.Number({ minimum: 0 }) }, { additionalProperties: false })),
		/** Codex (C2): the thread's cumulative token totals at the last counted run, the next resume's usage baseline. */
		totals: Type.Optional(Type.Object({
			inputTokens: Type.Integer({ minimum: 0 }), cachedInputTokens: Type.Integer({ minimum: 0 }), cacheWriteInputTokens: Type.Integer({ minimum: 0 }),
			outputTokens: Type.Integer({ minimum: 0 }), reasoningOutputTokens: Type.Integer({ minimum: 0 }), totalTokens: Type.Integer({ minimum: 0 }),
		}, { additionalProperties: false })),
	},
	{ additionalProperties: false },
);
export type NativeSession = Static<typeof NativeSessionSchema>;

/** Reads and validates the record; the scratch dir must be a picp-made temp dir, never an arbitrary path. */
export function readNativeSession(file: string): NativeSession {
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(file, "utf8"));
	} catch (error) {
		throw new NativeDriverError(`the native session record ${file} is unreadable (${(error as Error).message})`);
	}
	if (!Value.Check(NativeSessionSchema, raw)) throw new NativeDriverError(`the native session record ${file} does not match its schema`);
	const dir = raw.scratch_dir;
	if (!isAbsolute(dir) || resolve(dir) !== dir || !/^cp-(claude|codex)-native-[A-Za-z0-9]{6}$/.test(basename(dir))) {
		throw new NativeDriverError(`the native session record ${file} names a scratch dir picp did not make`);
	}
	return raw;
}

export function writeNativeSession(file: string, session: NativeSession): void {
	writeFileSync(`${file}.tmp`, `${JSON.stringify(session)}\n`, { mode: 0o600 });
	renameSync(`${file}.tmp`, file);
}

/** A revived native job's base: its bound PR's base, then the recorded dispatch base, then the project base. */
export function nativeReviveBase(prBase: string | undefined, sessionFile: string | undefined, projectBase: () => string | undefined): string | undefined {
	let recorded: string | undefined;
	try {
		recorded = sessionFile ? readNativeSession(sessionFile).base : undefined;
	} catch {
		recorded = undefined; // nativeReviveRefusal already refuses an unreadable record by name.
	}
	return prBase ?? recorded ?? projectBase();
}

/** Teardown, after the worker's observed exit: removes the kept scratch dir; an invalid record keeps it. */
export function removeNativeScratch(sessionFile: string): { removed?: string; kept?: string } {
	if (!existsSync(sessionFile)) return {};
	try {
		const { scratch_dir } = readNativeSession(sessionFile);
		rmSync(scratch_dir, { recursive: true, force: true });
		return { removed: scratch_dir };
	} catch (error) {
		return { kept: (error as Error).message };
	}
}

export function enqueueFollowUp(runDir: string, message: string, messageId?: string): void {
	writeFileSync(join(runDir, NATIVE_FOLLOWUPS_FILE), `${JSON.stringify({ message, message_id: messageId })}\n`, { flag: "a", mode: 0o600 });
}

/** The durable busy-send queue, oldest first; an unreadable queue throws a named error, never an empty one. */
export function queuedFollowUps(runDir: string, file = join(runDir, NATIVE_FOLLOWUPS_FILE)): string[] {
	return queueRecords(file).map((entry) => entry.message);
}

function queueRecords(file: string): Array<{ message: string; message_id?: string }> {
	if (!existsSync(file)) return [];
	try {
		const seen = new Set<string>();
		return readFileSync(file, "utf8").split("\n").filter(Boolean).flatMap((line) => {
			const row = JSON.parse(line) as { message: string; message_id?: string };
			if (typeof row.message !== "string" || (row.message_id !== undefined && typeof row.message_id !== "string")) {
				throw new Error("invalid queued input");
			}
			if (row.message_id && seen.has(row.message_id)) return [];
			if (row.message_id) seen.add(row.message_id);
			return [row];
		});
	} catch (error) {
		throw new NativeDriverError(`the native follow-up queue ${file} is unreadable (${(error as Error).message})`);
	}
}

const claimedFile = (runDir: string): string => join(runDir, `${NATIVE_FOLLOWUPS_FILE}.claimed`);

/**
 * Atomically claims the queue for one delivery: renames it aside, so a send queued after this lands in a fresh queue
 * for the next turn end. A claim left by a crash is kept ahead of it. Then `settleClaim` or `returnClaim`.
 */
export function claimFollowUps(runDir: string): string[] {
	const file = join(runDir, NATIVE_FOLLOWUPS_FILE), claimed = claimedFile(runDir);
	if (existsSync(file) && existsSync(claimed)) {
		writeFileSync(claimed, readFileSync(file, "utf8"), { flag: "a", mode: 0o600 });
		rmSync(file);
	} else if (existsSync(file)) renameSync(file, claimed);
	return queuedFollowUps(runDir, claimed);
}

/** Remove identified inputs from retryable claims before the first possible provider write. */
export function nativeInput(runDir: string, first: string | undefined, write: (event: Record<string, unknown>) => void) {
	const file = claimedFile(runDir);
	const rows = queueRecords(file);
	const ids = [...(first ? [first] : []), ...rows.flatMap((row) => row.message_id ? [row.message_id] : [])];
	let submitted = false, recorded = false;
	return {
		onSubmitting: () => {
			if (rows.some((row) => row.message_id)) {
				const legacy = rows.filter((row) => !row.message_id).map((row) => JSON.stringify(row) + "\n").join("");
				atomicWriteText(file, legacy, { mode: 0o600, syncDir: true });
			}
			submitted = true;
			if (ids.length) write({ type: "native_input_submitted", message_ids: ids });
		},
		onRecorded: () => {
			recorded = true;
			if (ids.length) write({ type: "native_input_recorded", message_ids: ids });
		},
		finishClaim: () => {
			if (!submitted) {
				returnClaim(runDir);
				if (rows.length) write({ type: "native_followup_refused", count: rows.length, reason: "turn ended before provider submission" });
				return false;
			}
			settleClaim(runDir);
			if (rows.length) write({ type: recorded ? "native_followup_delivered" : "native_followup_unconfirmed", count: rows.length });
			return true;
		},
	};
}

/** The claimed follow-ups were delivered: drop exactly them. */
export const settleClaim = (runDir: string): void => rmSync(claimedFile(runDir), { force: true });

/** Delivery was refused: the claimed follow-ups go back ahead of any queued since, none lost or duplicated. */
export function returnClaim(runDir: string): void {
	const file = join(runDir, NATIVE_FOLLOWUPS_FILE), claimed = claimedFile(runDir);
	if (!existsSync(claimed)) return;
	if (existsSync(file)) writeFileSync(claimed, readFileSync(file, "utf8"), { flag: "a", mode: 0o600 });
	renameSync(claimed, file);
}

/** How long a queued native turn waits for the parent to reopen its filed report slot. */
export const REPORT_SLOT_WAIT_MS = 30_000;

/**
 * The worker side of the report-slot handshake: `open()` writes `native_report_slot {id}` and resolves on the parent's
 * `report_slot {for: id, ok, error?}` (passed to `answer`); it returns the refusal or timeout reason, undefined if open.
 * A late `ok` for a timed-out id calls `onLateOk`: the slot is open now, so the requeued claim is owed a turn.
 */
export function reportSlotHandshake(write: (record: Record<string, unknown>) => void, waitMs = REPORT_SLOT_WAIT_MS, onLateOk: () => void = () => {}) {
	const waiters = new Map<string, (body: { ok?: unknown; error?: unknown }) => void>();
	// Timed-out ids by when they timed out, dropped after a fixed 10 x REPORT_SLOT_WAIT_MS: it bounds the parent's answer
	// latency, which a shortened `waitMs` (CP_NATIVE_REPORT_SLOT_WAIT_MS) does not shorten.
	const late = new Map<string, number>();
	const prune = () => {
		for (const [id, at] of late) if (Date.now() - at > 10 * REPORT_SLOT_WAIT_MS) late.delete(id);
	};
	return {
		async open(): Promise<string | undefined> {
			const id = randomUUID();
			const timeout = new AbortController();
			const answered = new Promise<{ ok?: unknown; error?: unknown }>((resolve) => waiters.set(id, resolve));
			write({ type: "native_report_slot", id });
			const body = await Promise.race([answered, sleep(waitMs, undefined, { signal: timeout.signal }).catch(() => undefined)]);
			timeout.abort();
			waiters.delete(id);
			if (body === undefined) {
				prune();
				late.set(id, Date.now());
				return `the parent did not reopen the filed report slot within ${waitMs} ms`;
			}
			return body.ok === true ? undefined : `the parent refused to reopen the report slot: ${String(body.error ?? "no reason given")}`;
		},
		/** False when `id` is neither awaited nor timed out. */
		answer(id: string, body: { ok?: unknown; error?: unknown }): boolean {
			const waiter = waiters.get(id);
			if (waiter) return (waiter(body), true);
			prune();
			if (!late.delete(id)) return false;
			if (body.ok === true) onLateOk();
			return true;
		},
	};
}
export type ReportSlotHandshake = ReturnType<typeof reportSlotHandshake>;

/**
 * Before a queued turn whose slot is filed: the handshake, then `halted()` (a stop or freeze during the wait). The
 * claim is kept only when both pass; otherwise it goes back to the queue and no turn may start.
 */
export async function slotForQueuedTurn(slot: ReportSlotHandshake, input: { runDir: string; envelopeFile: string; claimed: string[]; halted: () => boolean; write: (record: Record<string, unknown>) => void }): Promise<{ claimed: string[]; reopened: boolean }> {
	if (input.claimed.length === 0 || !existsSync(input.envelopeFile)) return { claimed: input.claimed, reopened: false };
	const refused = await slot.open();
	if (refused !== undefined) {
		returnClaim(input.runDir);
		input.write({ type: "native_followup_refused", count: input.claimed.length, reason: refused });
		return { claimed: [], reopened: false };
	}
	if (input.halted()) return (returnClaim(input.runDir), { claimed: [], reopened: true });
	return { claimed: input.claimed, reopened: true };
}

/**
 * A native resume's admission before any claude process starts: drain, trust, per-job budget (plus `pending`,
 * unrecorded turn usage), the N3b selection.
 */
export async function assertNativeResume(input: { home: string; jobId: string; what: string; pending?: Usage; env?: NodeJS.ProcessEnv }): Promise<void> {
	const jobs = new FleetStore({ home: input.home }).read().jobs;
	const record = jobs.find((job) => job.job_id === input.jobId);
	const refuse = (why: string): never => {
		throw new NativeDriverError(`refused: ${input.what} of native ${input.jobId}: ${why}`);
	};
	if (!record || isScriptFleetRecord(record) || !record.worker.driver) return refuse("no native fleet record");
	const spec = nativeDriverSpec(record.worker.driver as NativeDriver);
	// Resuming an existing job is not fresh work: the update hold never applies; a drain does.
	assertNotDraining(input.home, `${input.what} of native ${input.jobId}`);
	try {
		spec.modelId(record.worker.model);
	} catch (error) {
		refuse((error as Error).message);
	}
	const denied = projectDenial(input.home, record.project);
	if (denied) refuse(denied);
	if (record.budget) {
		const used = rebuildStatus(input.home, input.jobId).usage;
		const total = input.pending ? Object.fromEntries(Object.entries(used).map(([key, value]) => [key, value + input.pending![key as keyof Usage]])) as Usage : used;
		const check = checkBudget(total, record.budget);
		if (check.state === "exceeded") refuse(`the per-job budget is spent (${check.tokens.used}/${check.tokens.limit} billable tokens, $${check.cost.used.toFixed(4)}/$${check.cost.limit.toFixed(2)})`);
	}
	const refusal = await spec.selectionRefusal({
		home: input.home, jobId: input.jobId, driver: record.worker.driver as NativeDriver, kind: record.kind, role: record.worker.role, delivery: record.delivery, jobs,
		...(input.env ? { env: input.env } : {}),
	});
	if (refusal) throw new NativeDriverError(`refused: ${input.jobId} cannot run on the ${spec.label} driver: ${refusal.why}`, refusal.category, record.worker.driver as NativeDriver);
	if (!spec.availability) return;
	// S2: a rejected window refuses the resume; queued sends stay queued and never move to pi.
	const window = (await spec.availability(input.home, record.worker.model, { windowsOnly: true, ...(input.env ? { env: input.env } : {}) })).blocked;
	if (window) refuse(`the subscription window is spent (${window.why})`);
}

/** cp_revive's native admission: a recorded session (Codex: thread) id, then `assertNativeResume`; `full` if full. */
export async function nativeReviveRefusal(home: string, jobId: string, sessionFile: string): Promise<{ why: string; full?: NativeDriver } | undefined> {
	try {
		const session = readNativeSession(sessionFile);
		if (session.driver === "codex" && session.thread_id === undefined) throw new Error(`${sessionFile} holds no thread id`);
		if (session.driver !== "codex" && session.session_id === undefined) throw new Error(`${sessionFile} holds no session id`);
		await assertNativeResume({ home, jobId, what: "revive" });
		return undefined;
	} catch (error) {
		const full = error instanceof NativeDriverError && error.category === "occupied" ? error.driver : undefined;
		return { why: `${(error as Error).message}. Nothing was spawned.`, ...(full ? { full } : {}) };
	}
}

/** After a native revive's spawn, picp's revive prompt (plus `note`) starts the run; returns why it was refused. */
export async function sendNativeRevive(
	worker: { send(message: string, mode: "prompt"): Promise<{ receipt: string; disposition?: string; error?: string }> },
	record: (payload: Record<string, unknown>) => void,
	kind: JobKind,
	note?: string,
	prompt = nativeRevivePrompt(kind),
): Promise<string | undefined> {
	const sent = await worker.send(note ? `${prompt}\n\n${note}` : prompt, "prompt");
	record({ receipt: sent.receipt, ...(sent.disposition ? { disposition: sent.disposition } : {}), native_revive: true, ...(sent.error ? { error: sent.error } : {}) });
	return sent.receipt === "failed" ? `the native worker refused the revive prompt (${sent.error ?? "no error text"})` : undefined;
}

/** Why a native job takes no pi-only follow-up door (a named stop's bounded recovery, a mid-turn steer). */
export function nativeDoorRefusal(jobId: string, door: "bounded recovery" | "steer", label = "Claude CLI"): string {
	const why = {
		"bounded recovery": "a turn limit, spent window, auth failure or lockdown is a named stop a human decides; the operator " +
			"revives it with cp_revive",
		steer: "the native driver takes no mid-turn steer; send with mode auto or follow_up to queue it until the turn ends",
	}[door];
	return `${jobId} runs on the ${label} driver: ${door} is refused (${why}). Nothing was sent or spawned.`;
}
