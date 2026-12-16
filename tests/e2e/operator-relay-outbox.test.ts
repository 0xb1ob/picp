/**
 * P9b, behavior 11: the parent→operator relay outbox seen through its real consumers: a detached parent host
 * (fake or mock-provider parent), real `pi --mode rpc` operator sessions with the cp-bridge extension, and the
 * cp-health entry point. Files are read at their documented paths under the home's runtime dir.
 */
import assert from "node:assert/strict";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import "../harness/fake-parent-tracker.ts";
import { teardownHome } from "../harness/parent-hosts.ts";
import { CiWatchStore } from "../../src/ci-watch.ts";
import { EMPTY_USAGE, type FleetRecord, isoTimestamp, LAYOUT, SCHEMA_VERSION } from "../../src/contracts.ts";
import { EscalationStore, raiseForGate } from "../../src/escalation.ts";
import { EscalationRelayLedger, escalationRelayLedgerFile } from "../../src/escalation-backstop.ts";
import { FleetStore, isPidAlive } from "../../src/fleet.ts";
import { localDay } from "../../src/wake-noise.ts";
import { pathToFileURL } from "node:url";
import { MandateStore } from "../../src/mandate.ts";
import { OPERATOR_ASK_LIST, OPERATOR_DECIDE_LIST, OPERATOR_NOTE, OPERATOR_NOTE_MAX_LINES, OPERATOR_REMOTE_DEVICE_RULE } from "../../src/operator-note.ts";
import { drainFile } from "../../src/drain.ts";
import { idleWatchFile, type IdleWatchState } from "../../src/idle-watch.ts";
import { OperatorRelayOutbox, operatorRelayOutboxFile } from "../../src/operator-outbox.ts";
import { attachParentHost, currentHost, parentHostPaths, type ParentHostClient } from "../../src/parent-host.ts";
import {
	CP_BRIDGE_EXTENSION,
	createAgentDir,
	createScratchHome,
	createScratchLedger,
	MockProvider,
	type PiChild,
	REPO_ROOT,
	type ScratchHome,
	startPiChild,
	waitFor,
} from "../harness/index.ts";

const FAKE_PARENT = resolve(import.meta.dirname, "..", "fixtures", "fake-parent.mjs");
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const receipt = { level: null, reached: [] };

interface Entry { id: string; queued_at: string; producer: string; relay: { kind: string; text: string } }
interface AckRow { type: string; id?: string; owner?: string; at?: string }

/** The documented relay files (docs/storage.md) and readers that never go through the product's own parser. */
function relayFiles(home: ScratchHome) {
	const dir = join(home.path, ".pi-command-post/state/operator");
	const outbox = join(dir, "relay-outbox.json");
	const acks = join(dir, "relay-acks.jsonl");
	return {
		dir, outbox, acks,
		entries: (): Entry[] => existsSync(outbox) ? (JSON.parse(readFileSync(outbox, "utf8")) as { entries: Entry[] }).entries : [],
		rows: (): AckRow[] => existsSync(acks) ? readFileSync(acks, "utf8").split("\n").flatMap((line) => {
			try { return [JSON.parse(line) as AckRow]; } catch { return []; }
		}) : [],
	};
}

/** Sets env for the hosts this process spawns; returns the restore step. */
function withEnv(env: Record<string, string | undefined>): () => void {
	const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
	for (const [key, value] of Object.entries(env)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
	return () => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } };
}

const occurrences = (text: string, needle: string) => text.split(needle).length - 1;
const bodies = (provider: MockProvider, script: string) => provider.requests(script).map((request) => JSON.stringify(request.body.messages));

test("P9-relay-crash: a wake queued while no operator listens survives a host SIGKILL and enters one session once", { timeout: 180_000 }, async (t) => {
	const home = createScratchHome();
	const provider = await MockProvider.start();
	const script = "p9-crash-operator";
	const model = provider.addScript(script, [{ kind: "text", text: "Relay seen." }], { onExhausted: "repeat" });
	const agent = createAgentDir({ provider });
	const WAKE = "P9 wake while nobody listened";
	const restore = withEnv({ ...agent.env, PI_HOME: home.path, CP_HOME: home.path, CP_MODE: "multi",
		FAKE_PARENT_WAKE: "1", FAKE_PARENT_WAKE_JOB: "cp-gone", FAKE_PARENT_WAKE_TEXT: WAKE });
	const operators: PiChild[] = [];
	t.after(() => teardownHome(home, async () => { for (const child of operators) await child.close(); }, () => agent.cleanup(), () => provider.stop(), restore));
	const files = relayFiles(home);
	const paths = parentHostPaths(home.path, "multi");

	const first = await attachParentHost({ home: home.path, mode: "multi", timeoutMs: 60_000 });
	await first.request("start", { home: home.path, mode: "multi", model: "mock/parent", piBin: FAKE_PARENT, requestTimeoutMs: 5_000 });
	const queued = await waitFor(() => files.entries().filter((entry) => entry.relay.text.includes(WAKE)), (items) => items.length === 1,
		{ timeoutMs: 30_000, what: "the wake on disk with no operator attached" });
	const id = queued[0]!.id;
	assert.match(id, /^wake:[0-9a-f-]{36}$/, "a wake gets its own uuid id");
	const generation = currentHost(paths).gen;
	first.disconnect();
	process.kill(first.hostPid, "SIGKILL");
	await waitFor(() => isPidAlive(first.hostPid), (alive) => !alive, { timeoutMs: 15_000, what: "host 1 dead" });
	delete process.env.FAKE_PARENT_WAKE; // the next host must not wake again; `restore` still runs at teardown
	const second = await attachParentHost({ home: home.path, mode: "multi", timeoutMs: 60_000 });
	assert.equal(currentHost(paths).gen, generation + 1);
	second.disconnect();

	const operator = (name: string) => {
		const child = startPiChild({ cwd: home.path, model, env: { ...agent.env, PI_HOME: home.path, CP_HOME: home.path, CP_MODE: "multi" },
			extensions: [CP_BRIDGE_EXTENSION], sessionDir: join(home.path, name) });
		operators.push(child);
		return child;
	};
	assert.equal(existsSync(files.acks), false, "no operator has written the journal yet");
	const a = operator("operator-a");
	await waitFor(() => files.rows(), (rows) => rows.some((row) => row.type === "ack" && row.id === id), { timeoutMs: 45_000, what: "the wake acked in context" });
	await a.waitForSettled(30_000);
	await sleep(1_000);
	const carried = bodies(provider, script).filter((body) => body.includes(WAKE));
	assert.ok(carried.length >= 1, "the wake reached the operator model");
	assert.equal(occurrences(carried.at(-1)!, WAKE), 1, "exactly once in context");
	assert.equal(files.rows().filter((row) => row.type === "emit" && row.id === id).length, 1, "handed off once");
	await a.close();

	// A torn tail and an oversized journal: the next session skips the torn line and compacts the rest.
	const bulk = Array.from({ length: 6_000 }, (_, index) => JSON.stringify({ type: "ack", id: `gone-${index}-${"x".repeat(60)}`, at: new Date().toISOString() }));
	appendFileSync(files.acks, `{"type":"ack","id":"tor\n${bulk.join("\n")}\n`);
	const requestsBefore = provider.requests(script).length;
	const b = operator("operator-b");
	await b.prompt("Anything new from the parent?");
	await b.waitForSettled(30_000);
	await sleep(1_000);
	assert.equal(provider.requests(script).slice(requestsBefore).some((request) => JSON.stringify(request.body.messages).includes(WAKE)), false,
		"acked: a new session never sees it again");
	const rows = files.rows();
	assert.ok(readFileSync(files.acks, "utf8").length < 512 * 1024, "the oversized journal was compacted at session start");
	assert.deepEqual(rows.filter((row) => row.type === "ack").map((row) => row.id), [id], "compaction keeps acks only for ids still in the outbox");
	assert.equal(rows.filter((row) => row.type === "consumer").length, 1, "and the newest consumer line");
});

