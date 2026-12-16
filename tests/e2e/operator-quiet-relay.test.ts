/**
 * Quiet relays (plan cp-plan-quiet-relay-csca, addendum 2) through real entry points: a detached parent host with the
 * fake parent (the parent LLM at the boundary), the real cp-bridge producer, a real operator pi session with cp-bridge
 * on the mock provider, and `bin/cp-view` serving the operator transcript.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { type TestContext, test } from "node:test";
import "../harness/fake-parent-tracker.ts";
import { saveOperatorTarget } from "../../extensions/cp-bridge/index.ts";
import { EMPTY_USAGE, isoTimestamp, LAYOUT } from "../../src/contracts.ts";
import { AnsweredOutbox } from "../../src/answered.ts";
import { EscalationStore } from "../../src/escalation.ts";
import { EscalationRelayLedger, escalationRelayLedgerFile } from "../../src/escalation-backstop.ts";
import { FleetStore } from "../../src/fleet.ts";
import { HEADER_NUDGE } from "../../src/header-guard.ts";
import { IntegrationHolds } from "../../src/integration-hold.ts";
import { MandateStore } from "../../src/mandate.ts";
import { MergeStore } from "../../src/merges.ts";
import { OperatorRelayAcks, OperatorRelayOutbox, operatorRelayAcksFile, operatorRelayOutboxFile } from "../../src/operator-outbox.ts";
import { attachParentHost, type ParentHostClient } from "../../src/parent-host.ts";
import { activityOn, startViewer, type Tab, until } from "../harness/dashboard.ts";
import { teardownHome } from "../harness/parent-hosts.ts";
import { CP_BRIDGE_EXTENSION, createAgentDir, createScratchHome, createScratchLedger, MockProvider, type RpcRecord, type ScriptStep, startPiChild, waitFor } from "../harness/index.ts";

const FAKE_PARENT = resolve(import.meta.dirname, "..", "fixtures", "fake-parent.mjs");
const OPERATOR = "#sessions?view=you&transcript=1";
const OPTIONS = [{ id: "approve", label: "approve", consequence: "proceed", cost: "none" }, { id: "hold", label: "hold", consequence: "wait", cost: "time" }];
const KNOBS = ["FAKE_PARENT_WAKE", "FAKE_PARENT_WAKE_JOB", "FAKE_PARENT_WAKE_KIND", "FAKE_PARENT_WAKE_TEXT", "FAKE_PARENT_WAKE_CI"];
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
	const { ledger } = createScratchLedger({ home: home.path, knownProjects: Object.keys(JOBS) });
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
	const wake = async (job: string, text: string, env: Record<string, string> = { FAKE_PARENT_WAKE_KIND: "answered" }) => {
		const last = hosts.at(-1);
		if (last) { await last.request("stop").catch(() => undefined); await last.closed; }
		withEnv({ FAKE_PARENT_WAKE: "1", FAKE_PARENT_WAKE_JOB: job, FAKE_PARENT_WAKE_TEXT: text, ...env });
		const host = await attachParentHost({ home: home.path, mode: "multi", timeoutMs: 60_000 });
		hosts.push(host);
		await host.request("start", { home: home.path, mode: "multi", model: "mock/parent", piBin: FAKE_PARENT, requestTimeoutMs: 5_000 });
		return (await waitFor(() => entry(text), Boolean, { timeoutMs: 30_000, what: `the ${job} wake relayed` }))!;
	};
	const provider = await MockProvider.start();
	closers.push(() => provider.stop());
	let operators = 0;
	const operator = (script: Array<string | ScriptStep>) => {
		const name = `op-${++operators}`;
		const model = provider.addScript(name, script.map((step) => (typeof step === "string" ? { kind: "text" as const, text: step } : step)), { onExhausted: "repeat" });
		const agent = createAgentDir({ provider, settings: { compaction: { enabled: false } } });
		closers.push(() => agent.cleanup());
		const child = startPiChild({ cwd: home.path, model, env: { ...agent.env, PI_HOME: home.path, CP_HOME: home.path, CP_MODE: "multi" },
			extensions: [CP_BRIDGE_EXTENSION], sessionDir: join(home.path, "pi-sessions") });
		closers.unshift(() => child.close());
		return { child, requests: () => provider.requests(name) };
	};
	/** A real pi parent (command-post) on the mock provider behind a host: only its model responses are scripted. */
	const parent = async (steps: ScriptStep[]) => {
		const model = provider.addScript("parent", steps, { onExhausted: "repeat" });
		const agent = createAgentDir({ provider, settings: { compaction: { enabled: false } } });
		closers.push(() => agent.cleanup());
		const back = withEnv(agent.env);
		closers.push(back);
		const host = await attachParentHost({ home: home.path, mode: "multi", timeoutMs: 60_000 });
		hosts.push(host);
		closers.unshift(() => host.request("stop", undefined, 5_000).catch(() => undefined));
		await host.request("start", { home: home.path, mode: "multi", model, modelExplicit: true });
		return host;
	};
	const acks = new OperatorRelayAcks(operatorRelayAcksFile(state));
	/** A bare host (no parent): its relay tick, and with it the idle watch, every second. */
	const watcher = async () => {
		closers.push(withEnv({ CP_HOST_RELAY_TICK_SECONDS: "1" }));
		const host = await attachParentHost({ home: home.path, mode: "multi", timeoutMs: 60_000 });
		hosts.push(host);
		return host;
	};
	return { home: home.path, ledger, hosts, outbox, entries, entry, wake, parent, operator, acks, watcher };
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
	const answers = new AnsweredOutbox({ home: r.home });
	const answer = (id: string, job_id: string) => answers.enqueue({ id, type: "approval", job_id, decision: `${job_id} plan?`, answer: "approve", answered_by: "operator dialog (tui)" });
	const escalate = { id: "qr1-esc", name: "cp_escalate", args: { job_ids: [JOBS.beta], kind: "product_ambiguity", question: "QR1 ship beta now or hold", options: OPTIONS, recommended: "hold" } };
	// A mandate with ready work: cp_next is not quiet, so each answer starts a parent turn (wakeup-surfaces.ts).
	const ready = await r.ledger.create({ title: "QR1 ready work", project: "alpha", kind: "ship", delivery: "local" });
	new MandateStore(r.home).issue({ projects: Object.keys(JOBS), objective: "QR1", job_ids: [ready.id], expiry: "2099-01-01T00:00:00Z",
		spend_cap: { usd: 100, tokens: 10_000_000 }, job_cap: 10, ask_on: [] });
	// The real parent's answered wakes and its cp_escalate call; the escalation rides the gamma turn.
	answer("aw-qr1-alpha", JOBS.alpha);
	await r.parent([{ kind: "text", text: ALPHA }, { kind: "tool_calls", calls: [escalate] }, { kind: "text", text: GAMMA }]);
	const alpha = (await waitFor(() => r.entry(ALPHA), Boolean, { timeoutMs: 60_000, what: "the alpha answered wake relayed" }))!;
	answer("aw-qr1-gamma", JOBS.gamma);
	const gamma = (await waitFor(() => r.entry(GAMMA), Boolean, { timeoutMs: 60_000, what: "the gamma answered wake relayed" }))!;
	const escEntry = (await waitFor(() => r.entries().find((e) => e.relay.kind === "escalation"), Boolean, { timeoutMs: 30_000, what: "the cp_escalate relay" }))!;
	const esc = { id: escEntry.relay.escalationId! };
	assert.equal(r.entries().length, 3, "the three relays and nothing else");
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
	// (b) The header-blocked draft leaves the chat: only the re-send shows; Activity keeps it as the collapsed fold.
	assert.ok(!others(tab).some((b) => bodyText(b) === "NO-NEWS cp-b1 handled" || b.querySelector(".session-collapsed")), "(b) no draft bubble");
	const activity = await viewer.open(OPERATOR, undefined, activityOn());
	await until(() => others(activity).filter((b) => bodyText(b) === "NO-NEWS").length, (n) => n === 1, "(a) shown with Activity on");
	assert.equal(activity.$$(".session-collapsed").length, 1, "(b) the draft's fold in Activity");
});

