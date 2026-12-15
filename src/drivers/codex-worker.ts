/**
 * The Codex CLI research worker (C1b, C2), (C6) one-shot reviewer and (C7b) ship implementer on pi's RPC lines
 * (`get_state`, `prompt`, `follow_up`, `steer`, `checkpoint`): one `runCodexSpike` per turn, later ones resuming.
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { configureLayout, type Delivery, paths, SIBLINGS_DIR, SIBLINGS_DIR_ENV, type Usage } from "../contracts.ts";
import { agentDirOf, claudeMcpSection, type CodexMcpServers, codexMcpConfig, readUserMcpServers } from "../worker-mcp.ts";
import {
	assertNativeResume, claimFollowUps, nativeInput, enqueueFollowUp, NATIVE_CODEX_SCRATCH_PREFIX, NATIVE_CODEX_SESSION_FILE, NATIVE_UNREVIEWED_FILE_ENV, type NativeSession,
	nativeSessionMoved, queuedFollowUps,
	readNativeSession, readNativeUnreviewed, removeNativeScratch, REPORT_SLOT_WAIT_MS, reportSlotHandshake, returnClaim, slotForQueuedTurn,
	STEER_AFTER_REPORT, writeNativeSession,
} from "./claude-followup.ts";
import { ENVELOPE_FILE } from "../../extensions/worker-reporter/index.ts";
import { startIdlePrompt } from "./claude-lifecycle.ts";
import {
	implementerArtifactPath, implementerExclusions, nativeWorkerChildEnv, plannerReadOwners,
} from "./claude-roles.ts";
import { nativeTranscriptFile } from "./claude-transcript.ts";
import { nativeDenials } from "./claude-usage.ts";
import { OBSERVATION_EVENT } from "./claude-observation.ts";
import { codexDoorRefusal, codexPersistRefusal, READ_ROOTS_ENV, SKILL_DIRS_ENV } from "./codex.ts";
import { codexCheckpointCommit } from "./native-forge.ts";
import { leaseSelection } from "../lease-selection.ts";
import { workerSigning } from "./worker-signing.ts";
import { codexErrorCode, codexLimit, USAGE_LIMIT } from "./codex-observation.ts";
import type { ItemNotification, TokenUsageUpdatedNotification } from "./codex-protocol.ts";
import { type CodexRunControl, type CodexRunUsage, type CodexSpikeResult, type CodexTokenTotals, type CodexToolEvent, runCodexSpike, ZERO_TOTALS } from "./codex-spike.ts";
import { deleteCodexThread } from "./codex-teardown.ts";
import { type CodexTranscript, codexTranscript } from "./codex-transcript.ts";
import { PONYTAIL_ENV } from "./ponytail.ts";

const RUN_TIMEOUT_MS = 24 * 60 * 60_000;
const env = process.env;
if (env.CP_HOME) configureLayout("multi", env.CP_HOME);
const write = (record: Record<string, unknown>): void => void process.stdout.write(`${JSON.stringify(record)}\n`);
const say = (line: string): void => void process.stderr.write(`[codex cli] ${line}\n`);
const jobId = env.CP_JOB_ID ?? "this job";
const runDir = env.CP_RUN_DIR ?? "";
const sessionFile = join(runDir, NATIVE_CODEX_SESSION_FILE);
const reviewer = env.CP_ROLE === "gate-reviewer";
const ship = env.CP_KIND === "ship" && env.CP_ROLE === "implementer";
let abort = new AbortController();
let run: Promise<number> | undefined;
let busy = false;
// Set by the first stop: no queued follow-up starts a new turn after it.
let stopping = false;
// A revived worker (CP_NATIVE_RESUME=1) resumes from its first prompt; a dispatched one after its first turn.
let resuming = env.CP_NATIVE_RESUME === "1";
// A report was accepted in this busy period: a refused steer is then never queued behind the filed report.
let reportedNow = false;
const control: CodexRunControl = {};
let transcript: CodexTranscript | undefined;
// C7b (Q2), as the Claude worker: a checkpoint aborts the turn, commits its WIP and settles idle.
let freezing = false;
const checkpointReplies: Array<(body: Record<string, unknown>) => void> = [];
// Set while an idle prompt's resume admission is pending: busy, but no turn exists to checkpoint.
let admitting = false;
// As the Claude worker: `CP_NATIVE_REPORT_SLOT_WAIT_MS` is test-only, so the timeout path is reachable.
const slotWait = Number(env.CP_NATIVE_REPORT_SLOT_WAIT_MS);
const reportSlot = reportSlotHandshake(write, Number.isInteger(slotWait) && slotWait > 0 ? slotWait : REPORT_SLOT_WAIT_MS, () => lateQueuedTurn());
// Set by a late slot `ok` that found the worker busy: the queue is re-checked when that serve settles.
let lateOwed = false;

/** Condition 2: `totals` is first written only while the job's class switch is on; a record holding it is updated by
 * every counted run. */
