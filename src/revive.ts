/**
 * `cp_revive` — relaunch (never "reattach") a fresh child bound to a dead
 * job's worktree, lease, model and session file.
 *
 * This is the mechanism `docs/contracts.md`'s `revivable` outcome always
 * promised and never had (cp-0hj / cp-8km). Everything here follows from the
 * spike that resolved the blocking unknown behind it:
 *
 *  - pi never resumes an interrupted turn on its own (no events until
 *    prompted) and repairs a dangling tool call at request-assembly time with
 *    a synthetic `isError: true` result the model will believe, whether or
 *    not the tool actually completed. Revival must never hide that from the
 *    operator (Constraint 9).
 *  - Two processes on one session file fork the transcript silently. A pid
 *    that is still alive is refused, re-probed at revive time rather than
 *    trusted from a startup classification (Constraint 8).
 *  - `--model` on resume silently overrides the session's model and can drop
 *    or flatten restored thinking blocks. Revival always passes the recorded
 *    model, profile and thinking level explicitly (Constraint 10).
 *  - A revived worker resumes idle; nothing is sent as part of revival
 *    (Constraint 6). The operator's own `cp_send` is the first turn.
 *
 * New in this pass: the session-resume spike said nothing about the
 * *repository*. A ship job killed mid-`git rebase` leaves `.git/rebase-merge`
 * behind, and resuming its session does not clean that up — the revived
 * worker would carry on believing the tree is what its transcript describes.
 * So before a plan is offered, the worktree itself is inspected; an
 * in-progress rebase/merge/cherry-pick, a detached HEAD or uncommitted
 * changes each refuse revival with the exact state named, rather than
 * silently handing an unproven worktree back to a resumed conversation.
 */

import { resolveFeatureInputs } from "./feature-outputs.ts";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { type Failure, type FleetRecord, isScriptFleetRecord, isoTimestamp, paths, type Role, type ThinkingLevel } from "./contracts.ts";
import { NATIVE_UNREVIEWED_FILE_ENV, nativeDoorRefusal, nativeReviveBase, nativeReviveRefusal, sendNativeRevive, writeNativeUnreviewed } from "./drivers/claude-followup.ts";
import { observeNative } from "./native-availability-observer.ts";
import { holdNativeSlot } from "./dispatch-driver.ts";
import { nativeBaseEnv, NativeDriverError, nativeThinkingEnv } from "./drivers/claude.ts";
import { nativeDriverSpec } from "./drivers/registry.ts";
import { projectBaseBranch } from "./forge-runtime.ts";
import type { NativeDriver } from "./worker-driver.ts";
import { type FleetStore, isPidAlive } from "./fleet.ts";
import { loadProfile } from "./profiles.ts";
import { prepareBoundHooks, recordedPrReentry } from "./pr-bind.ts";
import { type ModelProbe, RoutingError } from "./routing.ts";
import { relaunchRoute, type RelaunchRoute } from "./reroute.ts";
import { readEventLog } from "./run-artifacts.ts";
import type { RunRegistry } from "./runs.ts";
import { type CarriedBounds, resolveJobHardBounds } from "./bounds.ts";
import { attachWorkerObservers, type WorkerObserverOptions } from "./dispatch.ts";
import type { WorkerManager } from "./worker-manager.ts";
import { prepareRelaunchWorkspace } from "./workspace.ts";
import { readCheckpoint } from "./checkpoint-ref.ts";
import { policyBlockedRefusal, sessionPolicyBlocked } from "./worker-session-policy.ts";
import { resolveJobSkills } from "./job-skills.ts";
import type { ResolvedSkill } from "./viewer/skill-catalog.ts";
import type { MandateStore } from "./mandate.ts";
import type { ProjectRegistry } from "./projects.ts";
import { refreshSiblings, writeSiblingsNote } from "./sibling-checkouts.ts";

export class ReviveError extends Error {}

export const REVIVE_REFUSAL_CODES = [
	"not_found",
	"not_revivable_phase",
	"session_missing",
	"worker_already_live",
	"pid_alive",
	"worktree_missing",
	"repo_operation_in_progress",
	"tool_child_alive",
	"repo_detached_head",
	"envelope_unresolved",
	"session_policy_blocked",
	"session_scan_failed",
	"skill_unresolved",
	"model_unrouted",
	"route_refused",
	"native_refused",
	"native_waiting",
	"worktree_unreadable",
] as const;
export type ReviveRefusalCode = (typeof REVIVE_REFUSAL_CODES)[number];

export interface ReviveRefusal {
	ok: false;
	job_id: string;
	code: ReviveRefusalCode;
	message: string;
	/** `native_waiting`: the CLI whose capacity the revive waits for. */
	driver?: NativeDriver;
}

/** The interrupted tool call, read from the session leaf (spike Evidence S9). */
export interface InterruptedTool {
	name: string;
	arguments: unknown;
	toolCallId: string;
}

