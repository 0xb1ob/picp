import { execFile } from "node:child_process";
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import {
	type Envelope,
	type JobStatus,
	type EnvelopeRecord,
	EnvelopeRecordSchema,
	type FleetRecord,
	type GateVerdict,
	GateVerdictSchema,
	isScriptFleetRecord,
	paths,
	validate,
	validateEnvelope,
} from "./contracts.ts";
import { AwaitingStore } from "./awaiting.ts";
import { isPidAlive, readRunObservation } from "./fleet.ts";
import { HUMAN_REVIEW_SUBJECT } from "./human-handoff.ts";
import { atomicWriteJson } from "./json-store.ts";
import { LedgerStaleError, type RowGuard } from "./ledger.ts";
import { TORN_DOWN_LABELS } from "./ledger-filter.ts";
import { readMergeReceipt } from "./merges.ts";
import { readEventLog, readStatusFile } from "./run-artifacts.ts";
import type { JobOwner } from "./job-claims.ts";
import { type GitRun, type LandingEvidence, readLandingProof } from "./landing-proof.ts";
import type { GateFailure, GateOutcome, TeardownResult } from "./teardown.ts";
import { boundedWakeupId, type DurableWakeupInput, KILLED_UNREPORTED_WAKEUP_PREFIX } from "./wakeup-outbox.ts";

export interface TeardownCallOptions {
	force?: boolean;
	/** A verified operator quote (src/decide.ts requireOperatorQuote); recorded with a forced teardown. */
	authorization?: { by: string; quote: string };
	/** The model-facing cp_teardown sets it: force past unreported_live_worker then needs `authorization`. */
	requireAuthorization?: boolean;
	/** Pipeline hand-off only: the planner's artifact passed the gate and the plan is authorized. Recorded; no wake-up. */
	acceptUnreported?: string;
}

/** Just enough of `Ledger` to close or reopen a job's row after a successful teardown. */
export interface TeardownLedger {
	list(filter: { status: readonly JobStatus[] }): Promise<ReadonlyArray<{ id: string; status: string; updated_at: string }>>;
	close(id: string, reason: string, guard?: RowGuard): Promise<unknown>;
	update(id: string, patch: { status: "open"; addLabels: string[]; removeLabels: string[]; comment: string; guard: RowGuard }): Promise<unknown>;
}

/** cp-t9yr F1: an unowned worker with a live pid — nothing here can observe its close, so no option skips this. */
export function unmanagedLiveWorker(home: string, record: FleetRecord, managed: unknown): GateFailure | undefined {
	if (managed !== undefined || isScriptFleetRecord(record) || record.worker.exited_at !== undefined) return undefined;
	if (readRunObservation(home, record.job_id)?.closed === true || !isPidAlive(record.worker.pid)) return undefined;
	const { job_id: id, worker: { pid } } = record;
	return {
		code: "unmanaged_live_worker",
		message: `${id}: its worker (pid ${pid}) is alive but no session here owns it; returning the lease would hand its worktree to the next job while it can still write there`,
		fix: `keep the lease. Confirm pid ${pid} is this job's worker (its cwd is ${record.worktree}), end it deliberately or let it exit, then re-run cp_teardown ${id}. force, operator_quote and the pipeline hand-off do not skip this gate — nothing here can observe that worker's close`,
	};
}

/** cp-a9fq: another owner holds this job's in-flight state; tearing down beside it is the hazard, so refuse. */
export function jobInFlight(jobId: string, holder: JobOwner): GateFailure {
	const what = { recovery: "automatic recovery (a revive or redispatch in this worktree)", teardown: "another teardown", park: "an awaiting_merge park", resume: "a resume from awaiting_merge", watch: "the awaiting_merge watch applying a PR exit" }[holder];
	return {
		code: "job_in_flight",
		message: `${jobId}: ${what} is in flight; a teardown beside it could return a worktree a revived worker stands in, or close the job under it`,
		fix: `keep the lease; wait for that outcome (/watch ${jobId}: recovery_attempted or recovery_escalated, or the cp-death/cp-bound wake-up), then re-run cp_teardown ${jobId}`,
	};
}

/** cp-a9fq: treehouse refused or failed the return — the lease is still held, so the job is not done. */
export function leaseReturnFailed(jobId: string, error: string): GateFailure {
	return {
		code: "lease_return_failed",
		message: `${jobId}: ${error}`,
		fix: `the job stays open and keeps its lease: find what still holds the worktree (a live process in it, or a lease id that moved), then re-run cp_teardown ${jobId}`,
	};
}