function persistTotals(): boolean {
	const codexClass = ship ? "codex_ship" : reviewer ? "codex_review" : "codex_research";
	return codexPersistRefusal(env.CP_HOME ?? "", "the Codex session record", codexClass) === undefined;
}

/** A new record and scratch dir; a previous record's picp-made scratch dir is removed first, never orphaned. */
function freshSession(cwd: string): NativeSession {
	if (existsSync(sessionFile)) removeNativeScratch(sessionFile);
	const base = ship ? env.CP_BASE_BRANCH?.trim() : undefined;
	const session: NativeSession = {
		driver: "codex", scratch_dir: mkdtempSync(join(tmpdir(), NATIVE_CODEX_SCRATCH_PREFIX)), cwd, ...(base ? { base } : {}),
		...(env.CP_CODEX_HOME ? { codex_home: env.CP_CODEX_HOME } : {}), ...(persistTotals() ? { totals: { ...ZERO_TOTALS } } : {}),
	};
	writeNativeSession(sessionFile, session);
	return session;
}

/** The recorded thread to resume; a record with no thread, or (research) from another worktree, is refused by name. */
function resumedSession(worktree: string): NativeSession & { thread_id: string } {
	const session = readNativeSession(sessionFile);
	if (session.thread_id === undefined) throw new Error(`${sessionFile} holds no thread id; there is nothing to resume`);
	if (nativeSessionMoved(session, worktree)) {
		throw new Error(`the Codex thread started in ${session.cwd} and the worktree is now ${worktree}; its resume is refused: cp_teardown and dispatch again`);
	}
	return session as NativeSession & { thread_id: string };
}

/**
 * C7b (Q4): a ship job re-leased elsewhere (an awaiting_merge resume) starts a fresh thread led by the brief, as the
 * Claude worker does (N4f); the old thread is deleted first (D5). Undefined when the record did not move.
 */
async function movedSession(worktree: string): Promise<NativeSession | undefined> {
	if (!ship) return undefined;
	const recorded = readNativeSession(sessionFile);
	const moved = nativeSessionMoved(recorded, worktree);
	if (moved === undefined) return undefined;
	write({ type: "native_session_moved", from: recorded.cwd, to: worktree, reason: moved });
	say(moved);
	write({ type: "native_thread_deleted", ...(await deleteCodexThread({ sessionFile, hostEnv: env })) });
	return freshSession(worktree);
}

/** A fresh thread after a moved worktree has no history: the job's brief leads its first prompt. */
function briefFor(id: string): string {
	const file = join(env.CP_HOME ?? "", paths.briefFile(id));
	return existsSync(file) ? `${readFileSync(file, "utf8").trimEnd()}\n\n` : "";
}

/** The role contract the dispatch wrote; a missing or empty file stops the run, never a run without it. */
function readSystemPrompt(): string {
	const file = env.CP_CODEX_SYSTEM_PROMPT_FILE;
	if (!file || !existsSync(file)) throw new Error(`Codex CLI worker cannot read its system prompt (${file ?? "CP_CODEX_SYSTEM_PROMPT_FILE unset"})`);
	const body = readFileSync(file, "utf8");
	if (body.trim() === "") throw new Error(`Codex CLI worker's system prompt ${file} is empty`);
	return body;
}

