/**
 * C2 and C2b: follow-ups, revive, recovery and steer for Codex CLI research jobs through the real `cp_dispatch`,
 * `cp_send`, `cp_revive` and `cp_teardown` of a pi parent (mock parent model), with tests/fixtures/fake-codex.ts and the
 * fake `systemd-run` at the boundary. Every case checks the synthetic Codex home is untouched.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { CommandPost } from "../../src/command-post.ts";
import { LAYOUT, paths } from "../../src/contracts.ts";
import { nativeRevivePrompt, queuedFollowUps } from "../../src/drivers/claude-followup.ts";
import { FleetStore, isPidAlive } from "../../src/fleet.ts";
import { AUTH_SENTINEL, fakePids, fakePrompts, fakeRpcMethods, fakeScopes, fakeSpawns, fakeThreadTotal } from "../harness/codex-mock.ts";
import { codexWorkerHome, FAKE_CODEX_REF } from "../harness/codex-worker.ts";
import { assertOwedLateOk, liveNativeJob, owedLateOkRun } from "../harness/driven-worker.ts";
import { readRunEvents, readRunStatus, REPO_ROOT, treehouseAvailable, waitFor } from "../harness/index.ts";
import { SECOND_SENTINEL, siblingFixtures } from "../harness/siblings.ts";

const skip = treehouseAvailable() ? false : "needs treehouse on PATH";
const CODEX_WORKER = join(REPO_ROOT, "src", "drivers", "codex-worker.ts");
type H = Awaited<ReturnType<typeof codexWorkerHome>>;
type End = Awaited<ReturnType<H["run"]>>[number];
const text = (end: End | undefined) => JSON.stringify(end?.result.content ?? "");
const send = (jobId: string, message: string, mode?: string) => ({ kind: "tool_calls" as const, calls: [{ name: "cp_send", args: { job_id: jobId, message, ...(mode ? { mode } : {}) } }] });
const tool = (name: string, args: Record<string, unknown>) => ({ kind: "tool_calls" as const, calls: [{ name, args }] });
const ofType = (h: H, id: string, type: string) => readRunEvents(h.b.home, id).filter((event) => event.type === type);
const appServers = (h: H) => fakeSpawns(h.state).filter((each) => each.argv[0] === "app-server");

/** The Codex home is untouched, and no host OPENAI_/CODEX_ key but CODEX_HOME reached an app-server. */
function assertClean(h: H): void {
	assert.deepEqual(h.homeListing(), ["auth.json"]);
	assert.equal(readFileSync(join(h.codexHome, "auth.json"), "utf8"), `${AUTH_SENTINEL}\n`);
	for (const spawn of appServers(h)) assert.deepEqual(spawn.env.filter((key) => /^OPENAI_/.test(key) || (/^CODEX_/.test(key) && key !== "CODEX_HOME")), []);
}

/** KC4: the job's counted tokens equal the fake thread's own cumulative total, so no resume recounted a turn. */
function assertCountedOnce(h: H, id: string): void {
	const status = readRunStatus(h.b.home, id);
	const threadId = h.session(id).thread_id as string;
	assert.equal(status.usage.total_tokens, fakeThreadTotal(h.state, threadId).totalTokens, JSON.stringify(status.usage));
	assert.equal(status.usage.cost_usd, 0);
}

const noQueueLeft = (h: H, id: string) => {
	for (const file of ["native-followups.jsonl", "native-followups.jsonl.claimed"]) assert.equal(existsSync(join(h.b.home, paths.runDir(id), file)), false, file);
};