test("QR-5: with the kill switch off, informational and routine flags set at enqueue are ignored: every entry triggers", { timeout: 240_000 }, async (t) => {
	const r = await rig(t);
	const off = (enabled: boolean) => {
		mkdirSync(join(r.home, LAYOUT.data), { recursive: true });
		writeFileSync(join(r.home, LAYOUT.data, "wake-rules.json"), JSON.stringify({ enabled }));
	};
	// (a) An informational-only batch, the kind that was quiet before this change.
	const info = ["[alpha] CI GREEN — cp-a1 handled in code, no parent turn.", "[gamma] HELD PR STOPPED — cp-g1 (continuation, next: resolve)"]
		.map((text) => r.outbox.enqueue({ kind: "wake", informational: true, stale: false, text, receipt: { level: null, reached: [] }, paths: [] }, "h"));
	off(false);
	const first = r.operator(["[alpha] noted"]);
	await waitFor(first.requests, (q) => q.length === 1, { timeoutMs: 30_000, what: "(a) the informational batch triggers a turn" });
	assert.deepEqual(delivered(first.child.records()), [info], "(a) one triggering batch");
	await first.child.close();
	// (b) Routine wakes tagged with the switch on, delivered after it is turned off.
	off(true);
	const alpha = await r.wake(JOBS.alpha, ALPHA);
	const gamma = await r.wake(JOBS.gamma, GAMMA);
	assert.deepEqual([alpha.relay.routine, gamma.relay.routine], [true, true], "tagging was on at enqueue");
	off(false);
	const op = r.operator(["[alpha] cp-a2 dispatched\n\n[gamma] cp-g2 dispatched"]);
	await waitFor(op.requests, (q) => q.length === 1, { timeoutMs: 30_000, what: "(b) the routine batch triggers a turn" });
	await sleep(16_000);
	assert.deepEqual([first.requests().length, op.requests().length], [1, 1]);
	assert.deepEqual(delivered(op.child.records()), [[alpha.id, gamma.id]], "(b) today's single triggering batch carries every entry");
});