let childEnv: Record<string, string | undefined> | undefined;
/** WP3 (C5): the app-server's named env, built once per process with no profile, so never an agent socket. */
const workerChildEnv = (): Record<string, string | undefined> => (childEnv ??= nativeWorkerChildEnv(env, undefined, (line) => {
	say(line);
	write({ type: "native_env_dropped", line });
}));
let userMcp: { mcp: CodexMcpServers; section: string } | undefined;
/** WP5 (C5): the agent dir's mcp.json, read once per process; a skipped server is one stderr line and a run event. */
function loadUserMcp(): { mcp: CodexMcpServers; section: string } {
	if (userMcp) return userMcp;
	const user = readUserMcpServers(agentDirOf(env));
	const mcp = codexMcpConfig(user, env);
	for (const line of mcp.skipped) say(line);
	if (mcp.skipped.length > 0) write({ type: "native_mcp_skipped", lines: mcp.skipped });
	const servers = Object.fromEntries(mcp.names.map((name) => [name, true]));
	return (userMcp = { mcp, section: claudeMcpSection(user, { path: mcp.path, servers }, "tools mcp__<server>__<tool>") });
}

/** Per-job skill dirs (C5) or operator read roots (C7b); anything but a JSON array of absolute paths stops the turn. */
function absoluteDirs(name: typeof SKILL_DIRS_ENV | typeof READ_ROOTS_ENV): string[] {
	const raw = env[name];
	if (!raw) return [];
	let dirs: unknown;
	try {
		dirs = JSON.parse(raw);
	} catch {
		dirs = undefined;
	}
	if (!Array.isArray(dirs) || dirs.some((dir) => typeof dir !== "string" || !dir.startsWith("/"))) throw new Error(`${name} is not a JSON array of absolute paths`);
	return dirs as string[];
}

/** pi's usage shape at cost 0: the USD side is unknown (D3), so token caps are the bound. */
const piUsage = (u: { input: number; cache_read: number; cache_write: number; output: number; total: number }) =>
	({ input: u.input, output: u.output, cacheRead: u.cache_read, cacheWrite: u.cache_write, totalTokens: u.total, cost: { total: 0 } });

/** Live usage is this run's growth over its baseline, so a resumed thread's earlier turns are never counted twice. */
function liveUsage(total: CodexTokenTotals | undefined, base: CodexTokenTotals | undefined): void {
	if (total === undefined || base === undefined || total.totalTokens <= base.totalTokens) return;
	const d = (key: keyof CodexTokenTotals) => (total[key] ?? 0) - (base[key] ?? 0);
	if ((Object.keys(ZERO_TOTALS) as Array<keyof CodexTokenTotals>).some((key) => d(key) < 0)) return;
	write({ type: "message_update", usage: piUsage({ input: d("inputTokens") - d("cachedInputTokens"), cache_read: d("cachedInputTokens"), cache_write: d("cacheWriteInputTokens"), output: d("outputTokens"), total: d("totalTokens") }) });
}

function onMessage(session: NativeSession, base: CodexTokenTotals | undefined, method: string, params: unknown): void {
	if (method === "turn/started" && session.thread_id === undefined) {
		const threadId = (params as { threadId?: unknown } | undefined)?.threadId;
		if (typeof threadId === "string" && threadId !== "") writeNativeSession(sessionFile, Object.assign(session, { thread_id: threadId }));
	} else if (method === "item/completed") {
		const item = (params as ItemNotification | undefined)?.item;
		if (item?.type === "agentMessage") {
			transcript?.agent(item.text);
			write({ type: "turn_end" });
		} else if (item?.type === "reasoning" && item.summary?.length) transcript?.reasoning(item.summary.join("\n"));
	} else if (method === "thread/tokenUsage/updated") {
		// Unlogged in-flight usage for status.json; the turn's message_end replaces it.
		const t = (params as TokenUsageUpdatedNotification | undefined)?.tokenUsage?.total;
		liveUsage(t === undefined ? undefined : { ...t, cacheWriteInputTokens: t.cacheWriteInputTokens ?? 0 }, base);
	}
}

function onTool(event: CodexToolEvent): void {
	transcript?.tool(event);
	if (event.phase === "start") write({ type: "tool_execution_start", toolCallId: event.id, toolName: event.name, args: event.args ?? {} });
	else {
		if (event.name === "report_result" && event.isError !== true) reportedNow = true;
		write({ type: "tool_execution_end", toolCallId: event.id, toolName: event.name, isError: event.isError === true,
			...(event.name === "bash" && typeof event.exitCode === "number" ? { exitCode: event.exitCode } : {}) });
	}
}