/** Dependency installs a recycled worktree may keep; every other ignored entry is reported. */
const KEPT_IGNORED = new Set(["node_modules", ".venv", "venv", "__pycache__"]);

/**
 * cp-c1ur N18: gitignored paths `treehouse return` hands to the next lease, minus any through a KEPT_IGNORED
 * segment. Reported, never removed: they may be the only copy.
 */
export async function ignoredEntries(git: GitRun, worktree: string): Promise<{ entries: string[] } | { error: string }> {
	const status = await git(worktree, ["status", "--ignored", "--porcelain", "-z"]);
	if (status.status !== 0) return { error: `git status --ignored failed: ${firstLine(status.stderr || `exit ${status.status}`)}` };
	const entries = status.stdout.split("\0").filter((record) => record.startsWith("!! ")).map((record) => record.slice(3))
		.filter((path) => !path.replace(/\/$/, "").split("/").some((segment) => KEPT_IGNORED.has(segment)));
	return { entries: entries.sort() };
}

// cp-a9fq: `defaultGit` and `formatTeardown` live here, not in teardown.ts, only
// to keep teardown.ts under the 800-line per-module cap (tests/structure.test.ts)
// without raising it; teardown.ts imports the one and re-exports the other, so
// no caller changed. Pure moves — behaviour is identical.
/** Teardown's git runner when no `git` port is injected; never throws, the status says. Past `timeoutMs` the child is killed: status null. */
export function defaultGit(cwd: string, args: readonly string[], options: { timeoutMs?: number } = {}) {
	return new Promise<{ status: number | null; stdout: string; stderr: string }>((resolvePromise) => {
		execFile("git", [...args], { cwd, maxBuffer: 8 * 1024 * 1024, ...(options.timeoutMs ? { timeout: options.timeoutMs, killSignal: "SIGKILL" as const } : {}) }, (error, stdout, stderr) => {
			const code = (error as NodeJS.ErrnoException | null)?.code;
			// A maxBuffer kill carries a string code; only the timeout kill is a timeout.
			const timedOut = Boolean(options.timeoutMs) && (error as { killed?: boolean } | null)?.killed === true && typeof code !== "string";
			const status = timedOut ? null : typeof code === "number" ? code : error ? 1 : 0;
			resolvePromise({ status, stdout: String(stdout ?? ""), stderr: timedOut ? `git ${args[0]} timed out after ${options.timeoutMs} ms` : String(stderr ?? "") });
		});
	});
}

/** One operator line; on refusal it says what is kept and what to do. */
export function formatTeardown(result: TeardownResult): string {
	if (result.torn_down) {
		const why = result.killed_unreported ? "killed_unreported" : result.reason ?? "forced";
		const note = result.unreported ? ` — no report was filed for ${result.job_id}: relay "no report", never a result` : "";
		const ledger = result.ledger_close_error ? ` — ledger close failed (${result.ledger_close_error}); re-run cp_teardown ${result.job_id} to retry`
			: result.reentry ? ` — the job stays open on its recorded PR; re-entry: ${result.reentry}`
			: result.ledger_reopened ? ` — ledger row reopened for a decision (${result.ledger_reopened}); cp_next lists it` : "";
		const landing = result.landing
			? ` — git proof: HEAD ${result.landing.head.slice(0, 12)} content found in origin/${result.landing.base_branch} at ${result.landing.witness.slice(0, 12)} (${result.landing.method}); no PR/MR merge is claimed`
			: "";
		const ignored = result.ignored
			? ` — ignored entries observed before return: ${result.ignored.join(", ")}`
			: result.ignored_error ? ` — ignored entries unknown (${result.ignored_error})` : "";
		return `${result.job_id} torn down (${why}): lease returned, worker exit ${result.exit_code ?? "n/a"}${landing}${note}${ledger}${ignored}`;
	}
	if (result.failure) {
		return `${result.job_id} kept: ${result.failure.code} — ${result.failure.message}\n  fix: ${result.failure.fix}`;
	}
	const reopened = result.ledger_reopened ? `; its ledger row was reopened for a decision (${result.ledger_reopened})` : "";
	return `${result.job_id}: already torn down${result.ledger_closed ? "; its ledger close was retried and the job is now closed" : ""}${reopened}${result.ledger_close_error ? `; ledger close still failing (${result.ledger_close_error})` : ""}`;
}