test("P9-relay-ledger: a code-raised escalation is relayed once, and the consumer's ledger stops a re-relay after prune", { timeout: 180_000 }, async (t) => {
	const home = createScratchHome();
	const provider = await MockProvider.start();
	const script = "p9-ledger-operator";
	const model = provider.addScript(script, [{ kind: "text", text: "Escalation seen." }], { onExhausted: "repeat" });
	const agent = createAgentDir({ provider });
	const restore = withEnv({ ...agent.env, PI_HOME: home.path, CP_HOME: home.path, CP_MODE: "multi", CP_HOST_ESCALATION_TICK_SECONDS: "1" });
	const hosts: ParentHostClient[] = [];
	let operator: PiChild | undefined;
	t.after(() => teardownHome(home, () => operator?.close(), async () => { for (const host of hosts) host.disconnect(); },
		() => agent.cleanup(), () => provider.stop(), restore));
	const files = relayFiles(home);
	const store = new EscalationStore({ home: home.path, now: () => new Date(Date.now() - 60_000) });
	const gate = (job: string) => raiseForGate(store, {
		schema_version: SCHEMA_VERSION, job_id: job, attempt: 1, verdict: "escalate", cause: "policy",
		flags: { destructive_scope: false, scope_growth: false, blocking_unknowns: false },
		reasons: ["conflicting acceptance"], revisions: [], model: "mock/one", decided_at: new Date().toISOString(),
	})!;
	const raised = await gate("cp-gjva");
	const escId = `esc:${raised.id}`;
	const begin = Date.now();
	hosts.push(await attachParentHost({ home: home.path, mode: "multi", timeoutMs: 60_000 }));
	await waitFor(files.entries, (items) => items.some((entry) => entry.id === escId), { timeoutMs: 40_000, what: "the escalation in the relay outbox" });
	assert.ok(Date.now() - begin < 40_000, `relayed in ${Date.now() - begin} ms`);
	assert.equal(files.entries().filter((entry) => entry.id.startsWith(escId)).length, 1, "one esc:<id> entry");
	assert.match(files.entries().find((entry) => entry.id === escId)!.relay.text, new RegExp(`${raised.id} \\(conflicting_acceptance\\)`));

	operator = startPiChild({ cwd: home.path, model, env: { ...agent.env, PI_HOME: home.path, CP_HOME: home.path, CP_MODE: "multi" },
		extensions: [CP_BRIDGE_EXTENSION], sessionDir: join(home.path, "operator") });
	await waitFor(files.rows, (rows) => rows.some((row) => row.type === "ack" && row.id === escId), { timeoutMs: 45_000, what: "the escalation acked in context" });
	await waitFor(() => bodies(provider, script), (items) => items.some((body) => body.includes(raised.id)), { timeoutMs: 30_000, what: "the escalation reached the operator model" });
	const ledger = new EscalationRelayLedger(escalationRelayLedgerFile(home.path, "multi"));
	assert.ok(ledger.ids().has(raised.id), "the consumer noted the delivery in the escalation-relay ledger");
	await operator.waitForSettled(30_000);
	await operator.close();
	await hosts[0]!.request("stop").catch(() => undefined);
	await hosts[0]!.closed;

	// The state a day later: the host pruned the closed entry and an operator's compaction dropped its ack line,
	// so only the ledger still knows. 205 acked fillers past the 24 h TTL: the host keeps only the newest 200.
	const old = Date.now() - 50 * 3_600_000;
	const seeded = JSON.parse(readFileSync(files.outbox, "utf8")) as { entries: Entry[] };
	seeded.entries = seeded.entries.filter((entry) => entry.id !== escId);
	for (let index = 0; index < 205; index++) {
		seeded.entries.push({ id: `wake:filler-${index}`, queued_at: isoTimestamp(new Date(old)), producer: "p9-seed",
			relay: { kind: "wake", stale: false, text: `filler ${index}`, receipt, paths: [] } as Entry["relay"] });
	}
	writeFileSync(files.outbox, JSON.stringify(seeded));
	writeFileSync(files.acks, [...files.rows().filter((row) => row.id !== escId),
		...seeded.entries.map((entry, index) => ({ type: "ack", id: entry.id, at: new Date(old + 3_600_000 + index * 1_000).toISOString() }))]
		.map((row) => `${JSON.stringify(row)}\n`).join(""));
	const pending = await gate("cp-other");
	hosts.push(await attachParentHost({ home: home.path, mode: "multi", timeoutMs: 60_000 }));
	await waitFor(() => files.entries().some((entry) => entry.id === `esc:${pending.id}`), Boolean, { timeoutMs: 40_000, what: "a fresh host relays the new escalation" });
	await sleep(3_000); // three escalation ticks of a host with fresh memory
	const left = files.entries().map((entry) => entry.id);
	assert.equal(left.some((entry) => entry.startsWith(escId)), false, "the ledger stops a re-enqueue of the pruned escalation");
	assert.equal(left.filter((entry) => entry.startsWith("wake:filler-")).length, 200, "the newest 200 closed entries stay past the TTL");
	assert.equal(left.includes("wake:filler-0"), false, "the oldest closed went first");
	assert.ok(left.includes("wake:filler-204"));
	assert.ok(left.includes(`esc:${pending.id}`), "a pending entry is never pruned");
});