export interface RevivePlan {
	ok: true;
	job_id: string;
	session_file: string;
	worktree: string;
	model: string;
	profile: string;
	role: Role;
	thinking?: ThinkingLevel;
	/**
	 * The tool call in flight when the worker died, when one is on the leaf.
	 * `cp_revive` must show this to the operator before it spawns anything
	 * (Constraint 9): a revived worker believes this call produced no result,
	 * whether or not it actually completed.
	 */
	interruptedTool?: InterruptedTool;
	/**
	 * Uncommitted changes were sitting in the worktree at plan time. This is the
	 * ordinary shape of a ship job mid-work — refusing on it would make revival
	 * useless for the exact case it exists for — so it is surfaced to the
	 * operator rather than refused. An in-progress rebase/merge/cherry-pick or a
	 * detached HEAD are the actual hazards (see the refusal codes) and still
	 * refuse outright.
	 */
	worktreeDirty: boolean;
	/**
	 * Set when this plan continues a `phase: failed` job on its original lease
	 * (operator continuation or bounded recovery): the failure being continued.
	 */
	continuesFailure?: Failure;
	/**
	 * cp-mub7: the failed job still has a registered (stale) worker in this
	 * process; `revive` shuts it down before spawning on the session file.
	 */
	closesWorker?: true;
	/** t3code adoption 7: the dispatch-time checkpoint ref and its sha (absent when the ref is gone). Never restored. */
	checkpoint?: { ref: string; sha?: string };
	/** The record's operator-named skills, re-resolved by name at plan time. */
	skills?: ResolvedSkill[];
	/** R1 D2: the picked attempt this respawn replays (its model, driver and effort; no new pick is spent). */
	replayedPick?: string;
	/** C7b (C1, RR1): uncommitted paths a Codex implementer's run left when picp killed it (stop lockdown). */
	unreviewedChanges?: string[];
}

export type RevivePlanResult = RevivePlan | ReviveRefusal;

/**
 * `recovering: true` is the one door `BoundedRecovery` uses (cur.4.2 review,
 * finding 1): it lets `plan`/`revive` act on a job `FailureAnnouncer.fail` has
 * already moved to `phase: failed`, because `fail` runs first (synchronously,
 * before `shutdown`/any close-observer race) and bounded recovery's own hooks
 * run after that write completes. Nobody else should set it \u2014 `cp_revive`
 * and `/cp-revive` never do.
 *
 * `continueFailed: true` is the operator's explicit door (cp_revive
 * `continue_failed`, `/cp-revive <id> --continue-failed`): continue a failed
 * job on its original session, worktree and lease instead of a takeover job.
 * Same refusal ladder; journaled as `continuation: "operator"`, distinct from
 * bounded recovery, and never touches the automatic attempt counter.
 */
export interface RevivePlanOptions {
	recovering?: boolean;
	continueFailed?: boolean;
	/** A native bounded recovery: planned as a plain revive, journaled as `continuation: "bounded_recovery"`. */
	nativeRecovery?: boolean;
	/** A quota continuation resumes the interrupted round's caps (src/quota-continuation.ts). */
	carriedBounds?: CarriedBounds;
}

export interface ReviveResult {
	job_id: string;
	pid: number;
	session_file: string;
	model: string;
	interruptedTool?: InterruptedTool;
	worktreeDirty: boolean;
	continuedFailure?: Failure;
	/** N3c: a native worker is not idle; it resumed its Claude session (Codex thread) with picp's revive prompt. */
	nativeResumed?: true;
	nativeDriver?: NativeDriver;
	unreviewedChanges?: string[];
}

export type GitRunner = (
	cwd: string,
	args: readonly string[],
) => Promise<{ status: number | null; stdout: string; stderr: string }>;

export interface WorktreeState {
	dirty: boolean;
	detachedHead: boolean;
	inProgressOp?: "rebase" | "merge" | "cherry-pick";
	clean: boolean;
}

export interface ReviverOptions {
	/** Command post home; run dirs and profiles are resolved from here. */
	home: string;
	profilesDir: string;
	fleet: FleetStore;
	manager: WorkerManager;
	runs: RunRegistry;
	/** Wired identically to Dispatcher, so observation can never diverge. */
	intake?: WorkerObserverOptions["intake"];
	failures?: WorkerObserverOptions["failures"];
	settle?: WorkerObserverOptions["settle"];
	bounds?: WorkerObserverOptions["bounds"];
	onUsage?: WorkerObserverOptions["onUsage"];
	isPidAlive?: (pid: number) => boolean;
	/** The child pids of a pid (default: `childPids`, Linux procfs). Test hook. */
	childPids?: (pid: number) => number[];
	fileExists?: (path: string) => boolean;
	git?: GitRunner;
	now?: () => Date;
	/** 4b-1/PR-B: free another held author's spawn slot (a release) or, with `driver`, CLI slot (its id). */
	makeRoom?: (jobId: string, role: Role, driver?: NativeDriver) => Promise<(() => void) | string | undefined>;
	/** 4b-1: this job's process was stopped by HeldRelease; its revival journals `continuation: "held_release"`. */
	released?: (jobId: string) => boolean;
	/** pi's agent dir for skill re-resolution; tests pass a scratch dir. */
	skillAgentDir?: string;
	/** The live availability probe a resumed pi worker's model is checked against (absent: always available). */
	probe?: () => ModelProbe;
	mandates?: MandateStore; // the grant selected at revive time decides sibling snapshots
	registry?: Pick<ProjectRegistry, "get" | "pathOf" | "originUrl">; // sibling clones; absent: every sibling unregistered
}