/** `lockdown` for every picp refusal or kill; `auth` for a sign-in refusal; none for a clean run. */
function stopOf(result: CodexSpikeResult | undefined, cli: string | undefined): "lockdown" | "auth" | "window" | undefined {
	if (cli === "auth") return "auth";
	if (cli !== undefined) return "lockdown";
	if (result === undefined) return undefined;
	return result.lockdown?.verdict !== "ok" || result.hookFailed || result.bypass !== undefined ? "lockdown" : undefined;
}

interface Turn { reported: boolean; settles: boolean; stopped: boolean; stop?: string; code: number; runId: string; pending?: Usage }

/** One app-server run: fresh on a dispatch, else a resume of the recorded thread over its recorded totals. */
async function turn(prompt: string, input: ReturnType<typeof nativeInput>): Promise<Turn> {
	const worktree = env.CP_WORKTREE;
	if (!ship && (env.CP_KIND !== "research" || (env.CP_ROLE !== "planner" && !reviewer))) {
		throw new Error(`the Codex CLI runs research/planner, research/gate-reviewer and ship/implementer jobs only, not ${env.CP_KIND}/${env.CP_ROLE}`);
	}
	// Dispatch predeclares no ship artifact; the implementer's own is named from the home and job id, as on Claude.
	const artifactPath = ship ? implementerArtifactPath(env.CP_HOME ?? "", jobId) : env.CP_ARTIFACT_PATH;
	if (!env.CP_JOB_ID || !runDir || !worktree || (!reviewer && !artifactPath)) throw new Error("Codex CLI worker started without its job identity");
	const model = env.CP_CODEX_MODEL ?? "codex";
	// C6 (Q2), C7b (Q3, R3): a reviewer or implementer gets no MCP server, so it reads no mcp.json.
	const user = reviewer || ship ? undefined : loadUserMcp();
	const contract = readSystemPrompt();
	const systemPrompt = !user || user.section === "" ? contract : `${contract.trimEnd()}${user.section}\n`;
	const skills = reviewer ? [] : absoluteDirs(SKILL_DIRS_ENV);
	// C8 (e): read roots are a ship toolchain aid; a planner never reads the variable.
	const readRoots = ship ? absoluteDirs(READ_ROOTS_ENV) : [];
	// Only this run's own snapshot root, and only when dispatch or revive set it from the current grant.
	const siblings = !ship && !reviewer && env[SIBLINGS_DIR_ENV] === join(runDir, SIBLINGS_DIR) ? [join(runDir, SIBLINGS_DIR)] : [];
	const excludePaths = ship ? implementerExclusions(env.CP_HOME ?? "", jobId) : undefined;
	// WP8 (G1): read each turn, before the app-server starts, so an invalid grant fails the turn closed.
	const ghReadOwners = !ship && !reviewer ? plannerReadOwners(env.CP_HOME ?? "") : undefined;
	const fresh = resuming ? await movedSession(worktree) : undefined;
	if (fresh !== undefined) {
		resuming = false;
		prompt = `${briefFor(jobId)}${prompt}`;
	}
	const resumed = resuming;
	const session = fresh ?? (resumed ? resumedSession(worktree) : freshSession(worktree));
	const base = resumed ? session.totals : ZERO_TOTALS;
	if (!transcript) {
		transcript = codexTranscript(reviewer ? join(runDir, "native-transcript.jsonl") : nativeTranscriptFile(runDir, jobId), { id: jobId, cwd: worktree }, model);
		write({ type: "native_transcript", transcript_file: transcript.file });
	}
	transcript.prompt(prompt, resumed);
	// Per turn, so a finished turn's abort never reaches the next; a stop or freeze keeps its aborted controller.
	if (!stopping && !freezing) abort = new AbortController();
	let result: CodexSpikeResult | undefined;
	let cli: string | undefined;
	let error: string | undefined;
	try {
		result = await runCodexSpike({
			onSubmitting: input.onSubmitting, onRecorded: input.onRecorded,
			job: {
				job_id: jobId, kind: ship ? "ship" : "research", role: ship ? "implementer" : reviewer ? "gate-reviewer" : "planner", delivery: env.CP_DELIVERY as Delivery, runDir, worktree,
				...(artifactPath ? { artifactPath } : {}), ...(excludePaths ? { excludePaths } : {}),
				...(ghReadOwners ? { ghReadOwners } : {}),
			},
			prompt, ...(env.CP_CODEX_MODEL ? { model: env.CP_CODEX_MODEL } : {}), systemPrompt, hostEnv: env, timeoutMs: RUN_TIMEOUT_MS, signal: abort.signal,
			scratchDir: session.scratch_dir, control, childEnv: { ...workerChildEnv(), ...PONYTAIL_ENV }, ...(user?.mcp.names.length ? { mcp: user.mcp } : {}), ...(skills.length > 0 ? { skillDirs: skills } : {}),
			secretFiles: workerSigning(env, worktree).secrets,
			...(readRoots.length + siblings.length > 0 ? { readRoots: [...readRoots, ...siblings] } : {}),
			...(resumed ? { resume: { threadId: session.thread_id as string, ...(session.totals ? { baseline: session.totals } : {}) } } : {}),
			...(env.CP_CODEX_HOME ? { codexHome: env.CP_CODEX_HOME } : {}), ...(env.CP_NATIVE_THINKING ? { effort: env.CP_NATIVE_THINKING } : {}),
			onMessage: (method, params) => onMessage(session, base, method, params),
			onTool,
		});
		error = result.error;
	} catch (err) {
		cli = (err as { cli?: string }).cli ?? "other";
		error = (err as Error).message;
	}
	resuming = session.thread_id !== undefined;
	const usage: CodexRunUsage = result?.usage ?? { status: "unavailable", reason: "the run did not start", cost_unknown: true };
	if (usage.status === "complete") {
		// Totals first, then message_end. A record that holds totals is updated even while codex is off: a stale
		// baseline recounts this turn on the next resume (KC4).
		if (result?.totals !== undefined && (session.totals !== undefined || persistTotals())) writeNativeSession(sessionFile, Object.assign(session, { totals: result.totals }));
		write({ type: "message_end", message: { role: "assistant", model, usage: piUsage(usage) }, usage_status: "complete", cost_unknown: true });
	} else {
		write({ type: "message_update", usage: piUsage({ input: 0, cache_read: 0, cache_write: 0, output: 0, total: 0 }) });
		write({ type: "usage_unavailable", status: usage.status });
	}
	const limit = result === undefined ? undefined : codexLimit(result);
	// Only a turn the CLI failed on the usage limit is a stop; a reached type on a finished turn blocks the next one.
	const spent = result?.turnStatus === "failed" && limit?.reached === USAGE_LIMIT;
	const stop = stopOf(result, cli === "other" ? undefined : cli) ?? (spent ? "window" : undefined);
	const clean = stop === undefined && cli === undefined && result?.outcome === "completed" && error === undefined;
	const reported = result?.report !== undefined || result?.verdict !== undefined;
	const runId = randomUUID();
	const code = codexErrorCode(result?.codexErrorInfo);
	write({
		type: "native_run", run: runId, driver: "codex", resumed, codex_version: result?.codexVersion ?? null, lockdown: result?.lockdown?.verdict ?? "unchecked",
		seen: result?.lockdown?.seen, extra: result?.lockdown?.extra, exit_code: result?.exit?.code ?? null, outcome: result?.outcome ?? "refused", report: reported,
		turn_status: result?.turnStatus ?? null, ...(code ? { error_info: code } : {}),
		usage: usage.status === "complete" ? "measured" : "unavailable", usage_status: usage.status, cost_unknown: true,
		denials: result?.denials.length ?? 0, denied: nativeDenials(result?.denials ?? []), report_refusals: result?.reportRefusals.length ?? 0,
		hook_failed: result?.hookFailed ?? false, ...(result?.bypass ? { bypass: result.bypass } : {}), ...(stop ? { stop } : {}),
		...(stop === "window" ? { window: "usage_limit", ...(limit?.resets_at === undefined ? {} : { resets_at: limit.resets_at }) } : {}),
	});
	if (limit !== undefined) {
		write({ type: OBSERVATION_EVENT, kind: "limit", reached: limit.reached, ...(limit.resets_at === undefined ? {} : { resets_at: limit.resets_at }), observed_at: Date.now() });
	} else if (clean) write({ type: OBSERVATION_EVENT, kind: "turn_ok", observed_at: Date.now() });
	say(`outcome ${result?.outcome ?? "refused"}; lockdown ${result?.lockdown?.verdict ?? "unchecked"}; report ${reported ? "accepted" : "none"}${error ? `; ${error}` : ""}`);
	return {
		reported, stopped: stop !== undefined, ...(stop ? { stop } : {}), code: 1, runId,
		settles: reported || clean,
		...(usage.status === "complete" ? { pending: { input: usage.input, output: usage.output, cache_read: usage.cache_read, cache_write: usage.cache_write, total_tokens: usage.total, cost_usd: 0 } } : {}),
	};
}