test("P9-relay-refresh: a re-raised escalation replaces its pending text, and after an ack only new text relays again", { timeout: 180_000 }, async (t) => {
	const home = createScratchHome();
	const provider = await MockProvider.start();
	const ledger = createScratchLedger({ home: home.path, knownProjects: ["demo"] }).ledger;
	const job = await ledger.create({ title: "Refresh probe", project: "demo", kind: "research", delivery: "answer" });
	const question = (usd: number) => `Spend ${usd} more USD on the refresh probe?`;
	const raise = (usd: number) => ({ kind: "tool_calls" as const, calls: [{ name: "cp_escalate", args: { job_ids: [job.id], kind: "product_ambiguity",
		question: question(usd), mandate_id: "md-p9refresh", options: [{ id: "hold", label: "Hold", consequence: "Wait", cost: "none" }],
		recommended: "hold", evidence_paths: [] } }] });
	// The first turn answers 1.5 s late, so the 100 ms send below always outlives its request.
	const parentModel = provider.addScript("p9-refresh-parent", [raise(5), { kind: "hang", ms: 1_500 }, raise(7), { kind: "text", text: "Raised." },
		raise(9), { kind: "text", text: "Raised." }, raise(9), { kind: "text", text: "Raised." }], { onExhausted: "repeat" });
	const script = "p9-refresh-operator";
	const operatorModel = provider.addScript(script, [{ kind: "text", text: "Escalation seen." }], { onExhausted: "repeat" });
	const agent = createAgentDir({ provider });
	const restore = withEnv({ ...agent.env, PI_HOME: home.path, CP_HOME: home.path, CP_MODE: "multi" });
	const hosts: ParentHostClient[] = [];
	let operator: PiChild | undefined;
	t.after(() => teardownHome(home, () => operator?.close(), async () => { for (const host of hosts) host.disconnect(); },
		() => agent.cleanup(), () => provider.stop(), restore));
	const files = relayFiles(home);
	const startHost = async () => {
		const host = await attachParentHost({ home: home.path, mode: "multi", timeoutMs: 60_000 });
		hosts.push(host);
		await host.request("start", { home: home.path, mode: "multi", model: parentModel, modelExplicit: true, requestTimeoutMs: 15_000 });
		return host;
	};
	const family = () => files.entries().filter((entry) => entry.id.startsWith("esc:"));
	const host = await startHost();
	// A send that outlives its 100 ms request leaves its outcome to the outbox, under one `send:<ps-id>` id.
	const sent = await host.request("send", "Raise the spend question.", 100) as { send_id?: string };
	assert.match(sent.send_id ?? "", /^ps-/);
	const [v1] = await waitFor(family, (items) => items.length === 1, { timeoutMs: 20_000, what: "the first escalation relay" });
	assert.match(v1!.id, /^esc:es-[a-z0-9]+$/);
	assert.ok(v1!.relay.text.includes(question(5)));
	await waitFor(() => files.entries().filter((entry) => entry.id === `send:${sent.send_id}`).length, (count) => count === 1,
		{ timeoutMs: 20_000, what: "the send outcome under its stable id" });
	await sleep(1_100);
	await host.request("send", "Raise it again with fresh numbers.");
	await waitFor(family, (items) => items[0]?.relay.text.includes(question(7)) === true, { timeoutMs: 20_000, what: "the pending entry refreshed" });
	assert.equal(family().length, 1, "a pending entry is replaced in place");
	assert.equal(family()[0]!.queued_at, v1!.queued_at, "queued_at kept");

	operator = startPiChild({ cwd: home.path, model: operatorModel, env: { ...agent.env, PI_HOME: home.path, CP_HOME: home.path, CP_MODE: "multi" },
		extensions: [CP_BRIDGE_EXTENSION], sessionDir: join(home.path, "operator") });
	await waitFor(files.rows, (rows) => rows.some((row) => row.type === "ack" && row.id === v1!.id), { timeoutMs: 45_000, what: "the refreshed escalation acked" });
	await waitFor(() => bodies(provider, script), (items) => items.some((body) => body.includes(question(7))), { timeoutMs: 30_000, what: "the refreshed text reached the operator" });
	assert.equal(bodies(provider, script).some((body) => body.includes(question(5))), false, "the stale text never reached the operator");
	await host.request("send", "Raise it once more.");
	await waitFor(family, (items) => items.length === 2, { timeoutMs: 20_000, what: "new text after the ack mints a new id" });
	assert.equal(family()[1]!.id, `${v1!.id}#2`);
	assert.ok(family()[1]!.relay.text.includes(question(9)));
	await waitFor(files.rows, (rows) => rows.some((row) => row.type === "ack" && row.id === `${v1!.id}#2`), { timeoutMs: 45_000, what: "the refreshed question delivered again" });

	// A restarted bridge forgets what it relayed; the outbox still turns the same text into a no-op.
	await host.request("stop").catch(() => undefined);
	await host.closed;
	const again = await startHost();
	await again.request("send", "Raise the same question after the restart.");
	await sleep(3_000);
	assert.deepEqual(family().map((entry) => entry.id), [v1!.id, `${v1!.id}#2`], "same text after the ack: nothing new");
	assert.equal(provider.remaining("p9-refresh-parent"), 0, "the parent re-raised after the restart");
});

test("P9-relay-scope: a scheduled-only wake never reaches the outbox; its escalation and a mixed turn do, envelope verbatim", { timeout: 180_000 }, async (t) => {
	const home = createScratchHome();
	const ledger = createScratchLedger({ home: home.path, knownProjects: ["demo"] }).ledger;
	const scheduled = (await ledger.create({ title: "Weather", project: "demo", kind: "research", delivery: "answer", labels: ["schedule:sch-aaaaaa"] })).id;
	const plain = (await ledger.create({ title: "Other", project: "demo", kind: "research", delivery: "answer" })).id;
	const restore = withEnv({ PI_HOME: home.path, CP_HOME: home.path, CP_MODE: "multi", CP_HOST_ESCALATION_TICK_SECONDS: "1",
		FAKE_PARENT_WAKE: "1", FAKE_PARENT_WAKE_JOB: scheduled, FAKE_PARENT_WAKE_TEXT: "P9 scheduled-only wake", FAKE_PARENT_WAKE_ENVELOPE: undefined });
	const hosts: ParentHostClient[] = [];
	t.after(() => teardownHome(home, async () => { for (const host of hosts) host.disconnect(); }, restore));
	const files = relayFiles(home);
	const startHost = async () => {
		const host = await attachParentHost({ home: home.path, mode: "multi", timeoutMs: 60_000 });
		hosts.push(host);
		await host.request("start", { home: home.path, mode: "multi", model: "mock/parent", piBin: FAKE_PARENT, requestTimeoutMs: 5_000 });
		return host;
	};
	const store = new EscalationStore({ home: home.path, now: () => new Date(Date.now() - 60_000) });
	const first = await startHost();
	const raised = (await raiseForGate(store, {
		schema_version: SCHEMA_VERSION, job_id: scheduled, attempt: 1, verdict: "escalate", cause: "policy",
		flags: { destructive_scope: false, scope_growth: false, blocking_unknowns: false },
		reasons: ["conflicting acceptance"], revisions: [], model: "mock/one", decided_at: new Date().toISOString(),
	}))!;
	await waitFor(() => files.entries().some((entry) => entry.id === `esc:${raised.id}`), Boolean,
		{ timeoutMs: 40_000, what: "the scheduled job's escalation relayed" });
	assert.equal(files.entries().some((entry) => entry.relay.text.includes("P9 scheduled-only wake")), false, "a scheduled-only wake is dropped");

	await first.request("stop").catch(() => undefined);
	await first.closed;
	process.env.FAKE_PARENT_WAKE_TEXT = "P9 mixed wake";
	// One turn carries an earlier envelope, a rejected one, a foreign message, a bad id and a blank summary:
	// only the last accepted, well-formed envelope per job rides on the relay.
	process.env.FAKE_PARENT_WAKE_ENVELOPE = JSON.stringify([
		{ job_id: plain, status: "done", summary: "first report" },
		{ job_id: "cp-rejected", status: "failed", summary: "rejected report", accepted: false },
		{ job_id: "cp-foreign", status: "done", summary: "recovery text", customType: "cp-recovery" },
		{ job_id: "../bad id", status: "done", summary: "bad id report" },
		{ job_id: scheduled, status: "done", summary: "  " },
		{ job_id: plain, status: "done", summary: "npm, Node v24" },
	]);
	await startHost();
	const [mixed] = await waitFor(() => files.entries().filter((entry) => entry.relay.text.includes("P9 mixed wake")), (items) => items.length === 1,
		{ timeoutMs: 30_000, what: "the mixed wake relayed" });
	assert.ok(mixed!.relay.text.endsWith(`\n\nenvelope ${plain} (done), verbatim: npm, Node v24`), mixed!.relay.text);
	assert.equal(mixed!.relay.text.split("verbatim:").length, 2, "one envelope line: the last accepted, well-formed one");
	for (const dropped of ["first report", "rejected report", "recovery text", "bad id report"]) {
		assert.equal(mixed!.relay.text.includes(dropped), false, `${dropped} never rides on the relay`);
	}
	// The same wake again: a wake has no stable id, so the second one is a new entry under a fresh uuid.
	await hosts.at(-1)!.request("stop").catch(() => undefined);
	await hosts.at(-1)!.closed;
	await startHost();
	const twice = await waitFor(() => files.entries().filter((entry) => entry.relay.text.includes("P9 mixed wake")),
		(items) => items.length === 2,
		{ timeoutMs: 30_000, what: "the second mixed wake relayed" });
	assert.match(twice[1]!.id, /^wake:[0-9a-f-]{36}$/);
	assert.notEqual(twice[0]!.id, twice[1]!.id, "two wakes, two ids");
});

