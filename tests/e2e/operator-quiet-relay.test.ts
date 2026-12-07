/**
 * Quiet relays (plan cp-plan-quiet-relay-csca, addendum 2) through real entry points: a detached parent host with the
 * fake parent (the parent LLM at the boundary), the real cp-bridge producer, a real operator pi session with cp-bridge
 * on the mock provider, and `bin/cp-view` serving the operator transcript.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { type TestContext, test } from "node:test";
import "../harness/fake-parent-tracker.ts";
import { saveOperatorTarget } from "../../extensions/cp-bridge/index.ts";
import { EMPTY_USAGE, isoTimestamp, LAYOUT } from "../../src/contracts.ts";
import { EscalationStore } from "../../src/escalation.ts";
import { FleetStore } from "../../src/fleet.ts";
import { HEADER_NUDGE } from "../../src/header-guard.ts";
import { OperatorRelayAcks, OperatorRelayOutbox, operatorRelayAcksFile, operatorRelayOutboxFile } from "../../src/operator-outbox.ts";
import { attachParentHost, type ParentHostClient } from "../../src/parent-host.ts";
import { activityOn, startViewer, type Tab, until } from "../harness/dashboard.ts";
import { teardownHome } from "../harness/parent-hosts.ts";
import { CP_BRIDGE_EXTENSION, createAgentDir, createScratchHome, createScratchLedger, MockProvider, type RpcRecord, startPiChild, waitFor } from "../harness/index.ts";

const FAKE_PARENT = resolve(import.meta.dirname, "..", "fixtures", "fake-parent.mjs");
const OPERATOR = "#sessions?view=you&transcript=1";
const OPTIONS = [{ id: "approve", label: "approve", consequence: "proceed", cost: "none" }, { id: "hold", label: "hold", consequence: "wait", cost: "time" }];
const KNOBS = ["FAKE_PARENT_WAKE", "FAKE_PARENT_WAKE_JOB", "FAKE_PARENT_WAKE_KIND", "FAKE_PARENT_WAKE_TEXT"];
const JOBS = { alpha: "cp-a1", beta: "cp-b1", gamma: "cp-g1" } as const;
const ALPHA = "cp-a1 answered approve; cp-a2 dispatched", GAMMA = "cp-g1 answered approve; cp-g2 dispatched";
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

function withEnv(env: Record<string, string | undefined>): () => void {
	const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
	for (const [key, value] of Object.entries(env)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
	return () => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } };
}

/** Every cp-bridge message that entered the operator's context, in order. */
const delivered = (records: readonly RpcRecord[]) => records
	.filter((r) => r.type === "message_start" && (r.message as { customType?: string })?.customType === "cp-bridge")
	.map((r) => (r.message as { details: { relay_ids: string[] } }).details.relay_ids);