export interface LedgerCloseOutcome {
	closed: string[];
	reopened?: Array<{ job_id: string; note: string }>;
	failed: Array<{ job_id: string; error: string }>;
}

function firstLine(error: unknown): string {
	const text = error instanceof Error ? error.message : String(error);
	return (text.trim().split("\n")[0] ?? "").slice(0, 300) || "unknown error";
}

/**
 * Research/answer ledger close for torn-down (`done`) records: reported, a filed
 * envelope, and an open row not edited since the fleet `closed_at`. Failures are
 * returned and journaled as one `recovery` wake-up — a re-run teardown or the next
 * parent startup retries them.
 */
export function closeResearchLedgers(home: string, records: readonly FleetRecord[],
	getLedger: (() => TeardownLedger) | undefined, journal?: (input: DurableWakeupInput) => void): Promise<LedgerCloseOutcome> {
	return closeLedgers(records, getLedger, journal, researchEligible, (r) => researchCloseReason(home, r), { sweep: true });
}

/** What teardown proved about a ship: its PR (a number when `cp_dispatch pr` can re-enter it) and how it landed. */
export interface TornDownShip {
	prUrl?: string;
	prNumber?: number;
	landed?: string;
}

/**
 * The resolved step, written before the fleet record says `done` and tied to that `closed_at`: after a crash, a failed
 * write or an envelope change the re-run cp_teardown replays this exact step. Returns "" or a failure's hand-fix text.
 */
export function recordLedgerStep(home: string, jobId: string, closedAt: string, step: LedgerStep | undefined): string {
	const recorded = typeof step === "string" ? step.slice(0, CLOSE_REASON_MAX) : step ?? null;
	try { atomicWriteJson(pendingStepFile(home, jobId), { schema_version: 1, job_id: jobId, closed_at: closedAt, step: recorded }); return ""; }
	catch (error) { return `; the retry step was not recorded (${firstLine(error)}): cp_job close or update ${jobId} by hand`; }
}

/** An open or in_progress row exists, so a step is worth resolving; true when the ledger cannot be read (unknown). */
export async function ledgerRowMayChange(getLedger: (() => TeardownLedger) | undefined, jobId: string): Promise<boolean> {
	if (!getLedger) return false;
	try { return (await getLedger().list({ status: ["open", "in_progress"] })).some((row) => row.id === jobId); }
	catch { return true; }
}

/** S10, the teardown event only (the startup sweep stays research-only, so legacy rows stay as they are). */
export async function closeTornDownLedgers(home: string, record: FleetRecord, getLedger: (() => TeardownLedger) | undefined,
	journal: ((input: DurableWakeupInput) => void) | undefined, step: LedgerStep | undefined, unrecorded = ""): Promise<LedgerCloseOutcome> {
	const outcome = await closeLedgers([record], getLedger, journal, () => true, () => step, { suffix: unrecorded });
	if (outcome.failed.length === 0) rmSync(pendingStepFile(home, record.job_id), { force: true });
	return outcome;
}

/**
 * A re-run cp_teardown of a done job: a recorded teardown step is replayed as recorded; no file at all means the
 * research close. A file that is unreadable or not a valid step of this teardown is a reported failure, never a skip.
 */
export async function retryLedgerStep(home: string, record: FleetRecord, getLedger: (() => TeardownLedger) | undefined,
	journal?: (input: DurableWakeupInput) => void): Promise<LedgerCloseOutcome> {
	const file = pendingStepFile(home, record.job_id);
	const pending = readPendingStep(file, record);
	if (!pending) return closeLedgers([record], getLedger, journal, researchEligible, (r) => researchCloseReason(home, r));
	if ("error" in pending) {
		const failed = [{ job_id: record.job_id, error: `ledger step ${file} is unusable (${pending.error}); fix or remove it, then re-run cp_teardown ${record.job_id}, or cp_job close or update ${record.job_id} by hand` }];
		journal?.(ledgerCloseFailedWakeup([record], failed));
		return { closed: [], failed };
	}
	const outcome = await closeLedgers([record], getLedger, journal, () => true, () => pending.step);
	if (outcome.failed.length === 0) rmSync(file, { force: true });
	return outcome;
}

/**
 * Research: the derived reason, else `torn down unreported`. A ship: a merged head closes; a GitHub PR stays open;
 * a PR URL it cannot parse, blocked or unreported reopens for a decision; done closes `torn down <landed>: done`.
 */
