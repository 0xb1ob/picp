/**
 * PR-C: the held-PR continuation's CI repair reaches an idle or settling Claude CLI author through the real
 * CommandPost (continuation on, CI watch tick), fake-claude against the loopback model and a scripted gh at
 * the boundary.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { type TestContext, test } from "node:test";
import { CommandPost } from "../../src/command-post.ts";
import { LAYOUT, paths } from "../../src/contracts.ts";
import { REPORT_TOOL } from "../../src/drivers/claude-spike.ts";
import { VERDICT_TOOL } from "../../src/drivers/claude-verdict.ts";
import { isDiffReviewWait } from "../../src/diff-review.ts";
import { type ClaudeStep, FAKE_NATIVE_MODEL } from "../harness/claude-mock-provider.ts";
import { readRunEvents, REPO_ROOT, routeDriver, treehouseAvailable, waitFor } from "../harness/index.ts";
import { nativeWorkerHome } from "../harness/native-worker.ts";
import { type GhState, run, writeFakeGh } from "./landing-helpers.ts";

const skip = treehouseAvailable() ? false : "needs treehouse on PATH (the ship job takes a lease)";
type Payload = Record<string, unknown>;
const calls = (...uses: Array<{ name: string; input: unknown }>): ClaudeStep => ({ kind: "tool_use", calls: uses as never });

/** A native ship author: its first turn pushes and reports a PR; its repair turn pushes a new head and re-reports. */
async function repairHome(t: TestContext, number: number, hooks: { reported?: () => Promise<void>; review?: ClaudeStep[] } = {}) {
	const ids = { job: "" };
	const prUrl = `https://github.com/example/demo/pull/${number}`;
	const git = (...args: string[]) => execFileSync("git", args, { cwd: h.worktree(ids.job), encoding: "utf8" }).trim();
	const report = (summary: string) => () => ({ job_id: ids.job, kind: "ship", status: "done", summary, branch: ids.job, head_sha: git("rev-parse", "HEAD"), pr_url: prUrl });
	const h = await nativeWorkerHome(t, [
		calls({ name: "Write", input: () => ({ file_path: join(h.worktree(ids.job), "src", "held.ts"), content: "export const held = true;\n" }) }),
		calls({ name: "Bash", input: { command: "git add -A && git commit -q -m held" } }),
		calls({ name: "mcp__picp__git_push", input: {} }),
		calls({ name: REPORT_TOOL, input: report("Shipped natively.") }),
		{ kind: "text", text: "Reported.", ...(hooks.reported ? { beforeAnswer: hooks.reported } : {}) },
		...(hooks.review ?? []),
		calls({ name: "Bash", input: { command: "git commit --allow-empty -q -m repaired" } }),
		calls({ name: "mcp__picp__git_push", input: {} }),
		calls({ name: REPORT_TOOL, input: report("Repaired natively.") }),
		{ kind: "text", text: "Repaired." },
	]);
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
	// This process's PATH serves the CommandPost's own gh reads; the workers inherit the same PATH.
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
	const post = h.b.ownPost(new CommandPost({ home: h.b.home, packageRoot: REPO_ROOT, holdsParentLock: () => true, continuation: true, parentEnv: { ...process.env, ...h.b.agent.env, ...h.env, PATH: path } }));
	ids.job = (await h.job("ship", "pr")).id;
	const id = ids.job;
	setGh({ prs: { [id]: { number, url: prUrl } } });
	const events = () => readRunEvents(h.b.home, id);
	const count = (type: string) => events().filter((event) => event.type === type).length;
	const waitCount = (type: string, n: number, what: string) => waitFor(count.bind(null, type), (found) => found >= n, { timeoutMs: 120_000, what });
	return { h, post, id, prUrl, git, setGh, events, count, waitCount };
}

/** CI watch ticks until `id` was checked, then the job's continuation lane drains. */
async function tickRed(f: Awaited<ReturnType<typeof repairHome>>, runId: number, head: string) {
	f.setGh({ runs: [run(runId, head, "completed", "failure")] });
	for (const deadline = Date.now() + 60_000; ; await new Promise((resolve) => setTimeout(resolve, 200))) {
		if ((await f.post.ciTick()).checked.includes(f.id)) break;
		if (Date.now() > deadline) assert.fail(`the CI watch never checked ${f.id}`);
	}
	await f.post.continuation.serialize(f.id, async () => {});
}