/** Three registered projects, one held ship+pr job each, and a fake-parent host per wake (it wakes once per process). */
async function rig(t: TestContext) {
	const home = createScratchHome();
	const at = isoTimestamp();
	createScratchLedger({ home: home.path, knownProjects: Object.keys(JOBS) });
	const fleet = new FleetStore({ home: home.path });
	for (const [project, job_id] of Object.entries(JOBS)) {
		mkdirSync(join(dirname(join(home.path, LAYOUT.state)), "projects", project), { recursive: true });
		await fleet.add({ job_id, project, kind: "ship", delivery: "pr", origin: "terminal", phase: "held", reported_at: at, worktree: "/wt", branch: job_id,
			dispatched_at: at, usage: EMPTY_USAGE, worker: { pid: process.pid, session_id: job_id, session_file: "/s.jsonl", profile: "implementer", role: "implementer", model: "mock/m", started_at: at } });
	}
	const restore = withEnv({ PI_HOME: home.path, CP_HOME: home.path, CP_MODE: "multi", CP_HOST_ESCALATION_TICK_SECONDS: "1", ...Object.fromEntries(KNOBS.map((k) => [k, undefined])) });
	const hosts: ParentHostClient[] = [];
	const closers: Array<() => unknown> = [];
	t.after(() => teardownHome(home, ...closers, async () => { for (const host of hosts) host.disconnect(); }, restore));
	const state = join(home.path, LAYOUT.state);
	const outbox = new OperatorRelayOutbox(operatorRelayOutboxFile(state));
	const entries = () => outbox.read().entries;
	const entry = (text: string) => entries().find((e) => e.relay.text.includes(text));
	const wake = async (job: string, text: string) => {
		const last = hosts.at(-1);
		if (last) { await last.request("stop").catch(() => undefined); await last.closed; }
		withEnv({ FAKE_PARENT_WAKE: "1", FAKE_PARENT_WAKE_JOB: job, FAKE_PARENT_WAKE_KIND: "answered", FAKE_PARENT_WAKE_TEXT: text });
		const host = await attachParentHost({ home: home.path, mode: "multi", timeoutMs: 60_000 });
		hosts.push(host);
		await host.request("start", { home: home.path, mode: "multi", model: "mock/parent", piBin: FAKE_PARENT, requestTimeoutMs: 5_000 });
		return (await waitFor(() => entry(text), Boolean, { timeoutMs: 30_000, what: `the ${job} wake relayed` }))!;
	};
	const provider = await MockProvider.start();
	closers.push(() => provider.stop());
	const operator = (script: string[]) => {
		const name = `op-${script.length}`;
		const model = provider.addScript(name, script.map((text) => ({ kind: "text" as const, text })), { onExhausted: "repeat" });
		const agent = createAgentDir({ provider, settings: { compaction: { enabled: false } } });
		closers.push(() => agent.cleanup());
		const child = startPiChild({ cwd: home.path, model, env: { ...agent.env, PI_HOME: home.path, CP_HOME: home.path, CP_MODE: "multi" },
			extensions: [CP_BRIDGE_EXTENSION], sessionDir: join(home.path, "pi-sessions") });
		closers.unshift(() => child.close());
		return { child, requests: () => provider.requests(name) };
	};
	const acks = new OperatorRelayAcks(operatorRelayAcksFile(state));
	return { home: home.path, hosts, outbox, entries, entry, wake, operator, acks };
}

const others = (tab: Tab) => tab.$$(".session-bubble.session-other");
/** Opens every collapsed relay notice and returns the tab's text. */
async function expanded(tab: Tab, rows: number): Promise<string> {
	await until(() => tab.$$(".session-notice-line").length, (n) => n === rows, `${rows} relay rows in Activity`);
	for (const toggle of tab.$$(".session-notice-line")) tab.click(toggle);
	await until(() => tab.$$('.session-notice-line[aria-expanded="true"]').length, (n) => n === rows, "every relay row open");
	return tab.text();
}
const bodyText =(el: { querySelector(s: string): { textContent: string | null } | null }) => el.querySelector(".session-body")?.textContent?.trim() ?? "";

test("QR-1: a mixed three-project batch wakes the operator once with the actionable escalation; Activity holds all three", { timeout: 240_000 }, async (t) => {
	const r = await rig(t);
	const alpha = await r.wake(JOBS.alpha, ALPHA);
	const gamma = await r.wake(JOBS.gamma, GAMMA);
	const esc = await new EscalationStore({ home: r.home, now: () => new Date(Date.now() - 60_000) })
		.raise({ job_ids: [JOBS.beta], kind: "product_ambiguity", question: "QR1 ship beta now or hold", options: OPTIONS, recommended: "hold" });
	const escEntry = (await waitFor(() => r.entries().find((e) => e.id === `esc:${esc.id}`), Boolean, { timeoutMs: 30_000, what: "the host watch relays es-b" }))!;
	const fleet = new FleetStore({ home: r.home });
	for (const [e, job] of [[alpha, JOBS.alpha], [gamma, JOBS.gamma], [escEntry, JOBS.beta]] as const) {
		assert.ok(e.relay.text.startsWith(`[${fleet.get(job)!.project}] `), `the header is its producing job's project: ${e.relay.text}`);
	}
	assert.deepEqual([alpha.relay.routine, gamma.relay.routine, escEntry.relay.routine], [true, true, undefined], "the answers are routine; es-b is not");

	const op = r.operator([`[beta] ${JOBS.beta} needs your decision on ${esc.id}`, "NO-NEWS"]);
	await waitFor(op.requests, (q) => q.length === 1, { timeoutMs: 30_000, what: "one operator turn" });
	await sleep(16_000);
	assert.equal(op.requests().length, 1, "only the escalation started a turn");
	const body = JSON.stringify(op.requests()[0]!.body);
	for (const text of ["QR1 ship beta now or hold", ALPHA, GAMMA]) assert.ok(body.includes(text), `in context: ${text}`);
	assert.deepEqual(delivered(op.child.records()), [[alpha.id, gamma.id], [escEntry.id]], "routine quiet first, then the actionable escalation alone");
	await waitFor(() => r.acks.fold(), (fold) => [alpha.id, gamma.id, escEntry.id].every((id) => fold.acked.has(id)), { timeoutMs: 10_000, what: "every relay acked" });

	const viewer = await startViewer(t, { home: r.home });
	const tab = await viewer.open(OPERATOR);
	const bubbles = await until(() => others(tab), (b) => b.length > 0, "the operator's reply");
	assert.equal(bubbles.length, 1, "exactly one unsolicited operator message");
	assert.equal(bubbles[0]!.querySelector(".session-project")?.textContent, "beta", "headed by the project needing the decision");
	assert.equal(tab.$$(".session-bridge").length, 0, "no relay row in the main chat");
	const activity = await viewer.open(OPERATOR, undefined, activityOn());
	const shown = await expanded(activity, 2);
	for (const text of [ALPHA, GAMMA, "QR1 ship beta now or hold"]) assert.ok(shown.includes(text), `Activity shows ${text}`);
});