const WAKE_KNOBS = ["FAKE_PARENT_WAKE", "FAKE_PARENT_WAKE_JOB", "FAKE_PARENT_WAKE_KIND", "FAKE_PARENT_WAKE_CI", "FAKE_PARENT_WAKE_DETAILS", "FAKE_PARENT_WAKE_KEYS",
	"FAKE_PARENT_WAKE_DROPPED_CI", "FAKE_PARENT_WAKE_DURABLE", "FAKE_PARENT_WAKE_ENVELOPE", "FAKE_PARENT_WAKE_SCHEDULE", "FAKE_PARENT_WAKE_TEXT"];
const SHA_A = "a".repeat(40);
const ciFact = (event: "ci_green" | "ci_failed" | "pr_merged") => JSON.stringify([{ job_id: "cp-rep1", event, key: `cp-rep1|${SHA_A}|${event}`, head_sha: SHA_A, branch: "cp-rep1",
	reason: event === "ci_green" ? "green" : event === "ci_failed" ? "red" : "merged", ...(event === "ci_failed" ? { conclusion: "failure" } : {}) }]);

function fleetRecord(overrides: Partial<FleetRecord>, at: string): FleetRecord {
	return {
		job_id: "cp-x", project: "demo", kind: "ship", delivery: "pr", origin: "terminal", phase: "waiting",
		worker: { pid: process.pid, session_id: "abc", session_file: "/sessions/abc.jsonl", profile: "implementer", role: "implementer", model: "anthropic/claude-sonnet-5", started_at: at },
		worktree: "/wt/cp-x", branch: "cp-x", dispatched_at: at, usage: EMPTY_USAGE, ...overrides,
	};
}

/** cp-b60y B/C: one fake-parent wake per host start (it wakes once per process), with every knob set explicitly. */
function wakeRig(home: ScratchHome, t: { after: (fn: () => Promise<void>) => void }) {
	const restore = withEnv({ PI_HOME: home.path, CP_HOME: home.path, CP_MODE: "multi", ...Object.fromEntries(WAKE_KNOBS.map((key) => [key, undefined])) });
	const hosts: ParentHostClient[] = [];
	t.after(() => teardownHome(home, async () => { for (const host of hosts) host.disconnect(); }, restore));
	const files = relayFiles(home);
	const journal = join(home.path, LAYOUT.state, "bridge-retry.jsonl");
	return {
		count: (text: string) => files.entries().filter((entry) => entry.relay.text.includes(text)).length,
		entries: files.entries,
		events: (name: string) => existsSync(journal) ? occurrences(readFileSync(journal, "utf8"), `"event":"${name}"`) : 0,
		run: async (env: Record<string, string | undefined>) => {
			const last = hosts.at(-1);
			if (last) { await last.request("stop").catch(() => undefined); await last.closed; }
			withEnv({ ...Object.fromEntries(WAKE_KNOBS.map((key) => [key, undefined])), FAKE_PARENT_WAKE: "1", ...env });
			const host = await attachParentHost({ home: home.path, mode: "multi", timeoutMs: 60_000 });
			hosts.push(host);
			await host.request("start", { home: home.path, mode: "multi", model: "mock/parent", piBin: FAKE_PARENT, requestTimeoutMs: 5_000 });
		},
	};
}

test("P9-relay-repeat-failure: a CI failure and a wedged worker wake every time on an unchanged job; a repeat waiting notice is dropped", { timeout: 300_000 }, async (t) => {
	const home = createScratchHome();
	const rig = wakeRig(home, t);
	const at = isoTimestamp();
	await new FleetStore({ home: home.path }).add(fleetRecord({ job_id: "cp-rep1", phase: "held", reported_at: at }, at));
	new CiWatchStore({ home: home.path }).record("cp-rep1", { head_sha: SHA_A, last_ci: "green" });
	// `n` is the count awaited, not a clock; the guard is the 30 s timeoutMs.
	const reaches = (what: string, read: () => number, n: number) => waitFor(read, (value) => value === n, { timeoutMs: 30_000, what });
	const waiting = { FAKE_PARENT_WAKE_JOB: "cp-rep1", FAKE_PARENT_WAKE_CI: ciFact("ci_green"), FAKE_PARENT_WAKE_TEXT: "P9 rep1 still waiting on review" };
	await rig.run(waiting);
	await reaches("the first waiting wake relayed", () => rig.count("still waiting"), 1);
	await rig.run(waiting);
	await reaches("the identical waiting wake deduped across a host restart", () => rig.events("wake_repeat_deduped"), 1);
	assert.equal(rig.count("still waiting"), 1, "a second identical still-waiting notice is dropped");
	for (const n of [1, 2]) {
		await rig.run({ FAKE_PARENT_WAKE_JOB: "cp-rep1", FAKE_PARENT_WAKE_CI: ciFact("ci_failed"), FAKE_PARENT_WAKE_TEXT: "P9 rep1 CI red" });
		await reaches(`CI failure wake ${n} relayed`, () => rig.count("P9 rep1 CI red"), n);
	}
	for (const n of [1, 2]) {
		await rig.run({ FAKE_PARENT_WAKE_JOB: "cp-rep1", FAKE_PARENT_WAKE_KIND: "wedged", FAKE_PARENT_WAKE_TEXT: "P9 rep1 wedged in bash" });
		await reaches(`wedged wake ${n} relayed`, () => rig.count("P9 rep1 wedged"), n);
	}
	assert.equal(rig.events("wake_repeat_deduped"), 1, "failure-class wakes are never compared");
	await rig.run(waiting);
	await reaches("the waiting notice after a failure-class wake relays once", () => rig.count("still waiting"), 2);
});

// Scenario: a green waiting notice relayed once; then one run drops a text-less CI-failure segment and ends on the same
// green notice. The dropped wake's triggers must not leak into the next wake, so the repeat is deduped (not relayed).
test("P9-relay-repeat-dropped: a dropped wake's triggers never gate the next wake of the same run", { timeout: 300_000 }, async (t) => {
	const home = createScratchHome();
	const rig = wakeRig(home, t);
	const at = isoTimestamp();
	await new FleetStore({ home: home.path }).add(fleetRecord({ job_id: "cp-rep1", phase: "held", reported_at: at }, at));
	new CiWatchStore({ home: home.path }).record("cp-rep1", { head_sha: SHA_A, last_ci: "green" });
	const waiting = { FAKE_PARENT_WAKE_JOB: "cp-rep1", FAKE_PARENT_WAKE_CI: ciFact("ci_green"), FAKE_PARENT_WAKE_TEXT: "P9 dropped still waiting" };
	await rig.run(waiting);
	await waitFor(() => rig.count("P9 dropped"), (value) => value === 1, { timeoutMs: 30_000, what: "the first waiting wake relayed" });
	await rig.run({ ...waiting, FAKE_PARENT_WAKE_DROPPED_CI: ciFact("ci_failed") });
	await waitFor(() => rig.events("wake_repeat_deduped"), (value) => value === 1, { timeoutMs: 30_000, what: "the waiting repeat deduped after a dropped segment" });
	assert.equal(rig.count("P9 dropped"), 1, "the repeat is not relayed");
});