export function tornDownStep(home: string, r: FleetRecord, ship: TornDownShip): LedgerStep | undefined {
	if (r.kind === "research") return researchCloseReason(home, r) ?? "torn down unreported";
	const why = r.closed_reason ?? "gated";
	if (ship.prUrl && ship.landed === "merged") return `torn down merged: ${ship.prUrl}`;
	if (ship.prUrl && ship.prNumber) return undefined;
	if (ship.prUrl) return { label: "torn-down:pr", note: `torn down (${why}), PR URL not parseable on this forge: reentry needs a decision — ${ship.prUrl}` };
	const envelope = r.reported_at !== undefined ? readFiledEnvelope(home, r.job_id) : undefined;
	const done = envelope ? envelope.status === "done" : r.reported_at !== undefined && isScriptFleetRecord(r) && !r.failure;
	if (done) return `torn down ${ship.landed ?? "unlanded"}: done — ${envelope ? headline(envelope.summary).slice(0, 200) : "script exited 0"}`;
	const blocker = envelope?.blockers?.[0];
	const detail = envelope ? (typeof blocker === "string" ? blocker : blocker?.question ?? headline(envelope.summary))
		: r.failure ? `${r.failure.class}: ${r.failure.message}` : "no report filed";
	const state = envelope ? "blocked" : "unreported";
	return { label: `torn-down:${state}`, note: `torn down (${why}), ${state}: ${headline(detail).slice(0, 300)}` };
}

function pendingStepFile(home: string, jobId: string): string {
	return join(home, paths.runDir(jobId), "ledger-step.json");
}

const plainObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype;
const exactKeys = (value: Record<string, unknown>, keys: readonly string[]) => Object.keys(value).sort().join() === [...keys].sort().join();
/** Exactly the close reasons tornDownStep and derivedCloseReason produce; a reopen note (`torn down (`) is not one. */
const CLOSE_REASON =
	/^(?:answered: |researched: |gated: |torn down unreported$|torn down merged: \S|torn down (?:merged|merged_head_deleted|landed_by_git|unlanded): done — )/;
/** The ledger keeps this much of a close reason; the recorded step is bounded the same, so a replay matches it. */
const CLOSE_REASON_MAX = 900;

/**
 * `undefined` only when no file exists (ENOENT). An error when unreadable, another version, not exactly
 * {schema_version, job_id, closed_at, step} for this teardown, or a step that is not a close reason, a reopen or null.
 */
function readPendingStep(file: string, record: FleetRecord): { step: LedgerStep | undefined } | { error: string } | undefined {
	let text: string;
	try { text = readFileSync(file, "utf8"); }
	catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : { error: firstLine(error) }; }
	try {
		const doc: unknown = JSON.parse(text);
		if (!plainObject(doc) || !exactKeys(doc, ["schema_version", "job_id", "closed_at", "step"])) return { error: "it is not a ledger step record" };
		if (doc.schema_version !== 1) return { error: `schema_version ${JSON.stringify(doc.schema_version)} is not supported` };
		if (doc.job_id !== record.job_id || doc.closed_at !== record.closed_at) return { error: "it records another teardown" };
		const step = doc.step;
		if (step === null) return { step: undefined };
		const gate = typeof step === "string" && step.startsWith("gated: ") ? gatedReason(step.slice("gated: ".length)) === step : true;
		if (typeof step === "string" && step.length <= CLOSE_REASON_MAX && CLOSE_REASON.test(step) && gate) return { step };
		if (plainObject(step) && exactKeys(step, ["label", "note"]) && (TORN_DOWN_LABELS as readonly unknown[]).includes(step.label) &&
			typeof step.note === "string" && step.note.startsWith("torn down (")) return { step: { label: step.label as string, note: step.note } };
		return { error: "its step is not a close reason, a reopen or null" };
	} catch (error) {
		return { error: firstLine(error) };
	}
}

function researchEligible(r: FleetRecord): boolean {
	return r.kind === "research" && !isScriptFleetRecord(r) && r.reported_at !== undefined;
}

function researchCloseReason(home: string, r: FleetRecord): string | undefined {
	if (r.kind !== "research" || isScriptFleetRecord(r) || r.reported_at === undefined) return undefined;
	const envelope = readFiledEnvelope(home, r.job_id);
	return envelope && derivedCloseReason(r, envelope, latestGateVerdict(home, r.job_id));
}

/** A close reason, or a reopen to `open` under `label` with `note` as its comment. */
export type LedgerStep = string | { label: string; note: string };