/** Queued busy sends that passed the same admission a cp_send resume passes, still claimed; none when refused. */
async function dueFollowUps(ran: Turn): Promise<string[]> {
	// Claimed before the admission await: a send queued during it waits for the next turn end, never lost.
	const queued = claimFollowUps(runDir);
	if (queued.length === 0) return [];
	if (abort.signal.aborted || stopping) return (returnClaim(runDir), []);
	const events = join(env.CP_HOME ?? "", paths.eventsFile(jobId));
	const recorded = existsSync(events) && readFileSync(events, "utf8").includes(ran.runId);
	try {
		await assertNativeResume({ home: env.CP_HOME ?? "", jobId, what: "queued follow-up", ...(ran.pending && !recorded ? { pending: ran.pending } : {}) });
	} catch (error) {
		returnClaim(runDir);
		write({ type: "native_followup_refused", count: queued.length, reason: (error as Error).message });
		return [];
	}
	return queued;
}

/** A reviewer has no teardown: its thread (D5) and scratch dir end with its one busy period, as teardown.ts's do. */
async function endReviewerSession(): Promise<void> {
	try {
		write({ type: "native_thread_deleted", ...(await deleteCodexThread({ sessionFile, hostEnv: env })) });
		write({ type: "native_scratch_removed", ...removeNativeScratch(sessionFile) });
	} catch (error) {
		say(`the reviewer's thread or scratch dir was not removed: ${(error as Error).message}`);
	}
}