// Every other always-deliver class of wake-noise.ts, each woken twice on an unchanged job: were any repeatable, its
// second wake would be deduped. A deploy job's report is an envelope; a proceed verdict and an unkeyed unreported
// notice beside a HELD PR WAITING window are the repeatable controls of the keyed/non-proceed cases.
test("P9-relay-repeat-bypass: death, bound, answer, merge, landing, deploy report, keyed unreported, non-proceed verdict and unstamped wakes always relay", { timeout: 300_000 }, async (t) => {
	const home = createScratchHome();
	const rig = wakeRig(home, t);
	const at = isoTimestamp();
	const fleet = new FleetStore({ home: home.path });
	await fleet.add(fleetRecord({ job_id: "cp-rep1", phase: "held", reported_at: at }, at));
	await fleet.add(fleetRecord({ job_id: "cp-dep1", kind: "research", delivery: "local" }, at));
	new CiWatchStore({ home: home.path }).record("cp-rep1", { head_sha: SHA_A, last_ci: "green" });
	const job = { FAKE_PARENT_WAKE_JOB: "cp-rep1" };
	const window = { FAKE_PARENT_WAKE_KIND: "unreported", FAKE_PARENT_WAKE_DURABLE: JSON.stringify({ id: "continuation:window:cp-rep1", job_id: "cp-rep1", content: "HELD PR WAITING — cp-rep1" }) };
	const twice = async (text: string, env: Record<string, string>) => {
		for (const n of [1, 2]) {
			await rig.run({ ...env, FAKE_PARENT_WAKE_TEXT: text });
			await waitFor(() => rig.count(text), (value) => value === n, { timeoutMs: 30_000, what: `${text}: wake ${n} relayed` });
		}
	};
	const control = async (text: string, env: Record<string, string>) => {
		const deduped = rig.events("wake_repeat_deduped");
		await rig.run({ ...env, FAKE_PARENT_WAKE_TEXT: text });
		await waitFor(() => rig.count(text), (value) => value === 1, { timeoutMs: 30_000, what: `${text}: relayed once` });
		await rig.run({ ...env, FAKE_PARENT_WAKE_TEXT: text });
		await waitFor(() => rig.events("wake_repeat_deduped"), (value) => value === deduped + 1, { timeoutMs: 30_000, what: `${text}: the repeat deduped` });
	};
	await twice("P9 bypass death", { ...job, FAKE_PARENT_WAKE_KIND: "death" });
	await twice("P9 bypass bound", { ...job, FAKE_PARENT_WAKE_KIND: "bound" });
	await twice("P9 bypass answered", { ...job, FAKE_PARENT_WAKE_KIND: "answered" });
	await twice("P9 bypass merged", { ...job, FAKE_PARENT_WAKE_CI: ciFact("pr_merged") });
	// The gate stamps a job's entry on every wake it sees: an entry that moved proves the wake reached the gate, so a
	// wake that lost its job id (and skipped the gate) cannot pass these two cases vacuously.
	const gated = (id: string) => (JSON.parse(readFileSync(join(home.path, LAYOUT.state, "parent-wake-state.json"), "utf8")) as Record<string, { key: string; at: string }>)[id];
	const stamped = gated("cp-rep1")!.at;
	await twice("P9 bypass landed", { FAKE_PARENT_WAKE_DURABLE: JSON.stringify({ id: "continuation:done:cp-rep1", job_id: "cp-rep1", content: "HELD PR LANDED — cp-rep1 merged" }) });
	assert.equal(rig.count("HELD PR LANDED — cp-rep1"), 2, "the landing notice itself relays on each wake");
	assert.notEqual(gated("cp-rep1")!.at, stamped, "the landed wakes ran the repeat gate");
	assert.equal(gated("cp-dep1"), undefined, "no deploy wake yet");
	await twice("P9 bypass deploy", { FAKE_PARENT_WAKE_ENVELOPE: JSON.stringify({ job_id: "cp-dep1", status: "done", summary: "deployed aaaaaaaaaaaa" }) });
	assert.match(gated("cp-dep1")?.key ?? "", /^unrepeatable:/, "the deploy wakes ran the repeat gate and were never repeatable");
	await twice("P9 bypass unstamped", { FAKE_PARENT_WAKE_SCHEDULE: "cp-rep1" });
	assert.equal(rig.events("wake_repeat_deduped"), 0, "no always-deliver class is compared");
	await control("P9 control verdict", { ...job, FAKE_PARENT_WAKE_KIND: "verdict", FAKE_PARENT_WAKE_DETAILS: JSON.stringify({ next: "proceed" }) });
	await twice("P9 bypass verdict", { ...job, FAKE_PARENT_WAKE_KIND: "verdict", FAKE_PARENT_WAKE_DETAILS: JSON.stringify({ next: "revise" }) });
	await control("P9 control unreported", { ...job, ...window });
	await twice("P9 bypass unreported", { ...job, ...window, FAKE_PARENT_WAKE_KEYS: JSON.stringify(["settled_without_report"]) });
	assert.equal(rig.events("wake_repeat_deduped"), 2, "only the two controls were deduped");
});

test("P9-relay-repeat: a waiting notice relays again on any change of CI, liveness or job stamps, and fails open", { timeout: 300_000 }, async (t) => {
	const home = createScratchHome();
	const rig = wakeRig(home, t);
	const at = isoTimestamp();
	const fleet = new FleetStore({ home: home.path });
	const record = await fleet.add(fleetRecord({ job_id: "cp-rep1", phase: "held", reported_at: at }, at));
	const ci = new CiWatchStore({ home: home.path });
	ci.record("cp-rep1", { head_sha: SHA_A, last_ci: "green" });
	const waiting = { FAKE_PARENT_WAKE_JOB: "cp-rep1", FAKE_PARENT_WAKE_CI: ciFact("ci_green"), FAKE_PARENT_WAKE_TEXT: "P9 rep1 still waiting on review" };
	const relayed = async (n: number, what: string) => {
		await rig.run(waiting);
		await waitFor(() => rig.count("still waiting"), (value) => value === n, { timeoutMs: 30_000, what });
	};
	const deduped = async (n: number, what: string) => {
		await rig.run(waiting);
		await waitFor(() => rig.events("wake_repeat_deduped"), (value) => value === n, { timeoutMs: 30_000, what });
	};
	await relayed(1, "the first waiting wake");
	await deduped(1, "the identical one");
	ci.record("cp-rep1", { head_sha: "b".repeat(40) });
	await relayed(2, "a new CI head");
	ci.record("cp-rep1", { last_ci: "pending" });
	await relayed(3, "a new CI state");
	await fleet.patch("cp-rep1", { worker: { ...record.worker!, exited_at: isoTimestamp() } });
	await relayed(4, "the worker exited");
	const later = isoTimestamp(new Date(Date.now() + 1_000));
	await fleet.patch("cp-rep1", { reported_at: later, supersessions: 1 });
	await relayed(5, "a new report generation");
	await deduped(2, "the store tracks the latest key");
	assert.equal(rig.count("still waiting"), 5);
	const rules = join(home.path, LAYOUT.data, "wake-rules.json");
	mkdirSync(join(home.path, LAYOUT.data), { recursive: true });
	writeFileSync(rules, JSON.stringify({ enabled: false }));
	await relayed(6, "the kill switch relays every wake");
	rmSync(rules);
	writeFileSync(join(home.path, LAYOUT.state, "parent-wake-state.json"), "{not json");
	await relayed(7, "an unreadable wake state relays");
	assert.ok(rig.events("wake_state_unreadable") >= 1, "the unreadable state is journaled");
});