test("QR-6: a refreshed escalation is quiet only after an ack recorded its own question entering context, across a restart", { timeout: 240_000 }, async (t) => {
	const r = await rig(t);
	saveOperatorTarget({ home: r.home, mode: "multi", hostPid: 0, parentPid: 0 }, { PI_HOME: r.home });
	const store = new EscalationStore({ home: r.home });
	const raise = (question: string) => store.raise({ job_ids: [JOBS.beta], kind: "product_ambiguity", question, options: OPTIONS, recommended: "hold" });
	const [seen, unseen, errored] = [await raise("QR6 seen question"), await raise("QR6 unseen question"), await raise("QR6 errored question")];
	const esc = (id: string, text: string) => r.outbox.enqueue({ kind: "escalation", jobId: JOBS.beta, escalationId: id, stale: false, text, receipt: { level: null, reached: [] }, paths: [] }, "h", r.acks.fold());
	const first = r.operator(["[beta] cp-b1 store unreadable", "[beta] cp-b1 decision pending"]);
	// (1) An unreadable store turns the errored escalation into a "could not verify" error under its id, then acked.
	const stored = readFileSync(store.file, "utf8");
	writeFileSync(store.file, "{");
	const erroredV1 = esc(errored.id, `[beta] ${errored.id} QR6 errored v1`);
	await waitFor(first.requests, (q) => q.length === 1, { timeoutMs: 30_000, what: "the verification error's turn" });
	assert.ok(JSON.stringify(first.requests()[0]!.body).includes(`Could not verify escalation ${errored.id}`));
	await first.child.waitForSettled(30_000);
	writeFileSync(store.file, stored);
	// (2) The seen escalation's own question reaches context.
	const seenV1 = esc(seen.id, `[beta] ${seen.id} QR6 seen v1`);
	await waitFor(first.requests, (q) => q.length === 2, { timeoutMs: 30_000, what: "the seen question's turn" });
	await waitFor(() => r.acks.fold(), (fold) => fold.acked.has(erroredV1) && fold.acked.has(seenV1), { timeoutMs: 10_000, what: "both acked" });
	await first.child.close();
	// (3) The unseen escalation's first relay was only discarded.
	r.acks.append([{ type: "discard", id: esc(unseen.id, `[beta] ${unseen.id} QR6 unseen v1`), reason: "named in send reply", at: isoTimestamp() }]);
	const refreshed = [seen, unseen, errored].map((e) => esc(e.id, `[beta] ${e.id} QR6 v2 refresh`));
	assert.deepEqual(refreshed, [seen, unseen, errored].map((e) => `esc:${e.id}#2`), "every refresh is suffixed");
	assert.deepEqual([r.acks.fold().questions.get(seenV1), r.acks.fold().questions.has(erroredV1)], [seen.id, false],
		"only the question's own ack names its escalation");
	// (4) The errored escalation's readable retry was handed over (emit line, backstop ledger) by an operator that died
	// before the question entered context: no ack names it.
	r.acks.append([{ type: "emit", id: refreshed[2]!, owner: "4242.deadbeef", session: "/sessions/crashed.jsonl", at: isoTimestamp() }]);
	new EscalationRelayLedger(escalationRelayLedgerFile(r.home, "multi")).note(errored.id, "bridge");
	const op = r.operator(["[beta] cp-b1 decisions pending"]);
	await waitFor(op.requests, (q) => q.length === 1, { timeoutMs: 30_000, what: "the unseen refresh and the recovered question trigger" });
	await sleep(2_000);
	assert.deepEqual(delivered(op.child.records()), [[refreshed[0]], [refreshed[1], refreshed[2]]],
		"only the refresh whose question reached context is quiet; a discard-only, an error-acked or an unacked hand-off triggers");
	assert.equal(op.requests().length, 1);
});