test("QR-2/QR-4: routine wakes and a delegated ruling start no turn; \"Where are we?\" answers from them in three sections", { timeout: 240_000 }, async (t) => {
	const r = await rig(t);
	const alpha = await r.wake(JOBS.alpha, ALPHA);
	const gamma = await r.wake(JOBS.gamma, GAMMA);
	const host = r.hosts.at(-1)!;
	const pending = await host.request("send", "QR2 ruling for cp-b1 HANG", 200, { delegated: true, delegation_rule: "QR2 standing approval" }) as { pending?: string };
	assert.ok(pending.pending, JSON.stringify(pending));
	await host.request("send", "RELEASE", 20_000);
	const send = (await waitFor(() => r.entries().find((e) => e.relay.sendId === pending.pending), Boolean, { timeoutMs: 30_000, what: "the ruling's outcome relayed" }))!;
	assert.equal(send.relay.routine, true, "a settled delegated ruling is routine");

	const reply = "[alpha]\ncp-a2 dispatched\n\n[beta]\ncp-b1 ruling sent\n\n[gamma]\ncp-g2 dispatched";
	const op = r.operator([reply]);
	await waitFor(() => r.acks.fold(), (fold) => [alpha.id, gamma.id, send.id].every((id) => fold.acked.has(id)), { timeoutMs: 30_000, what: "every relay appended" });
	await sleep(16_000);
	assert.equal(op.requests().length, 0, "no operator turn");
	await op.child.prompt("Where are we?");
	await waitFor(op.requests, (q) => q.length === 1, { timeoutMs: 30_000, what: "the summary turn" });
	await op.child.waitForSettled(30_000);
	const request = JSON.stringify(op.requests()[0]!.body);
	for (const text of [ALPHA, GAMMA, "reply: QR2 ruling", "Speak unprompted only when", "gets the reply `NO-NEWS` and nothing else"]) {
		assert.ok(request.includes(text), `the summary request carries ${text}`);
	}
	const viewer = await startViewer(t, { home: r.home });
	const tab = await viewer.open(OPERATOR);
	const bubbles = await until(() => others(tab), (b) => b.length > 0, "the summary reply");
	assert.equal(bubbles.length, 1, "the summary is the only operator message; the relays made none");
	assert.deepEqual([...bubbles[0]!.querySelectorAll(".session-segment .session-project")].map((p) => p.textContent), ["alpha", "beta", "gamma"]);
	const activity = await viewer.open(OPERATOR, undefined, activityOn());
	const shown = await expanded(activity, 2);
	for (const text of [ALPHA, GAMMA, "reply: QR2 ruling"]) assert.ok(shown.includes(text), `Activity shows ${text}`);
});