test("P9-relay-housekeeping: unreported and restart-recovery turns go to the daily digest; anything else still relays", { timeout: 300_000 }, async (t) => {
	const home = createScratchHome();
	const rig = wakeRig(home, t);
	const at = isoTimestamp();
	const fleet = new FleetStore({ home: home.path });
	for (const job_id of ["cp-hk1", "cp-hk2"]) await fleet.add(fleetRecord({ job_id }, at));
	await fleet.add(fleetRecord({ job_id: "cp-hk3", phase: "failed", failure: { class: "crash", message: "exit 1", at } }, at));
	const day = join(home.path, LAYOUT.state, "operator", "housekeeping", `${localDay(new Date())}.jsonl`);
	const digest = () => existsSync(day) ? readFileSync(day, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { kind: string; job_ids: string[]; text: string }) : [];
	const recovery = (job: string) => JSON.stringify({ id: `recovery:${job}`, job_id: job, keys: [job], content: `RESTART RECOVERY — ${job}` });
	const unreported = { FAKE_PARENT_WAKE_JOB: "cp-hk1", FAKE_PARENT_WAKE_KIND: "unreported", FAKE_PARENT_WAKE_TEXT: "P9 hk unreported" };

	await rig.run(unreported);
	await waitFor(() => digest().length, (n) => n === 1, { timeoutMs: 30_000, what: "(a) the unreported turn in the digest" });
	assert.deepEqual(digest()[0], { ...digest()[0], kind: "unreported", job_ids: ["cp-hk1"], text: "P9 hk unreported" });
	// (b) `_KIND` is set so the case never inherits (a)'s `unreported` or the default `ci`; `_JOB` unset sends no cp-ci.
	await rig.run({ FAKE_PARENT_WAKE_KIND: "recovery", FAKE_PARENT_WAKE_DURABLE: recovery("cp-hk2"), FAKE_PARENT_WAKE_TEXT: "P9 hk recovery" });
	await waitFor(() => digest().length, (n) => n === 2, { timeoutMs: 30_000, what: "(b) the restart recovery in the digest" });
	assert.equal(digest()[1]?.kind, "restart_recovery");
	assert.equal(rig.count("P9 hk"), 0, "housekeeping turns relay nothing");
	assert.equal(rig.events("housekeeping_digest"), 2);

	await rig.run({ FAKE_PARENT_WAKE_JOB: "cp-hk2", FAKE_PARENT_WAKE_DURABLE: recovery("cp-hk2"), FAKE_PARENT_WAKE_TEXT: "P9 hk recovery" });
	await waitFor(() => rig.count("P9 hk recovery"), (n) => n === 1, { timeoutMs: 30_000, what: "(b′) the same recovery beside a cp-ci relays" });
	await rig.run({ FAKE_PARENT_WAKE_KIND: "recovery", FAKE_PARENT_WAKE_DURABLE: recovery("cp-hk3"), FAKE_PARENT_WAKE_TEXT: "P9 hk failed recovery" });
	await waitFor(() => rig.count("P9 hk failed recovery"), (n) => n === 1, { timeoutMs: 30_000, what: "(c) a recovery naming a failed job relays" });
	await rig.run({ ...unreported, FAKE_PARENT_WAKE_ENVELOPE: JSON.stringify({ job_id: "cp-hk1", status: "done", summary: "hk done" }) });
	const [withEnvelope] = await waitFor(() => rig.entries().filter((entry) => entry.relay.text.includes("P9 hk unreported")), (items) => items.length === 1,
		{ timeoutMs: 30_000, what: "(d) an unreported turn carrying an envelope relays" });
	assert.ok(withEnvelope!.relay.text.endsWith("\n\nenvelope cp-hk1 (done), verbatim: hk done"), withEnvelope!.relay.text);
	assert.equal(digest().length, 2, "nothing else entered the digest");
});

test("P9-relay-lost-write: a relay the outbox could not hold still reaches a real operator, id-less, in memory", { timeout: 180_000 }, async (t) => {
	const home = createScratchHome();
	const provider = await MockProvider.start();
	const script = "p9-lost-operator";
	const model = provider.addScript(script, [{ kind: "text", text: "Relay seen." }], { onExhausted: "repeat" });
	const agent = createAgentDir({ provider });
	const WAKE = "P9 wake the outbox could not hold";
	const restore = withEnv({ ...agent.env, PI_HOME: home.path, CP_HOME: home.path, CP_MODE: "multi", FAKE_PARENT_WAKE: "1", FAKE_PARENT_WAKE_TEXT: WAKE });
	let operator: PiChild | undefined;
	let host: ParentHostClient | undefined;
	t.after(() => teardownHome(home, () => operator?.close(), () => host?.disconnect(), () => agent.cleanup(), () => provider.stop(), restore));
	const files = relayFiles(home);
	mkdirSync(files.dir, { recursive: true });
	writeFileSync(files.outbox, "{not json");
	const paths = parentHostPaths(home.path, "multi");
	host = await attachParentHost({ home: home.path, mode: "multi", timeoutMs: 60_000 });
	await host.request("start", { home: home.path, mode: "multi", model: "mock/parent", piBin: FAKE_PARENT, requestTimeoutMs: 5_000 });
	const log = () => { try { return readFileSync(paths.log, "utf8"); } catch { return ""; } };
	await waitFor(log, (text) => text.includes("relay outbox write failed"), { timeoutMs: 30_000, what: "the failed outbox write is logged" });
	assert.ok(log().includes(`${files.outbox} is not valid JSON`), "the corrupt outbox is named by its path");
	host.disconnect();
	host = undefined;
	operator = startPiChild({ cwd: home.path, model, env: { ...agent.env, PI_HOME: home.path, CP_HOME: home.path, CP_MODE: "multi" },
		extensions: [CP_BRIDGE_EXTENSION], sessionDir: join(home.path, "operator") });
	await waitFor(() => bodies(provider, script), (items) => items.some((body) => body.includes(WAKE)), { timeoutMs: 45_000, what: "the lost relay delivered in memory" });
	await operator.waitForSettled(30_000);
	const acked = files.rows().filter((row) => row.type === "ack").map((row) => row.id);
	assert.ok(acked.some((id) => id?.startsWith("wake:")), "delivered under a consumer-minted id and acked");
	assert.equal(readFileSync(files.outbox, "utf8"), "{not json", "the outbox is never rewritten by the operator");
});

test("P9-relay-health: cp-health reports the oldest unseen relay, skips torn ack lines and names an unreadable outbox", { timeout: 180_000 }, async (t) => {
	const home = createScratchHome();
	const agent = createAgentDir();
	t.after(() => { agent.cleanup(); home.cleanup(); });
	const files = relayFiles(home);
	const health = () => {
		execFileSync(process.execPath, [join(REPO_ROOT, "src/service/health.ts")], { env: { ...process.env, ...agent.env, CP_HOME: home.path }, stdio: "pipe" });
		return (JSON.parse(readFileSync(join(home.path, ".pi-command-post/state/health.json"), "utf8")) as { checks: Record<string, { status: string; key?: string; detail?: string }> }).checks.relay!;
	};
	const at = (minutesAgo: number) => new OperatorRelayOutbox(files.outbox, () => new Date(Date.now() - minutesAgo * 60_000));
	const oldest = at(15).enqueue({ kind: "wake", stale: false, text: "oldest", receipt, paths: [] }, "p9-seed");
	const newer = at(12).enqueue({ kind: "wake", stale: false, text: "newer", receipt, paths: [] }, "p9-seed");
	assert.equal(existsSync(files.acks), false);
	let relay = health();
	assert.equal(relay.status, "fail", "a missing journal folds empty, never unreadable");
	assert.equal(relay.key, `relay:${oldest}`);
	assert.match(relay.detail ?? "", /^2 relay\(s\) unseen by the main session, oldest \S+ 15 min \(wake\) — no ack-capable operator session/);
	appendFileSync(files.acks, `{"type":"ack","id":"tor\n${JSON.stringify({ type: "ack", id: oldest, at: new Date().toISOString() })}\n`);
	relay = health();
	assert.equal(relay.key, `relay:${newer}`, "the torn line is skipped and the acked entry is no longer the oldest");
	assert.match(relay.detail ?? "", /^1 relay\(s\) unseen by the main session, oldest \S+ 12 min/);
	appendFileSync(files.acks, `${JSON.stringify({ type: "discard", id: newer, reason: "superseded: answered", at: new Date().toISOString() })}\n`);
	assert.equal(health().status, "ok", "a discarded relay is settled");
	writeFileSync(files.outbox, JSON.stringify({ schema_version: 1, updated_at: new Date().toISOString(), entries: [{ id: "x" }] }));
	relay = health();
	assert.equal(relay.key, "unreadable");
	assert.ok(relay.detail?.includes(`${files.outbox} violates the operator relay outbox contract`), relay.detail);
	writeFileSync(files.outbox, "{not json");
	relay = health();
	assert.equal(relay.key, "unreadable");
	assert.ok(relay.detail?.includes(`${files.outbox} is not valid JSON`), relay.detail);
});