/** How many times `text` occurs in the tab. */
const count = (tab: Tab, text: string) => tab.text().split(text).length - 1;

test("H8a: a verified hand merge shows once in default Chat with no operator turn; an open PR never appears merged", { timeout: 240_000 }, async (t) => {
	const r = await rig(t);
	await r.watcher();
	const merges = new MergeStore({ home: r.home, fleet: new FleetStore({ home: r.home }) });
	// The forge read at the boundary: the same PR first observed open, then merged outside picp.
	const pr = { provider: "github" as const, url: "https://github.com/acme/alpha/pull/7", number: 7, source_branch: JOBS.alpha, target_branch: "main", head_sha: "a".repeat(40) };
	await assert.rejects(merges.recordObserved(JOBS.alpha, { ...pr, state: "open" }, "H8a check"), /not MERGED/);
	const op = r.operator(["NO-NEWS"]);
	await sleep(3_000);
	assert.equal(r.entries().filter((e) => e.relay.notice?.cause === "merge").length, 0, "an open PR publishes nothing");
	await merges.recordObserved(JOBS.alpha, { ...pr, state: "merged", merge_commit_sha: "b".repeat(40) }, "H8a hand merge");
	const merged = (await waitFor(() => r.entries().find((e) => e.relay.notice?.cause === "merge"), Boolean, { timeoutMs: 30_000, what: "the merge notice" }))!;
	await waitFor(() => r.acks.fold(), (fold) => fold.acked.has(merged.id), { timeoutMs: 30_000, what: "the merge notice in context" });
	await sleep(3_000);
	assert.equal(op.requests().length, 0, "a recorded action starts no model turn");
	// pi writes its session file at the first turn: the human's next message, answered NO-NEWS.
	await op.child.prompt("Anything new?");
	await op.child.waitForSettled(30_000);

	const viewer = await startViewer(t, { home: r.home });
	const tab = await viewer.open(OPERATOR);
	const line = `[alpha] PR merged: ${pr.url} — merge bbbbbbb`;
	await until(() => count(tab, line), (n) => n > 0, "the merge in default Chat");
	assert.equal(count(tab, line), 1, "shown once");
	assert.equal(r.entries().filter((e) => e.relay.notice?.cause === "merge").length, 1, "repeated scans publish it once");
});