test("QR-3: an aged first escalation triggers; exactly NO-NEWS is never nudged and hides in Activity, anything after it is", { timeout: 180_000 }, async (t) => {
	const r = await rig(t);
	saveOperatorTarget({ home: r.home, mode: "multi", hostPid: 0, parentPid: 0 }, { PI_HOME: r.home });
	const state = join(r.home, LAYOUT.state);
	const aged = new OperatorRelayOutbox(operatorRelayOutboxFile(state), () => new Date(Date.now() - 2 * 3_600_000));
	const esc = await new EscalationStore({ home: r.home }).raise({ job_ids: [JOBS.beta], kind: "product_ambiguity", question: "QR3 aged question", options: OPTIONS, recommended: "hold" });
	const first = aged.enqueue({ kind: "escalation", jobId: JOBS.beta, escalationId: esc.id, stale: true, text: `[beta] ${esc.id} QR3 aged question`, receipt: { level: null, reached: [] }, paths: [] }, "h");
	const op = r.operator(["[beta] cp-b1 decision pending", "NO-NEWS", "NO-NEWS cp-b1 handled", "[beta] cp-b1 handled by the next job"]);
	await waitFor(op.requests, (q) => q.length === 1, { timeoutMs: 30_000, what: "the aged first escalation triggers a turn" });
	assert.deepEqual(delivered(op.child.records()), [[first]]);
	await op.child.waitForSettled(30_000);
	// Distinct jobs per turn: consecutive turns about one job fold into a rollup row the assertions would have to open.
	const wake = (jobId: string, text: string) => r.outbox.enqueue({ kind: "wake", jobId, stale: false, text, receipt: { level: null, reached: [] }, paths: [] }, "h");
	const guards = () => op.requests().filter((q) => JSON.stringify(q.body).includes(HEADER_NUDGE)).length;
	wake(JOBS.alpha, "[alpha] QR3 cp-a1 CI failed");
	await waitFor(op.requests, (q) => q.length === 2, { timeoutMs: 30_000, what: "(a) the actionable wake's turn" });
	await op.child.waitForSettled(30_000);
	await sleep(1_000);
	assert.deepEqual([op.requests().length, guards()], [2, 0], "(a) exactly NO-NEWS: no header-guard continuation");
	wake(JOBS.beta, "[beta] QR3 cp-b1 reported blocked");
	await waitFor(op.requests, (q) => q.length === 4, { timeoutMs: 30_000, what: "(b) the reply after NO-NEWS is nudged once" });
	await op.child.waitForSettled(30_000);
	assert.equal(guards(), 1, "(b) one header-guard nudge, carried by the last request");

	const viewer = await startViewer(t, { home: r.home });
	const tab = await viewer.open(OPERATOR);
	await until(() => others(tab).map(bodyText).join("|"), (text) => text.includes("handled by the next job"), "the re-sent reply");
	assert.ok(!others(tab).some((b) => bodyText(b) === "NO-NEWS"), "(a) the NO-NEWS reply is hidden with Activity off");
	const activity = await viewer.open(OPERATOR, undefined, activityOn());
	await until(() => others(activity).filter((b) => bodyText(b) === "NO-NEWS").length, (n) => n === 1, "(a) shown with Activity on");
});

test("QR-5: routine flags set at enqueue are ignored once the kill switch is off: every entry triggers", { timeout: 180_000 }, async (t) => {
	const r = await rig(t);
	const alpha = await r.wake(JOBS.alpha, ALPHA);
	const gamma = await r.wake(JOBS.gamma, GAMMA);
	assert.deepEqual([alpha.relay.routine, gamma.relay.routine], [true, true], "tagging was on at enqueue");
	mkdirSync(join(r.home, LAYOUT.data), { recursive: true });
	writeFileSync(join(r.home, LAYOUT.data, "wake-rules.json"), JSON.stringify({ enabled: false }));
	const op = r.operator(["[alpha] cp-a2 dispatched\n\n[gamma] cp-g2 dispatched"]);
	await waitFor(op.requests, (q) => q.length === 1, { timeoutMs: 30_000, what: "the batch triggers a turn" });
	await sleep(16_000);
	assert.equal(op.requests().length, 1);
	assert.deepEqual(delivered(op.child.records()), [[alpha.id, gamma.id]], "today's single triggering batch carries every entry");
});
