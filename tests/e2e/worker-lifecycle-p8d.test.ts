/**
 * Behavior 04 (P8d, 04-19..04-26): cp_revive, bounded recovery after a death or a hard bound, the failure class a kill
 * is recorded under and the budget gate, through a real CommandPost, pi workers and the mock provider.
 */

import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { CommandPost } from "../../src/command-post.ts";
import { DEFAULT_BUDGET_CONFIG, DEFAULT_ORIGIN, EMPTY_USAGE, type FleetRecord, isoTimestamp, LAYOUT, paths } from "../../src/contracts.ts";
import { FleetStore } from "../../src/fleet.ts";
import { readRecoveryAttempts } from "../../src/recovery.ts";
import { modelPicksDir } from "../../src/operator-model-pick.ts";
import { BOUND_SPENT_PHRASE } from "../../src/failure-announcer.ts";
import { initJobsDocument } from "../../src/ledger.ts";
import { formatRevivePlan, ReviveError } from "../../src/revive.ts";
import { MAX_RECOVERY_PROMPTS } from "../../src/settle.ts";
import {
	createAgentDir,
	createScratchHome,
	createScratchRepo,
	enableTreehouse,
	git,
	MockProvider,
	readRunEvents,
	REPO_ROOT,
	routeNamed,
	type RecordedRequest,
	type ScriptStep,
	treehouse,
	treehouseAvailable,
	waitFor,
} from "../harness/index.ts";
import { seedOperatorPick } from "../harness/operator-pick.ts";
import { argOf, captureSpawns } from "../harness/spawns.ts";

const SKIP = treehouseAvailable() ? false : "worker-lifecycle-p8d e2e needs treehouse on PATH";
const DEAD_PID = spawnSync(process.execPath, ["-e", ""], { stdio: "ignore" }).pid as number;
const CRASH = { class: "crash" as const, message: "worker exited 137", at: isoTimestamp() };
const POLICY_BLOCK = JSON.stringify({ type: "custom", customType: "worker-compaction-policy-block", data: {} });
const BLIND_RETRY = /retry it|treat it as failed|idempotent|safe to retry/i;
const bash = (command: string): ScriptStep => ({ kind: "tool_calls", calls: [{ name: "bash", args: { command } }] });

const alive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

function lastUserText(request: RecordedRequest | undefined): string {
	const users = (request?.body.messages ?? []).filter((message) => message.role === "user");
	const content = users.at(-1)?.content;
	if (typeof content === "string") return content;
	return Array.isArray(content) ? content.map((part) => String((part as { text?: unknown }).text ?? "")).join("") : "";
}