test("P9-cache-warm: the operator bridge keeps its prompt cache warm only while a refresh is cheaper than a miss", { timeout: 120_000 }, async (t) => {
	const provider = await MockProvider.start();
	const usage = { prompt_tokens: 100_000, completion_tokens: 10 };
	const cases = [
		{ name: "p9-warm-cheap", cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }, warms: true },
		{ name: "p9-warm-dear", cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 0.31 }, warms: false },
		{ name: "p9-warm-unknown", cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, warms: false },
	];
	const models = cases.map((item) => provider.addScript(item.name, [{ kind: "text", text: "Warm probe.", usage }], { onExhausted: "repeat" }));
	const agent = createAgentDir({ provider, settings: { cacheWarming: "idle" } });
	const config = provider.modelsJson() as { providers: Record<string, { models: Array<Record<string, unknown>> }> };
	for (const entry of Object.values(config.providers)[0]!.models) {
		const item = cases.find((candidate) => String(entry.id).includes(candidate.name));
		if (item) Object.assign(entry, { cost: item.cost, promptCache: { short: 12 } });
	}
	writeFileSync(join(agent.path, "models.json"), JSON.stringify(config));
	const homes = cases.map(() => createScratchHome());
	const children: PiChild[] = [];
	t.after(async () => { for (const child of children) await child.close(); agent.cleanup(); await provider.stop(); for (const home of homes) home.cleanup(); });
	for (const [index, home] of homes.entries()) {
		children.push(startPiChild({ cwd: home.path, model: models[index], env: { ...agent.env, PI_HOME: home.path, CP_HOME: home.path, CP_MODE: "multi" },
			extensions: [CP_BRIDGE_EXTENSION] }));
	}
	await Promise.all(children.map(async (child) => { await child.prompt("Say something short."); await child.waitForSettled(30_000); }));
	await sleep(6_000); // a 12 s cache lifetime schedules its refresh 2 s after the request
	for (const item of cases) {
		const count = provider.requests(item.name).length;
		if (item.warms) assert.ok(count >= 2, `${item.name}: the bridge overrode pi's stop and sent a refresh (${count} requests)`);
		else assert.equal(count, 1, `${item.name}: pi's stop stands`);
	}
});

test("P9-note: the operator note the model sees carries its ask/decide lists, rules and cap", { timeout: 90_000 }, async (t) => {
	const home = createScratchHome();
	const provider = await MockProvider.start();
	const model = provider.addScript("p9-note", [{ kind: "text", text: "Noted." }]);
	const agent = createAgentDir({ provider });
	const child = startPiChild({ cwd: home.path, model, env: { ...agent.env, PI_HOME: home.path, CP_HOME: home.path, CP_MODE: "multi" },
		extensions: [CP_BRIDGE_EXTENSION] });
	t.after(() => teardownHome(home, () => child.close(), () => agent.cleanup(), () => provider.stop()));
	await child.prompt("Acknowledge this message.");
	await child.waitForSettled(30_000);
	const system = (provider.requests("p9-note")[0]?.body.messages ?? []).filter((message) => message.role === "system")
		.map((message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content)).join("\n");
	const at = system.indexOf(OPERATOR_NOTE);
	assert.ok(at >= 0, "the bridge injects the operator note into the system prompt verbatim");
	const note = system.slice(at, at + OPERATOR_NOTE.length);
	const lines = note.split("\n").filter((line, i, all) => i < all.length - 1 || line !== "");
	assert.ok(lines.length <= OPERATOR_NOTE_MAX_LINES, `operator note is ${lines.length} lines, cap is ${OPERATOR_NOTE_MAX_LINES}`);
	const capped = lines.slice(0, OPERATOR_NOTE_MAX_LINES).join("\n");
	const asks = capped.split("## Ask vs decide")[1]?.split("## Plan review")[0] ?? "";
	for (const item of ["mandate creation for work the human did not ask for", "product ambiguity", "scope expansion", "risk high/irreversible",
		"loop exhausted", "budget", "conflicting acceptance", "merge refused", "mission end"]) assert.ok(OPERATOR_ASK_LIST.includes(item), `ask list missing "${item}"`);
	for (const item of ["in-scope plan approval", "how-questions", "review findings", "test failures", "next job", "merge when repo permits",
		"bounded recovery", "token-cap raise within the ceiling"]) assert.ok(OPERATOR_DECIDE_LIST.includes(item), `decide list missing "${item}"`);
	assert.ok(note.includes(OPERATOR_ASK_LIST) && note.includes(OPERATOR_DECIDE_LIST), "both lists verbatim");
	assert.ok(asks.includes("a message naming a defect or feature in a registered project is the grant"));
	assert.ok(asks.includes("an ambiguous request or a research-to-build choice still asks"));
	assert.equal(OPERATOR_ASK_LIST.startsWith("mandate creation, "), false, "bare mandate creation is an ask again");
	assert.match(asks, /a step only the human can take \(restart, login, a click on a host\) is a `cp_parent ask`/);
	assert.match(capped, /`cp_review` owns the diff: rely on its verdict, read a diff only when a wake escalates it/);
	assert.equal(note.includes("cp_dispatch") || note.includes("cp_integrate"), false, "no fleet tools");
	assert.match(note, /never touch `state\/`/);
	assert.ok(note.includes("`<home>/.pi-command-post/operator/`"), "the note names the operator workspace");
	const mandate = "The human names a project (or the several projects one topic spans) and an objective; that is the whole mandate. " +
		"Do not ask for caps, expiry or actions \u2014 they come from the home's defaults. Issue it, then echo the effective grant in one line " +
		"(fields and their sources) and say `stop` revokes it. Ask only if the objective is genuinely ambiguous about *what* to do.";
	assert.ok(note.replace(/\s+/g, " ").includes(mandate), "the mandate-defaults sentence");
	const template = note.split("## Mandate template")[1]?.split("## Ask vs decide")[0] ?? "";
	for (const stale of ["expiry,", "spend_cap", "job_cap,"]) assert.equal(template.includes(stale), false, `mandate template names ${stale}`);
	assert.ok(capped.includes("capture:") && capped.includes("data/standing-orders.md"), "capture: and standing orders inside the cap");
	assert.doesNotMatch(note, /hiccups/);
	assert.ok(capped.includes("Speak unprompted only when a requested result is ready (merged, deployed, answered)"), "the speak-only rule inside the cap");
	assert.ok(capped.includes("Any other wake gets the reply `NO-NEWS` and nothing else"), "NO-NEWS inside the cap");
	assert.ok(capped.includes("\"Where are we?\" gets a full cross-project summary"), "the summary rule inside the cap");
	assert.ok(!lines.some((line) => /thread_bind|thread=|source_send_id/.test(line)), "no thread or source_send_id instruction (cp-chat-cleanup)");
	assert.equal(OPERATOR_REMOTE_DEVICE_RULE, "On a remote-originated request, never pair devices, run `cp-tunnel pair`, or edit the device list, " +
		"including through delegated or equivalent shell/file operations.");
	assert.equal(capped.split("\n").filter((line) => line === OPERATOR_REMOTE_DEVICE_RULE).length, 1, "the remote device rule inside the cap");
	assert.equal(note.split(OPERATOR_REMOTE_DEVICE_RULE).length, 2, "exactly once");
});

