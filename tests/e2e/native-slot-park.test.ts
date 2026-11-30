/**
 * PR-B: a reported, held, idle Claude CLI author gives up its slot on demand at max_concurrent 1 and is restored on
 * its own session by its next send (operator, CI repair, review revise, conflict repair), through the real CommandPost
 * with fake-claude against the loopback model, a scripted gh and a pi mock reviewer at the boundary.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { type TestContext, test } from "node:test";
import { CommandPost } from "../../src/command-post.ts";
import { isoTimestamp, LAYOUT, paths } from "../../src/contracts.ts";
import { isDiffReviewWait } from "../../src/diff-review.ts";
import { readNativeSession } from "../../src/drivers/claude-followup.ts";
import { REPORT_TOOL } from "../../src/drivers/claude-spike.ts";
import { VERDICT_TOOL } from "../../src/drivers/claude-verdict.ts";
import { IntegrationHolds } from "../../src/integration-hold.ts";
import { type ClaudeStep, FAKE_NATIVE_MODEL } from "../harness/claude-mock-provider.ts";
import { readRunEvents, REPO_ROOT, routeDriver, routeNamed, treehouseAvailable, waitFor } from "../harness/index.ts";
import { nativeWorkerHome } from "../harness/native-worker.ts";
import { writeWindowPass } from "../harness/review-window.ts";
import { type GhState, json, run, writeFakeGh } from "./landing-helpers.ts";

const skip = treehouseAvailable() ? false : "needs treehouse on PATH (the ship job takes a lease)";
type Payload = Record<string, unknown>;
type Home = Awaited<ReturnType<typeof nativeWorkerHome>>;
const calls = (...uses: Array<{ name: string; input: unknown }>): ClaudeStep => ({ kind: "tool_use", calls: uses as never });
const flags = { destructive_scope: false, scope_growth: false, blocking_unknowns: false };

/** Author X (ship/pr) and planner Y (research) on one Claude CLI; `compose` orders the one shared model script. */
async function parkHome(t: TestContext, number: number, compose: (s: Steps) => ClaudeStep[], opts: { continuation?: boolean; owns?: { value: boolean } } = {}) {
	const ids = { x: "", y: "" };
	const prUrl = `https://github.com/example/demo/pull/${number}`;
	let h!: Home;
	const git = (...args: string[]) => execFileSync("git", args, { cwd: h.worktree(ids.x), encoding: "utf8" }).trim();
	const report = (summary: string) => () => ({ job_id: ids.x, kind: "ship", status: "done", summary, branch: ids.x, head_sha: git("rev-parse", "HEAD"), pr_url: prUrl });
	const steps = {
		author: (beforeAnswer?: () => Promise<void>): ClaudeStep[] => [
			calls({ name: "Write", input: () => ({ file_path: join(h.worktree(ids.x), "src", "parked.ts"), content: "export const parked = true;\n" }) }),
			calls({ name: "Bash", input: { command: "git add -A && git commit -q -m parked" } }),
			calls({ name: "mcp__picp__git_push", input: {} }),
			calls({ name: REPORT_TOOL, input: report("Shipped natively.") }),
			{ kind: "text", text: "Reported.", ...(beforeAnswer ? { beforeAnswer } : {}) },
		],
		planner: (): ClaudeStep[] => [
			calls({ name: "Write", input: () => ({ file_path: join(h.b.home, paths.artifactFile(ids.y)), content: "# planned\n" }) }),
			calls({ name: REPORT_TOOL, input: () => ({ job_id: ids.y, kind: "research", status: "done", summary: "Planned natively.", artifact_path: join(h.b.home, paths.artifactFile(ids.y)),
				plan_summary: { goal: "Name the package.", approach: ["Read README.md."], acceptance: ["The name is reported."], risk: "None.", touched: ["README.md"] } }) }),
			{ kind: "text", text: "Planned." },
		],
		// The revive prompt's turn, then the restoring send's own turn: a new head and generation 2.
		restored: (): ClaudeStep[] => [
			{ kind: "text", text: "Resumed." },
			calls({ name: "Bash", input: { command: "git commit --allow-empty -q -m restored" } }),
			calls({ name: "mcp__picp__git_push", input: {} }),
			calls({ name: REPORT_TOOL, input: report("Restored natively.") }),
			{ kind: "text", text: "Restored." },
		],
	};
	h = await nativeWorkerHome(t, compose(steps));
	const ghBin = join(h.fakeHome, "gh-bin");
	const stateFile = join(h.fakeHome, "gh-state.json");
	const countsFile = join(h.fakeHome, "gh-counts.json");
	const gh: GhState = { prs: {}, runs: [] };
	const setGh = (patch: Partial<GhState>) => {
		Object.assign(gh, patch);
		writeFileSync(stateFile, JSON.stringify(gh));
		rmSync(countsFile, { force: true });
	};
	writeFakeGh(ghBin, stateFile, countsFile, join(h.fakeHome, "gh-calls.log"), join(h.b.home, LAYOUT.ciRerunsFile));
	const saved = { PATH: process.env.PATH, CP_CI_WATCH_SECONDS: process.env.CP_CI_WATCH_SECONDS };
	const path = [ghBin, h.env.PATH].join(delimiter);
	process.env.PATH = path;
	process.env.CP_CI_WATCH_SECONDS = "1";
	t.after(() => {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});
	const parentEnv = { ...process.env, ...h.b.agent.env, ...h.env, PATH: path };
	const post = h.b.ownPost(new CommandPost({ home: h.b.home, packageRoot: REPO_ROOT, holdsParentLock: () => opts.owns?.value ?? true, continuation: opts.continuation === true, parentEnv }));
	ids.x = (await h.job("ship", "pr")).id;
	ids.y = (await h.job("research")).id;
	setGh({ prs: { [ids.x]: { number, url: prUrl } } });
	const events = (id: string) => readRunEvents(h.b.home, id);
	const count = (id: string, type: string) => events(id).filter((event) => event.type === type).length;
	const waitCount = (id: string, type: string, n: number, what: string) =>
		waitFor(() => count(id, type), (found) => found >= n, { timeoutMs: 120_000, what });
	const payloads = (id: string, type: string) => events(id).filter((event) => event.type === type).map((event) => event.payload as Payload);
	const drained = () => (opts.continuation ? post.continuation.serialize(ids.x, async () => {}) : Promise.resolve());
	const dispatchX = async () => {
		await post.dispatch({ jobId: ids.x, task: "Add src/parked.ts, push and open a PR.", model: FAKE_NATIVE_MODEL, driver: "claude", fetch: false });
	};
	const dispatchY = () => post.dispatch({ jobId: ids.y, task: "Report the repo's package name.", model: FAKE_NATIVE_MODEL, driver: "claude", fetch: false });
	/** X reports and settles idle; Y's dispatch on the full CLI releases X and Y runs its turn to the end. */
	const park = async () => {
		await dispatchX();
		await waitCount(ids.x, "agent_settled", 1, "X's reported turn settles");
		await drained();
		const dispatched = await dispatchY();
		await waitCount(ids.y, "agent_settled", 1, "Y's turn settles");
		return dispatched;
	};
	/** Y leaves the CLI (its torn-down slot wakes the native wait queue). */
	const freeY = async () => {
		const torn = await post.tearDown(ids.y);
		assert.equal(torn.torn_down, true, JSON.stringify(torn));
	};
	/** CI watch ticks until X was checked on a red head, then X's continuation lane drains. */
	const tickRed = async (runId: number, head: string) => {
		setGh({ runs: [run(runId, head, "completed", "failure")] });
		for (const deadline = Date.now() + 60_000; !(await post.ciTick()).checked.includes(ids.x); await new Promise((resolve) => setTimeout(resolve, 200))) {
			if (Date.now() > deadline) assert.fail("the CI watch never checked X");
		}
		await drained();
	};
	/** The restore: one held_release revive, a resuming revive prompt, a second generation on a new head. */
	const assertRestored = async (purpose?: "repair") => {
		await waitCount(ids.x, "envelope_received", 2, "X's restored report");
		const revived = payloads(ids.x, "worker_revived");
		assert.deepEqual(revived.map((payload) => payload.continuation), ["held_release"], JSON.stringify(revived));
		const prompts = payloads(ids.x, "prompt_sent").concat(payloads(ids.x, "follow_up_sent"));
		assert.ok(prompts.some((p) => p.native_revive === true && p.receipt === "delivered" && p.disposition === "resuming"), JSON.stringify(prompts));
		const sent = prompts.filter((p) => p.native_revive !== true);
		assert.ok(sent.some((p) => (p.receipt === "delivered" || p.receipt === "queued") && p.purpose === purpose), JSON.stringify(sent));
		assert.equal(post.fleet.require(ids.x).worker.exited_at, undefined, "the revive cleared the release's exit stamp");
		assert.equal(post.fleet.require(ids.x).supersessions, 1);
		assert.equal(post.heldRelease.wasReleased(ids.x), false);
	};
	return { h, post, ids, prUrl, git, setGh, events, count, waitCount, payloads, drained, tickRed, dispatchX, dispatchY, park, freeY, assertRestored };
}
type Steps = { author: (beforeAnswer?: () => Promise<void>) => ClaudeStep[]; planner: () => ClaudeStep[]; restored: () => ClaudeStep[] };