/** The repair sends in the run log: the marker type plus its payload. */
const sends = (f: { events: () => Array<{ type: string; payload: unknown }> }) =>
	f.events()
		.filter((event) => event.type === "prompt_sent" || event.type === "follow_up_sent")
		.map((event): Payload => ({ type: event.type, ...(event.payload as Payload) }))
		.filter((send) => send.purpose === "repair");

// Scenario C1: Given a held Claude CLI ship job that reported and settled idle, When CI turns red on its head and the
// continuation promotes it, Then the repair is a delivered, resuming prompt with purpose repair, the envelope is
// superseded once and a new generation is filed on a new head, with one spent repair allowance.
test("C1: a CI-red head on a held idle native author promotes it with purpose repair and a new generation follows", { skip, timeout: 420_000 }, async (t) => {
	const f = await repairHome(t, 41);
	await f.post.dispatch({ jobId: f.id, task: "Add src/held.ts, push and open a PR.", model: FAKE_NATIVE_MODEL, driver: "claude", fetch: false });
	await f.waitCount("agent_settled", 1, "the reported turn settles");
	await f.post.continuation.serialize(f.id, async () => {});
	const head = f.git("rev-parse", "HEAD");
	await tickRed(f, 41, head);
	await f.waitCount("envelope_received", 2, "the repair's report");
	const [repair] = sends(f);
	assert.deepEqual([repair?.type, repair?.receipt, repair?.disposition, repair?.purpose, repair?.busy_before], ["prompt_sent", "delivered", "resuming", "repair", false], JSON.stringify(sends(f)));
	assert.deepEqual(f.events().filter((event) => event.type === "envelope_superseded").map((event) => (event.payload as Payload).generation), [1]);
	assert.equal(f.count("envelope_restored"), 0);
	assert.equal(f.post.fleet.require(f.id).supersessions, 1);
	assert.notEqual(f.git("rev-parse", "HEAD"), head, "the repair pushed a new head");
	assert.equal(f.post.integrator.get(f.id)?.resolve_attempts, 1);
});

// Scenario C2 (the race in PR #891's run log): Given a native author whose reporting turn is still running, When the
// continuation decides the CI repair while it is busy (a follow_up) and the turn settles before the delivery, Then
// the send is never refused as an idle follow_up: no failed receipt, no envelope restore, and a new generation follows.
test("C2: a repair decided while the native author is busy and delivered after it settles starts a new turn, never a refused follow_up", { skip, timeout: 420_000 }, async (t) => {
	// The parent's native admission (between its busy read and the delivery) runs `claude --version`: a gate on the
	// parent's PATH only holds it there until the reporting turn has settled, so the delivery always finds it idle.
	const gate = mkdtempSync(join(tmpdir(), "cp-c2-gate-"));
	t.after(() => rmSync(gate, { recursive: true, force: true }));
	const [hold, entered] = [join(gate, "hold"), join(gate, "entered")];
	const f = await repairHome(t, 42, { reported: () => waitFor(() => existsSync(entered), Boolean, { timeoutMs: 120_000, what: "the busy promotion's admission" }).then(() => undefined) });
	writeFileSync(join(gate, "claude"), `#!/bin/sh\nif [ "$1" = "--version" ] && [ -f '${hold}' ]; then : > '${entered}'; while [ -f '${hold}' ]; do sleep 0.05; done; fi\nexec '${join(f.h.fakeHome, "bin", "claude")}' "$@"\n`, { mode: 0o755 });
	await f.post.dispatch({ jobId: f.id, task: "Add src/held.ts, push and open a PR.", model: FAKE_NATIVE_MODEL, driver: "claude", fetch: false });
	await f.waitCount("envelope_received", 1, "the first report while the turn still runs");
	assert.equal(f.count("agent_settled"), 0, "the reporting turn is still running");
	await f.post.continuation.serialize(f.id, async () => {});
	writeFileSync(hold, "hold");
	process.env.PATH = [gate, process.env.PATH].join(delimiter);
	const settled = f.waitCount("agent_settled", 1, "the reporting turn settles before the delivery").then(() => rmSync(hold));
	await tickRed(f, 42, f.git("rev-parse", "HEAD"));
	await settled;
	await f.waitCount("envelope_received", 2, "the repair's report");
	const [repair] = sends(f);
	assert.deepEqual([repair?.type, repair?.purpose, repair?.busy_before], ["follow_up_sent", "repair", true], JSON.stringify(sends(f)));
	// The base sent an RPC follow_up here, which the idle worker refused (receipt failed, envelope restored).
	assert.deepEqual([repair?.receipt, repair?.disposition, repair?.error], ["delivered", "resuming", undefined], JSON.stringify(repair));
	// Order anchored on the reporting turn's end: it settled, then the repair arrived and ran as its own turn.
	const types = f.events().map((event) => event.type);
	const [ended, sent, second] = [types.indexOf("agent_settled"), types.indexOf("follow_up_sent"), types.lastIndexOf("envelope_received")];
	assert.ok(ended >= 0 && ended < sent && sent < second, JSON.stringify(types));
	assert.equal(f.count("envelope_restored"), 0, "the filed envelope was never restored by a refused send");
	assert.equal(f.post.fleet.require(f.id).supersessions, 1);
	assert.notEqual(f.post.integrator.get(f.id)?.next, "surface");
});