/** C1: the paths the revive named; unreadable means none could be named, so the checkpoint commits nothing at all. */
function unreviewedPaths(): string[] | { error: string } {
	const file = env[NATIVE_UNREVIEWED_FILE_ENV];
	return file ? readNativeUnreviewed(file) : [];
}

/** After a frozen turn: the WIP commit (hooks off, staged-path gate) and its replies; a named stop wins and is kept. */
async function checkpointed(last: Turn | undefined): Promise<number> {
	freezing = false;
	const named = last?.stopped ? `the turn ended on a named stop (${last.stop}); nothing was checkpointed` : undefined;
	const unreviewed = named === undefined ? unreviewedPaths() : [];
	const outcome = named !== undefined ? { error: named } : !Array.isArray(unreviewed) ? unreviewed : await (async () => codexCheckpointCommit(
		{ job_id: jobId, worktree: env.CP_WORKTREE ?? "", runDir },
		{ selection: await leaseSelection(env.CP_WORKTREE ?? "", runDir), excluded: implementerExclusions(env.CP_HOME ?? "", jobId), env, unreviewed, push: env.CP_DELIVERY !== "local" },
	))().catch((error: Error) => ({ error: error.message }));
	if (named === undefined) write({ type: "native_checkpoint", ...outcome });
	for (const answer of checkpointReplies.splice(0)) answer("head" in outcome ? { success: true, data: outcome } : { success: false, ...outcome });
	if (named !== undefined) return last?.code ?? 1;
	write({ type: "agent_settled" });
	return 0;
}