/**
 * A `claude` first on the parent's PATH only (workers keep theirs): while `hold()` is on, the first `--version` (a
 * native send's admission, after its in-flight count is taken) waits until `release()`; later calls pass through.
 */
function versionGate(t: TestContext, f: { h: Home }) {
	const dir = mkdtempSync(join(tmpdir(), "cp-park-gate-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const [hold, entered] = [join(dir, "hold"), join(dir, "entered")];
	writeFileSync(join(dir, "claude"), `#!/bin/sh\nif [ "$1" = "--version" ] && [ -f '${hold}' ] && [ ! -f '${entered}' ]; then : > '${entered}'; while [ -f '${hold}' ]; do sleep 0.05; done; fi\nexec '${join(f.h.fakeHome, "bin", "claude")}' "$@"\n`, { mode: 0o755 });
	process.env.PATH = [dir, process.env.PATH].join(delimiter);
	return {
		hold: () => writeFileSync(hold, "hold"),
		entered: () => waitFor(() => existsSync(entered), Boolean, { timeoutMs: 60_000, what: "the send's admission at the gate" }),
		release: () => rmSync(hold, { force: true }),
	};
}

// Scenario B1/B2/B3: Given a held idle Claude CLI author X at max_concurrent 1, When a fresh claude job Y is
// dispatched, Then Y starts at once and X keeps phase, lease, worktree, branch and session (exit stamped); a cp_send to
// X while Y lives waits for that CLI, and after Y's teardown it restores X on its own session and a new generation.
test("B1-B3: a fresh dispatch releases the held idle native author, which keeps its job and is restored by cp_send", { skip, timeout: 420_000 }, async (t) => {
	const f = await parkHome(t, 51, (s) => [...s.author(), ...s.planner(), ...s.restored()]);
	await f.dispatchX();
	await f.waitCount(f.ids.x, "agent_settled", 1, "X's reported turn settles");
	const before = f.post.fleet.require(f.ids.x);
	const dispatched = await f.dispatchY();
	assert.equal(dispatched.receipt, "accepted", JSON.stringify(dispatched));
	assert.equal(f.post.fleet.require(f.ids.y).worker.driver, "claude");
	assert.match(f.post.fleet.require(f.ids.y).routing?.driver_reason ?? "", new RegExp(`; released ${f.ids.x}$`));
	const released = f.payloads(f.ids.x, "held_released");
	assert.deepEqual(released, [{ for_job: f.ids.y, reason: "native slot", driver: "claude" }]);
	const after = f.post.fleet.require(f.ids.x);
	assert.deepEqual([after.phase, after.lease_id, after.worktree, after.branch, after.worker.session_file], [before.phase, before.lease_id, before.worktree, before.branch, before.worker.session_file]);
	assert.equal(existsSync(readNativeSession(after.worker.session_file).scratch_dir), true, "the scratch dir is kept");
	assert.ok(after.worker.exited_at, "the fleet stamps the observed exit, so the slot count frees");
	assert.equal(f.post.manager.get(f.ids.x), undefined);
	await f.waitCount(f.ids.y, "agent_settled", 1, "Y's turn settles");
	const waiting = await f.post.send({ jobId: f.ids.x, message: "Follow-up: commit once more and report." });
	assert.deepEqual([waiting.receipt, waiting.waiting], ["queued", "waiting for Claude CLI capacity"], JSON.stringify(waiting));
	assert.equal(f.count(f.ids.x, "worker_revived"), 0, "a full CLI never restores X onto another slot");
	await f.freeY();
	await f.assertRestored();
});

// Scenario C4: Given X released for Y and Y torn down, When CI turns red on X's head, Then the continuation's repair
// restores X on its session (held_release) and X files a new generation.
test("C4: the continuation's CI repair restores a released native author and a new generation follows", { skip, timeout: 420_000 }, async (t) => {
	const f = await parkHome(t, 52, (s) => [...s.author(), ...s.planner(), ...s.restored()], { continuation: true });
	await f.park();
	await f.freeY();
	const head = f.git("rev-parse", "HEAD");
	await f.tickRed(52, head);
	await f.assertRestored("repair");
	assert.notEqual(f.git("rev-parse", "HEAD"), head, "the repair pushed a new head");
	assert.equal(f.post.integrator.get(f.ids.x)?.resolve_attempts, 1);
});

// Scenario (amendment 3, review revise): Given X released and Y torn down, When a pi reviewer's cp_review of X returns
// revise, Then the revise restores X on its session and X files a new generation.
test("B3-revise: a review revise restores a released native author and a new generation follows", { skip, timeout: 420_000 }, async (t) => {
	const f = await parkHome(t, 53, (s) => [...s.author(), ...s.planner(), ...s.restored()]);
	await f.park();
	await f.freeY();
	const reviewer = f.h.b.provider.addScript("park-revise", [{ kind: "tool_calls", calls: [{ name: "report_verdict", args: {
		job_id: f.ids.x, verdict: "revise", flags, reasons: ["[severity: high] [confidence: high] missing coverage"], revisions: ["add coverage"] } }] }], { onExhausted: "repeat" });
	f.h.b.agent.writeModels(f.h.b.provider);
	routeNamed(f.h.b.home, [reviewer]);
	const started = await f.post.diffReview({ jobId: f.ids.x, model: reviewer });
	assert.ok(isDiffReviewWait(started), JSON.stringify(started));
	f.post.reviewRuns.handBack(started.key);
	await f.post.reviewRuns.settled(started.key);
	await f.assertRestored("repair");
});

// Scenario (amendment 3, conflict repair): Given X released and Y torn down, When cp_integrate finds X's reviewed green
// PR conflicting, Then the conflict promote restores X on its session and X files a new generation.
test("B3-conflict: a conflict repair restores a released native author and a new generation follows", { skip, timeout: 420_000 }, async (t) => {
	const f = await parkHome(t, 54, (s) => [...s.author(), ...s.planner(), ...s.restored()]);
	await f.park();
	await f.freeY();
	const head = f.git("rev-parse", "HEAD");
	writeWindowPass(f.h.b.home, f.ids.x, head, "2026-01-01T00:00:00Z");
	const view = { number: 54, url: f.prUrl, state: "OPEN", mergeable: "CONFLICTING", mergeStateStatus: "DIRTY", headRefName: f.ids.x, headRefOid: head, baseRefName: "main" };
	f.setGh({ integration: true, runs: [run(54, head, "completed", "success")], routes: [{ match: "pr view", replies: [json(view)] }, { match: "/rules/branches/", replies: [json([])] }] });
	const result = await f.post.integrate({ jobId: f.ids.x });
	assert.equal(result.next, "resolve", [...result.facts, result.reason].join("\n"));
	await f.assertRestored("repair");
});

// Scenario (amendment 2): Given X held by an integration hold and released for Y, When the hold is lifted and
// cp_integrate runs on its reviewed green head, Then the merge proceeds to done without the worker: no revive, no
// stranded held or released state.
test("B3-hold: lifting the hold on a released native author merges without needing the worker", { skip, timeout: 420_000 }, async (t) => {
	const f = await parkHome(t, 55, (s) => [...s.author(), ...s.planner()]);
	await f.dispatchX();
	await f.waitCount(f.ids.x, "agent_settled", 1, "X's reported turn settles");
	new IntegrationHolds(f.h.b.home).hold(f.ids.x, "operator QA");
	await f.dispatchY();
	assert.equal(f.count(f.ids.x, "held_released"), 1);
	await f.waitCount(f.ids.y, "agent_settled", 1, "Y's turn settles");
	await f.freeY();
	new IntegrationHolds(f.h.b.home).release(f.ids.x);
	const head = f.git("rev-parse", "HEAD");
	writeWindowPass(f.h.b.home, f.ids.x, head, isoTimestamp(new Date(Date.now() - 60_000)));
	f.setGh({ integration: true, runs: [run(55, head, "completed", "success")] });
	let result = await f.post.integrate({ jobId: f.ids.x });
	for (let step = 0; result.next === "advance" && step < 10; step += 1) result = await f.post.integrate({ jobId: f.ids.x });
	assert.equal(result.next, "done", [...result.facts, result.reason].join("\n"));
	assert.equal(f.post.fleet.get(f.ids.x)?.phase ?? "done", "done", "nothing stays held");
	assert.equal(f.count(f.ids.x, "worker_revived"), 0, "the merge needed no worker");
});

// Scenario (amendment 1): Given X released and its mandate paused at its spend cap, When the operator sends to X,
// Then the send is refused before any relaunch, naming X as held and released; X stays held, released and unrevived.
test("B3-budget: a send to a released native author under a spent mandate is refused and X stays held and released", { skip, timeout: 420_000 }, async (t) => {
	const f = await parkHome(t, 56, (s) => [...s.author(), ...s.planner(), ...s.restored()]);
	await f.park();
	await f.freeY();
	const past = (ms: number) => isoTimestamp(new Date(Date.now() - ms));
	const grant = f.post.mandates.issue({ projects: ["demo"], objective: "ship it", spend_cap: { usd: 10, tokens: 100_000 }, job_cap: 10, expiry: isoTimestamp(new Date(Date.now() + 86_400_000)), at: past(60_000) });
	f.post.mandates.save({ ...f.post.mandates.require(grant.id), status: "paused", paused_at: past(30_000), pause_reason: "spend_cap", expiry: past(1_000) });
	await assert.rejects(f.post.send({ jobId: f.ids.x, message: "Follow-up: commit once more and report." }),
		new RegExp(`${f.ids.x} stays held and released .*mandate ${grant.id} is paused \\(spend_cap\\)`));
	assert.equal(f.post.fleet.require(f.ids.x).phase, "held");
	assert.equal(f.post.heldRelease.wasReleased(f.ids.x), true);
	assert.equal(f.count(f.ids.x, "worker_revived"), 0);
	assert.equal(f.post.manager.get(f.ids.x), undefined);
});

// Scenario B5: Given X released for Y, When the CommandPost restarts, Then the recovery notice marks X released with
// cp_send as the restore, not a bare revivable crash.
test("B5: after a restart the recovery notice marks a released native author as released", { skip, timeout: 420_000 }, async (t) => {
	const f = await parkHome(t, 57, (s) => [...s.author(), ...s.planner()]);
	await f.park();
	await f.post.shutdown();
	const restarted = f.h.b.ownPost(new CommandPost({ home: f.h.b.home, packageRoot: REPO_ROOT, holdsParentLock: () => true }));
	await restarted.reconcile();
	const notice = restarted.durableWakeups.pending().filter((entry) => entry.kind === "recovery").map((entry) => entry.content).join("\n");
	assert.match(notice, new RegExp(`${f.ids.x} revivable \\(resumable\\): released to free a slot; cp_send restores it on its session`), notice);
});

// Scenario B4: Given a held native author that is busy, lending its slot to its reviewer, unreadable, mid-send or under
// a resolve newer than its report, When a fresh claude job is dispatched on the full CLI, Then that job is refused occupied (the tool
// queues it) and the author is never released.
test("B4: a busy, slot-lending, unreadable-session, mid-send or resolve-pending author is never released", { skip, timeout: 900_000 }, async (t) => {
	const refusedOccupied = async (f: Awaited<ReturnType<typeof parkHome>>) => {
		await assert.rejects(f.dispatchY(), (error: Error & { category?: string }) => error.category === "occupied" && /concurrency is 1/.test(error.message));
		assert.equal(f.count(f.ids.x, "held_released"), 0, "the author kept its slot");
		assert.ok(f.post.manager.get(f.ids.x)?.worker.alive, "the author's worker still runs");
	};
	await t.test("busy", async (t) => {
		const gate = { file: "" };
		const hold = () => waitFor(() => existsSync(gate.file), Boolean, { timeoutMs: 120_000, what: "the busy gate" }).then(() => undefined);
		const f = await parkHome(t, 58, (s) => [...s.author(hold), ...s.planner()]);
		gate.file = join(f.h.fakeHome, "busy-release");
		await f.dispatchX();
		await f.waitCount(f.ids.x, "envelope_received", 1, "X reported while its turn still runs");
		assert.equal(f.post.manager.get(f.ids.x)?.worker.busy, true);
		await refusedOccupied(f);
		writeFileSync(gate.file, "release");
	});
	await t.test("lending its slot to its reviewer", async (t) => {
		const gate = { file: "" };
		const hold = () => waitFor(() => existsSync(gate.file), Boolean, { timeoutMs: 120_000, what: "the verdict gate" }).then(() => undefined);
		const ids = { x: "" };
		const verdict = () => ({ job_id: ids.x, verdict: "pass", flags, reasons: ["reviewed the packet"] });
		const f = await parkHome(t, 59, (s) => [...s.author(), { kind: "tool_use", calls: [{ name: VERDICT_TOOL, input: verdict }] as never, beforeAnswer: hold }, { kind: "text", text: "Reviewed." }]);
		ids.x = f.ids.x;
		gate.file = join(f.h.fakeHome, "verdict-release");
		writeFileSync(join(f.h.b.home, LAYOUT.data, "native.json"), JSON.stringify({ claude_research: true, claude_ship: true, claude_review: true }));
		routeDriver(f.h.b.home, "claude", FAKE_NATIVE_MODEL, { roles: ["planner", "implementer", "gate-reviewer"] });
		await f.dispatchX();
		await f.waitCount(f.ids.x, "agent_settled", 1, "X's reported turn settles");
		const started = await f.post.diffReview({ jobId: f.ids.x });
		assert.ok(isDiffReviewWait(started), JSON.stringify(started));
		f.post.reviewRuns.handBack(started.key);
		await waitFor(() => f.h.claude.requests.some((request) => JSON.stringify(request.body).includes(VERDICT_TOOL)), Boolean, { timeoutMs: 120_000, what: "the reviewer's turn" });
		assert.equal(f.post.manager.get(f.ids.x)?.worker.busy, false, "the author itself is idle");
		await refusedOccupied(f);
		writeFileSync(gate.file, "release");
		await f.post.reviewRuns.settled(started.key);
	});
	await t.test("unreadable session record", async (t) => {
		const f = await parkHome(t, 60, (s) => [...s.author(), ...s.planner()]);
		await f.dispatchX();
		await f.waitCount(f.ids.x, "agent_settled", 1, "X's reported turn settles");
		writeFileSync(f.post.fleet.require(f.ids.x).worker.session_file, "{ not a session record");
		await refusedOccupied(f);
	});
	// Mid-send: the operator's send to idle X is held at its own native admission (after Sender.sending is set).
	await t.test("mid-send", async (t) => {
		const f = await parkHome(t, 61, (s) => [...s.author(), { kind: "text", text: "Followed up." }]);
		await f.dispatchX();
		await f.waitCount(f.ids.x, "agent_settled", 1, "X's reported turn settles");
		const gate = versionGate(t, f);
		gate.hold();
		const sending = f.post.send({ jobId: f.ids.x, message: "Follow-up: note the license." });
		await gate.entered();
		assert.equal(f.post.manager.get(f.ids.x)?.worker.busy, false, "the author itself is idle mid-send");
		await refusedOccupied(f);
		gate.release();
		assert.equal((await sending).receipt, "delivered");
	});
	// Resolve newer than report: the repair queued behind X's borrowing reviewer leaves integration next resolve on held
	// X; with the native wait queue not replaying (this post no longer owns the home), the reviewer exits and X is idle.
	await t.test("resolve newer than its report", async (t) => {
		const gate = { file: "" };
		const hold = () => waitFor(() => existsSync(gate.file), Boolean, { timeoutMs: 120_000, what: "the verdict gate" }).then(() => undefined);
		const ids = { x: "" };
		const verdict = () => ({ job_id: ids.x, verdict: "pass", flags, reasons: ["reviewed the packet"] });
		const owns = { value: true };
		const f = await parkHome(t, 62, (s) => [...s.author(), { kind: "tool_use", calls: [{ name: VERDICT_TOOL, input: verdict }] as never, beforeAnswer: hold }, { kind: "text", text: "Reviewed." }], { continuation: true, owns });
		ids.x = f.ids.x;
		gate.file = join(f.h.fakeHome, "verdict-release");
		writeFileSync(join(f.h.b.home, LAYOUT.data, "native.json"), JSON.stringify({ claude_research: true, claude_ship: true, claude_review: true }));
		routeDriver(f.h.b.home, "claude", FAKE_NATIVE_MODEL, { roles: ["planner", "implementer", "gate-reviewer"] });
		await f.dispatchX();
		await f.waitCount(f.ids.x, "agent_settled", 1, "X's reported turn settles");
		await f.drained();
		const started = await f.post.diffReview({ jobId: f.ids.x });
		assert.ok(isDiffReviewWait(started), JSON.stringify(started));
		f.post.reviewRuns.handBack(started.key);
		await waitFor(() => f.h.claude.requests.some((request) => JSON.stringify(request.body).includes(VERDICT_TOOL)), Boolean, { timeoutMs: 120_000, what: "the reviewer's turn" });
		await f.tickRed(62, f.git("rev-parse", "HEAD"));
		const resolve = f.post.integrator.get(f.ids.x);
		const record = f.post.fleet.require(f.ids.x);
		assert.equal(resolve?.next, "resolve", JSON.stringify(resolve));
		assert.ok(record.phase === "held" && record.reported_at !== undefined && resolve!.updated_at > record.reported_at, JSON.stringify({ resolve, record }));
		owns.value = false;
		writeFileSync(gate.file, "release");
		await f.post.reviewRuns.settled(started.key);
		await waitFor(() => f.post.manager.active.length, (live) => live === 1, { timeoutMs: 60_000, what: "the reviewer's exit" });
		assert.equal(f.payloads(f.ids.x, "prompt_sent").concat(f.payloads(f.ids.x, "follow_up_sent")).filter((p) => p.purpose === "repair").length, 0, "the queued repair is still waiting");
		await refusedOccupied(f);
	});
});

// Scenario (amendment 1, CI repair): Given X released and its mandate paused at its spend cap, When CI turns red on X's
// head, Then the continuation's repair is refused before any relaunch, its HELD PR stop names X as held and released,
// and X stays held, released and unrevived. Operator sends and review revises take the same Sender gate.
test("B3-budget-ci: a CI repair of a released native author under a spent mandate stops, naming it held and released", { skip, timeout: 420_000 }, async (t) => {
	const f = await parkHome(t, 63, (s) => [...s.author(), ...s.planner(), ...s.restored()], { continuation: true });
	await f.park();
	await f.freeY();
	const past = (ms: number) => isoTimestamp(new Date(Date.now() - ms));
	const grant = f.post.mandates.issue({ projects: ["demo"], objective: "ship it", spend_cap: { usd: 10, tokens: 100_000 }, job_cap: 10, expiry: isoTimestamp(new Date(Date.now() + 86_400_000)), at: past(60_000) });
	f.post.mandates.save({ ...f.post.mandates.require(grant.id), status: "paused", paused_at: past(30_000), pause_reason: "spend_cap", expiry: past(1_000) });
	await f.tickRed(63, f.git("rev-parse", "HEAD"));
	const stopped = f.post.integrator.get(f.ids.x);
	const text = [...(stopped?.facts ?? []), stopped?.reason ?? ""].join("\n");
	assert.equal(stopped?.next, "surface", text);
	assert.match(text, new RegExp(`promote not delivered: ${f.ids.x} stays held and released .*mandate ${grant.id} is paused \\(spend_cap\\)`));
	const notices = f.post.durableWakeups.pending().map((entry) => entry.content).filter((content) => content.includes("HELD PR STOPPED"));
	assert.ok(notices.some((content) => content.includes(f.ids.x) && content.includes("stays held and released")), JSON.stringify(notices));
	assert.equal(f.post.fleet.require(f.ids.x).phase, "held");
	assert.equal(f.post.heldRelease.wasReleased(f.ids.x), true);
	assert.equal(f.count(f.ids.x, "worker_revived"), 0);
});