test("H8b: a delegated decision shows its choice and attribution; a refused ruling stays distinguishable", { timeout: 240_000 }, async (t) => {
	const r = await rig(t);
	await r.watcher();
	const store = new EscalationStore({ home: r.home });
	const esc = await store.raise({ job_ids: [JOBS.beta], kind: "product_ambiguity", question: "H8b ship beta now or hold", options: OPTIONS, recommended: "hold" });
	await store.answer(esc.id, { answer: "hold", by: "operator (delegated: H8b standing rule)" });
	// The refused tool result names this id: a sentinel that must stay out of default Chat.
	const ruling = { id: "h8b-ruling", name: "cp_parent", args: { action: "ruling", ruling: { es_id: "es-h8bnope", option_id: "approve" } } };
	const op = r.operator([{ kind: "tool_calls", calls: [ruling] }, "That ruling was refused."]);
	const decided = (await waitFor(() => r.entries().find((e) => e.relay.notice?.cause === "decision"), Boolean, { timeoutMs: 30_000, what: "the decision notice" }))!;
	await waitFor(() => r.acks.fold(), (fold) => fold.acked.has(decided.id), { timeoutMs: 30_000, what: "the decision notice in context" });
	assert.equal(op.requests().length, 0, "a recorded decision starts no model turn");
	await op.child.prompt("Rule approve on the pending one");
	await waitFor(op.requests, (q) => q.length === 2, { timeoutMs: 30_000, what: "the ruling call and its follow-up" });
	await op.child.waitForSettled(30_000);
	const failed = op.child.records().filter((rec) => rec.type === "tool_execution_end" && (rec as { isError?: boolean }).isError);
	assert.match(JSON.stringify(failed), /es-h8bnope/, "the failed tool output carries the sentinel");

	const viewer = await startViewer(t, { home: r.home });
	const tab = await viewer.open(OPERATOR);
	const recorded = `[beta] Decision ${esc.id} (product_ambiguity) recorded: hold — by operator (delegated: H8b standing rule)`;
	await until(() => count(tab, recorded), (n) => n > 0, "the decision in default Chat");
	assert.equal(count(tab, recorded), 1, "shown once");
	assert.equal(count(tab, "Ruling refused; no decision was recorded (tool result in Activity)"), 1, "the refused ruling is its own fixed-wording row");
	assert.equal(count(tab, "Ruling sent to the parent"), 0, "never shown as sent");
	assert.equal(count(tab, "es-h8bnope"), 0, "no tool output in default Chat");
});

test("H8b route: a delegated ruling reaches the real parent, whose quoted cp_decide shows once in default Chat", { timeout: 240_000 }, async (t) => {
	const r = await rig(t);
	const store = new EscalationStore({ home: r.home });
	const esc = await store.raise({ job_ids: [JOBS.beta], kind: "product_ambiguity", question: "H8b route ship beta now or hold", options: OPTIONS, recommended: "hold" });
	const line1 = `Ruling on ${esc.id} (product_ambiguity; ${JOBS.beta}): hold.`;
	const decide = { id: "h8b-decide", name: "cp_decide", args: { target: esc.id, decision: "hold", basis: { operator_quote: line1 } } };
	t.after(withEnv({ CP_HOST_RELAY_TICK_SECONDS: "1" }));
	await r.parent([{ kind: "tool_calls", calls: [decide] }, { kind: "text", text: "noted" }]);
	const ruling = { id: "h8b-route", name: "cp_parent", args: { action: "ruling", ruling: { es_id: esc.id, option_id: "hold" }, delegated: true, delegation_rule: "H8b standing rule" } };
	const op = r.operator([{ kind: "tool_calls", calls: [ruling] }, "Ruling sent.", "NO-NEWS"]);
	await op.child.prompt("Rule hold on the beta escalation");
	const decided = (await waitFor(() => r.entries().find((e) => e.relay.notice?.cause === "decision"), Boolean, { timeoutMs: 60_000, what: "the parent's decision notice" }))!;
	assert.equal(store.get(esc.id)?.answered_by, "operator-delegated", "recorded only through the parent's cp_decide");
	await waitFor(() => r.acks.fold(), (fold) => fold.acked.has(decided.id), { timeoutMs: 30_000, what: "the decision notice in context" });

	const viewer = await startViewer(t, { home: r.home });
	const tab = await viewer.open(OPERATOR);
	const recorded = `[beta] Decision ${esc.id} (product_ambiguity) recorded: hold — by operator-delegated`;
	await until(() => count(tab, recorded), (n) => n > 0, "the decision in default Chat");
	assert.equal(count(tab, recorded), 1, "shown once");
	assert.match(tab.text(), /Ruling sent to the parent \(receipt [a-z_]+\); pending until the decision is recorded/);
});