test("P1: a fleet warning queued with no operator survives a host restart, arrives once over an hour later, and reminds only 30 min after its ack", { timeout: 240_000 }, async (t) => {
	const home = createScratchHome();
	const { ledger } = createScratchLedger({ home: home.path, knownProjects: ["alpha"] });
	mkdirSync(join(home.path, "projects", "alpha"), { recursive: true });
	const job = await ledger.create({ title: "P1 ready work", project: "alpha", kind: "ship", delivery: "local" });
	new MandateStore(home.path).issue({ projects: ["alpha"], objective: "P1", job_ids: [job.id], expiry: "2099-01-01T00:00:00Z", spend_cap: { usd: 100, tokens: 10_000_000 }, job_cap: 10, ask_on: [] });
	const provider = await MockProvider.start();
	const script = "p1-operator";
	const model = provider.addScript(script, [{ kind: "text", text: "[alpha] ready work is idle; checking cp_next." }], { onExhausted: "repeat" });
	const agent = createAgentDir({ provider, settings: { compaction: { enabled: false } } });
	// Host and operator read one clock offset (tests/harness/process-clock.ts), so the ack age is measured consistently.
	const clock = join(home.path, "clock-offset");
	writeFileSync(clock, "0");
	const at = (ms: number) => writeFileSync(clock, String(ms));
	const timed = { CP_TEST_CLOCK_FILE: clock, NODE_OPTIONS: `--import ${pathToFileURL(join(REPO_ROOT, "tests/harness/process-clock.ts")).href}` };
	const restore = withEnv({ PI_HOME: home.path, CP_HOME: home.path, CP_MODE: "multi", CP_HOST_RELAY_TICK_SECONDS: "1", ...timed });
	const operators: PiChild[] = [];
	t.after(() => teardownHome(home, async () => { for (const child of operators) await child.close(); }, () => agent.cleanup(), () => provider.stop(), restore));
	const files = relayFiles(home);
	const fleetWarnings = () => files.entries().filter((entry) => (entry.relay as { notice?: { cause: string } }).notice?.cause === "fleet_idle");

	const first = await attachParentHost({ home: home.path, mode: "multi", timeoutMs: 60_000 });
	await sleep(2_000);
	at(6 * 60_000);
	const [warning] = await waitFor(fleetWarnings, (items) => items.length === 1, { timeoutMs: 30_000, what: "the fleet warning with no operator attached" });
	assert.match(warning!.id, /^notice:[0-9a-f]{20}$/, "a notice id is derived from its episode key");
	first.disconnect();
	process.kill(first.hostPid, "SIGKILL");
	await waitFor(() => isPidAlive(first.hostPid), (alive) => !alive, { timeoutMs: 15_000, what: "host 1 dead" });
	at(70 * 60_000);
	const second = await attachParentHost({ home: home.path, mode: "multi", timeoutMs: 60_000 });
	second.disconnect();
	await sleep(3_000);
	assert.deepEqual(fleetWarnings().map((entry) => entry.id), [warning!.id], "the restarted host keeps the one warning, unduplicated");

	const operator = startPiChild({ cwd: home.path, model, env: { ...agent.env, PI_HOME: home.path, CP_HOME: home.path, CP_MODE: "multi", ...timed },
		extensions: [CP_BRIDGE_EXTENSION], sessionDir: join(home.path, "operator") });
	operators.push(operator);
	await waitFor(() => files.rows(), (rows) => rows.some((row) => row.type === "ack" && row.id === warning!.id), { timeoutMs: 45_000, what: "the original id acked" });
	await operator.waitForSettled(30_000);
	const carried = bodies(provider, script).filter((body) => body.includes("ready job and no worker running"));
	assert.ok(carried.length >= 1, "the warning is actionable after over an hour: it started a turn");
	assert.equal(occurrences(carried[0]!, "ready job and no worker running"), 1, "in context once");

	const reminders = () => files.entries().filter((entry) => entry.relay.text.includes("Reminder 1:") && (entry.relay as { notice?: { cause: string } }).notice?.cause === "fleet_idle");
	at(90 * 60_000);
	await sleep(4_000);
	assert.equal(reminders().length, 0, "no reminder 20 min after the ack");
	// The operator goes offline; the reminder is still published for its return.
	await operators.pop()!.close();
	const turns = provider.requests(script).length;
	at(102 * 60_000);
	const [reminder] = await waitFor(reminders, (items) => items.length === 1, { timeoutMs: 30_000, what: "the reminder 32 min after the ack" });
	assert.equal(reminder!.id, `${warning!.id}#2`, "the reminder continues the episode's id family");

	// The condition clears while the outbox refuses writes: the quiet resolution waits in the projection across a restart.
	const outboxDir = dirname(operatorRelayOutboxFile(join(home.path, LAYOUT.state)));
	chmodSync(outboxDir, 0o555);
	t.after(() => { if (existsSync(outboxDir)) chmodSync(outboxDir, 0o755); });
	writeFileSync(drainFile(home.path), JSON.stringify({ state: "draining", started_at: isoTimestamp(), deadline: isoTimestamp(), timeout_s: 600, jobs: [] }));
	const pending = () => Object.keys((JSON.parse(readFileSync(idleWatchFile(home.path), "utf8")) as IdleWatchState).resolutions ?? {});
	// The fleet episode and the ready job's own (H1) episode were both seen, so both owe a resolution.
	const held = (await waitFor(pending, (keys) => keys.length === 2, { timeoutMs: 30_000, what: "the resolutions held after a failed enqueue" }))!;
	assert.ok(held.some((key) => key.startsWith("fleet:")), JSON.stringify(held));
	process.kill(second.hostPid, "SIGKILL");
	await waitFor(() => isPidAlive(second.hostPid), (alive) => !alive, { timeoutMs: 15_000, what: "host 2 dead" });
	(await attachParentHost({ home: home.path, mode: "multi", timeoutMs: 60_000 })).disconnect();
	await sleep(3_000);
	assert.deepEqual(pending(), held, "still pending after the restart");
	chmodSync(outboxDir, 0o755);
	const resolved = () => files.entries().filter((entry) => (entry.relay as { notice?: { type: string } }).notice?.type === "resolution");
	const resolutions = (await waitFor(resolved, (items) => items.length === 2, { timeoutMs: 30_000, what: "the resolutions once the outbox is writable" }))!;
	const resolution = resolutions.find((entry) => entry.relay.text.includes("ready work with no worker running"));
	assert.match(resolution!.relay.text, /^Resolved: \[alpha\] ready work with no worker running/);
	await waitFor(pending, (keys) => keys.length === 0, { timeoutMs: 15_000, what: "the pending resolution cleared" });

	// Reconnecting, the stale reminder is discarded and the resolution arrives quietly: no new turn.
	const back = startPiChild({ cwd: home.path, model, env: { ...agent.env, PI_HOME: home.path, CP_HOME: home.path, CP_MODE: "multi", ...timed },
		extensions: [CP_BRIDGE_EXTENSION], sessionDir: join(home.path, "operator") });
	operators.push(back);
	await waitFor(() => files.rows(), (rows) => rows.some((row) => row.type === "ack" && row.id === resolution!.id), { timeoutMs: 45_000, what: "the resolution acked" });
	assert.ok(files.rows().some((row) => row.type === "discard" && row.id === reminder!.id), "the reminder resolved before delivery is discarded");
	await sleep(3_000);
	assert.equal(provider.requests(script).length, turns, "a resolution starts no turn");
});