/**
 * `eligible` is a cheap fleet-only filter; `reasonOf` runs only for a row it may change. A failed ledger read derives
 * no reasons (a sweep throws it, a one-job call fails that job); each write is guarded by the row it read.
 */
async function closeLedgers(records: readonly FleetRecord[], getLedger: (() => TeardownLedger) | undefined,
	journal: ((input: DurableWakeupInput) => void) | undefined, eligible: (r: FleetRecord) => boolean,
	reasonOf: (r: FleetRecord) => LedgerStep | undefined, options: { sweep?: boolean; suffix?: string } = {}): Promise<LedgerCloseOutcome> {
	const outcome: LedgerCloseOutcome = { closed: [], failed: [] };
	const due = records.filter((r) => r.phase === "done" && r.closed_at !== undefined && eligible(r));
	if (due.length === 0 || !getLedger) return outcome;
	const fail = (r: FleetRecord, error: unknown) => outcome.failed.push({ job_id: r.job_id, error: `${firstLine(error)}${options.suffix ?? ""}` });
	let ledger: TeardownLedger | undefined;
	let rows = new Map<string, { status: string; updated_at: string }>();
	try {
		ledger = getLedger();
		rows = new Map((await ledger.list({ status: ["open", "in_progress"] })).map((row) => [row.id, row]));
	} catch (error) {
		if (options.sweep) throw error;
		for (const r of due) fail(r, error);
	}
	for (const r of ledger && outcome.failed.length === 0 ? due : []) {
		const row = rows.get(r.job_id);
		if (!row || Date.parse(row.updated_at) > Date.parse(r.closed_at ?? "")) continue;
		const reason = reasonOf(r);
		if (!reason) continue;
		// An edit between the list and this write (a deferral, a claim) wins: the stale teardown step is dropped.
		const guard: RowGuard = { status: [row.status as JobStatus], updated_at: row.updated_at };
		try {
			if (typeof reason === "string") {
				await ledger?.close(r.job_id, reason.slice(0, CLOSE_REASON_MAX), guard);
				outcome.closed.push(r.job_id);
			} else {
				const removeLabels = TORN_DOWN_LABELS.filter((label) => label !== reason.label);
				await ledger?.update(r.job_id, { status: "open", addLabels: [reason.label], removeLabels, comment: reason.note, guard });
				(outcome.reopened ??= []).push({ job_id: r.job_id, note: reason.note });
			}
		} catch (error) {
			if (!(error instanceof LedgerStaleError)) fail(r, error);
		}
	}
	if (outcome.failed.length > 0) journal?.(ledgerCloseFailedWakeup(records, outcome.failed));
	return outcome;
}

function ledgerCloseFailedWakeup(records: readonly FleetRecord[], failed: LedgerCloseOutcome["failed"]): DurableWakeupInput {
	const project = (id: string) => records.find((r) => r.job_id === id)?.project ?? "?";
	const lines = failed.slice(0, 20).flatMap(({ job_id, error }) => [
		`[${project(job_id)}] ${job_id}: torn down, but its ledger close failed — ${error}`,
		`  next: cp_teardown ${job_id} retries the close (no lease or worker is touched), or cp_job close ${job_id} with a reason.`,
	]);
	if (failed.length > 20) lines.push(`… and ${failed.length - 20} more`);
	return {
		id: boundedWakeupId(`ledger-close-failed:${failed.map((f) => f.job_id).sort().join(",")}`),
		kind: "recovery",
		...(failed.length === 1 ? { job_id: failed[0]?.job_id } : {}),
		content: lines.join("\n"),
	};
}

/**
 * picp-pvo: the job is closed (or parked with the team), so its `human-review pr <url>` Awaiting row stops asking.
 * Only this job's open or deferred rows with that subject; an answer is never withdrawn.
 * A store that cannot be written never undoes a teardown: it is one `recovery` wake-up.
 */
export async function withdrawHumanReview(home: string, record: FleetRecord, journal?: (input: DurableWakeupInput) => void): Promise<void> {
	try {
		const store = new AwaitingStore({ home });
		for (const item of store.list()) {
			if (item.job_id !== record.job_id || !item.subject?.startsWith(HUMAN_REVIEW_SUBJECT)) continue;
			if (item.state === "open" || item.state === "deferred") await store.withdraw(item.id);
		}
	} catch (error) {
		journal?.({
			id: boundedWakeupId(`human-review-withdraw-failed:${record.job_id}`),
			kind: "recovery",
			job_id: record.job_id,
			content: `[${record.project}] ${record.job_id}: ${record.phase === "awaiting_merge" ? "parked with the team" : "torn down"}, but its human-review Awaiting row could not be withdrawn — ${firstLine(error)}\n  next: nothing to answer; the row reads as obsolete once the job is done (state/awaiting.json keeps it open).`,
		});
	}
}