/** Turns until no admitted follow-up is queued; settles when the open slot's turn reported or the last ended clean. */
async function serve(first: string | undefined, firstId?: string): Promise<number> {
	busy = true;
	let reported = false;
	let last: Turn | undefined;
	try {
		let claimed = claimFollowUps(runDir);
		// A queue-only serve that claimed nothing runs no turn: never an empty prompt.
		if (first === undefined && claimed.length === 0) return 0;
		write({ type: "agent_start" });
		let prompt: string | undefined = [...(first === undefined ? [] : [first]), ...claimed].join("\n\n");
		const envelopeFile = join(runDir, ENVELOPE_FILE);
		while (prompt !== undefined) {
			// A refusal before submission returns the claim. An uncertain provider write must not be replayed.
			const input = nativeInput(runDir, firstId, write);
			const ran = await turn(prompt, input).catch((error: unknown) => {
				returnClaim(runDir);
				throw error;
			});
			firstId = undefined;
			reported ||= ran.reported;
			last = ran;
			if (!input.finishClaim()) break;
			// A named stop takes no queued follow-up: another turn would be the nudge the stop forbids.
			claimed = ran.stopped || freezing ? [] : await dueFollowUps(ran);
			// A queued turn owes its own report: the parent intakes the filed one and reopens the slot first.
			const slot = await slotForQueuedTurn(reportSlot, { runDir, envelopeFile, claimed, halted: () => stopping || freezing, write });
			claimed = slot.claimed;
			if (slot.reopened && claimed.length > 0) reported = reportedNow = false;
			// A checkpoint during the admission or slot await: the claim goes back and the freeze ends the loop.
			if (freezing && claimed.length > 0) claimed = (returnClaim(runDir), []);
			prompt = claimed.length > 0 ? claimed.join("\n\n") : undefined;
		}
	} finally {
		if (reviewer) await endReviewerSession();
		busy = false;
	}
	if (freezing) return checkpointed(last);
	if (!reported && !last?.settles) return last?.code ?? 1;
	write({ type: "agent_settled" });
	return 0;
}

/** Starts `serve`; a run that fails or ends non-zero exits the worker. `first` undefined runs the queue alone. */
function begin(first: string | undefined, firstId?: string): void {
	run = serve(first, firstId).catch((error: unknown) => {
		if (resuming) write({ type: "native_resume_failed", reason: (error as Error).message });
		freezing = false;
		for (const answer of checkpointReplies.splice(0)) answer({ success: false, error: `the turn failed before a checkpoint: ${(error as Error).message}` });
		say(`refused: ${(error as Error).message}`);
		return 1;
	});
	// A late ok that landed after this serve's last queue check is honoured once it settles.
	void run.then((code) => (code !== 0 ? process.exit(code) : lateOwed ? lateQueuedTurn() : undefined));
}

/** Idle again with no turn begun: a late ok owed meanwhile has no serve to re-check it, so it is re-checked here. */
function idleAgain(): void {
	busy = false;
	if (lateOwed) lateQueuedTurn();
}

/** A late `ok` after a slot timeout: the slot is open, so the requeued follow-ups run once admitted again. */
function lateQueuedTurn(): void {
	if (stopping) return;
	if (busy) return void (lateOwed = true);
	lateOwed = false;
	try {
		if (queuedFollowUps(runDir).length === 0) return;
	} catch (error) {
		return void write({ type: "native_followup_refused", count: 0, reason: (error as Error).message });
	}
	busy = true;
	admitting = true;
	void assertNativeResume({ home: env.CP_HOME ?? "", jobId, what: "queued follow-up" }).then(
		() => {
			admitting = false;
			const count = !stopping && !freezing ? queuedFollowUps(runDir).length : 0;
			if (count > 0) {
				reportedNow = false;
				write({ type: "native_report_slot_late", count });
				return begin(undefined);
			}
			idleAgain();
		},
		(error: unknown) => {
			admitting = false;
			write({ type: "native_followup_refused", count: queuedFollowUps(runDir).length, reason: (error as Error).message });
			idleAgain();
		},
	).catch((error: unknown) => {
		// An unreadable queue: named, never a silent idle.
		busy = false;
		write({ type: "native_followup_refused", count: 0, reason: (error as Error).message });
	});
}