// Scenario C3: Given a held native author at max_concurrent 1 whose own reviewer borrows its slot, When CI turns red
// and the continuation promotes the repair, Then the send queues waiting for the reviewer, the integration records
// next resolve, and after the verdict the repair reaches the author and a new generation follows.
test("C3: a repair promotion while the author's reviewer borrows its slot queues, then lands after the verdict", { skip, timeout: 420_000 }, async (t) => {
	const release = { file: "" };
	const verdict = () => ({ job_id: f.id, verdict: "pass", flags: { destructive_scope: false, scope_growth: false, blocking_unknowns: false }, reasons: ["reviewed the packet"] });
	const hold = () => waitFor(() => existsSync(release.file), Boolean, { timeoutMs: 120_000, what: "the release marker" }).then(() => undefined);
	const f = await repairHome(t, 43, { review: [{ kind: "tool_use", calls: [{ name: VERDICT_TOOL, input: verdict }] as never, beforeAnswer: hold }, { kind: "text", text: "Reviewed." }] });
	release.file = join(f.h.fakeHome, "c3-release");
	writeFileSync(join(f.h.b.home, LAYOUT.data, "native.json"), JSON.stringify({ claude_research: true, claude_ship: true, claude_review: true }));
	routeDriver(f.h.b.home, "claude", FAKE_NATIVE_MODEL, { roles: ["planner", "implementer", "gate-reviewer"] });
	await f.post.dispatch({ jobId: f.id, task: "Add src/held.ts, push and open a PR.", model: FAKE_NATIVE_MODEL, driver: "claude", fetch: false });
	await f.waitCount("agent_settled", 1, "the reported turn settles");
	await f.post.continuation.serialize(f.id, async () => {});
	const started = await f.post.diffReview({ jobId: f.id });
	assert.ok(isDiffReviewWait(started), JSON.stringify(started));
	f.post.reviewRuns.handBack(started.key);
	await waitFor(() => f.h.claude.requests.some((request) => JSON.stringify(request.body).includes(VERDICT_TOOL)), Boolean, { timeoutMs: 120_000, what: "the reviewer's turn" });
	await tickRed(f, 43, f.git("rev-parse", "HEAD"));
	const waitFile = join(f.h.b.home, LAYOUT.nativeWaitFile);
	const entries = (JSON.parse(readFileSync(waitFile, "utf8")) as { entries: Array<{ kind: string; job_id: string; text: string; request: Payload }> }).entries;
	const queued = entries.find((entry) => entry.kind === "send" && entry.job_id === f.id);
	assert.match(queued?.text ?? "", /^waiting for Claude CLI capacity: its reviewer is using the held author's slot \(/, JSON.stringify(entries));
	assert.equal(queued?.request.purpose, "repair");
	const integration = f.post.integrator.get(f.id);
	assert.equal(integration?.next, "resolve", JSON.stringify(integration));
	assert.deepEqual(sends(f), [], "nothing is sent while the reviewer borrows the slot");
	writeFileSync(release.file, "release");
	await f.waitCount("envelope_received", 2, "the repair's report after the verdict");
	assert.equal(existsSync(join(f.h.b.home, paths.reviewFile(f.id, 1))), true, "the verdict landed first");
	const [repair] = sends(f);
	assert.deepEqual([repair?.type, repair?.receipt, repair?.disposition, repair?.purpose], ["prompt_sent", "delivered", "resuming", "repair"], JSON.stringify(sends(f)));
	assert.equal(f.post.fleet.require(f.id).supersessions, 1);
});