test("H8 mixed batch: a routine wake and an action notice ride quiet; a warning triggers once, each notice in its own message", { timeout: 240_000 }, async (t) => {
	const r = await rig(t);
	const notice = (type: "action" | "warning", text: string) => r.outbox.enqueue({ kind: "wake", ...(type === "action" ? { informational: true } : {}), stale: false, text,
		receipt: { level: null, reached: [] }, paths: [], notice: { key: `h8mix:${type}`, type, cause: type === "action" ? "merge" : "fleet_idle", subjects: [JOBS.alpha] } }, "test");
	const routine = r.outbox.enqueue({ kind: "wake", routine: true, stale: false, text: "[gamma] H8MIX routine answer", receipt: { level: null, reached: [] }, paths: [] }, "test");
	const action = notice("action", "[alpha] H8MIX PR merged");
	const warning = notice("warning", "[alpha] H8MIX ready job and no worker running");
	const op = r.operator(["[alpha] H8MIX looking at the idle fleet", "NO-NEWS"]);
	await waitFor(op.requests, (q) => q.length === 1, { timeoutMs: 30_000, what: "one operator turn" });
	await waitFor(() => r.acks.fold(), (fold) => [routine, action, warning].every((id) => fold.acked.has(id)), { timeoutMs: 30_000, what: "every relay acked" });
	await sleep(3_000);
	assert.equal(op.requests().length, 1, "only the warning started a turn");
	assert.deepEqual(delivered(op.child.records()), [[routine], [action], [warning]], "quiet relays first, each notice in its own message");
	const body = JSON.stringify(op.requests()[0]!.body);
	for (const text of ["notice=action", "notice=warning", "H8MIX routine answer"]) assert.ok(body.includes(text), `in context: ${text}`);
});

test("QR-7: a green CI on a held PR wakes an idle operator with no human message; without a hold it stays quiet", { timeout: 240_000 }, async (t) => {
	// PR 254 incident: a ci_green wake under an integration hold rode quiet until the human's next message.
	const r = await rig(t);
	new IntegrationHolds(r.home).hold(JOBS.alpha, "QR7 human merges");
	const ci = { FAKE_PARENT_WAKE_KIND: "ci", FAKE_PARENT_WAKE_CI: JSON.stringify([{ event: "ci_green" }]) };
	const held = await r.wake(JOBS.alpha, "[alpha] QR7 CI green on cp-a1; ready for you to merge", ci);
	const free = await r.wake(JOBS.gamma, "[gamma] QR7 CI green on cp-g1", ci);
	assert.deepEqual([held.relay.routine, free.relay.routine], [undefined, true], "only the held job's green CI is actionable");
	const op = r.operator(["[alpha] cp-a1 is ready to merge"]);
	await waitFor(op.requests, (q) => q.length === 1, { timeoutMs: 30_000, what: "the held PR's wake starts a turn unprompted" });
	assert.ok(JSON.stringify(op.requests()[0]!.body).includes("QR7 CI green on cp-a1"));
	await sleep(16_000);
	assert.equal(op.requests().length, 1, "the hold-less green CI started no turn");
	assert.deepEqual(delivered(op.child.records()), [[free.id], [held.id]], "the quiet relay first, then the actionable one");
});