/** Queues a steer the CLI refused, unless this busy period already reported: then it fails with nothing queued. */
function queueSteer(message: string, reply: (body: Record<string, unknown>) => void, messageId?: string): void {
	if (reportedNow) {
		return reply({ success: false, error: `${jobId}: ${STEER_AFTER_REPORT}. Send it again to start a new turn.` });
	}
	try {
		enqueueFollowUp(runDir, message, messageId);
	} catch (error) {
		return reply({ success: false, error: `${jobId}: the steer was not queued (${(error as Error).message})` });
	}
	reply({ success: true, data: { disposition: "queued" } });
}

/** C2b: `steered` only on the CLI's ack; `-32600` or no live turn queues; any other error fails, nothing queued. */
function steer(message: string, reply: (body: Record<string, unknown>) => void, messageId?: string): void {
	const live = control.steer;
	if (live === undefined) return queueSteer(message, reply, messageId);
	live(message).then((answer) => {
		if (!answer.steered) return queueSteer(message, reply, messageId);
		transcript?.steer(message);
		write({ type: "native_steered", message_id: messageId, turn_id: answer.turnId });
		reply({ success: true, data: { disposition: "steered" } });
	}, (error: unknown) => reply({ success: false, error: `${jobId}: the steer was not delivered (${(error as Error).message}); nothing was queued` }));
}

function command(line: string): void {
	let request: { id?: unknown; type?: unknown; message?: unknown; message_id?: unknown; for?: unknown; ok?: unknown; error?: unknown };
	try {
		request = JSON.parse(line) as typeof request;
	} catch {
		return;
	}
	const reply = (body: Record<string, unknown>) => write({ type: "response", id: request.id, command: request.type, ...body });
	if (request.type === "get_state") return reply({ success: true, data: { sessionId: jobId, sessionFile } });
	if (request.type === "report_slot") {
		const waited = reportSlot.answer(String(request.for), { ok: request.ok, error: request.error });
		return reply(waited ? { success: true } : { success: false, error: `${jobId}: no report-slot request ${String(request.for)} is pending` });
	}
	if (request.type === "checkpoint") {
		if (!ship) return reply({ success: false, error: codexDoorRefusal(jobId, "checkpoint") });
		if (!busy) return reply({ success: false, error: `${jobId}: the native worker is idle; there is no turn to checkpoint` });
		// No turn runs yet: a freeze set now would outlive a refused admission and abort the next turn.
		if (admitting) return reply({ success: false, error: `${jobId}: a resume admission is pending; no turn to checkpoint yet` });
		// serve() awaits the run's own stop sequence, commits the WIP, answers with the head and settles idle.
		freezing = true;
		checkpointReplies.push(reply);
		abort.abort();
		return;
	}
	const message = typeof request.message === "string" ? request.message : undefined;
	const messageId = typeof request.message_id === "string" ? request.message_id : undefined;
	if (message !== undefined && busy && request.type === "steer") return steer(message, reply, messageId);
	if (message !== undefined && busy && (request.type === "prompt" || request.type === "follow_up")) {
		try {
			enqueueFollowUp(runDir, message, messageId);
		} catch (error) {
			return reply({ success: false, error: `${jobId}: the follow-up was not queued (${(error as Error).message})` });
		}
		return reply({ success: true, data: { disposition: "queued" } });
	}
	if (message !== undefined && request.type === "prompt") {
		// Admission holds the door: a prompt arriving meanwhile queues; a refusal is the reply and no turn starts.
		busy = true;
		admitting = true;
		reportedNow = false;
		const start = () => {
			admitting = false;
			reply({ success: true, data: { disposition: resuming ? "resuming" : "started" } });
			begin(message, messageId);
		};
		void startIdlePrompt({ home: env.CP_HOME ?? "", jobId, resumed: resuming }, start).then((refused) => {
			if (refused === undefined) return;
			admitting = false;
			say(refused);
			reply({ success: false, error: refused });
			idleAgain();
		});
		return;
	}
	reply({ success: false, error: `${jobId}: the Codex worker takes no ${String(request.type)} while idle; send a prompt` });
}

/** Stdin end or SIGTERM aborts a live run; the exit waits for the run's own stop sequence (scope kill included). */
async function stop(): Promise<void> {
	stopping = true;
	abort.abort();
	process.exit(run === undefined ? 0 : await run);
}

createInterface({ input: process.stdin }).on("line", command).on("close", () => void stop());
process.on("SIGTERM", () => void stop());