/** N20: the watch's backstop for rows a teardown never withdrew (older ones included); returns the withdrawn ids. */
export async function withdrawDoneHumanReviews(home: string, jobs: readonly FleetRecord[]): Promise<string[]> {
	const done = new Set(jobs.filter((job) => job.phase === "done").map((job) => job.job_id));
	const store = new AwaitingStore({ home });
	const withdrawn: string[] = [];
	for (const item of store.list()) {
		if (!item.job_id || !done.has(item.job_id) || !item.subject?.startsWith(HUMAN_REVIEW_SUBJECT)) continue;
		if (item.state === "open" || item.state === "deferred") withdrawn.push((await store.withdraw(item.id)).id);
	}
	return withdrawn;
}

/**
 * issue #2: a live (or mid-turn) worker that has filed no report for this
 * generation. Liveness is the reconcile rule (src/fleet.ts): owned and alive, or
 * unowned with no recorded or observed close and a live pid. `failed` is
 * excluded (already announced; `unreported_head` covers failed ship jobs).
 */
export function unreportedLiveWorker(home: string, record: FleetRecord,
	managed: { worker: { alive: boolean; busy: boolean } } | undefined): GateFailure | undefined {
	if (isScriptFleetRecord(record) || record.reported_at !== undefined) return undefined;
	if (record.phase !== "waiting" && record.phase !== "launching") return undefined;
	const owned = managed?.worker.alive === true;
	const orphan = !managed && record.worker.exited_at === undefined &&
		readRunObservation(home, record.job_id)?.closed !== true && isPidAlive(record.worker.pid);
	if (!owned && !orphan) return undefined;
	const midTurn = managed?.worker.busy === true || readStatusFile(home, record.job_id)?.phase === "working";
	return {
		code: "unreported_live_worker",
		message: `${record.job_id}: its worker (pid ${record.worker.pid}) is ${midTurn ? "mid-turn" : "alive"} and has filed no report for this generation; tearing it down now loses its result unreported`,
		fix: `keep the lease; wait for its cp-envelope wake-up, or cp_send ${record.job_id} asking it to call report_result; relay "no report" for it until then. Force only on an operator's word (force + operator_quote), which ends as killed_unreported`,
	};
}

/** The run-log facts of a forced teardown: whether it killed an unreported worker, and on whose word. */
export function forcedShutdownFacts(unreported: GateFailure | undefined, options: TeardownCallOptions): Record<string, unknown> {
	return {
		...(unreported ? { killed_unreported: true } : {}),
		...(options.authorization ? { authorized_by: options.authorization.by, operator_quote: options.authorization.quote } : {}),
	};
}

/** The ledger line follows what the teardown's ledger step did, so a closed row is never sent to cp_job drop. */
function killedLedgerLine(id: string, outcome?: LedgerCloseOutcome): string {
	if (outcome?.closed.includes(id)) return `  ledger: this teardown closed the row; there is nothing to drop.`;
	const reopened = outcome?.reopened?.find((entry) => entry.job_id === id);
	if (reopened) return `  ledger: reopened for a decision (${reopened.note}); cp_next lists it — cp_dispatch ${id} with a new brief, or cp_job drop ${id} with a reason.`;
	const failed = outcome?.failed.find((entry) => entry.job_id === id);
	if (failed) return `  ledger: the teardown's ledger step failed (${failed.error}); re-run cp_teardown ${id} to retry it before any cp_job drop.`;
	return `  ledger: the job stays open and its dependents stay blocked; going on without it is cp_job drop ${id} with a reason, then the operator's proceed/drop/reopen answer (cp_next raises it under an active mandate).`;
}