test("P8d revive plan: cp_revive over seeded fleet records refuses each unsafe state by code, surfaces dirt, the interrupted call and the checkpoint, and continues a failed job only on request", { timeout: 60_000 }, async (t) => {
	const home = createScratchHome();
	const repo = createScratchRepo({ name: "demo", files: { "README.md": "# demo\n" } });
	// Process groups this test starts: a child-less live pid, and a live pid with a live child.
	const lone = spawn("sleep", ["60"], { stdio: "ignore", detached: true });
	const parent = spawn("sh", ["-c", "sleep 60 & wait"], { stdio: "ignore", detached: true });
	t.after(() => {
		for (const pid of [lone.pid, parent.pid]) {
			try {
				process.kill(-(pid as number), "SIGKILL");
			} catch {
				// already gone
			}
		}
		repo.cleanup();
		home.cleanup();
	});
	const fleet = new FleetStore({ home: home.path });
	routeNamed(home.path, ["mock/mock-model"]);
	const tree = (jobId: string): string => {
		const worktree = join(home.path, "worktrees", jobId);
		git(repo.path, "clone", "--quiet", repo.path, worktree);
		return worktree;
	};
	const session = (jobId: string, lines: unknown[] = [{ type: "session", version: 3, id: jobId, timestamp: isoTimestamp(), cwd: "/tmp" }]): string => {
		const file = join(home.path, `${jobId}.jsonl`);
		writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
		return file;
	};
	const seed = async (jobId: string, overrides: Partial<FleetRecord> = {}, worker: Partial<FleetRecord["worker"]> = {}): Promise<void> => {
		await fleet.add({
			job_id: jobId, project: "demo", kind: "ship", delivery: "pr", origin: DEFAULT_ORIGIN, phase: "held", reported_at: isoTimestamp(),
			worker: { pid: DEAD_PID, session_id: jobId, session_file: join(home.path, `${jobId}.jsonl`), profile: "implementer", role: "implementer",
				model: "mock/mock-model", started_at: isoTimestamp(), ...worker },
			worktree: join(home.path, "worktrees", jobId), branch: jobId, dispatched_at: isoTimestamp(), usage: EMPTY_USAGE, ...overrides,
		});
	};
	const dangling = [
		{ type: "session", version: 3, id: "s1", timestamp: isoTimestamp(), cwd: "/tmp" },
		{ type: "message", id: "m1", parentId: null, timestamp: isoTimestamp(), message: { role: "user", content: [{ type: "text", text: "run it" }] } },
		{ type: "message", id: "m2", parentId: "m1", timestamp: isoTimestamp(), message: { role: "assistant",
			content: [{ type: "toolCall", id: "call_1", name: "bash", arguments: { command: "git rebase --continue" } }] } },
	];

	await seed("cp-done", { phase: "done", closed_at: isoTimestamp() });
	await seed("cp-nosession");
	tree("cp-alive"), session("cp-alive"), await seed("cp-alive", {}, { pid: lone.pid as number });
	tree("cp-child"), session("cp-child"), await seed("cp-child", {}, { pid: parent.pid as number });
	session("cp-noworktree"), await seed("cp-noworktree");
	const rebasing = tree("cp-rebase");
	mkdirSync(join(rebasing, git(rebasing, "rev-parse", "--git-dir"), "rebase-merge"), { recursive: true });
	session("cp-rebase"), await seed("cp-rebase");
	git(tree("cp-detached"), "checkout", "--quiet", "--detach", "HEAD");
	session("cp-detached"), await seed("cp-detached");
	writeFileSync(join(tree("cp-dirty"), "scratch.txt"), "uncommitted\n");
	session("cp-dirty"), await seed("cp-dirty");
	tree("cp-dangling"), session("cp-dangling", dangling), await seed("cp-dangling");
	tree("cp-resolved"), await seed("cp-resolved");
	session("cp-resolved", [...dangling, { type: "message", id: "m3", parentId: "m2", timestamp: isoTimestamp(), message: { role: "toolResult", toolCallId: "call_1", content: [] } }]);
	const ckpt = tree("cp-ckpt");
	git(ckpt, "update-ref", "refs/cp-checkpoints/cp-ckpt", "HEAD");
	const captured = git(ckpt, "rev-parse", "HEAD");
	writeFileSync(join(ckpt, "later.txt"), "later\n");
	git(ckpt, "add", "later.txt");
	git(ckpt, "-c", "user.email=w@w", "-c", "user.name=w", "commit", "--quiet", "-m", "later");
	const head = git(ckpt, "rev-parse", "HEAD");
	session("cp-ckpt"), await seed("cp-ckpt", { checkpoint_ref: "refs/cp-checkpoints/cp-ckpt" });
	const failed = (jobId: string, overrides: Partial<FleetRecord> = {}): Promise<void> => {
		tree(jobId);
		session(jobId, dangling);
		return seed(jobId, { reported_at: undefined, phase: "failed", failure: CRASH, ...overrides });
	};
	await failed("cp-failed");
	await failed("cp-f-live");
	await fleet.patch("cp-f-live", { worker: { ...fleet.require("cp-f-live").worker, pid: lone.pid as number } });
	await failed("cp-f-nosess");
	rmSync(join(home.path, "cp-f-nosess.jsonl"));
	await failed("cp-f-detach");
	git(join(home.path, "worktrees", "cp-f-detach"), "checkout", "--quiet", "--detach", "HEAD");
	await failed("cp-f-rebase");
	const fRebase = join(home.path, "worktrees", "cp-f-rebase");
	mkdirSync(join(fRebase, git(fRebase, "rev-parse", "--git-dir"), "rebase-merge"), { recursive: true });
	for (const [jobId, file] of [["cp-f-unaccepted", paths.envelopeFile("cp-f-unaccepted")], ["cp-f-rejected", join(paths.runDir("cp-f-rejected"), "envelope-rejected.json")]] as const) {
		await failed(jobId);
		mkdirSync(join(home.path, paths.runDir(jobId)), { recursive: true });
		writeFileSync(join(home.path, file), "{}");
	}
	await failed("cp-f-blocked");
	appendFileSync(join(home.path, "cp-f-blocked.jsonl"), `${POLICY_BLOCK}\n`);
	await failed("cp-f-garbled");
	appendFileSync(join(home.path, "cp-f-garbled.jsonl"), "{\"type\":\n");
	await failed("cp-f-unrouted", { worker: { ...fleet.require("cp-done").worker, session_file: join(home.path, "cp-f-unrouted.jsonl"), model: "mock/unrouted" } });
	tree("cp-unrouted"), session("cp-unrouted"), await seed("cp-unrouted", {}, { model: "mock/unrouted" });
	// SAFETY: the fleet contract validates this script record without a worker; FleetRecord still types model readers.
	await fleet.add({ job_id: "cp-script", project: "demo", kind: "ship", delivery: "local", origin: DEFAULT_ORIGIN, phase: "failed", failure: { ...CRASH, class: "script_exit" },
		executor: "script", script_path: "scripts/run.sh", script_process: { pid: DEAD_PID, started_at: isoTimestamp() }, worktree: home.path, branch: "cp-script",
		dispatched_at: isoTimestamp(), usage: EMPTY_USAGE } as unknown as FleetRecord);
	tree("cp-blocked"), session("cp-blocked"), await seed("cp-blocked", { phase: "waiting", reported_at: undefined });
	appendFileSync(join(home.path, "cp-blocked.jsonl"), `${POLICY_BLOCK}\n`);
	tree("cp-garbled"), writeFileSync(join(home.path, "cp-garbled.jsonl"), "not json\n"), await seed("cp-garbled", { phase: "waiting", reported_at: undefined });

	const post = new CommandPost({ home: home.path, packageRoot: REPO_ROOT, holdsParentLock: () => true });
	t.after(() => post.shutdown());
	const code = async (jobId: string, continueFailed = false): Promise<string> => {
		const plan = await post.revivePlan(jobId, { continueFailed });
		return plan.ok ? "ok" : plan.code;
	};

	assert.deepEqual(
		[await code("cp-nope"), await code("cp-done"), await code("cp-nosession"), await code("cp-alive"), await code("cp-noworktree"), await code("cp-detached")],
		["not_found", "not_revivable_phase", "session_missing", "pid_alive", "worktree_missing", "repo_detached_head"],
	);
	const child = await post.revivePlan("cp-child");
	assert.equal(child.ok ? "" : child.code, "tool_child_alive");
	assert.match(child.ok ? "" : child.message, new RegExp(`pid ${parent.pid} has live child process\\(es\\) \\d+ .*Nothing was signalled`, "s"));
	assert.equal(alive(parent.pid as number), true, "the refusal signals nothing");
	const rebase = await post.revivePlan("cp-rebase");
	assert.deepEqual(rebase.ok ? [] : [rebase.code, /rebase/.test(rebase.message)], ["repo_operation_in_progress", true]);
	assert.match(formatRevivePlan(rebase), /cp-rebase: revive refused \(repo_operation_in_progress\)/);
	await assert.rejects(post.revive("cp-nosession"), (error: unknown) => error instanceof ReviveError && /session_missing/.test(error.message));

	const dirty = await post.revivePlan("cp-dirty");
	assert.equal(dirty.ok && dirty.worktreeDirty, true, "dirt is surfaced, never refused");
	assert.match(formatRevivePlan(dirty), /cp-dirty: revivable .*uncommitted changes/);
	const interrupted = await post.revivePlan("cp-dangling");
	assert.deepEqual(interrupted.ok && interrupted.interruptedTool, { name: "bash", arguments: { command: "git rebase --continue" }, toolCallId: "call_1" });
	for (const text of [/interrupted tool: bash/, /told this call produced no result/]) assert.match(formatRevivePlan(interrupted), text);
	const resolved = await post.revivePlan("cp-resolved");
	assert.equal(resolved.ok && resolved.interruptedTool, undefined, "a resolved call is not interrupted");

	const checkpoint = await post.revivePlan("cp-ckpt");
	assert.deepEqual(checkpoint.ok && checkpoint.checkpoint, { ref: "refs/cp-checkpoints/cp-ckpt", sha: captured });
	assert.match(formatRevivePlan(checkpoint), new RegExp(`checkpoint refs/cp-checkpoints/cp-ckpt at ${captured} \\(dispatch-time HEAD; shown, never restored\\)`));
	assert.deepEqual([git(ckpt, "rev-parse", "HEAD"), git(ckpt, "status", "--porcelain")], [head, ""], "planning never resets HEAD");
	git(ckpt, "update-ref", "-d", "refs/cp-checkpoints/cp-ckpt");
	const missing = await post.revivePlan("cp-ckpt");
	assert.deepEqual(missing.ok && missing.checkpoint, { ref: "refs/cp-checkpoints/cp-ckpt" }, "a deleted ref is shown missing, not refused");
	assert.match(formatRevivePlan(missing), /checkpoint refs\/cp-checkpoints\/cp-ckpt missing/);

	const before = fleet.require("cp-failed");
	const refused = await post.revivePlan("cp-failed");
	assert.deepEqual(refused.ok ? [] : [refused.code, /continue_failed:true/.test(refused.message)], ["not_revivable_phase", true]);
	const continued = await post.revivePlan("cp-failed", { continueFailed: true });
	assert.deepEqual(continued.ok && [continued.session_file, continued.worktree, continued.continuesFailure, continued.interruptedTool?.name],
		[before.worker.session_file, before.worktree, CRASH, "bash"]);
	for (const text of [/continues failed job \(crash: worker exited 137\)/, /counter is not reset/]) assert.match(formatRevivePlan(continued), text);
	assert.deepEqual(new FleetStore({ home: home.path }).require("cp-failed"), before, "planning mutates nothing");

	const refusals: Record<string, string> = {
		"cp-f-live": "pid_alive", "cp-script": "not_revivable_phase", "cp-f-nosess": "session_missing", "cp-f-detach": "repo_detached_head",
		"cp-f-rebase": "repo_operation_in_progress", "cp-f-unaccepted": "envelope_unresolved", "cp-f-rejected": "envelope_unresolved",
		"cp-f-blocked": "session_policy_blocked", "cp-f-garbled": "session_scan_failed", "cp-f-unrouted": "model_unrouted",
	};
	for (const [jobId, expected] of Object.entries(refusals)) {
		const unchanged = fleet.require(jobId);
		assert.equal(await code(jobId, true), expected, jobId);
		await assert.rejects(post.revive(jobId, { continueFailed: true }), ReviveError);
		assert.deepEqual(new FleetStore({ home: home.path }).require(jobId), unchanged, `${jobId}: a refusal mutates nothing`);
		assert.equal(post.manager.get(jobId), undefined, `${jobId}: nothing spawned`);
	}
	await assert.rejects(post.revive("cp-blocked"), /session_policy_blocked/);
	const garbled = await post.revivePlan("cp-garbled");
	assert.equal(garbled.ok ? "" : garbled.code, "session_scan_failed");
	assert.ok(!garbled.ok && garbled.message.includes(join(home.path, "cp-garbled.jsonl")), "the scan error names the path");
	assert.equal(post.manager.get("cp-blocked"), undefined);

	// P6 (R1 PR2): a respawn on a model data/routing.json does not route is refused; nothing is spawned or rewritten.
	// Negative control: without the revive.ts check, cp-unrouted plans "ok".
	const unroutedBefore = fleet.require("cp-unrouted");
	const unrouted = await post.revivePlan("cp-unrouted");
	assert.deepEqual(unrouted.ok ? [] : [unrouted.code], ["model_unrouted"]);
	assert.match(unrouted.ok ? "" : unrouted.message, /the respawn of cp-unrouted on its recorded model names mock\/unrouted, which data\/routing\.json does not route.*Nothing was spawned/s);
	await assert.rejects(post.revive("cp-unrouted"), (error: unknown) => error instanceof ReviveError && /model_unrouted/.test(error.message));
	assert.deepEqual([new FleetStore({ home: home.path }).require("cp-unrouted"), post.manager.get("cp-unrouted")], [unroutedBefore, undefined]);
	// R1 D2: a forged `operator_pick` marker with no claim keeps P6; a claim no proof backs fails closed, never reroutes.
	// Negative controls: trusting the marker plans cp-marked "ok"; trusting the bare claim plans cp-forged "ok".
	const pick = { proof_id: `omp-${"a".repeat(32)}`, attempt_id: "att-0123456789abcdef", model: "mock/unrouted", quote: "use mock/unrouted",
		source: { kind: "terminal" as const, session_file: "/operator.jsonl", entry_id: "e1", sha256: "0".repeat(64) } };
	tree("cp-marked"), session("cp-marked");
	await seed("cp-marked", { routing: { inferred: false, scope: "S", risk: "low", operator_pick: pick } }, { model: "mock/unrouted" });
	const marked = await post.revivePlan("cp-marked");
	assert.deepEqual(marked.ok ? [] : [marked.code], ["model_unrouted"]);
	mkdirSync(join(modelPicksDir(home.path), "claims"), { recursive: true });
	writeFileSync(join(modelPicksDir(home.path), "claims", "job-cp-forged.json"), JSON.stringify({ version: 1, proof_id: pick.proof_id,
		job_id: "cp-forged", attempt_id: pick.attempt_id, source_sha256: pick.source.sha256, claimed_at: isoTimestamp() }));
	tree("cp-forged"), session("cp-forged");
	await seed("cp-forged", { routing: { inferred: false, scope: "S", risk: "low", operator_pick: { ...pick } } }, { model: "mock/unrouted" });
	await assert.rejects(post.revivePlan("cp-forged"), /operator pick claim .* is unreadable or not backed by its proof/);
	// A resume keeps its recorded identity or refuses it by name: an unbacked pick beside a routed worker model, and an
	// unpicked model role deny now blocks. Negative control: treating either as plainly unpicked plans "ok".
	tree("cp-mismatch"), session("cp-mismatch");
	await seed("cp-mismatch", { routing: { inferred: false, scope: "S", risk: "low", operator_pick: pick } });
	const mismatch = await post.revivePlan("cp-mismatch");
	assert.deepEqual(mismatch.ok ? [] : [mismatch.code], ["route_refused"]);
	assert.match(mismatch.ok ? "" : mismatch.message, /recorded model mock\/mock-model does not match the record's operator pick mock\/unrouted \(attempt \S+; job claim and proof: missing\).*never falls back/s);
	const routing = JSON.parse(readFileSync(join(home.path, LAYOUT.routingFile), "utf8"));
	writeFileSync(join(home.path, LAYOUT.routingFile), JSON.stringify({ ...routing, deny_by_role: { implementer: ["mock/mock-model"] } }));
	const denied = await post.revivePlan("cp-dirty");
	assert.deepEqual(denied.ok ? [] : [denied.code], ["route_refused"]);
	assert.match(denied.ok ? "" : denied.message, /cp-dirty's recorded model mock\/mock-model is now denied for role implementer.*Nothing was spawned/s);
	// An unreadable routing.json is its own error, never mislabelled model_unrouted.
	writeFileSync(join(home.path, LAYOUT.routingFile), "{ not json");
	await assert.rejects(post.revivePlan("cp-unrouted"), (error: unknown) => !(error instanceof ReviveError) && /routing\.json is not valid JSON/.test(String(error)));
});

interface Bench {
	home: string;
	clone: string;
	post: CommandPost;
	provider: MockProvider;
	job(slug: string, delivery?: "local" | "pr"): Promise<string>;
	script(name: string, steps: ScriptStep[]): string;
	dispatch(jobId: string, model: string, extra?: { risk?: "high"; skills?: string[]; toolCallCap?: number }): Promise<string>;
	events(jobId: string, type: string): Array<Record<string, unknown>>;
	escalations(jobId: string): string[];
	installSkill(name: string): string;
	toolStarts(jobId: string): number;
}

async function bench(t: { after(fn: () => void | Promise<void>): void }): Promise<Bench> {
	const home = createScratchHome();
	const repo = createScratchRepo({ name: "demo", files: { "README.md": "# demo\n" } });
	const provider = await MockProvider.start();
	const agentDir = createAgentDir({ provider });
	initJobsDocument(home.path, "cp");
	const post = new CommandPost({ home: home.path, packageRoot: REPO_ROOT, holdsParentLock: () => true, parentEnv: { ...process.env, ...agentDir.env } });
	await post.registry.register({ name: "demo", clone_url: repo.remote as string, delivery: "local" });
	execFileSync("git", ["clone", "--quiet", repo.remote as string, post.registry.pathOf("demo")]);
	const clone = post.registry.pathOf("demo");
	const pool = enableTreehouse(clone, { maxTrees: 5 });
	t.after(async () => {
		await post.shutdown();
		try {
			treehouse(clone, "prune");
		} catch {
			// pool root is removed next
		}
		pool.cleanup();
		agentDir.cleanup();
		repo.cleanup();
		home.cleanup();
		await provider.stop();
	});
	return {
		home: home.path,
		clone,
		post,
		provider,
		async job(slug, delivery = "local") {
			return (await post.ledger().create({ title: slug, project: "demo", delivery, kind: "ship", slug })).id;
		},
		script(name, steps) {
			const model = provider.addScript(name, steps);
			routeNamed(home.path, [model]);
			agentDir.writeModels(provider);
			return model;
		},
		async dispatch(jobId, model, extra = {}) {
			return (await post.dispatch({ jobId, task: `Brief for ${jobId}.`, model, fetch: false, toolCallCap: extra.toolCallCap ?? 100,
				...(extra.risk ? { risk: extra.risk } : {}), ...(extra.skills ? { skills: extra.skills } : {}) })).worktree;
		},
		events(jobId, type) {
			return readRunEvents(home.path, jobId).filter((event) => event.source === "cp" && event.type === type)
				.map((event) => (event.payload ?? {}) as Record<string, unknown>);
		},
		escalations(jobId) {
			return post.escalations.list({ jobId }).map((record) => JSON.stringify(record));
		},
		installSkill(name) {
			const dir = join(home.path, "skills", name);
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${name}\n---\n`);
			return realpathSync(dir);
		},
		toolStarts(jobId) {
			return readRunEvents(home.path, jobId).filter((event) => event.source === "pi" && event.type === "tool_execution_start").length;
		},
	};
}

const attempts = (f: Bench, jobId: string): number => readRecoveryAttempts(f.home, jobId, "crash") + readRecoveryAttempts(f.home, jobId, "tool_call_cap_exceeded");

test("P8d continue: a risk:high worker killed mid-call is failed as a crash and never auto-recovered; continue_failed relaunches it idle on its session, lease and re-resolved skills", { skip: SKIP, timeout: 180_000 }, async (t) => {
	const f = await bench(t);
	const skillDir = f.installSkill("tdd-x");
	const jobId = await f.job("cut");
	const model = f.script("cut", [bash("echo RAN >> marker.log && sleep 20"), { kind: "text", text: "resumed" }, { kind: "hang" }]);
	const worktree = await f.dispatch(jobId, model, { risk: "high", skills: ["tdd-x"] });
	await waitFor(() => existsSync(join(worktree, "marker.log")), Boolean, { timeoutMs: 60_000, what: "the tool actually ran" });
	const before = f.post.fleet.require(jobId);
	assert.deepEqual(before.skills?.map((skill) => skill.name), ["tdd-x"]);
	assert.match(lastUserText(f.provider.requests("cut")[0]), /Skills the operator named for this job: `tdd-x`/);
	assert.ok(JSON.stringify(f.provider.requests("cut")[0]?.body.messages?.[0]?.content).includes(`${skillDir}/SKILL.md`), "pi loaded the named skill");
	assert.equal(before.checkpoint_ref, `refs/cp-checkpoints/${jobId}`);
	assert.equal(git(worktree, "for-each-ref", "--format=%(objectname)", before.checkpoint_ref), git(worktree, "rev-parse", "HEAD"), "dispatch-time HEAD");
	assert.equal(git(worktree, "branch", "--list", "--all").includes("cp-checkpoints"), false, "the ref is outside refs/heads and refs/remotes");

	process.kill(before.worker.pid, "SIGKILL");
	const dead = await waitFor(() => f.post.fleet.require(jobId), (job) => job.phase === "failed", { timeoutMs: 30_000, what: "the recorded death" });
	assert.equal(dead.failure?.class, "crash", "an exit with no settle is a crash");
	assert.match(dead.failure?.message ?? "", /without reporting/);
	await waitFor(() => f.escalations(jobId).length, (n) => n === 1, { timeoutMs: 15_000, what: "the risk:high escalation" });
	assert.match(f.escalations(jobId)[0] ?? "", /risk:high/);
	assert.deepEqual([f.events(jobId, "recovery_attempted").length, attempts(f, jobId)], [0, 0], "never auto-recovered");

	assert.equal((await f.post.revivePlan(jobId)).ok, false, "a failed job needs continue_failed");
	rmSync(join(f.home, "skills", "tdd-x"), { recursive: true });
	const vanished = await f.post.revivePlan(jobId, { continueFailed: true });
	assert.equal(vanished.ok ? "" : vanished.code, "skill_unresolved");
	assert.match(vanished.ok ? "" : vanished.message, /skill tdd-x is not installed .* reinstall it, or tear the job down and re-dispatch without it/);
	f.installSkill("tdd-x");
	await f.post.fleet.patch(jobId, { skills: [{ name: "tdd-x", dir: "/stale/recorded/dir" }] });
	const plan = await f.post.revivePlan(jobId, { continueFailed: true });
	assert.deepEqual(plan.ok && [plan.interruptedTool?.name, plan.continuesFailure?.class, plan.skills], ["bash", "crash", [{ name: "tdd-x", dir: skillDir }]]);

	const revived = await f.post.revive(jobId, { continueFailed: true });
	assert.notEqual(revived.pid, before.worker.pid, "a new process, not a reattachment");
	assert.deepEqual([revived.session_file, revived.interruptedTool?.name, revived.continuedFailure?.class], [before.worker.session_file, "bash", "crash"]);
	const after = f.post.fleet.require(jobId);
	assert.deepEqual([after.phase, after.failure, after.worker.pid, after.worker.session_file, after.worker.model, after.worktree, after.branch],
		["waiting", undefined, revived.pid, before.worker.session_file, before.worker.model, before.worktree, before.branch]);
	const marker = f.events(jobId, "worker_revived").at(-1);
	assert.deepEqual([marker?.continuation, (marker?.prior_failure as { class?: string })?.class], ["operator", "crash"]);
	assert.equal(attempts(f, jobId), 0, "the automatic counter is untouched");

	await new Promise((resolve) => setTimeout(resolve, 1_500));
	assert.equal(f.provider.requests("cut").length, 1, "idle until prompted");
	assert.equal(readFileSync(join(worktree, "marker.log"), "utf8"), "RAN\n", "the interrupted call never re-runs");
	await f.post.send({ jobId, message: "Continue from where you stopped." });
	await waitFor(() => f.provider.requests("cut").length, (n) => n === 2, { timeoutMs: 30_000, what: "the revived worker's answer" });
	assert.match(lastUserText(f.provider.requests("cut")[1]), /Continue from where you stopped/, "the revive itself prompted nothing");
	const system = JSON.stringify(f.provider.requests("cut")[1]?.body.messages?.find((message) => message.role === "system")?.content ?? "");
	assert.ok(system.includes(`${skillDir}/SKILL.md`) && !system.includes("/stale/recorded/dir"), "pi loaded the re-resolved skill, not the record's");
});

test("P8d recovery: a bound redispatches into the same worktree with its evidence, a death revives once on the same session naming the cut-off call, and the second death escalates", { skip: SKIP, timeout: 240_000 }, async (t) => {
	const f = await bench(t);
	let resume = (): void => {};
	const resumed = new Promise<void>((resolve) => (resume = resolve));
	const bounded = await f.job("chain");
	await f.dispatch(bounded, f.script("chain", [bash("echo work > app.txt"), bash("echo two"), bash("sleep 5"), { kind: "hang", until: resumed },
		bash("echo a"), bash("echo b"), bash("sleep 5"), { kind: "hang" }]), { toolCallCap: 2 });
	const first = f.post.fleet.require(bounded).worker;
	await waitFor(() => f.events(bounded, "recovery_attempted").length, (n) => n === 1, { timeoutMs: 60_000, what: "the bound's redispatch" });
	const redispatched = await waitFor(() => f.post.fleet.require(bounded), (job) => job.phase === "waiting" && job.worker.pid !== first.pid, { timeoutMs: 30_000, what: "the fresh worker" });
	assert.notEqual(redispatched.worker.session_file, first.session_file, "a redispatch is a fresh session, never the bound one resumed");
	const evidence = await waitFor(() => lastUserText(f.provider.requests("chain")[3]), Boolean, { timeoutMs: 30_000, what: "the redispatch brief" });
	for (const text of [/SAME worktree/, /app\.txt/, /Do NOT redo the work/]) assert.match(evidence, text);
	assert.deepEqual(f.events(bounded, "recovery_attempted").map((event) => [event.class, event.attempt]), [["tool_call_cap_exceeded", 1]]);
	const bound = () => f.post.durableWakeups.pending().filter((entry) => entry.job_id === bounded && entry.kind === "bound");
	assert.equal(bound().length, 0, "a recovered bound announces nothing");
	resume();
	const spent = await waitFor(bound, (rows) => rows.length === 1, { timeoutMs: 60_000, what: "the second bound's wake-up" });
	assert.ok(spent[0]?.content.includes(BOUND_SPENT_PHRASE), "the second bound is spent, not attempted");
	assert.deepEqual([f.escalations(bounded).length, f.events(bounded, "recovery_attempted").length], [1, 1]);
	assert.deepEqual([readRecoveryAttempts(f.home, bounded, "tool_call_cap_exceeded"), readRecoveryAttempts(f.home, bounded, "crash")], [1, 0], "counted per class");

	const idle = await f.job("idle");
	await f.dispatch(idle, f.script("idle", [{ kind: "hang" }, { kind: "hang" }]));
	await waitFor(() => f.provider.requests("idle").length, (n) => n === 1, { timeoutMs: 30_000, what: "the idle worker's request" });
	process.kill(f.post.fleet.require(idle).worker.pid, "SIGKILL");
	const blind = await waitFor(() => lastUserText(f.provider.requests("idle")[1]), Boolean, { timeoutMs: 60_000, what: "the no-call revive brief" });
	assert.match(blind, /No result provided/);
	assert.doesNotMatch(blind, /call id/);
	assert.doesNotMatch(blind, BLIND_RETRY);

	const jobId = await f.job("dies");
	await f.dispatch(jobId, f.script("dies", [bash("echo RAN >> marker.log && sleep 20 # ARG-MARKER-7"), bash("sleep 20"), { kind: "hang" }]));
	await waitFor(() => f.toolStarts(jobId), (n) => n === 1, { timeoutMs: 30_000, what: "the first call" });
	const dying = f.post.fleet.require(jobId).worker;
	process.kill(dying.pid, "SIGKILL");
	const revived = await waitFor(() => f.post.fleet.require(jobId), (job) => job.phase === "waiting" && job.worker.pid !== dying.pid, { timeoutMs: 60_000, what: "the automatic revive" });
	assert.equal(revived.worker.session_file, dying.session_file, "a revive resumes the same session");
	const brief = await waitFor(() => lastUserText(f.provider.requests("dies")[1]), Boolean, { timeoutMs: 30_000, what: "the revive brief" });
	for (const text of [/revived on this same session/, /do not redo work/, /bash \(call id [^)]+\)/, /does not say whether it ran/, /unresolved in report_result/]) assert.match(brief, text);
	assert.doesNotMatch(brief, /ARG-MARKER-7/, "the brief names the call, never its arguments");
	assert.doesNotMatch(brief, BLIND_RETRY);
	assert.deepEqual(f.events(jobId, "recovery_attempted").map((event) => [event.class, event.attempt, event.send_receipt]), [["crash", 1, "delivered"]]);
	assert.equal(f.escalations(jobId).length, 0);

	await waitFor(() => f.toolStarts(jobId), (n) => n === 2, { timeoutMs: 30_000, what: "the revived worker's call" });
	process.kill(revived.worker.pid, "SIGKILL");
	await waitFor(() => f.escalations(jobId).length, (n) => n === 1, { timeoutMs: 30_000, what: "the second death's escalation" });
	assert.match(f.escalations(jobId)[0] ?? "", /crash/);
	assert.equal(f.post.fleet.require(jobId).phase, "failed");
	assert.equal(f.events(jobId, "recovery_attempted").length, 1, "no further brief");
	assert.equal(f.provider.requests("dies").length, 2);
});

test("P8d recovery refusals: a tool loop escalates without a revive, a policy-blocked session spends its attempt and escalates, and a redispatch whose skill vanished is announced once", { skip: SKIP, timeout: 180_000 }, async (t) => {
	const f = await bench(t);
	const [loop, blocked, skilled] = [await f.job("loop"), await f.job("blocked"), await f.job("skilled")];
	await f.dispatch(loop, f.script("loop", [...Array.from({ length: 6 }, () => bash("echo same")), bash("sleep 20"), { kind: "hang" }]));
	await f.dispatch(blocked, f.script("blocked", [bash("sleep 20"), { kind: "hang" }]));
	f.installSkill("tdd-e");
	let release = (): void => {};
	const removed = new Promise<void>((resolve) => (release = resolve));
	await f.dispatch(skilled, f.script("skilled", [bash("echo one"), { kind: "hang", until: removed }, bash("sleep 5"), { kind: "hang" }]), { skills: ["tdd-e"], toolCallCap: 1 });

	await waitFor(() => f.toolStarts(loop), (n) => n === 7, { timeoutMs: 60_000, what: "the looping worker's last call" });
	process.kill(f.post.fleet.require(loop).worker.pid, "SIGKILL");
	await waitFor(() => f.escalations(loop).length, (n) => n === 1, { timeoutMs: 30_000, what: "the loop's escalation" });
	assert.equal(f.post.fleet.require(loop).failure?.class, "tool_loop");
	assert.match(f.post.fleet.require(loop).failure?.message ?? "", /repeated 6 times/);
	assert.match(f.escalations(loop)[0] ?? "", /policy cause/);
	assert.equal(f.events(loop, "recovery_attempted").length, 0, "never revived");

	await waitFor(() => f.toolStarts(blocked), (n) => n === 1, { timeoutMs: 30_000, what: "the blocked worker's call" });
	const worker = f.post.fleet.require(blocked).worker;
	appendFileSync(worker.session_file, `${POLICY_BLOCK}\n`);
	process.kill(worker.pid, "SIGKILL");
	await waitFor(() => f.escalations(blocked).length, (n) => n === 1, { timeoutMs: 30_000, what: "the refused revive's escalation" });
	assert.match(f.escalations(blocked)[0] ?? "", /could not revive .*session_policy_blocked/s);
	assert.deepEqual([f.post.fleet.require(blocked).phase, f.post.manager.get(blocked)], ["failed", undefined], "nothing spawned");
	assert.equal(readRecoveryAttempts(f.home, blocked, "crash"), 1, "the refused revive still spent its attempt");

	rmSync(join(f.home, "skills", "tdd-e"), { recursive: true });
	release();
	const bound = () => f.post.durableWakeups.pending().filter((entry) => entry.job_id === skilled && entry.kind === "bound");
	const rows = await waitFor(bound, (found) => found.length === 1, { timeoutMs: 60_000, what: "the refused redispatch's wake-up" });
	assert.match(rows[0]?.content ?? "", /attempted, not revived \(automatic recovery could not redispatch .*skill_unresolved/s);
	assert.doesNotMatch(rows[0]?.content ?? "", /did not stick/);
	await new Promise((resolve) => setTimeout(resolve, 1_000));
	assert.equal(bound().length, 1, "announced once, never a preview");
	assert.equal(f.escalations(skilled).length, 1);
	assert.equal(f.post.manager.get(skilled), undefined, "nothing spawned");
});

// P6 (R1 PR2): the operator drops a live worker's row; its bound's redispatch is refused, never respawned on it.
// Negative control: without the recovery.ts check, the wake-up reports a redispatch instead.
test("P6 unrouted redispatch: a bound whose recorded model routing.json no longer routes is refused, nothing respawned", { skip: SKIP, timeout: 120_000 }, async (t) => {
	const f = await bench(t);
	const dropped = await f.job("dropped");
	let unroute = (): void => {};
	const unrouted = new Promise<void>((resolve) => (unroute = resolve));
	const droppedModel = f.script("dropped", [bash("echo one"), { kind: "hang", until: unrouted }, bash("echo two"), { kind: "hang" }]);
	await f.dispatch(dropped, droppedModel, { toolCallCap: 2 });
	await waitFor(() => f.toolStarts(dropped), (n) => n === 1, { timeoutMs: 30_000, what: "the dropped worker's first call" });
	const routing = JSON.parse(readFileSync(join(f.home, LAYOUT.routingFile), "utf8"));
	writeFileSync(join(f.home, LAYOUT.routingFile), JSON.stringify({ ...routing, rubric: routing.rubric.filter((row: { model: string }) => row.model !== droppedModel) }));
	unroute();
	const droppedBound = await waitFor(() => f.post.durableWakeups.pending().filter((entry) => entry.job_id === dropped && entry.kind === "bound"), (found) => found.length === 1, { timeoutMs: 60_000, what: "the unrouted redispatch's wake-up" });
	assert.match(droppedBound[0]?.content ?? "", /could not redispatch .*the redispatch of \S+ on its recorded model names \S+, which data\/routing\.json does not route/s);
	assert.deepEqual([f.post.manager.get(dropped), f.post.fleet.require(dropped).worker.model], [undefined, droppedModel], "nothing respawned");
});

// R1 D2: one honoured pick, replayed by every later launch of the same job id (es-6bb80f: a repair revive fell back
// to the rubric). Negative control: a fresh route spawns rubricA (or rubricB after the rubric change).
test("R1 D2 later attempts: a teardown retry, death recovery, revive and continue_failed replay the pick even after the rubric changed, or refuse it by name", { skip: SKIP, timeout: 300_000 }, async (t) => {
	const f = await bench(t);
	const hang: ScriptStep = { kind: "hang" };
	const hangs = Array.from({ length: 12 }, () => hang);
	const [retry, death, held, failed] = [await f.job("d2-retry"), await f.job("d2-death"), await f.job("d2-held"), await f.job("d2-failed")];
	const picked = {
		[retry]: f.provider.addScript("d2-retry", [hang, hang, hang]),
		[death]: f.provider.addScript("d2-death", [hang, hang]),
		[held]: f.provider.addScript("d2-held", [{ kind: "tool_calls", calls: [{ name: "report_result", args: {
			job_id: held, kind: "ship", status: "blocked", summary: "Waiting on a human.", blockers: ["a human must pick the API"] } }] }, { kind: "text", text: "filed" }, hang]),
		[failed]: f.provider.addScript("d2-failed", [hang, hang]),
	};
	const rubricB = f.provider.addScript("d2-rubric-b", hangs);
	const rubricA = f.script("d2-rubric-a", hangs);
	const config = JSON.parse(readFileSync(join(f.home, LAYOUT.routingFile), "utf8"));
	const rubric = (model: string) => writeFileSync(join(f.home, LAYOUT.routingFile), JSON.stringify({ ...config, rubric: [...config.rubric, { id: "d2-fresh", role: "implementer", model }] }));
	rubric(rubricA);
	const requests = (model: string) => f.provider.requests(model.split("/").pop()!.replace(/^script-/, "")).length;
	const spawned = (model: string, n: number, what: string) => waitFor(() => requests(model), (count) => count >= n, { timeoutMs: 60_000, what });
	const current = (jobId: string) => { const r = f.post.fleet.require(jobId); return [r.worker.model, r.routing?.operator_pick]; };
	const pickOnce = async (jobId: string, extra: { risk?: "high"; thinking?: "minimal" } = {}) => {
		const model = picked[jobId]!;
		await f.post.dispatch({ jobId, task: `Brief for ${jobId}.`, model, operatorQuote: seedOperatorPick(f.home, model, { jobId }), fetch: false, toolCallCap: 100, ...extra });
		await spawned(model, 1, `${jobId}'s picked worker`);
		assert.deepEqual([f.post.fleet.require(jobId).worker.model, f.post.fleet.require(jobId).routing?.operator_pick?.model], [model, model]);
		return f.post.fleet.require(jobId).routing!.operator_pick!;
	};
	// A later launch continues the picked attempt: it is never frozen as replaced, and no new pick is claimed.
	const replayed = (jobId: string) => assert.equal(existsSync(join(f.home, LAYOUT.runs, jobId, "attempts")), false, `${jobId}: no snapshot`);

	// Dispatch retry of the same job id after a teardown: another model is refused by name, no model replays the
	// claimed pick, and a third attempt after a rubric change (naming the unrouted pick itself) still replays it.
	const first = await pickOnce(retry, { thinking: "minimal" });
	const again = async () => {
		await f.post.tearDown(retry, { force: true });
		execFileSync("git", ["-C", f.clone, "branch", "-D", retry], { stdio: "ignore" });
	};
	const replayedRoute = (n: number, what: string) => spawned(picked[retry]!, n, what).then(() => {
		const event = f.events(retry, "routing_resolved").at(-1)!;
		assert.deepEqual([current(retry), event.model, event.thinking, event.operator_pick, event.replayed_pick], [[picked[retry], first], picked[retry], "minimal", first, first.attempt_id], what);
	});
	await again();
	await assert.rejects(f.post.dispatch({ jobId: retry, task: "again", model: rubricA, fetch: false }),
		/operator_pick_consumed: \S+ already had its one operator pick \(\S+, attempt \S+\) and a re-dispatch of that job id replays it, not model \S+d2-rubric-a/);
	// The picked attempt's effort and CLI replay too (a model-only proof names no CLI): another one is refused, not applied.
	await assert.rejects(f.post.dispatch({ jobId: retry, task: "again", thinking: "high", fetch: false }), /operator_pick_consumed: .*not thinking high \(the attempt ran at minimal\)/);
	await assert.rejects(f.post.dispatch({ jobId: retry, task: "again", driver: "codex", fetch: false }), /operator_pick_consumed: .*not the codex CLI \(the attempt ran on pi\)/);
	await f.post.dispatch({ jobId: retry, task: "again", fetch: false });
	await replayedRoute(2, "the retry replays the pick");
	await again();
	rubric(rubricB);
	await f.post.dispatch({ jobId: retry, task: "third", model: picked[retry], fetch: false });
	await replayedRoute(3, "the third attempt replays the pick on the changed rubric");
	assert.deepEqual([requests(rubricA), requests(rubricB)], [0, 0], "no retry ran the rubric");
	replayed(retry);
	rubric(rubricA);
	await f.post.tearDown(retry, { force: true });

	// Observed death: bounded recovery revives the same session on the picked model.
	const dying = await pickOnce(death);
	process.kill(f.post.fleet.require(death).worker.pid, "SIGKILL");
	await spawned(picked[death]!, 2, "the recovered worker's revive brief");
	assert.deepEqual([current(death), f.events(death, "recovery_attempted").length], [[picked[death], dying], 1]);
	assert.equal(f.events(death, "worker_revived").at(-1)?.replayed_pick, dying.attempt_id);
	replayed(death);

	// cp_revive of a held job whose worker is gone: refused by name while role deny blocks the pick, then replayed.
	const reported = await pickOnce(held);
	await waitFor(() => f.post.fleet.get(held), (record) => record?.phase === "held" && f.post.manager.get(held)?.worker.busy === false, { timeoutMs: 60_000, what: "held and idle" });
	const heldPid = f.post.fleet.require(held).worker.pid;
	process.kill(heldPid, "SIGKILL");
	await waitFor(() => alive(heldPid), (up) => !up, { timeoutMs: 30_000, what: "the held worker gone" });
	await waitFor(() => f.post.manager.get(held), (worker) => worker === undefined, { timeoutMs: 30_000, what: "the manager observed it" });
	const heldTurns = requests(picked[held]!);
	const routed = JSON.parse(readFileSync(join(f.home, LAYOUT.routingFile), "utf8"));
	writeFileSync(join(f.home, LAYOUT.routingFile), JSON.stringify({ ...routed, deny_by_role: { implementer: [picked[held]] } }));
	await assert.rejects(f.post.revive(held), (error: unknown) => error instanceof ReviveError &&
		/\(route_refused\): .*operator pick \S+ \(attempt \S+\) is now denied for role implementer.*never falls back.*dispatch a new job id for routing/s.test(error.message));
	assert.deepEqual([f.post.manager.get(held), current(held)], [undefined, [picked[held], reported]], "nothing spawned, nothing rewritten");
	rubric(rubricA);
	// A valid claim beside a record that keeps its attempt id but names another (routed) model is refused, never spawned.
	const recordOf = () => f.post.fleet.require(held);
	const swap = (model: string) => f.post.fleet.mutate((jobs) => {
		const job = jobs.find((each) => each.job_id === held)!;
		job.worker.model = model;
		job.routing!.operator_pick!.model = model;
	});
	await swap(rubricA);
	await assert.rejects(f.post.revive(held), (error: unknown) => error instanceof ReviveError &&
		/\(route_refused\): .*recorded model \S+d2-rubric-a does not match the record's operator pick \S+d2-rubric-a \(attempt \S+; job claim and proof: \S+d2-held, attempt/s.test(error.message));
	assert.deepEqual([f.post.manager.get(held), requests(rubricA)], [undefined, 0], "the swapped identity never ran");
	// A legacy retry record (no operator_pick) beside the valid claim is refused as a mismatch, never resumed unpicked or
	// told model_unrouted, even once its model left the rubric.
	rubric(rubricB), await f.post.fleet.mutate((jobs) => void delete jobs.find((each) => each.job_id === held)!.routing!.operator_pick);
	await assert.rejects(f.post.revive(held), (error: unknown) => error instanceof ReviveError && /\(route_refused\): .*recorded model \S+d2-rubric-a does not match a record without its operator pick \(job claim and proof: \S+d2-held, attempt.*a backed claim replays/s.test(error.message));
	assert.deepEqual([f.post.manager.get(held), requests(rubricA)], [undefined, 0], "the legacy record's model never ran");
	await f.post.fleet.mutate((jobs) => void (jobs.find((each) => each.job_id === held)!.routing!.operator_pick = { ...reported, model: rubricA }));
	await swap(picked[held]!);
	assert.deepEqual(recordOf().routing?.operator_pick, reported);
	await f.post.revive(held);
	await f.post.send({ jobId: held, message: "Continue." });
	await spawned(picked[held]!, heldTurns + 1, "the revived worker's turn");
	assert.deepEqual(current(held), [picked[held], reported]);
	replayed(held);

	// continue_failed: a risk:high death is never auto-recovered; the operator's continue replays the pick.
	const cut = await pickOnce(failed, { risk: "high" });
	process.kill(f.post.fleet.require(failed).worker.pid, "SIGKILL");
	await waitFor(() => f.post.fleet.require(failed), (job) => job.phase === "failed", { timeoutMs: 30_000, what: "the recorded death" });
	await f.post.revive(failed, { continueFailed: true });
	await f.post.send({ jobId: failed, message: "Continue." });
	await spawned(picked[failed]!, 2, "the continued worker's turn");
	assert.deepEqual([current(failed), f.post.fleet.require(failed).routing?.risk], [[picked[failed], cut], "high"]);
	replayed(failed);
	assert.deepEqual([retry, death, failed].map((jobId) => requests(picked[jobId]!)).concat(requests(rubricA)), [3, 2, 2, 0], "no later launch fell back to the rubric");
});

// R1 D2 (es-6bb80f): a repair cp_send relaunches a released picked author itself, after the rubric changed under it.
// Negative control: a fresh resume route spawns the new rubric row's model and drops operator_pick.
test("R1 D2 repair send: cp_send relaunches a released picked author on its picked model, driver and effort, spending no new pick", { skip: SKIP, timeout: 180_000 }, async (t) => {
	const f = await bench(t);
	writeFileSync(join(f.home, LAYOUT.budgetsFile), JSON.stringify({ ...DEFAULT_BUDGET_CONFIG, spawn_cap: 1 }));
	const [picked, other] = [await f.job("d2-repair", "pr"), await f.job("d2-default", "pr")];
	const filed = (jobId: string): ScriptStep[] => [{ kind: "tool_calls", calls: [{ name: "report_result", args: {
		job_id: jobId, kind: "ship", status: "blocked", summary: "Waiting on a human.", blockers: ["a human must pick the API"] } }] }, { kind: "text", text: "filed" }, { kind: "hang" }];
	const pickedModel = f.provider.addScript("d2-repair", filed(picked));
	const defaultModel = f.script("d2-default", [...filed(other), { kind: "hang" }]);
	const idle = (jobId: string) => waitFor(() => f.post.fleet.get(jobId), (record) => record?.phase === "held" && f.post.manager.get(jobId)?.worker.busy === false,
		{ timeoutMs: 60_000, what: `${jobId} held and idle` });
	// A distinctive saved effort (the implementer profile says medium): the relaunched pi child must get it.
	const spawns = captureSpawns(f.post.manager);
	await f.post.dispatch({ jobId: picked, task: `Brief for ${picked}.`, model: pickedModel, thinking: "minimal", operatorQuote: seedOperatorPick(f.home, pickedModel, { jobId: picked }), fetch: false, toolCallCap: 100 });
	await idle(picked);
	const before = f.post.fleet.require(picked);
	assert.equal(before.routing?.thinking, "minimal");
	await f.dispatch(other, defaultModel);
	await idle(other);
	assert.equal(f.post.manager.get(picked), undefined, "the second dispatch released the picked author");
	const config = JSON.parse(readFileSync(join(f.home, LAYOUT.routingFile), "utf8"));
	writeFileSync(join(f.home, LAYOUT.routingFile), JSON.stringify({ ...config, rubric: [{ id: "d2-changed", role: "implementer", model: defaultModel }, ...config.rubric] }));
	const [turns, defaultTurns] = [f.provider.requests("d2-repair").length, f.provider.requests("d2-default").length];
	await f.post.send({ jobId: picked, message: "CI failed: fix it.", purpose: "repair" });
	await waitFor(() => f.provider.requests("d2-repair").length, (n) => n > turns, { timeoutMs: 60_000, what: "the relaunched picked worker's turn" });
	const after = f.post.fleet.require(picked);
	assert.deepEqual([after.worker.model, after.worker.driver, after.routing], [pickedModel, before.worker.driver, before.routing], "model, driver, effort and pick kept");
	assert.deepEqual([f.post.manager.get(picked)?.model, f.events(picked, "worker_revived").at(-1)?.replayed_pick], [pickedModel, before.routing?.operator_pick?.attempt_id]);
	assert.deepEqual([f.events(picked, "routing_resolved").length, f.provider.requests("d2-default").length], [1, defaultTurns], "no new route, no default model");
	const relaunched = spawns.filter((each) => each.request.identity.jobId === picked);
	assert.deepEqual(relaunched.map((each) => [each.request.model, argOf(each.args, "--thinking")]), [[pickedModel, "minimal"], [pickedModel, "minimal"]],
		"the dispatch and the relaunch both launched pi on the picked model at the saved effort");
});

// R1 D2 split (sameJobPick): a bound's redispatch is a new session of the SAME job id and replays its pick; a new
// job id has no claim, so it routes on the rubric and its revive replays nothing. Negative control: a fresh route.
test("R1 D2 relaunch split: a bound redispatch of a picked job replays its pick in a new session; a new job id routes on the rubric and revives without a pick", { skip: SKIP, timeout: 180_000 }, async (t) => {
	const f = await bench(t);
	const [picked, fresh] = [await f.job("d2-bound"), await f.job("d2-new")];
	const pickedModel = f.provider.addScript("d2-bound", [bash("echo one"), bash("echo two"), bash("sleep 5"), { kind: "hang" }]);
	const rubricModel = f.script("d2-rubric", [{ kind: "hang" }, { kind: "hang" }]);
	const config = JSON.parse(readFileSync(join(f.home, LAYOUT.routingFile), "utf8"));
	writeFileSync(join(f.home, LAYOUT.routingFile), JSON.stringify({ ...config, rubric: [{ id: "d2-split", role: "implementer", model: rubricModel }, ...config.rubric] }));
	await f.post.dispatch({ jobId: picked, task: `Brief for ${picked}.`, model: pickedModel, operatorQuote: seedOperatorPick(f.home, pickedModel, { jobId: picked }), fetch: false, toolCallCap: 2 });
	const first = f.post.fleet.require(picked);
	await waitFor(() => f.events(picked, "recovery_attempted").length, (n) => n === 1, { timeoutMs: 60_000, what: "the bound's redispatch" });
	const redispatched = await waitFor(() => f.post.fleet.require(picked), (job) => job.phase === "waiting" && job.worker.pid !== first.worker.pid, { timeoutMs: 30_000, what: "the new session" });
	await waitFor(() => f.provider.requests("d2-bound").length, (n) => n >= 4, { timeoutMs: 30_000, what: "the redispatch brief on the picked model" });
	assert.notEqual(redispatched.worker.session_file, first.worker.session_file, "a redispatch is a new session");
	assert.deepEqual([redispatched.worker.model, redispatched.worker.driver, redispatched.routing], [pickedModel, first.worker.driver, first.routing], "model, driver, effort and pick kept");
	assert.deepEqual([f.events(picked, "routing_resolved").length, existsSync(join(f.home, LAYOUT.runs, picked, "attempts")), f.provider.requests("d2-rubric").length], [1, false, 0], "no new route, snapshot or rubric turn");

	await f.post.dispatch({ jobId: fresh, task: `Brief for ${fresh}.`, fetch: false, toolCallCap: 100 });
	await waitFor(() => f.provider.requests("d2-rubric").length, (n) => n === 1, { timeoutMs: 30_000, what: "the new job's rubric worker" });
	const routed = f.events(fresh, "routing_resolved").at(-1);
	assert.deepEqual([f.post.fleet.require(fresh).worker.model, f.post.fleet.require(fresh).routing?.operator_pick, routed?.source, routed?.replayed_pick], [rubricModel, undefined, "rubric", undefined]);
	process.kill(f.post.fleet.require(fresh).worker.pid, "SIGKILL");
	await waitFor(() => f.provider.requests("d2-rubric").length, (n) => n === 2, { timeoutMs: 60_000, what: "the new job's revive brief" });
	const revived = f.events(fresh, "worker_revived");
	assert.deepEqual([f.post.fleet.require(fresh).worker.model, revived.length, revived.at(-1)?.replayed_pick], [rubricModel, 1, undefined]);
});

test("P8d unreported bound: a spent count written to the fleet file by another store is the budget a live settle reads; the same job without it is prompted", { skip: SKIP, timeout: 120_000 }, async (t) => {
	const f = await bench(t);
	let seed = (): void => {};
	const seeded = new Promise<void>((resolve) => (seed = resolve));
	const [spent, fresh] = [await f.job("spent"), await f.job("fresh")];
	for (const jobId of [spent, fresh]) await f.dispatch(jobId, f.script(jobId === spent ? "spent" : "fresh", [bash("echo x > w.txt && echo ok"), { kind: "hang", until: seeded }, { kind: "hang" }]));
	await waitFor(() => f.provider.requests("spent").length + f.provider.requests("fresh").length, (n) => n === 4, { timeoutMs: 60_000, what: "both turns held open" });
	// What a restarted parent finds: the count on disk, written by a store that shares no memory with this post.
	await new FleetStore({ home: f.home }).patch(spent, { unreported_settles: MAX_RECOVERY_PROMPTS });
	seed();

	await waitFor(() => f.events(spent, "recovery_exhausted").length, (n) => n === 1, { timeoutMs: 60_000, what: "the spent budget's record" });
	assert.deepEqual([f.events(spent, "recovery_prompted").length, f.provider.requests("spent").length], [0, 2], "a spent budget on disk is not a new one");
	assert.equal(f.post.fleet.require(spent).unreported_settles, MAX_RECOVERY_PROMPTS + 1);
	await waitFor(() => f.events(fresh, "recovery_prompted").length, (n) => n === 1, { timeoutMs: 60_000, what: "the fresh job's first prompt" });
	assert.equal(f.events(fresh, "recovery_prompted")[0]?.attempt, 1);
});

test("P8d release: a revive at the spawn cap releases the other idle held author, never itself, and spawns into the reserved slot", { skip: SKIP, timeout: 180_000 }, async (t) => {
	const f = await bench(t);
	writeFileSync(join(f.home, LAYOUT.budgetsFile), JSON.stringify({ ...DEFAULT_BUDGET_CONFIG, spawn_cap: 1 }));
	const sha = git(f.clone, "rev-parse", "HEAD");
	const author = async (slug: string, pr: number): Promise<string> => {
		const jobId = await f.job(slug, "pr");
		const model = f.script(slug, [bash("git push -q --set-upstream origin HEAD"), { kind: "tool_calls", calls: [{ name: "report_result", args: {
			job_id: jobId, kind: "ship", status: "done", summary: "Fixture delivery.", branch: jobId, head_sha: sha, pr_url: `https://github.com/example/demo/pull/${pr}` } }] },
			{ kind: "text", text: "reported" }, { kind: "hang" }]);
		await f.dispatch(jobId, model);
		await waitFor(() => f.post.fleet.get(jobId), (record) => record?.phase === "held" && f.post.manager.get(jobId)?.worker.busy === false, { timeoutMs: 60_000, what: `${slug} held and idle` });
		return jobId;
	};
	const first = await author("first", 1);
	const second = await author("second", 2);
	assert.equal(f.post.manager.get(first), undefined, "the second dispatch released the first author");

	const revived = await f.post.revive(first);
	assert.equal(f.post.manager.get(first)?.worker.pid, revived.pid);
	assert.equal(f.post.manager.get(second), undefined, "the other idle author was released");
	assert.equal(f.post.manager.reserved, 0, "the spawn consumed the reservation");
	assert.equal(f.events(first, "worker_revived").at(-1)?.continuation, "held_release");
	assert.deepEqual([f.post.fleet.require(first).phase, f.post.fleet.require(second).phase], ["held", "held"], "a release keeps each phase");
	assert.equal(f.events(second, "held_released").at(-1)?.for_job, first);
});

test("P8d failure classes: a kill is classified by what the log shows (settled_without_report, crash mid pi-retry, provider_limit after pi's ladder), and a reported run or a teardown's own close is no failure", { skip: SKIP, timeout: 180_000 }, async (t) => {
	const f = await bench(t);
	const [silent, reported, torn, retrying, limited] = [await f.job("silent"), await f.job("reported"), await f.job("torn"), await f.job("retrying"), await f.job("limited")];
	const overloaded: ScriptStep = { kind: "error", status: 529, message: "529 overloaded", repeat: 20 };
	await f.dispatch(silent, f.script("silent", [{ kind: "text", text: "done" }, { kind: "text", text: "still done" }]));
	await f.dispatch(reported, f.script("reported", [{ kind: "tool_calls", calls: [{ name: "report_result", args: {
		job_id: reported, kind: "ship", status: "blocked", summary: "Waiting on a human.", blockers: ["a human must pick the API"] } }] }, { kind: "text", text: "filed" }]));
	await f.dispatch(torn, f.script("torn", [{ kind: "text", text: "done" }, { kind: "text", text: "still done" }]));
	await f.dispatch(retrying, f.script("retrying", [overloaded]));
	await f.dispatch(limited, f.script("limited", [overloaded]));
	for (const jobId of [silent, torn]) {
		await waitFor(() => f.events(jobId, "settled_without_report").length, (n) => n === 1, { timeoutMs: 60_000, what: `${jobId} settled twice, unreported` });
	}
	await waitFor(() => f.post.fleet.require(reported).reported_at, Boolean, { timeoutMs: 60_000, what: "the accepted envelope" });
	const piEvents = (jobId: string, type: string): number => readRunEvents(f.home, jobId).filter((event) => event.source === "pi" && event.type === type).length;
	await waitFor(() => piEvents(retrying, "auto_retry_start"), (n) => n >= 1, { timeoutMs: 30_000, what: "pi's own retry ladder" });
	process.kill(f.post.fleet.require(retrying).worker.pid, "SIGKILL");
	assert.equal(piEvents(retrying, "auto_retry_end"), 0, "killed while pi's ladder was still open");
	await waitFor(() => f.events(limited, "outer_retry_attempt").length, (n) => n === 1, { timeoutMs: 60_000, what: "pi's ladder giving up" });

	for (const jobId of [silent, reported, limited]) process.kill(f.post.fleet.require(jobId).worker.pid, "SIGKILL");
	const failure = async (jobId: string): Promise<Record<string, unknown> | undefined> =>
		(await waitFor(() => f.events(jobId, "failure"), (rows) => rows.length === 1, { timeoutMs: 30_000, what: `${jobId}'s death` }))[0];
	const [quiet, midRetry, gaveUp] = [await failure(silent), await failure(retrying), await failure(limited)];
	assert.equal(quiet?.class, "settled_without_report", "a settle before the exit is not a crash");
	assert.match(String(quiet?.message), /without calling report_result .* cp_revive relaunches this worker/);
	assert.equal(midRetry?.class, "crash", "a model error pi is still retrying is not dead on arrival");
	assert.equal(gaveUp?.class, "provider_limit", "pi's ladder gave up before the kill");
	assert.match(String(gaveUp?.message), /^provider retries exhausted: 529: .*529 overloaded/);

	const down = await f.post.tearDown(torn, { force: true });
	assert.equal(down.torn_down, true, JSON.stringify(down));
	await new Promise((resolve) => setTimeout(resolve, 1_500));
	assert.equal(f.events(torn, "shutdown_requested").length > 0, true);
	assert.deepEqual([f.events(reported, "failure"), f.events(torn, "failure")], [[], []], "a reported run and an asked-for close are no failure");
	assert.notEqual(f.post.fleet.get(reported)?.phase, "failed");
});

test("P8d budget gate: a cache-heavy run is warned on its billable tokens, and a steer to a busy worker over its token ceiling is still queued", { skip: SKIP, timeout: 180_000 }, async (t) => {
	const f = await bench(t);
	writeFileSync(join(f.home, LAYOUT.budgetsFile), JSON.stringify({ ...DEFAULT_BUDGET_CONFIG, per_job_tokens: 1000, per_job_cost_usd: 5 }));
	const [warm, steer] = [await f.job("warm"), await f.job("steer")];
	await f.dispatch(warm, f.script("warm", [{ kind: "text", text: "cached", usage: { prompt_tokens: 50_800, cached_tokens: 50_000, completion_tokens: 50 } },
		{ kind: "text", text: "nudged" }, { kind: "text", text: "second" }]));
	await waitFor(() => f.events(warm, "settled_without_report").length, (n) => n === 1, { timeoutMs: 60_000, what: "the warm run's nudge to settle" });
	const warned = await f.post.send({ jobId: warm, message: "second" });
	assert.deepEqual([warned.receipt, warned.budget?.state], ["delivered", "warn"], `ratio ${warned.budget?.ratio}`);
	assert.ok((warned.budget?.tokens.used ?? 0) < 1000, "cache_read is not billed against the token ceiling");
	assert.match(warned.budget?.message ?? "", /budget at 9\d%: \d+\/1000 billable tokens \(\d+ total, 50000 cache-read\)/);
	assert.equal(f.events(warm, "budget_warning").length, 1);

	// The mock's cost table is zero: 5200 billable tokens over a 1000 ceiling, $0 of $5 (the cp-n10 shape).
	await f.dispatch(steer, f.script("steer", [{ kind: "tool_calls", calls: [{ name: "bash", args: { command: "sleep 3 && echo slept" } }],
		usage: { prompt_tokens: 5000, completion_tokens: 200 } }, { kind: "text", text: "acknowledged" }, { kind: "text", text: "and the steer" }]));
	await waitFor(() => f.toolStarts(steer), (n) => n === 1, { timeoutMs: 60_000, what: "the slow bash call" });
	const steered = await f.post.send({ jobId: steer, message: "rebase before you open the PR", mode: "steer" });
	assert.deepEqual([steered.receipt, steered.budget?.state], ["queued", "exceeded"], JSON.stringify(steered.budget));
	assert.ok(steered.budget && steered.budget.tokens.used > steered.budget.tokens.limit && steered.budget.cost.used < steered.budget.cost.limit / 2);
	assert.match(steered.budget?.message ?? "", /escalating to the operator/);
	await waitFor(() => f.events(steer, "steer_sent").length, (n) => n === 1, { timeoutMs: 30_000, what: "the steer to reach the worker" });
	assert.equal(f.post.manager.get(steer)?.worker.alive, true, "a breach never kills the worker");
	assert.equal(f.events(steer, "budget_exceeded").length > 0, true);
});