async function safely(fn: () => Promise<unknown>): Promise<void> {
	try {
		await fn();
	} catch {
		// Cleanup failures must never mask the original error.
	}
}

async function defaultGit(
	cwd: string,
	args: readonly string[],
): Promise<{ status: number | null; stdout: string; stderr: string }> {
	const { execFile } = await import("node:child_process");
	return new Promise((resolvePromise) => {
		execFile("git", [...args], { cwd, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
			const code = (error as NodeJS.ErrnoException | null)?.code;
			const status = typeof code === "number" ? code : error ? 1 : 0;
			resolvePromise({ status, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
		});
	});
}

/**
 * Is the worktree safe to hand back to a resumed conversation? A revived
 * worker resumes idle (Constraint 6) and its transcript says nothing about
 * what happened to the repository while it was dead — so any of these three
 * states is a hazard the operator must resolve first, not something a
 * silently-resumed conversation should discover on its own.
 */
export async function inspectWorktree(worktree: string, git: GitRunner = defaultGit): Promise<WorktreeState> {
	const status = await git(worktree, ["status", "--porcelain"]);
	const dirty = status.status === 0 && status.stdout.trim().length > 0;
	const symbolic = await git(worktree, ["symbolic-ref", "-q", "HEAD"]);
	const detachedHead = symbolic.status !== 0;

	let inProgressOp: WorktreeState["inProgressOp"];
	const gitDirResult = await git(worktree, ["rev-parse", "--git-dir"]);
	if (gitDirResult.status === 0) {
		const raw = gitDirResult.stdout.trim();
		const gitDir = raw.length > 0 ? (isAbsolute(raw) ? raw : join(worktree, raw)) : undefined;
		if (gitDir) {
			if (existsSync(join(gitDir, "rebase-merge")) || existsSync(join(gitDir, "rebase-apply"))) {
				inProgressOp = "rebase";
			} else if (existsSync(join(gitDir, "MERGE_HEAD"))) {
				inProgressOp = "merge";
			} else if (existsSync(join(gitDir, "CHERRY_PICK_HEAD"))) {
				inProgressOp = "cherry-pick";
			}
		}
	}

	return { dirty, detachedHead, inProgressOp, clean: !dirty && !detachedHead && !inProgressOp };
}

const UNREVIEWED_NAMED_MAX = 20;

/**
 * C7b (C1, RR1): with a dead hook one rule-approved command can write the worktree before picp kills the run. When a
 * Codex implementer's last run stopped on `lockdown`, its uncommitted paths are named before any relaunch.
 */
async function lockdownChanges(home: string, record: FleetRecord, git: GitRunner): Promise<{ paths: string[] } | { failed: string } | undefined> {
	if (isScriptFleetRecord(record) || record.worker.driver !== "codex" || record.worker.role !== "implementer") return undefined;
	let stop: unknown = "lockdown";
	try {
		stop = (readEventLog(home, record.job_id).filter((event) => event.type === "native_run").at(-1)?.payload as { stop?: unknown } | undefined)?.stop;
	} catch {
		// An unreadable log cannot clear the run: the paths are named.
	}
	if (stop !== "lockdown") return undefined;
	const status = await git(record.worktree, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"]);
	// C8 (a): unnamed dirt fails closed; the caller refuses the revive.
	if (status.status !== 0) return { failed: status.stderr.trim().slice(0, 200) || "git status exited non-zero" };
	const paths = status.stdout.split("\0").filter((entry) => entry.length > 3).map((entry) => entry.slice(3));
	return paths.length > 0 ? { paths } : undefined;
}

const namedPaths = (paths: readonly string[]): string =>
	paths.slice(0, UNREVIEWED_NAMED_MAX).join(", ") + (paths.length > UNREVIEWED_NAMED_MAX ? `, and ${paths.length - UNREVIEWED_NAMED_MAX} more` : "");

/** What the revived Codex implementer is told after the revive prompt: the paths, and that none is committed unread. */
export function unreviewedChangesNote(paths: readonly string[]): string {
	return `picp killed your previous run (a lockdown stop: a dead hook or a tool it was never asked about), and these uncommitted ` +
		`paths in the worktree were never reviewed: ${namedPaths(paths)}. Before anything else, inspect each one (git status, git diff, ` +
		"cat); delete or restore (`git show HEAD:<path> > <path>`) every change you did not make on purpose. git_commit commits " +
		"every change, so never call it before these are reviewed.";
}

interface SessionEntry {
	type?: string;
	message?: { role?: string; toolCallId?: string; content?: unknown };
}

/**
 * The interrupted tool call, if the session's leaf is a dangling one (spike
 * Evidence S1, S9): an assistant message whose last `toolCall` has no matching
 * `toolResult` entry after it. Best-effort and read-only; a session this
 * cannot parse yields no tool rather than a thrown error, since this is
 * operator-facing context, not a gate.
 */
export function readInterruptedTool(sessionFile: string, fileExists: (path: string) => boolean = existsSync): InterruptedTool | undefined {
	if (!fileExists(sessionFile)) return undefined;
	let lines: string[];
	try {
		lines = readFileSync(sessionFile, "utf8")
			.split("\n")
			.filter((line) => line.trim().length > 0);
	} catch {
		return undefined;
	}
	const resolvedToolCallIds = new Set<string>();
	for (const line of lines) {
		let entry: SessionEntry;
		try {
			entry = JSON.parse(line) as SessionEntry;
		} catch {
			continue;
		}
		if (entry.type === "message" && entry.message?.role === "toolResult" && typeof entry.message.toolCallId === "string") {
			resolvedToolCallIds.add(entry.message.toolCallId);
		}
	}
	for (let index = lines.length - 1; index >= 0; index -= 1) {
		let entry: SessionEntry;
		try {
			entry = JSON.parse(lines[index] as string) as SessionEntry;
		} catch {
			continue;
		}
		if (entry.type !== "message" || entry.message?.role !== "assistant") continue;
		const content = Array.isArray(entry.message.content) ? (entry.message.content as unknown[]) : [];
		for (const item of content) {
			const call = item as { type?: string; id?: string; name?: string; arguments?: unknown };
			if (call?.type === "toolCall" && typeof call.id === "string" && !resolvedToolCallIds.has(call.id)) {
				return { name: call.name ?? "unknown", arguments: call.arguments, toolCallId: call.id };
			}
		}
		// The most recent assistant message resolved (or held no tool call at
		// all): whatever ended the session, it was not a dangling tool call.
		return undefined;
	}
	return undefined;
}

function refuse(jobId: string, code: ReviveRefusalCode, message: string): ReviveRefusal {
	return { ok: false, job_id: jobId, code, message };
}

/**
 * The direct children of `pid`, read from Linux `/proc/<pid>/task/<tid>/children`.
 * No procfs, an unknown pid or a thread that exits mid-read yields fewer pids,
 * never a throw. Read-only: nothing here signals a process.
 * ponytail: direct children of the stored pid only — an exited worker's children
 * are reparented and no longer attributable to it; a stored tool pid would be the upgrade.
 */
export function childPids(pid: number): number[] {
	let tasks: string[];
	try {
		tasks = readdirSync(`/proc/${pid}/task`);
	} catch {
		return [];
	}
	const children = new Set<number>();
	for (const tid of tasks) {
		let text: string;
		try {
			text = readFileSync(`/proc/${pid}/task/${tid}/children`, "utf8");
		} catch {
			continue; // this thread exited between the two reads
		}
		for (const token of text.trim().split(/\s+/)) {
			const child = Number(token);
			if (Number.isInteger(child) && child > 0) children.add(child);
		}
	}
	return [...children];
}

/**
 * A failed job whose envelope slot is in a state a resumed worker cannot report
 * through: an envelope intake never accepted (the worker is told "already
 * filed") or the worker's own rejection record (the next intake fails the job
 * again). Neither is silently overwritten \u2014 the operator resolves it by hand.
 * An ACCEPTED envelope is fine: `cp_send` supersedes it (src/supersede.ts).
 */
function unresolvedEnvelope(home: string, record: FleetRecord, fileExists: (path: string) => boolean): string | undefined {
	const envelope = join(home, paths.envelopeFile(record.job_id));
	if (record.reported_at === undefined && fileExists(envelope)) return `an envelope intake never accepted sits at ${envelope}`;
	const rejected = join(home, paths.runDir(record.job_id), "envelope-rejected.json");
	if (fileExists(rejected)) return `the worker's envelope rejection record sits at ${rejected}`;
	return undefined;
}

export class Reviver {
	readonly #options: ReviverOptions;

	constructor(options: ReviverOptions) {
		this.#options = options;
	}

	/**
	 * Pure(ish): decides whether `jobId` can be revived, re-checking every fact
	 * against the world right now rather than trusting a startup classification
	 * (Constraint 8). Never spawns anything.
	 */
	async plan(jobId: string, options?: RevivePlanOptions): Promise<RevivePlanResult> {
		const record = this.#options.fleet.get(jobId);
		if (!record) return refuse(jobId, "not_found", `no fleet record for ${jobId}`);
		if (isScriptFleetRecord(record)) return refuse(jobId, "not_revivable_phase", `${jobId} is a script job; an unobserved exit cannot be replayed`);
		const native = record.worker?.driver !== undefined;
		if (native && options?.recovering) {
			return refuse(jobId, "native_refused", nativeDoorRefusal(jobId, "bounded recovery", nativeDriverSpec(record.worker.driver as NativeDriver).label));
		}
		// J7: a native continue_failed is the plain native revive (its event records continue_failed_as_revive).
		if (native && options?.continueFailed) options = { ...options, continueFailed: false };
		if (record.phase === "awaiting_merge") {
			return refuse(jobId, "not_revivable_phase", `${jobId} is parked awaiting a team merge: no lease, and ${record.worktree} is history — ` +
				`cp_send ${jobId} resumes it on a fresh lease of ${record.branch}, never a revive on the old path`);
		}
		// A native job that crashed or ended unreported failed on its observed exit; a plain revive resumes its session.
		const revivablePhases: readonly typeof record.phase[] = native || options?.recovering || options?.continueFailed
			? ["held", "waiting", "failed"]
			: ["held", "waiting"];
		if (!revivablePhases.includes(record.phase)) {
			return refuse(
				jobId,
				"not_revivable_phase",
				options?.recovering
					? `${jobId} is ${record.phase}; a bounded recovery attempt only revives a held, waiting or (its own just-failed) job`
					: record.phase === "failed"
						? `${jobId} is failed (${record.failure?.class ?? "no class recorded"}); continue it on its original lease with ` +
							`cp_revive ${jobId} continue_failed:true (plan first) \u2014 never a takeover job or a fresh dispatch`
						: `${jobId} is ${record.phase}; only a held, waiting or (with continue_failed) failed job with a dead worker is revivable` +
							(record.phase === "done" ? recordedPrReentry(this.#options.home, record) : ""),
			);
		}

		const fileExists = this.#options.fileExists ?? existsSync;
		if (record.phase === "failed" && options?.continueFailed) {
			const unresolved = unresolvedEnvelope(this.#options.home, record, fileExists);
			if (unresolved) {
				return refuse(
					jobId,
					"envelope_unresolved",
					`${jobId}: ${unresolved} \u2014 a continued worker could not report through it. Nothing was moved; ` +
						"inspect it and move it aside by hand, then retry.",
				);
			}
		}
		if (!fileExists(record.worker.session_file)) {
			return refuse(
				jobId,
				"session_missing",
				`${jobId}'s session file ${record.worker.session_file || "(none recorded)"} is gone \u2014 there is nothing to revive from`,
			);
		}

		// P2: never resume a transcript the summarizer marked policy-blocked; checked before any shutdown or spawn.
		let policyBlocked: boolean;
		try {
			policyBlocked = await sessionPolicyBlocked(record.worker.session_file);
		} catch (error) {
			return refuse(jobId, "session_scan_failed", `${(error as Error).message}. Nothing was spawned; surface it and keep the lease.`);
		}
		if (policyBlocked) return refuse(jobId, "session_policy_blocked", policyBlockedRefusal(jobId, record.worker.session_file));
		// P6: never resume on a model routing.json does not route; R1 D2: a picked job replays its pick. Resolved before
		// any native slot is reserved (below), so a refused route spends none.
		let route: RelaunchRoute;
		try {
			route = relaunchRoute({ home: this.#options.home, record: { ...record, worker: record.worker }, ...(this.#options.probe ? { probe: this.#options.probe() } : {}), where: `the respawn of ${jobId} on its recorded model` });
		} catch (error) {
			if (!(error instanceof RoutingError) || !error.refusal) throw error;
			if (error.refusal === "unrouted") return refuse(jobId, "model_unrouted", `${error.message} Nothing was spawned: add the model to a rubric row and retry, or tear the job down and re-dispatch.`);
			return refuse(jobId, "route_refused", `${error.message} Nothing was spawned.`);
		}
		const nativeRefusal = native ? await nativeReviveRefusal(this.#options.home, jobId, record.worker.session_file) : undefined;
		// cp-912x R4: a full CLI is a wait on that same CLI (the caller queues it), never a refusal into another one.
		if (nativeRefusal?.full) return { ...refuse(jobId, "native_waiting", nativeRefusal.why), driver: nativeRefusal.full };
		if (nativeRefusal) return refuse(jobId, "native_refused", nativeRefusal.why);

		// cp-mub7: a failed job's registered worker is stale, not live work — the
		// job is already failed, and cp_send refuses it for that reason and points
		// here. The operator's continue_failed door closes it instead of refusing,
		// or the two tools send the caller in a circle. Only this door: bounded
		// recovery waits out the bound path's own shutdown.
		const registered = this.#options.manager.get(jobId);
		const closesWorker =
			registered !== undefined && record.phase === "failed" && options?.continueFailed === true && !options.recovering;
		if (registered && !closesWorker) {
			return refuse(
				jobId,
				"worker_already_live",
				`${jobId} already has a live worker registered in this process \u2014 nothing to revive`,
			);
		}

		const alive = this.#options.isPidAlive ?? isPidAlive;
		// A tool subprocess can still be changing the worktree (docs/contracts.md
		// §Revival). Checked before `pid_alive` so bounded recovery can stand down on
		// it without spending its one attempt (src/recovery.ts). The stored pid only.
		const liveChildren = alive(record.worker.pid)
			? (this.#options.childPids ?? childPids)(record.worker.pid).filter((child) => alive(child))
			: [];
		if (liveChildren.length > 0) {
			return refuse(
				jobId,
				"tool_child_alive",
				`${jobId}'s pid ${record.worker.pid} has live child process(es) ${liveChildren.join(", ")} \u2014 a tool it ` +
					`started may still be changing ${record.worktree}, and a revived worker would be told that call failed. ` +
					"Nothing was signalled; wait for those pids to exit (or stop them yourself), then retry.",
			);
		}
		const ownPid = closesWorker && registered?.worker.pid === record.worker.pid;
		if (!ownPid && alive(record.worker.pid)) {
			return refuse(
				jobId,
				"pid_alive",
				`${jobId}'s pid ${record.worker.pid} is still alive \u2014 reviving now would put two processes on ` +
					`${record.worker.session_file}, which forks the transcript silently and neither can see the other's ` +
					"branch. Investigate the live process first (it may be reachable from another session).",
			);
		}

		if (!existsSync(record.worktree)) {
			return refuse(jobId, "worktree_missing", `${jobId}'s worktree ${record.worktree} is gone \u2014 nothing to revive into`);
		}

		const git = this.#options.git ?? defaultGit;
		const worktreeState = await inspectWorktree(record.worktree, git);
		if (worktreeState.inProgressOp) {
			return refuse(
				jobId,
				"repo_operation_in_progress",
				`${record.worktree} has a ${worktreeState.inProgressOp} in progress \u2014 resuming the session now would hand ` +
					"control back to a worker whose transcript says nothing about it. Finish or abort the " +
					`${worktreeState.inProgressOp} by hand, then retry.`,
			);
		}
		if (worktreeState.detachedHead) {
			return refuse(
				jobId,
				"repo_detached_head",
				`${record.worktree} is on a detached HEAD, not ${record.branch} \u2014 inspect and fix the checkout before reviving.`,
			);
		}

		// Operator-named skills are re-resolved by name: a directory is never trusted from the record.
		const skills = resolveJobSkills(record.skills?.map((s) => s.name), { home: this.#options.home, agentDir: this.#options.skillAgentDir, role: record.worker.role });
		if (!skills.ok) return refuse(jobId, "skill_unresolved", `${skills.error} — reinstall it, or tear the job down and re-dispatch without it`);
		const interruptedTool = readInterruptedTool(record.worker.session_file, fileExists);
		// t3code adoption 7: shown, never restored. A missing ref does not refuse.
		const checkpointSha = record.checkpoint_ref ? await readCheckpoint(git, record.worktree, record.checkpoint_ref) : undefined;
		const unreviewed = await lockdownChanges(this.#options.home, record, git);
		if (unreviewed && "failed" in unreviewed) {
			return refuse(jobId, "worktree_unreadable", `the last Codex run of ${jobId} was killed (stop lockdown) and git status failed in ` +
				`${record.worktree} (${unreviewed.failed}), so its uncommitted paths cannot be named. Nothing was spawned or committed; ` +
				"fix the checkout and retry, or cp_teardown.");
		}
		return {
			ok: true,
			job_id: jobId,
			session_file: record.worker.session_file,
			worktree: record.worktree,
			model: route.model,
			...(route.replayedPick ? { replayedPick: route.replayedPick } : {}),
			profile: record.worker.profile,
			role: record.worker.role,
			worktreeDirty: worktreeState.dirty,
			...(route.thinking ? { thinking: route.thinking } : {}),
			...(interruptedTool ? { interruptedTool } : {}),
			...(record.phase === "failed" && record.failure ? { continuesFailure: record.failure } : {}),
			...(closesWorker ? { closesWorker: true as const } : {}),
			...(record.checkpoint_ref ? { checkpoint: { ref: record.checkpoint_ref, ...(checkpointSha ? { sha: checkpointSha } : {}) } } : {}),
			...(skills.skills.length ? { skills: skills.skills } : {}),
			...(unreviewed ? { unreviewedChanges: unreviewed.paths } : {}),
		};
	}

	/**
	 * Relaunch a fresh child on the plan's session file. Sends nothing
	 * (Constraint 6): the process lands idle, which is what a resumed `pi
	 * --mode rpc --session <file>` does anyway (spike Evidence S3). Registers
	 * with `WorkerManager` before any fleet write, and rolls the spawn back if
	 * the fleet patch fails, so a crash mid-revival can never leave a live
	 * worker the fleet does not know about (symmetric with `Dispatcher#dispatch`).
	 */
	revive(jobId: string, options?: RevivePlanOptions): Promise<ReviveResult> {
		return holdNativeSlot(this.#options.home, jobId, () => this.#revive(jobId, options));
	}

	async #revive(jobId: string, options?: RevivePlanOptions): Promise<ReviveResult> {
		let plan = await this.plan(jobId, options);
		// PR-B: a full CLI releases one reported, held, idle author on it once, then plans again on the freed slot.
		const role = this.#options.fleet.get(jobId)?.worker?.role;
		if (!plan.ok && plan.code === "native_waiting" && plan.driver && role && typeof (await this.#options.makeRoom?.(jobId, role, plan.driver)) === "string") {
			plan = await this.plan(jobId, options);
		}
		if (!plan.ok) {
			const message = `cannot revive ${jobId} (${plan.code}): ${plan.message}`;
			throw plan.driver ? new NativeDriverError(message, "occupied", plan.driver) : new ReviveError(message);
		}
		const record = this.#options.fleet.require(jobId);
		// Only `recovering` or `continueFailed` let a failed record through `plan`.
		const continuing = record.phase === "failed";
		const now = this.#options.now ?? (() => new Date());
		const profile = loadProfile(this.#options.profilesDir, plan.profile);

		// cp-mub7: two processes on one session file fork it — the stale worker goes first.
		if (plan.closesWorker) await this.#options.manager.shutdown(jobId);
		const restoring = !continuing && this.#options.released?.(jobId) === true;
		const reservation = await this.#options.makeRoom?.(jobId, plan.role).then((made) => (typeof made === "function" ? made : undefined));
		let managed: ReturnType<WorkerManager["spawn"]>;
		let siblings: Awaited<ReturnType<typeof refreshSiblings>> = { env: {} };
		try {
			const selected = this.#options.mandates?.selection("dispatch", { jobId, project: record.project, kind: record.kind }, this.#options.fleet.read().jobs);
			siblings = await refreshSiblings({ home: this.#options.home, jobId, kind: record.kind, project: record.project, grant: selected?.at.standing === "permit" ? selected.grant : undefined,
				registry: this.#options.registry, git: this.#options.git ?? defaultGit, at: "revive", record: (k, p) => this.#options.runs.open(jobId).cp(k, p), recordNow: (k, p) => this.#options.runs.open(jobId).cp(k, p) });
			// A pi revive sends nothing: the note is on disk before the worker exists, so its first cp_send carries it. A
			// failed spawn keeps it: no worker can read it, and the next refresh turns it into the removal notice.
			if (!record.worker.driver && siblings.note) writeSiblingsNote(this.#options.home, jobId, siblings.note);
			// C8 (c): the list travels by file, so a large dirty tree cannot overflow the spawn's env (E2BIG).
			const unreviewedFile = record.worker.driver ? writeNativeUnreviewed(this.#options.runs.open(jobId).runDir, plan.unreviewedChanges) : undefined;
			// A bound pi worker keeps its push guard; `bound-pushes` already holds what it pushed.
			const bound = record.bound_pr?.head_sha && !record.worker.driver
				? await prepareBoundHooks(this.#options.git ?? defaultGit, record.worktree, this.#options.runs.open(jobId).runDir, record.branch, record.bound_pr.head_sha, false) : {};
			const piEnv = { ...siblings.env, ...bound };
			await resolveFeatureInputs(this.#options.home, this.#options.fleet, jobId);
			await this.#options.manager.ready();
			await prepareRelaunchWorkspace(this.#options.home, record);
			managed = observeNative(this.#options.home, this.#options.manager.spawn({
				identity: {
					jobId,
					kind: record.kind,
					delivery: record.delivery,
					runDir: this.#options.runs.open(jobId).runDir,
					worktree: record.worktree,
					...(record.worker.driver && record.kind === "research" ? { artifactPath: join(this.#options.home, record.delivery === "board" ? join(paths.artifactDir(jobId), "board.json") : paths.artifactFile(jobId)) } : {}),
				},
				profile,
				model: plan.model,
				...(plan.thinking ? { thinking: plan.thinking } : {}),
				...(plan.skills?.length ? { skills: plan.skills.map((s) => s.dir) } : {}),
				sessionFile: plan.session_file,
				// N3c: a native job respawns its native worker, which resumes the recorded Claude session.
				...(record.worker.driver ? { driver: record.worker.driver as NativeDriver, extraEnv: { CP_NATIVE_RESUME: "1", ...(unreviewedFile ? { [NATIVE_UNREVIEWED_FILE_ENV]: unreviewedFile } : {}), ...nativeThinkingEnv(plan.thinking), ...nativeBaseEnv(nativeReviveBase(record.bound_pr?.base, record.worker.session_file, () => projectBaseBranch(this.#options.home, record.project))), ...siblings.env } }
					: Object.keys(piEnv).length ? { extraEnv: piEnv } : {}),
				// No `brief`: a revived pi worker resumes idle. `report_result` stays
				// write-once (worker-reporter), so nothing here can double-report.
			}));
		} catch (error) {
			reservation?.();
			throw error;
		}

		try {
			const recorder = this.#options.runs.open(jobId);
			// The marker goes in FIRST, before a single event of the new process can
			// be teed (cp-0wq7): it is what reopens the projection's liveness after
			// the previous attempt's observed close, and an event that lands ahead of
			// it is an event about a process the projection still thinks is dead.
			recorder.cp("worker_revived", {
				pid: managed.worker.pid,
				session_file: plan.session_file,
				model: plan.model,
				...(plan.interruptedTool ? { interrupted_tool: plan.interruptedTool } : {}),
				...(plan.replayedPick ? { replayed_pick: plan.replayedPick } : {}),
				...(plan.unreviewedChanges ? { unreviewed_changes: plan.unreviewedChanges.slice(0, UNREVIEWED_NAMED_MAX) } : {}),
				...(record.worker.driver && options?.continueFailed ? { continue_failed_as_revive: true } : {}),
				...(continuing
					? { continuation: options?.recovering || options?.nativeRecovery ? "bounded_recovery" : "operator", ...(record.failure ? { prior_failure: record.failure } : {}) }
					: restoring ? { continuation: "held_release" } : {}),
			});
			attachWorkerObservers({
				recorder,
				worker: managed.worker,
				jobId,
				timingScope: { surface: "worker", project: record.project, role: record.worker.role, driver: record.worker.driver ?? "pi" },
				...(this.#options.intake ? { intake: this.#options.intake } : {}),
				...(this.#options.settle ? { settle: this.#options.settle } : {}),
				...(this.#options.failures ? { failures: this.#options.failures } : {}),
				...(this.#options.bounds
					? { bounds: this.#options.bounds, hardBounds: record.bounds ?? resolveJobHardBounds(), ...(options?.carriedBounds ? { carriedBounds: options.carriedBounds } : {}) }
					: {}),
				...(this.#options.onUsage ? { onUsage: this.#options.onUsage } : {}),
			});
			// A stale exit (a release, a restart reconcile) would drop the live worker from its CLI's slot count.
			const { exited_at: _exited, exit_code: _code, ...kept } = record.worker;
			const worker = { ...kept, model: plan.model, pid: managed.worker.pid as number, started_at: isoTimestamp(now()) };
			if (options?.recovering || continuing) {
				// This record entered `revive()` as `phase: failed` (bounded recovery or
				// operator continuation): the worker just relaunched, so `failed` is no
				// longer true and must not stay the fleet's belief. Cleared only now, in
				// one atomic `mutate` after a successful spawn \u2014 a spawn that throws
				// leaves the failure and the lease exactly as they were. `mutate`, not
				// `patch` (`patch` skips `undefined` and can never erase `failure`).
				await this.#options.fleet.mutate((jobs) => {
					const job = jobs.find((candidate) => candidate.job_id === jobId);
					if (!job) return;
					job.phase = "waiting";
					delete job.failure;
					job.worker = worker;
				});
			} else {
				// `mutate`, not `patch`: replacing the worker handle drops the stale exit fields.
				await this.#options.fleet.mutate((jobs) => {
					const job = jobs.find((candidate) => candidate.job_id === jobId);
					if (!job) return;
					job.worker = worker;
				});
			}
		} catch (error) {
			// The fleet must never disagree with the manager: a worker the fleet
			// does not know about is exactly the deadlock this module exists to
			// close, in reverse.
			await safely(() => this.#options.manager.shutdown(jobId));
			throw new ReviveError(`revive ${jobId}: spawned but failed to record it (${(error as Error).message}); worker shut down`);
		}
		const note = [plan.unreviewedChanges ? unreviewedChangesNote(plan.unreviewedChanges) : undefined, record.worker.driver ? siblings.note : undefined].filter(Boolean).join("\n\n") || undefined;
		const refusedPrompt = record.worker.driver ? await sendNativeRevive(managed.worker, (payload) => this.#options.runs.open(jobId).cp("prompt_sent", payload), record.kind, note) : undefined;
		if (refusedPrompt) throw new ReviveError(`revive ${jobId}: ${refusedPrompt}`);

		return {
			job_id: jobId,
			pid: managed.worker.pid as number,
			session_file: plan.session_file,
			model: plan.model,
			worktreeDirty: plan.worktreeDirty,
			...(plan.interruptedTool ? { interruptedTool: plan.interruptedTool } : {}),
			...(plan.continuesFailure ? { continuedFailure: plan.continuesFailure } : {}),
			...(record.worker.driver ? { nativeResumed: true as const, nativeDriver: record.worker.driver as NativeDriver } : {}),
			...(plan.unreviewedChanges ? { unreviewedChanges: plan.unreviewedChanges } : {}),
		};
	}
}

/** Operator-facing one-liner for a refusal, or the plan about to be acted on. */
export function formatRevivePlan(result: RevivePlanResult): string {
	if (!result.ok) {
		return `${result.job_id}: revive refused (${result.code}) \u2014 ${result.message}`;
	}
	const tool = result.interruptedTool
		? ` \u2014 interrupted tool: ${result.interruptedTool.name}(${JSON.stringify(result.interruptedTool.arguments)}); ` +
			"the revived worker will be told this call produced no result, whether or not it actually completed"
		: "";
	const dirty = result.worktreeDirty ? " \u2014 the worktree has uncommitted changes (ordinary mid-work state, not refused)" : "";
	const failed = result.continuesFailure
		? ` \u2014 continues failed job (${result.continuesFailure.class}: ${result.continuesFailure.message}) on its original ` +
			"worktree and lease; the automatic recovery counter is not reset"
		: "";
	const checkpoint = result.checkpoint
		? ` \u2014 checkpoint ${result.checkpoint.ref} ${result.checkpoint.sha ? `at ${result.checkpoint.sha}` : "missing"} (dispatch-time HEAD; shown, never restored)`
		: "";
	return `${result.job_id}: revivable (${result.model}, session ${result.session_file})${failed}${tool}${dirty}${unreviewedLine(result.unreviewedChanges)}${checkpoint}`;
}

/** C1: the operator sees the paths a killed Codex run left before (plan) and after (result) the relaunch. */
const unreviewedLine = (paths: readonly string[] | undefined): string => paths
	? ` — the last Codex run was killed (stop lockdown) and left uncommitted paths nobody reviewed: ${namedPaths(paths)}; ` +
		"the revive prompt names them and tells the worker to inspect them before any git_commit (inspect `git status` yourself, or cp_teardown)"
	: "";

export function formatReviveResult(result: ReviveResult): string {
	const tool = result.interruptedTool ? ` (interrupted: ${result.interruptedTool.name})` : "";
	const dirty = result.worktreeDirty ? " (worktree has uncommitted changes)" : "";
	const failed = result.continuedFailure ? ` (continued from failed: ${result.continuedFailure.class})` : "";
	const spec = result.nativeDriver ? nativeDriverSpec(result.nativeDriver) : undefined;
	const next = result.nativeResumed ? `resumed its ${spec?.label ?? "Claude CLI"} ${spec?.session ?? "session"} with picp's revive prompt` : "idle; send it a message to continue";
	return `${result.job_id} revived${failed}: pid ${result.pid}, session ${result.session_file}${tool}${dirty} \u2014 ${next}${unreviewedLine(result.unreviewedChanges)}`;
}