/** The durable notice of a killed_unreported teardown: no keys, so a done job never stales it. */
export function killedUnreportedWakeup(home: string, record: FleetRecord, closedAt: string,
	authorization?: { by: string; quote: string }, ledger?: LedgerCloseOutcome): DurableWakeupInput {
	const artifact = join(home, paths.artifactFile(record.job_id));
	const bytes = existsSync(artifact) ? statSync(artifact).size : undefined;
	const by = authorization ? `${authorization.by} "${authorization.quote.slice(0, 300)}"` : "no operator quote recorded (direct API force)";
	return {
		id: boundedWakeupId(`${KILLED_UNREPORTED_WAKEUP_PREFIX}${record.job_id}:${closedAt}`),
		kind: "recovery", job_id: record.job_id,
		content: [
			`[${record.project}] ${record.job_id}: killed_unreported — cp_teardown force ended a live worker that never filed a report.`,
			`  result: none received; ${bytes !== undefined ? `artifact: ${artifact} (${bytes} bytes, unread)` : "artifact: none"}.`,
			`  relay: "no report" for ${record.job_id} — never a finding, a summary or "done".`,
			killedLedgerLine(record.job_id, ledger),
			`  authorized by ${by}.`,
		].join("\n"),
	};
}

export function latestGateVerdict(home: string, jobId: string): string | undefined {
	for (let attempt = 32; attempt >= 1; attempt -= 1) {
		const file = join(home, paths.gateFile(jobId, attempt));
		if (!existsSync(file)) continue;
		try {
			const parsed = validate<GateVerdict>(GateVerdictSchema, JSON.parse(readFileSync(file, "utf8")));
			if (parsed.ok) return parsed.value.verdict;
		} catch {
			// unreadable attempt is not a verdict
		}
	}
	return undefined;
}

function headline(summary: string): string {
	return summary.trim().split("\n")[0] ?? summary.trim();
}

/** The one rule a gate close reason is made by (derivedCloseReason) and checked by (a replay): a non-empty verdict. */
function gatedReason(verdict: string | undefined): string | undefined {
	return verdict ? `gated: ${verdict}` : undefined;
}

export function derivedCloseReason(record: Pick<FleetRecord, "delivery">, envelope: Envelope, verdict?: string): string {
	if (record.delivery === "answer") return `answered: ${headline(envelope.summary)}`;
	const gated = gatedReason(verdict);
	if (gated) return gated;
	const artifact = envelope.artifact_path?.trim();
	return `researched: ${artifact && artifact.length > 0 ? artifact : headline(envelope.summary)}`;
}

export function readFiledEnvelope(home: string, jobId: string): Envelope | undefined {
	return readFiledEnvelopeRecord(home, jobId)?.envelope as Envelope | undefined;
}

function readFiledEnvelopeRecord(home: string, jobId: string): EnvelopeRecord | undefined {
	const file = join(home, paths.envelopeFile(jobId));
	if (!existsSync(file)) return undefined;
	try {
		const parsed = validate<EnvelopeRecord>(EnvelopeRecordSchema, JSON.parse(readFileSync(file, "utf8")));
		return parsed.ok ? parsed.value : undefined;
	} catch {
		return undefined;
	}
}

export interface LandingGateInput {
	home: string;
	git: GitRun;
	record: Pick<FleetRecord, "job_id" | "branch" | "bound_pr">;
	worktree: string;
	head: string;
	/** origin's tip of the job branch when it exists there but differs from HEAD. */
	remoteSha?: string;
	/** Configured project base, then the clone's default: used when no receipt or bound PR names a target. */
	base: string;
	now?: () => Date;
}

/**
 * Nothing on origin matches HEAD. Before saying "unpushed": an exact merge
 * receipt for this head, then the git-only landing proof against the actual
 * target (receipt base, bound PR base, project base). A git pass is content in
 * the base, never a merged PR/MR; an unknown proof keeps the lease as
 * `landing_unverified`, naming what is missing — it is not unpushed work.
 */