test("CX-2a: an idle cp_send resumes the same thread under the lockdown and counts tokens once; with the switch off it refuses before any app-server", { skip, timeout: 300_000 }, async (t) => {
	const h = await codexWorkerHome(t);
	const job = await h.job();
	h.setScript({ turns: [h.reporting(job.id), h.reporting(job.id)] });
	const ends = await h.run([
		job.dispatch(), h.waitEvent(job.id, "agent_settled", 1),
		send(job.id, "Follow-up: check README.md once more and report again."),
		h.waitEvent(job.id, "envelope_received", 2), h.waitEvent(job.id, "agent_settled", 2),
		tool("bash", { command: `echo '{"codex_research":false}' > "${h.nativeFile}"` }),
		send(job.id, "One more, with the switch off."),
	]);
	const [first, second] = ends.filter((end) => end.toolName === "cp_send");
	assert.notEqual(first?.isError, true, text(first));
	assert.equal(first?.result.details?.mode, "prompt");
	assert.match(String(first?.result.details?.native), /^resuming: one new Codex app-server resumes this job's thread/);
	const session = h.session(job.id);
	assert.equal(fakeRpcMethods(h.state).filter((method) => method === "thread/resume").length, 1);
	const prompts = fakePrompts(h.state);
	assert.deepEqual(prompts.map((each) => each.threadId), [session.thread_id, session.thread_id], "both turns on the recorded thread");
	assert.match(prompts[1]?.text ?? "", /Follow-up: check README\.md once more/);
	const runs = await h.runs(job.id);
	assert.deepEqual(runs.map((run) => [run.resumed, run.lockdown]), [[false, "ok"], [true, "ok"]], JSON.stringify(runs));
	assert.equal(ofType(h, job.id, "envelope_received").length, 2);
	assertCountedOnce(h, job.id);
	assert.equal(session.totals?.totalTokens, fakeThreadTotal(h.state, session.thread_id as string).totalTokens, "the record holds the next baseline");
	for (const scope of fakeScopes(h.state).filter((each) => each.started)) assert.ok(scope.unit, JSON.stringify(scope));
	// The switch off: the send's admission refuses by name and no third run starts.
	assert.equal(second?.isError, true, text(second));
	assert.match(text(second), /cannot run on the Codex CLI driver: the switch codex_research is off/);
	assert.equal(appServers(h).length, 4, "a trust probe and a run per turn, none for the refused send");
	assertClean(h);
});

test("CX-2b: a busy follow_up is queued durably and delivered once on a resumed thread after the turn", { skip, timeout: 300_000 }, async (t) => {
	const h = await codexWorkerHome(t);
	const job = await h.job();
	const [artifact, hold, ...rest] = h.reporting(job.id, [{ kind: "hold", marker: "held", forMs: 8_000 }]);
	// The queued turn starts on a reopened slot, so it reports too (generation 2).
	h.setScript({ turns: [[artifact!, hold!, ...rest], [{ kind: "tool", tool: "report_result", arguments: h.report(job.id) }, { kind: "message", text: "Follow-up handled." }]] });
	const ends = await h.run([
		job.dispatch(), h.awaitFile(join(h.state, "held")),
		send(job.id, "Queued follow-up text.", "follow_up"),
		h.waitEvent(job.id, "native_followup_delivered", 1), h.waitEvent(job.id, "agent_settled", 1),
	]);
	const sent = ends.find((end) => end.toolName === "cp_send");
	assert.notEqual(sent?.isError, true, text(sent));
	assert.equal(sent?.result.details?.receipt, "queued", text(sent));
	assert.match(String(sent?.result.details?.native), /^queued until the current turn ends/);
	assert.equal(ofType(h, job.id, "native_followup_delivered").length, 1);
	const id = sent?.result.details?.message_id;
	assert.ok(id);
	const tracked = ofType(h, job.id, "worker_message").map((event) => event.payload as Record<string, unknown>);
	assert.deepEqual(tracked.filter((row) => row.state === "recorded").map((row) => [row.message_id, row.evidence]), [[id, "Codex turn/start"]]);
	const delivered = fakePrompts(h.state).filter((each) => each.text.includes("Queued follow-up text."));
	assert.deepEqual(delivered.map((each) => each.method), ["turn/start"]);
	const methods = fakeRpcMethods(h.state);
	assert.ok(methods.indexOf("thread/resume") >= 0 && methods.lastIndexOf("turn/start") > methods.indexOf("thread/resume"), methods.join(","));
	noQueueLeft(h, job.id);
	assertCountedOnce(h, job.id);
	assertClean(h);
});

type Wake = { customType?: string; content?: string; details?: { job_id?: string; generation?: number } };
/** The parent's cp-envelope wakes for `id` by generation (one wake may be recorded as several message_start lines). */
const envelopeWakes = (h: H, id: string) => {
	const wakes = new Map<number, string>();
	for (const record of h.b.parents.at(-1)?.records() ?? []) {
		const wake = record.message as Wake | undefined;
		if (record.type === "message_start" && wake?.customType === "cp-envelope" && wake.details?.job_id === id) wakes.set(wake.details.generation ?? 0, wake.content ?? "");
	}
	return wakes;
};

// Scenario (bao8, Codex): Given a turn still running, When a cp_send queues and the turn files generation 1, Then the
// queued turn starts on a reopened slot, its report is generation 2 and wakes the parent. Base refused it as filed.
test("CX-2i: a send queued before the first report is its own generation and wakes the parent", { skip, timeout: 300_000 }, async (t) => {
	const h = await codexWorkerHome(t);
	const job = await h.job();
	const [artifact, ...rest] = h.reporting(job.id);
	h.setScript({ turns: [
		[artifact!, { kind: "hold", marker: "held", forMs: 8_000 }, ...rest],
		[{ kind: "tool", tool: "report_result", arguments: h.report(job.id, { summary: "QUEUED_TURN_DONE" }) }, { kind: "message", text: "Reported the queued follow-up." }],
	] });
	const ends = await h.run([
		job.dispatch(), h.awaitFile(join(h.state, "held")),
		send(job.id, "Queued follow-up: also note the license.", "follow_up"),
		h.waitEvent(job.id, "envelope_received", 2), h.waitEvent(job.id, "agent_settled", 1),
	]);
	const sent = ends.find((end) => end.toolName === "cp_send");
	assert.equal(sent?.result.details?.receipt, "queued", text(sent));
	const events = readRunEvents(h.b.home, job.id);
	assert.deepEqual(ofType(h, job.id, "envelope_received").map((event) => (event.payload as { generation?: number }).generation), [1, 2]);
	const superseded = events.filter((event) => event.type === "envelope_superseded").map((event) => (event.payload as { reason?: string }).reason);
	assert.equal(superseded.length, 1);
	assert.match(superseded[0] ?? "", /queued native turn/);
	const runs = await h.runs(job.id);
	assert.deepEqual(runs.map((run) => [run.report, run.report_refusals]), [[true, 0], [true, 0]], JSON.stringify(runs));
	const live = JSON.parse(readFileSync(join(h.b.home, paths.envelopeFile(job.id)), "utf8")) as { envelope: { summary: string } };
	assert.equal(live.envelope.summary, "QUEUED_TURN_DONE");
	const wakes = await waitFor(() => envelopeWakes(h, job.id), (seen) => seen.has(2), { timeoutMs: 60_000, what: "the generation 2 cp-envelope wake" })
		.catch((error: Error) => assert.fail(`${error.message}: ${JSON.stringify([...envelopeWakes(h, job.id)])}`));
	assert.deepEqual([...wakes.keys()].sort(), [1, 2]);
	assert.match(wakes.get(2) ?? "", /QUEUED_TURN_DONE/);
	noQueueLeft(h, job.id);
	assertClean(h);
});

test("CX-2c: a parent close mid-turn leaves no process; cp_revive refuses with the switch off and resumes the thread with it on", { skip, timeout: 420_000 }, async (t) => {
	const h = await codexWorkerHome(t);
	const job = await h.job();
	h.setScript({ turns: [[{ kind: "shell", command: "sleep 300", background: true }, { kind: "hold", marker: "held" }], h.reporting(job.id)] });
	await h.run([job.dispatch(), h.awaitFile(join(h.state, "held"))]);
	const threadId = h.session(job.id).thread_id;
	assert.ok(threadId, "the thread was recorded at turn/started");
	await h.b.closeParents();
	const pids = [...fakePids(h.state), ...appServers(h).map((each) => each.pid)];
	await waitFor(() => pids.filter(isPidAlive), (alive) => alive.length === 0, { timeoutMs: 30_000, what: "every command and app-server pid gone" });
	await waitFor(() => fakeScopes(h.state), (scopes) => scopes.filter((each) => each.killed !== undefined || each.collected).length >= scopes.filter((each) => each.started).length,
		{ timeoutMs: 20_000, what: "every started scope killed or collected" });
	t.diagnostic(`U9: turn/interrupt ${fakeRpcMethods(h.state).includes("turn/interrupt") ? "was" : "was not"} sent on the parent close`);
	const spawned = appServers(h).length;
	writeFileSync(h.nativeFile, JSON.stringify({ codex_research: false }));
	const off = (await h.run([tool("cp_revive", { job_id: job.id, confirm: true })])).find((end) => end.toolName === "cp_revive");
	assert.match(text(off), /native_refused.*the switch codex_research is off/, text(off));
	assert.equal(appServers(h).length, spawned, "no app-server for the refused revive");
	writeFileSync(h.nativeFile, JSON.stringify({ codex_research: true }));
	await h.b.closeParents();
	const ends = await h.run([
		tool("cp_revive", { job_id: job.id, confirm: true }), h.waitEvent(job.id, "envelope_received", 1), h.waitEvent(job.id, "agent_settled", 1),
		tool("cp_teardown", { job_id: job.id }),
	]);
	const revived = ends.find((end) => end.toolName === "cp_revive");
	assert.notEqual(revived?.isError, true, text(revived));
	assert.match(text(revived), /resumed its Codex CLI thread with picp's revive prompt/);
	assert.equal(ofType(h, job.id, "worker_revived").length, 1);
	const prompt = fakePrompts(h.state).find((each) => each.text.includes(nativeRevivePrompt("research").slice(0, 40)));
	assert.equal(prompt?.threadId, threadId, "the revive prompt ran on the recorded thread");
	assert.equal(ofType(h, job.id, "envelope_received").length, 1);
	const down = ends.find((end) => end.toolName === "cp_teardown");
	assert.notEqual(down?.isError, true, text(down));
	assert.equal((ofType(h, job.id, "native_thread_deleted")[0]?.payload as { deleted?: boolean } | undefined)?.deleted, true);
	assertClean(h);
});

// Scenario (A18, Codex): Given a codex planner under a grant naming sib, killed mid-turn by a parent close, When sib's
// origin/main moves and cp_revive runs, Then the revive prompt carries the note with the new sha, the resumed run's
// profile reads the snapshot root, and the snapshot holds the new README. Before, a revive made no snapshot at all.
test("CX-revive: a Codex revive gets the same sibling access as a fresh dispatch", { skip, timeout: 420_000 }, async (t) => {
	const h = await codexWorkerHome(t);
	const f = siblingFixtures(t, h.b.home);
	const sib = await f.sibSetup();
	f.grantFor(["demo", "sib"]);
	const job = await h.job();
	h.setScript({ turns: [[{ kind: "shell", command: "sleep 300", background: true }, { kind: "hold", marker: "held" }], h.reporting(job.id)] });
	await h.run([job.dispatch(), h.awaitFile(join(h.state, "held"))]);
	await h.b.closeParents();
	const pids = [...fakePids(h.state), ...appServers(h).map((each) => each.pid)];
	await waitFor(() => pids.filter(isPidAlive), (alive) => alive.length === 0, { timeoutMs: 30_000, what: "every command and app-server pid gone" });
	await waitFor(() => fakeScopes(h.state), (scopes) => scopes.filter((each) => each.killed !== undefined || each.collected).length >= scopes.filter((each) => each.started).length,
		{ timeoutMs: 20_000, what: "every started scope killed or collected" });
	const sha = sib.advance();
	const spawned = appServers(h).length;
	const ends = await h.run([tool("cp_revive", { job_id: job.id, confirm: true }), h.waitEvent(job.id, "envelope_received", 1)]);
	const revived = ends.find((end) => end.toolName === "cp_revive");
	assert.notEqual(revived?.isError, true, text(revived));
	const prompt = fakePrompts(h.state).find((each) => each.text.includes(nativeRevivePrompt("research").slice(0, 40)));
	assert.ok(prompt?.text.includes("Sibling projects (read-only snapshots)") && prompt.text.includes(sha), prompt?.text);
	const root = join(h.b.home, paths.siblingsDir(job.id));
	const profiles = appServers(h).slice(spawned).flatMap((each) => each.argv).filter((arg) => arg.startsWith("permissions."));
	assert.ok(profiles.some((flag) => flag.includes(`${JSON.stringify(realpathSync(root))}="read"`)), JSON.stringify(profiles));
	assert.deepEqual(ofType(h, job.id, "siblings_prepared").map((event) => (event.payload as { at?: string }).at), ["dispatch", "revive"]);
	assert.match(readFileSync(join(root, "sib", "README.md"), "utf8"), new RegExp(SECOND_SENTINEL));
	assertClean(h);
});

// Scenario (row 9, Codex): Given a closed research job whose saved model role deny now blocks, and another Codex job
// holding the CLI's one slot, When cp_revive runs, Then the route refusal is named first, not a capacity wait.
test("CX-2m: a revive whose saved route is now denied is refused by name on a full Codex CLI, never queued for its slot", { skip, timeout: 420_000 }, async (t) => {
	const h = await codexWorkerHome(t);
	const [closed, busy] = [await h.job(), await h.job()];
	h.setScript({ turns: [[{ kind: "hold", marker: "held" }], [{ kind: "hold", marker: "busy" }]] });
	await h.run([closed.dispatch(), h.awaitFile(join(h.state, "held"))]);
	await h.b.closeParents();
	const pids = [...fakePids(h.state), ...appServers(h).map((each) => each.pid)];
	await waitFor(() => pids.filter(isPidAlive), (alive) => alive.length === 0, { timeoutMs: 30_000, what: "the closed job's processes gone" });
	const routing = join(h.b.home, LAYOUT.routingFile), denied = join(h.root, "denied-routing.json");
	writeFileSync(denied, JSON.stringify({ ...JSON.parse(readFileSync(routing, "utf8")), deny_by_role: { planner: [FAKE_CODEX_REF] } }));
	const ends = await h.run([
		busy.dispatch(), h.awaitFile(join(h.state, "busy")),
		tool("bash", { command: `cp "${denied}" "${routing}"` }), tool("cp_revive", { job_id: closed.id, confirm: true }),
	]);
	const revived = ends.find((end) => end.toolName === "cp_revive");
	assert.match(text(revived), /revive refused \(route_refused\).* recorded model \S+ is now denied for role planner/s);
	assert.doesNotMatch(text(revived), /native_waiting|occupied|queued/);
	assert.equal(h.record(busy.id)?.phase, "waiting", "the slot holder kept running");
	assert.deepEqual([ofType(h, closed.id, "worker_revived").length, fakePrompts(h.state).filter((each) => each.text.includes(nativeRevivePrompt("research").slice(0, 40))).length], [0, 0]);
	assertClean(h);
});

test("CX-2d: an unreported clean turn settles instead of failing, and picp's nudge resumes the thread to its report", { skip, timeout: 300_000 }, async (t) => {
	const h = await codexWorkerHome(t);
	const job = await h.job();
	h.setScript({ turns: [[{ kind: "message", text: "Looked around; no report yet." }], h.reporting(job.id)] });
	await h.run([job.dispatch(), h.waitEvent(job.id, "envelope_received", 1), h.waitEvent(job.id, "agent_settled", 2)]);
	const types = readRunEvents(h.b.home, job.id).map((event) => event.type);
	assert.ok(types.indexOf("agent_settled") < types.indexOf("report_nudged"), types.join(","));
	assert.equal(ofType(h, job.id, "failure").length, 0, "the clean unreported turn did not fail");
	const nudges = ofType(h, job.id, "report_nudged");
	assert.deepEqual(nudges.map((event) => (event.payload as { receipt?: string }).receipt), ["delivered"]);
	const runs = await h.runs(job.id);
	assert.deepEqual(runs.map((run) => run.resumed), [false, true]);
	assert.equal(ofType(h, job.id, "envelope_received").length, 1);
	assert.equal(h.record(job.id)?.phase, "held");
	assertClean(h);
});

test("CX-2e: bounded recovery revives a SIGKILLed codex worker once on its thread, and it reports", { skip, timeout: 300_000 }, async (t) => {
	const h = await codexWorkerHome(t);
	const job = await h.job();
	h.setScript({ turns: [[{ kind: "hold", marker: "held" }], h.reporting(job.id)] });
	const killer = (async () => {
		await waitFor(() => existsSync(join(h.state, "held")) && h.record(job.id)?.worker.pid, Boolean, { timeoutMs: 90_000, what: "the held codex turn" });
		process.kill(h.record(job.id)?.worker.pid as number, "SIGKILL");
	})();
	await h.run([job.dispatch(), h.awaitFile(join(h.state, "held")), h.waitEvent(job.id, "envelope_received", 1), h.waitEvent(job.id, "agent_settled", 1)]);
	await killer;
	const failure = ofType(h, job.id, "failure")[0]?.payload as { class?: string } | undefined;
	t.diagnostic(`U5: the SIGKILLed codex worker failed as ${failure?.class ?? "no failure event"}`);
	const attempted = ofType(h, job.id, "recovery_attempted")[0]?.payload as Record<string, unknown> | undefined;
	assert.deepEqual([attempted?.action, attempted?.native_revive], ["revive", true], JSON.stringify(readRunEvents(h.b.home, job.id).filter((event) => /recovery|failure/.test(event.type))));
	assert.equal(ofType(h, job.id, "worker_revived").length, 1);
	assert.equal(ofType(h, job.id, "envelope_received").length, 1);
	assertClean(h);
});

// Scenario (C, mid-turn steer): Given an unreported live Codex turn, When auto sends A then explicit steer sends B,
// Then each is acked by turn/steer on that same turn, delivered once in order, with no resume and body-free markers.
test("CX-2f: a busy auto then explicit steer are each acknowledged by turn/steer on the live turn: delivered, steered, no second turn", { skip, timeout: 300_000 }, async (t) => {
	const h = await codexWorkerHome(t);
	const job = await h.job();
	const [artifact, ...rest] = h.reporting(job.id);
	// Each ack wakes the hold it landed in, so the second hold is the turn still running for the second steer.
	h.setScript({ turns: [[artifact!, { kind: "hold", marker: "held" }, { kind: "hold", marker: "held2" }, ...rest]] });
	const [A, B] = ["Steer: also note the README's first line.", "Steer: and its last line."];
	const ends = await h.run([
		job.dispatch(), h.awaitFile(join(h.state, "held")),
		send(job.id, A),
		h.awaitFile(join(h.state, "held2")),
		send(job.id, B, "steer"),
		h.waitEvent(job.id, "envelope_received", 1), h.waitEvent(job.id, "agent_settled", 1),
	]);
	const sends = ends.filter((end) => end.toolName === "cp_send");
	assert.equal(sends.length, 2);
	for (const sent of sends) {
		assert.notEqual(sent.isError, true, text(sent));
		assert.deepEqual([sent.result.details?.receipt, sent.result.details?.mode], ["delivered", "steer"], text(sent));
		assert.match(String(sent.result.details?.native), /^steered: the Codex CLI acknowledged turn\/steer/);
	}
	const logged = ofType(h, job.id, "worker_message").map((event) => event.payload as Record<string, unknown>);
	assert.deepEqual(logged.filter((row) => row.evidence === "Codex turn/steer" && row.receipt).map((row) => row.message_id),
		sends.map((send) => send.result.details?.message_id));
	const markers = ofType(h, job.id, "steer_sent");
	assert.deepEqual(markers.map((event) => (event.payload as { disposition?: string }).disposition), ["steered", "steered"]);
	for (const marker of markers) assert.ok(!JSON.stringify(marker).includes("Steer:"), "a send marker holds metadata, never the body");
	assert.equal(ofType(h, job.id, "native_steered").length, 2);
	const prompts = fakePrompts(h.state);
	assert.deepEqual(prompts.map((each) => each.method), ["turn/start", "turn/steer", "turn/steer"]);
	assert.deepEqual(prompts.slice(1).map((each) => [each.turnId, each.text]), [[prompts[0]?.turnId, A], [prompts[0]?.turnId, B]], "both steers went to the live turn, A then B");
	assert.equal(fakeRpcMethods(h.state).includes("thread/resume"), false, "no resume");
	noQueueLeft(h, job.id);
	assert.equal(ofType(h, job.id, "envelope_received").length, 1);
	assert.match(readFileSync(readRunStatus(h.b.home, job.id).transcript_file as string, "utf8"), /Steered the running turn[\s\S]*README's first line[\s\S]*its last line/);
	assertClean(h);
});

test("CX-2g: a steer the CLI refuses with -32600 is queued and delivered once as a new turn", { skip, timeout: 300_000 }, async (t) => {
	const h = await codexWorkerHome(t);
	const job = await h.job();
	const [artifact, ...rest] = h.reporting(job.id);
	h.setScript({ knobs: { steer: "refuse" }, turns: [
		[artifact!, { kind: "hold", marker: "held", forMs: 8_000 }, ...rest],
		[{ kind: "tool", tool: "report_result", arguments: h.report(job.id) }, { kind: "message", text: "Steer handled." }],
	] });
	const ends = await h.run([
		job.dispatch(), h.awaitFile(join(h.state, "held")),
		send(job.id, "Refused steer text."),
		h.waitEvent(job.id, "native_followup_delivered", 1), h.waitEvent(job.id, "agent_settled", 1),
	]);
	const sent = ends.find((end) => end.toolName === "cp_send");
	assert.notEqual(sent?.isError, true, text(sent));
	assert.deepEqual([sent?.result.details?.receipt, sent?.result.details?.mode], ["queued", "steer"], text(sent));
	assert.match(String(sent?.result.details?.native), /^queued until the current turn ends/);
	assert.equal(ofType(h, job.id, "native_steered").length, 0);
	assert.equal(ofType(h, job.id, "native_followup_delivered").length, 1);
	assert.deepEqual(fakePrompts(h.state).filter((each) => each.text.includes("Refused steer text.")).map((each) => each.method), ["turn/start"]);
	assertClean(h);
});

// Scenario (C, hard failure): Given a live turn whose turn/steer answers an ordinary RPC error (not -32600), When auto
// tries to steer, Then the receipt is failed with the reason and a marker, nothing is queued, retried or resumed.
test("CX-2n: a steer the CLI fails with another RPC error is a failed receipt, never queued or retried", { skip, timeout: 300_000 }, async (t) => {
	const h = await codexWorkerHome(t);
	const job = await h.job();
	const [artifact, ...rest] = h.reporting(job.id);
	h.setScript({ knobs: { steer: "error" }, turns: [[artifact!, { kind: "hold", marker: "held", forMs: 8_000 }, ...rest]] });
	const ends = await h.run([
		job.dispatch(), h.awaitFile(join(h.state, "held")),
		send(job.id, "Errored steer text."),
		h.waitEvent(job.id, "envelope_received", 1), h.waitEvent(job.id, "agent_settled", 1),
	]);
	const sent = ends.find((end) => end.toolName === "cp_send");
	assert.deepEqual([sent?.result.details?.receipt, sent?.result.details?.mode], ["failed", "steer"], text(sent));
	assert.match(String(sent?.result.details?.error), /the steer was not delivered \(.*steer failed internally.*\); nothing was queued/);
	assert.equal(sent?.result.details?.native, undefined);
	const marker = ofType(h, job.id, "steer_sent")[0]?.payload as { receipt?: string; error?: string } | undefined;
	assert.equal(marker?.receipt, "failed");
	assert.ok(!JSON.stringify(marker).includes("Errored steer text."), "the failed marker holds no body");
	assert.deepEqual([ofType(h, job.id, "native_steered").length, ofType(h, job.id, "native_followup_delivered").length], [0, 0]);
	const methods = fakeRpcMethods(h.state);
	assert.deepEqual([methods.filter((method) => method === "turn/steer").length, methods.filter((method) => method === "turn/start").length, methods.includes("thread/resume")], [1, 1, false], methods.join(","));
	assert.equal(fakePrompts(h.state).some((each) => each.text.includes("Errored steer text.")), false);
	noQueueLeft(h, job.id);
	assert.equal(ofType(h, job.id, "envelope_received").length, 1);
	assertClean(h);
});

test("CX-2h: after the report a steer is refused by name and auto queues a new turn that reopens the slot", { skip, timeout: 300_000 }, async (t) => {
	const h = await codexWorkerHome(t);
	const job = await h.job();
	const [artifact, report] = h.reporting(job.id);
	h.setScript({ turns: [[artifact!, report!, { kind: "hold", marker: "held", forMs: 8_000 }], h.reporting(job.id)] });
	const ends = await h.run([
		job.dispatch(), h.awaitFile(join(h.state, "held")), h.waitEvent(job.id, "envelope_received", 1),
		send(job.id, "A steer after the report.", "steer"),
		send(job.id, "A follow-up after the report."),
		h.waitEvent(job.id, "envelope_received", 2), h.waitEvent(job.id, "agent_settled", 1),
	]);
	const [steer, auto] = ends.filter((end) => end.toolName === "cp_send");
	assert.equal(steer?.isError, true, text(steer));
	assert.match(text(steer), /has already reported: a steer cannot reopen its report slot/);
	assert.notEqual(auto?.isError, true, text(auto));
	assert.deepEqual([auto?.result.details?.mode, auto?.result.details?.receipt], ["follow_up", "queued"], text(auto));
	assert.equal((ofType(h, job.id, "envelope_superseded")[0]?.payload as { generation?: number } | undefined)?.generation, 1);
	assert.equal(fakePrompts(h.state).some((each) => each.method === "turn/steer"), false);
	assert.equal(ofType(h, job.id, "envelope_received").length, 2);
	assertClean(h);
});

const generations = (h: H, id: string) => ofType(h, id, "envelope_received").map((event) => (event.payload as { generation?: number }).generation);

// Scenario (Q3, Codex): Given a landed PR receipt and a queued follow-up, When the reporting turn ends, Then the parent
// refuses the reopen, no turn starts, the follow-up stays queued and native_followup_refused names the landed delivery.
test("CX-2j: a reopen the parent refuses keeps the follow-up queued and names why", { skip, timeout: 300_000 }, async (t) => {
	const h = await codexWorkerHome(t);
	const job = await h.job();
	const [artifact, report] = h.reporting(job.id);
	// The post-report hold keeps the turn open until the receipt below has landed.
	h.setScript({ turns: [[artifact!, { kind: "hold", marker: "held", forMs: 8_000 }, report!, { kind: "hold", marker: "reported", forMs: 15_000 }, { kind: "message", text: "Reported." }]] });
	const land = (async () => {
		const fleet = new FleetStore({ home: h.b.home });
		await waitFor(() => fleet.get(job.id)?.reported_at, Boolean, { timeoutMs: 120_000, what: "generation 1 stamped" });
		await fleet.mutate((jobs) => {
			const record = jobs.find((each) => each.job_id === job.id)!;
			record.receipts = [...(record.receipts ?? []), { kind: "pr", status: "merged", title: "landed", url: "https://example.invalid/pr/1" }];
		});
	})();
	const queued = "Queued follow-up: also note the license.";
	await h.run([
		job.dispatch(), h.awaitFile(join(h.state, "held")),
		send(job.id, queued, "follow_up"),
		h.waitEvent(job.id, "native_followup_refused", 1), h.waitEvent(job.id, "agent_settled", 1),
	]);
	await land;
	const refused = ofType(h, job.id, "native_followup_refused")[0]?.payload as { reason?: string; count?: number } | undefined;
	assert.match(refused?.reason ?? "", /landed delivery/, JSON.stringify(refused));
	assert.equal(refused?.count, 1);
	assert.deepEqual(queuedFollowUps(join(h.b.home, paths.runDir(job.id))), [queued]);
	assert.equal(ofType(h, job.id, "native_run").length, 1, "a turn started on a refused reopen");
	assert.deepEqual(generations(h, job.id), [1]);
	assert.equal(ofType(h, job.id, "native_followup_delivered").length, 0);
	assert.equal(fakePrompts(h.state).some((each) => each.text.includes(queued)), false, "the refused follow-up reached the CLI");
	assertClean(h);
});

// Scenario (Q4/Q5, Codex): Given a merge receipt on disk (the settle nudge skips a landed delivery; the reopen never
// reads it) and a 1 ms slot wait, When the handshake times out, Then the claim is requeued and the late ok alone
// delivers it: native_report_slot_late, then one delivery as generation 2. Relies on the fixed late-id retention.
test("CX-2k: a timed-out handshake requeues the follow-up and the late ok alone delivers it once", { skip, timeout: 300_000 }, async (t) => {
	const h = await codexWorkerHome(t);
	const job = await h.job();
	const [artifact, ...rest] = h.reporting(job.id);
	h.setScript({ turns: [
		[artifact!, { kind: "hold", marker: "held", forMs: 8_000 }, ...rest],
		[{ kind: "tool", tool: "report_result", arguments: h.report(job.id, { summary: "QUEUED_LATE_ONLY_DONE" }) }, { kind: "message", text: "Reported the late follow-up." }],
	] });
	const sha = "a".repeat(40), at = new Date().toISOString().replace(/\.\d+Z$/, "Z");
	const receipt = { schema_version: 1, job_id: job.id, pr_url: "https://example.invalid/pr/1", merge_commit_sha: sha, head_sha: sha, head_branch: job.id, recorded_at: at, recorded_by: "cx-2k test" };
	mkdirSync(dirname(join(h.b.home, paths.mergeFile(job.id))), { recursive: true });
	writeFileSync(join(h.b.home, paths.mergeFile(job.id)), JSON.stringify(receipt));
	const queued = "Queued follow-up: also note the license.";
	await h.run([
		job.dispatch(), h.awaitFile(join(h.state, "held")),
		send(job.id, queued, "follow_up"),
		h.waitEvent(job.id, "native_followup_refused", 1), h.waitEvent(job.id, "native_followup_delivered", 1), h.waitEvent(job.id, "agent_settled", 2),
	], { CP_NATIVE_REPORT_SLOT_WAIT_MS: "1" });
	const events = readRunEvents(h.b.home, job.id);
	const types = events.map((event) => event.type);
	const refusedAt = types.indexOf("native_followup_refused");
	const refused = events[refusedAt]?.payload as { reason?: string; count?: number } | undefined;
	assert.match(refused?.reason ?? "", /did not reopen the filed report slot within 1 ms/, JSON.stringify(refused));
	assert.equal(refused?.count, 1);
	// Requeued, not run in that busy period: the worker settled before the late ok started the delivering turn.
	const lateAt = types.indexOf("native_report_slot_late", refusedAt);
	const deliveredAt = types.indexOf("native_followup_delivered", refusedAt);
	assert.ok(lateAt !== -1, `no native_report_slot_late: ${types.join(",")}`);
	assert.equal((events[lateAt]?.payload as { count?: number } | undefined)?.count, 1);
	assert.ok(types.indexOf("agent_settled", refusedAt) < lateAt && lateAt < deliveredAt, types.join(","));
	assert.equal(types.includes("report_nudged"), false, `the nudge was not suppressed: ${types.join(",")}`);
	assert.deepEqual(generations(h, job.id), [1, 2]);
	const live = JSON.parse(readFileSync(join(h.b.home, paths.envelopeFile(job.id)), "utf8")) as { envelope: { summary: string } };
	assert.equal(live.envelope.summary, "QUEUED_LATE_ONLY_DONE");
	const delivered = fakePrompts(h.state).filter((each) => each.text.includes(queued));
	assert.deepEqual(delivered.map((each) => each.method), ["turn/start"], "the follow-up reached the CLI once");
	assert.equal(delivered[0]?.text.trim(), queued, "the late turn carried exactly the requeued follow-up");
	noQueueLeft(h, job.id);
	assertClean(h);
});

// Scenario (Q7 on Codex): Given three timed-out slot handshakes and a freeze drain, When a late ok lands while a
// late-turn admission or an idle prompt's admission is pending, Then that refused admission re-checks the owed ok.
// The real parent answers before it reads the prompt, so the test drives the worker's RPC, as Q7 does.
test("CX-2l: a refused Codex admission re-checks the late ok owed during it", { skip, timeout: 300_000 }, async (t) => {
	const h = await codexWorkerHome(t);
	h.setScript({ turns: [1, 2, 3].map((turn) => [{ kind: "hold", marker: `held-${turn}`, forMs: 4_000 }, { kind: "message", text: `Turn ${turn} done.` }]) });
	const job = await liveNativeJob(t, h.b.home, "codex", FAKE_CODEX_REF);
	const system = join(job.runDir, "system.md");
	writeFileSync(system, "You are a test planner.\n");
	const result = await owedLateOkRun(t, {
		home: h.b.home, entry: CODEX_WORKER, runDir: job.runDir, env: { ...h.env, ...job.env, CP_CODEX_SYSTEM_PROMPT_FILE: system },
		held: (turn) => waitFor(() => existsSync(join(h.state, `held-${turn}`)), Boolean, { timeoutMs: 60_000, what: `turn ${turn} held` }).then(() => undefined),
		release: () => {},
	});
	assertOwedLateOk(result);
	assertClean(h);
});

test("a queued Codex follow-up survives refusal before turn/start and is consumed once after restart", { skip, timeout: 300_000 }, async t => {
	const h = await codexWorkerHome(t);
	const job = await h.job();
	const message = "Check the release notes after restart.";
	h.setScript({ turns: [[{ kind: "hold", marker: "waiting", forMs: 8_000 }, { kind: "message", text: "Done" }]] });
	const ends = await h.run([
		job.dispatch(), h.awaitFile(join(h.state, "waiting")),
		{ kind: "tool_calls", calls: [{ name: "cp_send", args: () => {
			h.setScript({ knobs: { extraHooks: 1 } });
			return { job_id: job.id, message, mode: "follow_up" };
		} }] },
		h.waitEvent(job.id, "process_exit"),
	]);
	const sent = ends.find(end => end.toolName === "cp_send");
	assert.equal(sent?.result.details?.receipt, "queued", text(sent));
	assert.equal(ofType(h, job.id, "native_followup_delivered").length, 0);
	assert.deepEqual(queuedFollowUps(join(h.b.home, paths.runDir(job.id))), [message]);
	assert.equal(fakePrompts(h.state).length, 1);
	await h.b.closeParents();
	h.setScript({ turns: [[], h.reporting(job.id)] });
	const resumed = await h.run([
		tool("cp_revive", { job_id: job.id, confirm: true }), h.waitEvent(job.id, "agent_settled"),
	]);
	const revived = resumed.find(end => end.toolName === "cp_revive");
	assert.notEqual(revived?.isError, true, text(revived));
	assert.equal(ofType(h, job.id, "native_followup_delivered").length, 1);
	assert.equal(fakePrompts(h.state).filter(row => row.text.includes(message)).length, 1);
	assert.equal(ofType(h, job.id, "envelope_received").length, 1);
	noQueueLeft(h, job.id);
});

test("restarting between capacity enqueue and its receipt preserves one unsent correction", { skip, timeout: 180_000 }, async t => {
	const h = await codexWorkerHome(t);
	const { id } = await h.job();
	const home = h.b.home;
	const saved = { PATH: process.env.PATH, CP_CODEX_HOME: process.env.CP_CODEX_HOME };
	Object.assign(process.env, h.env);
	t.after(() => {
		for (const [key, value] of Object.entries(saved)) value === undefined ? delete process.env[key] : (process.env[key] = value);
	});
	const parent = () => h.b.ownPost(new CommandPost({
		home, packageRoot: REPO_ROOT, holdsParentLock: () => true, parentEnv: { ...process.env, ...h.b.agent.env, ...h.env },
		modelRegistry: () => ({ find: (provider: string, id: string) => ({ provider, id }), hasConfiguredAuth: () => false }),
	}));
	const initial = parent();
	h.setScript({ turns: [[{ kind: "hold", marker: "held" }], h.reporting(id), h.reporting(id)] });
	await initial.dispatch({ jobId: id, task: "Check README.md", model: FAKE_CODEX_REF, driver: "codex", fetch: false });
	await waitFor(() => existsSync(join(h.state, "held")), Boolean, { timeoutMs: 30_000, what: "Codex first turn" });
	await initial.shutdown();

	// The capacity queue and journal are durable at different instants. Seed exactly the two completed writes.
	const request = { jobId: id, message: "Check the README version separately.", retryId: "version" };
	const recorder = initial.runs.open(id);
	const { row } = recorder.messages.begin(request, recorder.generation, "codex");
	const path = join(home, paths.runDir(id), `waiting-send-${row.message_id}.md`);
	writeFileSync(path, request.message, { mode: 0o600 });
	initial.nativeWait.enqueue({ kind: "send", job_id: id, driver: "codex", text: "waiting for capacity",
		request: { message_id: row.message_id, message_file: path } });
	initial.runs.close(id);

	const recovered = parent();
	await recovered.reconcile();
	await recovered.revive(id);
	await waitFor(() => ofType(h, id, "agent_settled"), rows => rows.length > 0, { timeoutMs: 30_000, what: "resumed turn" });
	await recovered.nativeWait.drain();
	await waitFor(() => ofType(h, id, "envelope_received"), rows => rows.length === 2, { timeoutMs: 30_000, what: "queued correction report" });
	const retry = await recovered.send(request);
	assert.deepEqual([retry.deduplicated, retry.message_id, retry.state], [true, row.message_id, "recorded"]);
	assert.equal(fakePrompts(h.state).filter(entry => entry.text.includes(request.message)).length, 1);
	assert.deepEqual(recovered.nativeWait.list(), []);
	assert.equal(existsSync(path), false);
});