export async function landingGate(input: LandingGateInput): Promise<GateOutcome> {
	const { home, git, record, worktree, head } = input;
	const { job_id: jobId, branch } = record;
	const found = readMergeReceipt(home, jobId);
	const receipt = found?.job_id === jobId && found.head_branch === branch ? found : undefined;
	if (receipt?.head_sha === head) return { ok: true, reason: "merged" };
	const base = receipt?.base_branch ?? record.bound_pr?.base ?? input.base;
	const proof = await readLandingProof(git, worktree, head, base, { ...(input.now ? { now: input.now } : {}) });
	if (proof.result === "landed") {
		// The receipt-free whole-tree pass keeps its pre-forge-PR-2 name and shape.
		if (!input.remoteSha && !receipt && proof.evidence.method === "tree") return { ok: true, reason: "merged_head_deleted" };
		return { ok: true, reason: "landed_by_git", landing: proof.evidence };
	}
	const where = input.remoteSha ? `${worktree} on ${branch}: local tip ${head.slice(0, 12)} != origin/${branch} (${input.remoteSha.slice(0, 12)})` : `${worktree} branch ${branch} is not on origin`;
	if (proof.result === "unknown") {
		return { ok: false, failure: { code: "landing_unverified", message: `${where}, and whether HEAD ${head.slice(0, 12)} landed on origin/${base} is unknown: ${proof.detail}`,
			fix: `keep the lease; this is unproven, not unpushed — restore what the proof needs (${proof.detail}) and retry teardown, or record the merge with cp_merged ${jobId} if the forge can observe it` } };
	}
	if (receipt) {
		return { ok: false, failure: { code: "unpushed", message: `${worktree} on ${branch}: PR ${receipt.pr_url} merged head ${receipt.head_sha.slice(0, 12)}, but the local tip is ${head.slice(0, 12)} — those commits landed nowhere`,
			fix: "keep the lease; push the extra commits (they are not in the merged PR), then retry teardown" } };
	}
	if (input.remoteSha) return { ok: false, failure: { code: "unpushed", message: where, fix: "keep the lease; push the branch, then retry teardown" } };
	// Naming a stale tracking ref is the point: it is what used to pass as "(pushed)". Read for a message, never as evidence.
	const staleRef = await git(worktree, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`]);
	const stale = staleRef.status === 0 ? staleRef.stdout.trim() : "";
	return { ok: false, failure: { code: "unpushed",
		message: stale.length > 0
			? `${worktree} branch ${branch} is not on origin (origin/${branch} survives here only as a stale remote-tracking ref at ${stale.slice(0, 12)}), and origin/${base} does not contain its content`
			: `${worktree} branch ${branch} has no upstream, is not on origin, and origin/${base} does not contain its content`,
		fix: `keep the lease; push the branch — or, if its PR merged, record it with cp_merged ${jobId} (the forge confirms the merge) — then retry teardown` } };
}

/** Re-read just before the lease goes: a git proof is about one HEAD in one clean tree. */
export async function landingMoved(git: GitRun, worktree: string, landing: LandingEvidence): Promise<GateFailure | undefined> {
	const head = (await git(worktree, ["rev-parse", "HEAD"])).stdout.trim();
	const dirty = await git(worktree, ["status", "--porcelain"]);
	if (head === landing.head && dirty.status === 0 && dirty.stdout.trim() === "") return undefined;
	return { code: "landing_unverified", message: `${worktree}: HEAD or the tree changed after the landing proof for ${landing.head.slice(0, 12)}`, fix: "keep the lease; the proof no longer describes this worktree — retry teardown" };
}

/** A pushed head is durable, but an unreported head is not finished work. `landing` is this call's own fresh git proof. */
export function acceptedHeadFailure(home: string, record: FleetRecord, head: string, landing?: LandingEvidence): GateFailure | undefined {
	const jobId = record.job_id;
	if (landing?.head === head) return undefined;
	const envelopeRecord = readFiledEnvelopeRecord(home, jobId);
	const envelope = envelopeRecord?.envelope as Envelope | undefined;
	const receipt = readMergeReceipt(home, jobId);
	let accepted = false;
	if (record.reported_at && envelopeRecord) {
		try {
			const latest = readEventLog(home, jobId).filter((event) => event.source === "cp" && event.type === "envelope_received").at(-1);
			const payload = latest?.payload as { generation?: number; attempt?: number } | undefined;
			accepted = payload?.generation === (record.supersessions ?? 0) + 1 &&
				payload.attempt === envelopeRecord.attempt;
		} catch {
			// An unreadable run log cannot prove intake accepted this generation.
		}
	}
	if ((accepted && envelope && validateEnvelope(envelope, {
		job_id: jobId, kind: record.kind, delivery: record.delivery, worktree: record.worktree,
	}).ok && envelope.kind === "ship" && envelope.status === "done" &&
		envelope.branch === record.branch && envelope.head_sha === head) ||
		(receipt?.job_id === jobId && receipt.head_branch === record.branch && receipt.head_sha === head)) {
		return undefined;
	}
	return {
		code: "unreported_head",
		message: `${jobId}: HEAD ${head.slice(0, 12)} has no accepted current-generation ship report or landed merge receipt`,
		fix: `keep the lease; continue ${jobId} with cp_revive/cp_send to report this head, or confirm its merge with cp_merged; force only if deliberately unverified`,
	};
}
