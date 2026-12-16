/**
 * O2/O3: the Claude CLI operator (data/operator.json driver `claude`) through `runOperator`, its dashboard control and
 * a real viewer: input, guards, restart across drivers, compaction and Settings apply.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { saveOperatorTarget } from "../../extensions/cp-bridge/index.ts";
import { layoutForHome } from "../../src/contracts.ts";
import type { BridgeRelay } from "../../src/cp-bridge.ts";
import { MandateStore } from "../../src/mandate.ts";
import { OperatorAsks } from "../../src/operator-asks.ts";
import { recordOperatorSession } from "../../src/operator-session-log.ts";
import { OperatorRelayOutbox, operatorRelayAcksFile, operatorRelayOutboxFile } from "../../src/operator-outbox.ts";
import { modelApplyFile } from "../../src/session-model-apply.ts";
import { OPERATOR_BUILTIN_EXTENSIONS, runOperator } from "../../src/viewer/operator.ts";
import { nativeParentLogFile } from "../../src/viewer/native-parent-log.ts";
import { readOperatorSessions } from "../../src/viewer/operator-sessions.ts";
import { replySplitsFile } from "../../src/viewer/reply-splits.ts";
import { runtimeRoot } from "../../src/viewer/sessions.ts";
import { newUploadId, writeUpload } from "../../src/viewer/uploads.ts";
import { type ClaudeStep, FAKE_CLAUDE_CLI, FAKE_NATIVE_MODEL, toolResults } from "../harness/claude-mock-provider.ts";
import { syntheticPng } from "../harness/images.ts";
import { CP_BRIDGE_EXTENSION, createAgentDir, createScratchHome, MockProvider, REPO_ROOT, startPiChild, waitFor } from "../harness/index.ts";
import { type NativeOperator, nativeOperator } from "../harness/native-operator.ts";
import { userTexts, withEnv } from "../harness/native-parent.ts";

const DC_MARKER = /\[cp-dashboard dc-\d{14}-[0-9a-f]{8} — from the dashboard(; images=[^\]]+)?\]$/;
const HOOKS_OFF = { FAKE_CLAUDE_HOOKS: "off" };
type Block = { type: string; text?: string; source?: { type: string; media_type: string; data: string } };
type Message = { role: string; content: string | Block[] };
const relay = (text: string): BridgeRelay => ({ kind: "wake", stale: false, text, receipt: { level: null, reached: [] }, paths: [] });
/** The ack-file line types for relay `id`, in order. */
const acks = (state: string, id: string): string[] => {
	const file = operatorRelayAcksFile(state);
	const lines = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
	return lines.map((line) => JSON.parse(line) as { type: string; id?: string }).filter((line) => line.id === id).map((line) => line.type);
};

// Scenario: Given driver claude in data/operator.json, When the human sends from the dashboard, Then the model call
// carries the dashboard marker, and the viewer's operator Full transcript and context ring read the native log.
// Negative control: the native record itself never holds the reply, so a viewer reading it raw shows no reply.
test("NO-1: a dashboard send reaches the Claude CLI operator's model, and the viewer shows its reply and usage", { timeout: 180_000 }, async (t) => {
	const op = await nativeOperator(t, [{ kind: "text", text: "NO1-REPLY all quiet" }]);
	const reply = await op.send("send", { kind: "message", text: "NO1-HELLO status?" });
	assert.equal(reply.ok, true, JSON.stringify(reply));
	const request = await op.seen("NO1-HELLO");
	assert.match(userTexts(request).at(-1)!, DC_MARKER);
	const transcript = await op.view("/api/sessions?view=you&transcript=1", (view) => JSON.stringify(view.entries).includes("NO1-REPLY"), "the reply in the operator transcript");
	assert.ok(JSON.stringify(transcript.entries).includes("NO1-HELLO"));
	assert.ok(transcript.operator_context?.tokens > 0, JSON.stringify(transcript.operator_context));
	assert.equal(transcript.operator_context?.compact_at, 150_000, "the header's compaction threshold: the Claude CLI operator's default");
	const [recorded] = readOperatorSessions(join(op.state, "sessions"));
	assert.match(recorded!.file, /native-operator-\d+\.jsonl$/);
	assert.doesNotMatch(readFileSync(recorded!.file, "utf8"), /NO1-REPLY/, "the record holds no reply: only the mapping shows it");

	// The same first message to a pi operator with the same bridge, for the request-size comparison the report asks for.
	const home = createScratchHome();
	const provider = await MockProvider.start();
	const model = provider.addScript("no1-pi", [{ kind: "text", text: "ok" }], { onExhausted: "repeat" });
	const agent = createAgentDir({ provider });
	saveOperatorTarget({ home: home.path, mode: "multi", hostPid: 0, parentPid: 0 }, { PI_HOME: agent.path });
	const pi = startPiChild({ cwd: home.path, model, extensions: [CP_BRIDGE_EXTENSION], env: { ...agent.env, PI_HOME: agent.path, CP_HOME: home.path, CP_MODE: "multi" } });
	t.after(async () => { await pi.close(); agent.cleanup(); await provider.stop(); home.cleanup(); });
	await pi.prompt(userTexts(request).at(-1)!);
	const [piRequest] = await waitFor(() => provider.requests("no1-pi"), (seen) => seen.length > 0, { timeoutMs: 60_000, what: "the pi operator's first request" });
	t.diagnostic(`first model request bytes: Claude CLI ${Buffer.byteLength(JSON.stringify(request.body))}, pi ${Buffer.byteLength(JSON.stringify(piRequest!.body))}`);
});

// Scenario: Given a relay seeded in the operator relay outbox, When the Claude CLI operator is idle, Then the relay
// starts a turn, is emitted and acked once and sits once in the context; one emitted mid-turn rides the next turn.
test("NO-2: an outbox relay starts a turn while idle, is acked once, never handed twice; a mid-turn one rides the next turn", { timeout: 180_000 }, async (t) => {
	let op: NativeOperator | undefined;
	let mid = "";
	// The bridge holds delivery while a run is open (OperatorRelayConsumer#running): it is emitted at the settle.
	const duringTurn = async () => { mid = new OperatorRelayOutbox(operatorRelayOutboxFile(op!.state)).enqueue(relay("NO2-MID during the turn"), "h"); };
	op = await nativeOperator(t, [{ kind: "text", text: "NO2 first read", beforeAnswer: duringTurn }, { kind: "text", text: "NO2 second read" }]);
	const seeded = new OperatorRelayOutbox(operatorRelayOutboxFile(op.state)).enqueue(relay("NO2-SEEDED while idle"), "h");
	const first = await op.seen("NO2-SEEDED");
	assert.ok(!userTexts(first).some((text) => text.includes("NO2-MID")), "the mid-turn relay never joins the running turn's first call");
	const second = await op.seen("NO2-MID");
	assert.notEqual(second, first);
	await waitFor(() => acks(op.state, mid), (types) => types.includes("ack"), { timeoutMs: 30_000, what: "the mid-turn relay's ack" });
	await new Promise((done) => setTimeout(done, 1_500)); // a few relay ticks: a second hand-off would show by now
	for (const id of [seeded, mid]) assert.deepEqual(acks(op.state, id), ["emit", "ack"], `${id}: emitted once, acked once`);
	const history = userTexts(op.calls().at(-1));
	for (const tag of ["NO2-SEEDED", "NO2-MID"]) assert.equal(history.filter((text) => text.includes(tag)).length, 1, `${tag} sits once in the context`);
});

// Scenario (quiet relays QR-5, Claude CLI path): Given `data/wake-rules.json` off, When an informational-only batch and
// then a routine-only one reach the Claude CLI operator, Then each starts a turn; with the switch on neither does.
test("NO-QR5: the Claude CLI operator reads the kill switch at delivery: off, flagged relays trigger; on, they stay quiet", { timeout: 240_000 }, async (t) => {
	const switchTo = (home: string, enabled: boolean) => writeFileSync(join(home, layoutForHome("multi", home).data, "wake-rules.json"), JSON.stringify({ enabled }));
	const enqueue = (op: NativeOperator, flags: Partial<BridgeRelay>, tag: string) => new OperatorRelayOutbox(operatorRelayOutboxFile(op.state)).enqueue({ ...relay(tag), ...flags }, "h");
	// Seeded before start, so the informational-only batch is one delivery pass.
	const off = await nativeOperator(t, [{ kind: "text", text: "NOQR5 info read" }, { kind: "text", text: "NOQR5 routine read" }], { seed: (home) => {
		switchTo(home, false);
		const outbox = new OperatorRelayOutbox(operatorRelayOutboxFile(join(home, layoutForHome("multi", home).state)));
		for (const tag of ["NOQR5-INFO-1 notice", "NOQR5-INFO-2 notice"]) outbox.enqueue({ ...relay(tag), informational: true }, "h");
	} });
	const info = await off.seen("NOQR5-INFO-1");
	assert.ok(userTexts(info).some((text) => text.includes("NOQR5-INFO-2")), "an informational-only batch triggers one turn");
	await waitFor(() => off.calls().length, (n) => n === 1, { timeoutMs: 30_000, what: "the first turn" });
	enqueue(off, { routine: true }, "NOQR5-ROUTINE wake");
	await off.seen("NOQR5-ROUTINE");
	const on = await nativeOperator(t, [{ kind: "text", text: "NOQR5 should not run" }], { seed: (home) => switchTo(home, true) });
	const ids = [enqueue(on, { routine: true }, "NOQR5-ON routine"), enqueue(on, { informational: true }, "NOQR5-ON info")];
	for (const id of ids) await waitFor(() => acks(on.state, id), (types) => types.includes("ack"), { timeoutMs: 30_000, what: `${id} appended` });
	await new Promise((done) => setTimeout(done, 3_000));
	assert.equal(on.calls().length, 0, "switch on: the flagged relays start no turn");
});

// Scenario (idle watch H8, Claude CLI path): Given a routine wake, an action notice and a warning notice queued
// while idle, When the Claude CLI operator starts, Then one turn carries all three, each notice in its own message.
test("NO-H8: the Claude CLI operator takes host notices like pi's: one warning turn carries each notice separately", { timeout: 180_000 }, async (t) => {
	const notice = (type: "action" | "warning", text: string): BridgeRelay => ({ ...relay(text), ...(type === "action" ? { informational: true } : {}),
		notice: { key: `noh8:${type}`, type, cause: type === "action" ? "merge" : "fleet_idle", subjects: ["cp-a1"] } });
	const ids: string[] = [];
	const op = await nativeOperator(t, [{ kind: "text", text: "NOH8 read" }], { seed: (home) => {
		const outbox = new OperatorRelayOutbox(operatorRelayOutboxFile(join(home, layoutForHome("multi", home).state)));
		ids.push(outbox.enqueue({ ...relay("NOH8-ROUTINE answer"), routine: true }, "h"), outbox.enqueue(notice("action", "NOH8-ACTION PR merged"), "h"),
			outbox.enqueue(notice("warning", "NOH8-WARN ready job and no worker running"), "h"));
	} });
	const call = await op.seen("NOH8-WARN");
	for (const id of ids) await waitFor(() => acks(op.state, id), (types) => types.includes("ack"), { timeoutMs: 30_000, what: `${id} acked` });
	await new Promise((done) => setTimeout(done, 3_000));
	assert.equal(op.calls().length, 1, "one turn");
	const texts = userTexts(call);
	for (const tag of ["NOH8-ROUTINE", "NOH8-ACTION", "NOH8-WARN"]) assert.equal(texts.filter((text) => text.includes(tag)).length, 1, `${tag} once`);
	assert.ok(!texts.some((text) => text.includes("NOH8-ACTION") && text.includes("NOH8-WARN")), "each notice in its own message");
});

/** NO-3's guarded calls against `paths` (filled once the home exists), then a plain reply. */
const guardScript = (paths: { state: string; settings: string; workspace: string }): ClaudeStep[] => [
	{ kind: "tool_use", calls: [
		{ name: "Write", input: () => ({ file_path: join(paths.state, "x"), content: "NO3 forbidden" }) },
		{ name: "Read", input: () => ({ file_path: paths.settings }) },
		{ name: "mcp__cp__cp_dispatch", input: { job_id: "cp-none" } },
		{ name: "Write", input: () => ({ file_path: join(paths.workspace, "no3.md"), content: "NO3-NOTE" }) },
		{ name: "Bash", input: { command: "cd ~ && cat .claude/settings.json" } },
	] },
	{ kind: "text", text: "NO3 done" },
];

async function guarded(t: TestContext, settingsEnv: Record<string, string> = {}) {
	const paths = { state: "", settings: "", workspace: "" };
	const op = await nativeOperator(t, guardScript(paths), { settingsEnv });
	Object.assign(paths, { state: op.state, settings: op.settings, workspace: join(op.home, layoutForHome("multi", op.home).operatorWorkspace) });
	assert.equal((await op.send("send", { kind: "message", text: "NO3-GO" })).ok, true);
	const results = await waitFor(() => toolResults(op.provider.requests), (seen) => seen.length >= 5, { timeoutMs: 60_000, what: "five tool results" });
	return { paths, results };
}

// Scenario: Given the D2 guards, When the operator's model calls Write into state/, Read of the passed settings file,
// cp_dispatch, Write under the operator workspace and Bash `cd ~ && cat .claude/settings.json`, Then the first three
// and the Bash read are refused and the workspace Write runs.
test("NO-3: Write outside the operator's scope, a settings Read and a fleet tool are denied; a workspace Write runs", { timeout: 180_000 }, async (t) => {
	const { paths, results } = await guarded(t);
	assert.match(results[0]!, /^\[error\] Refused: write \S+: the operator session writes only under /);
	assert.match(results[1]!, /^\[error\] Refused: the operator's Read never touches the Claude settings/);
	assert.equal(results[2], "[error] Refused: mcp__cp__cp_dispatch is not one of the operator's tools.");
	assert.doesNotMatch(results[3]!, /^\[error\]/);
	// The operator's Bash has no cd tracking: a relative `.claude` after `cd ~` must still be refused (review 4).
	assert.match(results[4]!, /^\[error\] Refused: the operator's Bash never touches the Claude settings/);
	assert.equal(existsSync(join(paths.state, "x")), false);
	assert.equal(readFileSync(join(paths.workspace, "no3.md"), "utf8"), "NO3-NOTE");
});

// Negative control: with fake-claude's hook callbacks off (an allow-all PreToolUse), NO-3's forbidden Write lands and
// the settings Read returns the file, so NO-3 fails without the operator's guard.
test("NO-3 negative control: with PreToolUse off the forbidden Write lands and the settings file is read", { timeout: 180_000 }, async (t) => {
	const { paths, results } = await guarded(t, HOOKS_OFF);
	assert.equal(readFileSync(join(paths.state, "x"), "utf8"), "NO3 forbidden");
	assert.match(results[1]!, /CLAUDE_CODE_OAUTH_TOKEN/);
});

const QUESTION = "NO4 Should I merge cp-abcd now?";

// Scenario: Given a reply that asks the human in prose with no cp_parent ask, When the CLI stops, Then the Stop hook
// forces one continuation carrying the ask guard's nudge, and the repeated question becomes a card in asks.jsonl.
test("NO-4: a prose question gets one Stop-hook continuation, then a card", { timeout: 180_000 }, async (t) => {
	const op = await nativeOperator(t, [{ kind: "text", text: QUESTION }, { kind: "text", text: QUESTION }]);
	assert.equal((await op.send("send", { kind: "message", text: "NO4-GO" })).ok, true);
	const asks = new OperatorAsks(join(op.state, "operator", "asks.jsonl"));
	const [card] = await waitFor(() => asks.list(), (list) => list.length > 0, { timeoutMs: 60_000, what: "the ask guard's card" });
	assert.match(JSON.stringify(card), /Should I merge cp-abcd now\?/);
	assert.equal(op.calls().length, 2, "one continuation, never a loop");
	assert.match(userTexts(op.calls()[1]).at(-1)!, /^Stop hook feedback:\nYour reply asks the human a question but opened no cp_parent ask/);
	const view = await op.view("/api/sessions?view=you&transcript=1", (v) => says(v, QUESTION).length === 2, "both questions");
	assert.deepEqual(says(view, QUESTION).map((e) => e.collapsed), ["superseded", undefined], "only the re-sent question stays in the chat");
});

/** The operator transcript's assistant replies whose shown text is `text`. */
const says = (view: Record<string, any>, text: string): Array<Record<string, any>> =>
	(view.entries as Array<Record<string, any>>).filter((e) => e.kind === "say" && e.who === "Assistant" && e.text === text);

// Scenario (A3): Given an ask-guard nudge, When the model re-sends NO-ASK, Then the original reply stays and the NO-ASK
// acknowledgement folds as hidden, read from the transcript's own nudge line.
test("NO-4c: a NO-ASK re-send after the ask guard hides; the question stays", { timeout: 180_000 }, async (t) => {
	const op = await nativeOperator(t, [{ kind: "text", text: QUESTION }, { kind: "text", text: "NO-ASK" }]);
	assert.equal((await op.send("send", { kind: "message", text: "NO4C-GO" })).ok, true);
	const view = await op.view("/api/sessions?view=you&transcript=1", (v) => says(v, "NO-ASK").length === 1, "the NO-ASK re-send");
	assert.equal(op.calls().length, 2);
	assert.deepEqual([says(view, QUESTION).map((e) => e.collapsed), says(view, "NO-ASK").map((e) => e.collapsed)], [[undefined], ["hidden"]]);
});

/** A home with projects demo-app and other-app, ledger jobs cp-1234/cp-5678 in each, and a mandate on demo-app. */
const projectSeed = (home: string): void => {
	const layout = layoutForHome("multi", home);
	for (const name of ["demo-app", "other-app"]) mkdirSync(join(home, layout.projects, name), { recursive: true });
	const jobs = [["cp-1234", "demo-app"], ["cp-5678", "other-app"]].map(([id, project]) => ({ id, labels: [`project:${project}`] }));
	mkdirSync(runtimeRoot(home), { recursive: true });
	writeFileSync(join(runtimeRoot(home), "jobs.json"), JSON.stringify({ jobs }));
	new MandateStore(home).issue({ projects: ["demo-app"], objective: "NO-17", expiry: "2099-01-01T00:00:00Z", spend_cap: { usd: 10, tokens: 100_000 }, job_cap: 5 });
};

// Scenario (A2, driver claude): Given a reply naming cp-1234 with no [project] header, When the Stop hook forces the
// re-send with one, Then the chat keeps only the re-send (tagged demo-app) and the draft folds as superseded.
test("NO-17: a header-guard re-send on the Claude CLI operator folds the blocked draft", { timeout: 180_000 }, async (t) => {
	const op = await nativeOperator(t, [{ kind: "text", text: "cp-1234 landed." }, { kind: "text", text: "[demo-app] cp-1234 landed." }], { seed: projectSeed });
	assert.equal((await op.send("send", { kind: "message", text: "NO17-GO" })).ok, true);
	const view = await op.view("/api/sessions?view=you&transcript=1", (v) => says(v, "cp-1234 landed.").length === 2, "draft and re-send");
	assert.equal(op.calls().length, 2, "one Stop-hook continuation");
	const [draft, resent] = says(view, "cp-1234 landed.");
	assert.deepEqual([draft!.collapsed, resent!.collapsed, resent!.project], ["superseded", undefined, "demo-app"]);
});

// Scenario (A1, driver claude): a `**[demo-app]**` header is a header: no Stop-hook block, and the chip is demo-app.
// Negative control: NO-17 above, whose headerless draft is blocked once.
test("NO-17b: an emphasised project header passes the Stop hook and tags the reply", { timeout: 180_000 }, async (t) => {
	const op = await nativeOperator(t, [{ kind: "text", text: "**[demo-app]** cp-1234 landed." }, { kind: "text", text: "NO17B never sent" }], { seed: projectSeed });
	assert.equal((await op.send("send", { kind: "message", text: "NO17B-GO" })).ok, true);
	const view = await op.view("/api/sessions?view=you&transcript=1", (v) => says(v, "cp-1234 landed.").length === 1, "the reply");
	await new Promise((done) => setTimeout(done, 1_000)); // a Stop-hook continuation would show by now
	assert.equal(op.calls().length, 1, "no Stop-hook block");
	assert.equal(says(view, "cp-1234 landed.")[0]!.project, "demo-app");
});

// Scenario (A4): with a clock that ticks on every read, the guard's sidecar `split` key still equals the log's
// assistant `message.timestamp`, so the re-send takes the mandate's project. Without one shared timestamp in the
// claude engine the two reads differ by at least 1 ms, the split record never applies and `project` is unset.
test("NO-17c: the sidecar split key equals the native log's assistant timestamp under a ticking clock", { timeout: 180_000 }, async (t) => {
	const [mixed, still] = ["cp-1234 and cp-5678 merged.", "cp-1234 and cp-5678 are both merged."];
	const op = await nativeOperator(t, [{ kind: "text", text: mixed }, { kind: "text", text: still }], {
		seed: projectSeed, env: { NODE_OPTIONS: `--import ${pathToFileURL(join(REPO_ROOT, "tests/fixtures/tick-clock.ts")).href}` },
	});
	assert.equal((await op.send("send", { kind: "message", text: "NO17C-GO" })).ok, true);
	const file = replySplitsFile(op.state);
	const split = await waitFor(() => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { type: string; ts: number }) : []).find((r) => r.type === "split"), Boolean, { timeoutMs: 60_000, what: "the split record" });
	const [recorded] = readOperatorSessions(join(op.state, "sessions"));
	const logged = readFileSync(nativeParentLogFile(recorded!.file), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
		.filter((l) => l.type === "message" && l.message.role === "assistant" && JSON.stringify(l.message.content).includes(still));
	assert.deepEqual(logged.map((l) => l.message.timestamp), [split!.ts], "one log line, keyed by the guard's timestamp");
	const view = await op.view("/api/sessions?view=you&transcript=1", (v) => says(v, still).length === 1, "the re-send");
	assert.equal(says(view, still)[0]!.project, "demo-app", "the split record applied");
});

// Negative control: with fake-claude's hook callbacks off no Stop hook runs: one model call, no nudge, no card.
test("NO-4 negative control: with the Stop hook off there is no continuation and no card", { timeout: 180_000 }, async (t) => {
	const op = await nativeOperator(t, [{ kind: "text", text: QUESTION }, { kind: "text", text: QUESTION }], { settingsEnv: HOOKS_OFF });
	assert.equal((await op.send("send", { kind: "message", text: "NO4-GO" })).ok, true);
	await op.view("/api/sessions?view=you&transcript=1", (view) => JSON.stringify(view.entries).includes("NO4 Should I"), "the reply");
	await new Promise((done) => setTimeout(done, 1_000));
	assert.equal(op.calls().length, 1);
	assert.deepEqual(new OperatorAsks(join(op.state, "operator", "asks.jsonl")).list(), []);
});

const PICKED = "anthropic/claude-sonnet-5";

// Scenario: Given the human typed a model in the dashboard, When the operator's model calls cp_parent model_pick with
// that quote, Then a pick is issued from the operator's own recorded text; a quote the human never typed is refused.
test("NO-5: model_pick resolves the human's quote from the native record and refuses one never typed", { timeout: 180_000 }, async (t) => {
	const pick = (quote: string) => ({ name: "mcp__cp__cp_parent", input: { action: "model_pick", model: PICKED, quote } });
	const op = await nativeOperator(t, [{ kind: "tool_use", calls: [pick(`use ${PICKED} for this one`), pick(`use ${PICKED} for every job`)] }, { kind: "text", text: "NO5 done" }]);
	assert.equal((await op.send("send", { kind: "message", text: `Please use ${PICKED} for this one.` })).ok, true);
	const [issued, never] = await waitFor(() => toolResults(op.provider.requests), (seen) => seen.length >= 2, { timeoutMs: 60_000, what: "both picks answered" });
	assert.doesNotMatch(issued!, /^\[error\]/);
	assert.match(issued!, /omp-[0-9a-f]{32}/);
	assert.match(never!, /^\[error\] .*operator_pick_missing: no message in this operator session contains the quote/);
});

/** The image blocks of the user message carrying `needle` in `request`. */
const imagesOf = (request: { body: Record<string, unknown> }, needle: string): Block[] => ((request.body.messages ?? []) as Message[])
	.filter((message) => message.role === "user" && JSON.stringify(message.content).includes(needle))
	.flatMap((message) => (Array.isArray(message.content) ? message.content : [])).filter((block) => block.type === "image");

// Scenario: Given an uploaded PNG, When the dashboard sends it with send_images, Then the model call carries it as an
// Anthropic base64 image block. Negative controls: a plain send carries none, and fake-claude refuses pi's own shape.
test("NO-6: send_images reaches the Claude CLI operator's model as an image block", { timeout: 180_000 }, async (t) => {
	const uploads = mkdtempSync(join(tmpdir(), "cp-no6-uploads-"));
	t.after(() => rmSync(uploads, { recursive: true, force: true }));
	const op = await nativeOperator(t, [{ kind: "text", text: "NO6 seen" }, { kind: "text", text: "NO6 plain" }], { env: { CP_UPLOAD_ROOT: uploads } });
	const id = newUploadId("png", new Date());
	writeUpload(uploads, id, syntheticPng(2, 2));
	const sent = await op.send("send_images", { kind: "message", text: "NO6-WHAT", images: [id] });
	assert.equal(sent.ok, true, JSON.stringify(sent));
	const [image] = imagesOf(await op.seen("NO6-WHAT"), "NO6-WHAT");
	assert.deepEqual([image?.source?.type, image?.source?.media_type], ["base64", "image/png"]);
	assert.equal(Buffer.from(image!.source!.data, "base64").subarray(1, 4).toString("latin1"), "PNG");
	assert.equal((await op.send("send", { kind: "message", text: "NO6-PLAIN" })).ok, true);
	assert.deepEqual(imagesOf(await op.seen("NO6-PLAIN"), "NO6-PLAIN"), []);

	// Negative control: pi's own `{ data, mimeType }` image part, as an unconverted engine would send it, is refused.
	const store = mkdtempSync(join(tmpdir(), "cp-no6-fake-"));
	t.after(() => rmSync(store, { recursive: true, force: true }));
	const fake = spawn(process.execPath, [FAKE_CLAUDE_CLI], { env: { ...process.env, CLAUDE_CONFIG_DIR: store }, stdio: ["pipe", "pipe", "inherit"] });
	let out = "";
	fake.stdout.on("data", (chunk) => { out += String(chunk); });
	const exited = new Promise((done) => fake.on("exit", done));
	fake.stdin.end(`${JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }] } })}\n`);
	await exited;
	const result = out.split("\n").filter(Boolean).map((line) => JSON.parse(line) as { type: string; is_error?: boolean; result?: string }).find((line) => line.type === "result");
	assert.equal(result?.is_error, true, out);
	assert.match(result?.result ?? "", /^API Error: 400 messages: an image must be a base64 source/);
});

/** The claude session ids a native operator record names, in order. */
const sessionIds = (file: string): string[] => readFileSync(file, "utf8").split("\n").filter(Boolean)
	.map((line) => JSON.parse(line) as { type?: string; session_id?: string }).filter((line) => line.type === "session").map((line) => line.session_id!);
const records = (state: string): string[] => readOperatorSessions(join(state, "sessions")).map((row) => row.file);
/** Restart session (clean when `fresh`) once the operator is idle: only a "not now" refusal is retried. */
async function restart(op: NativeOperator, fresh: boolean): Promise<void> {
	for (const deadline = Date.now() + 30_000; ; await new Promise((done) => setTimeout(done, 200))) {
		const reply = await op.send("restart", fresh ? { fresh: true } : {});
		if (reply.ok) return op.reconnect();
		if (!/not now/.test(JSON.stringify(reply)) || Date.now() > deadline) assert.fail(`restart refused: ${JSON.stringify(reply)}`);
	}
}

// Scenario: Given a Claude CLI operator after one exchange, When the dashboard asks Restart session, Then the relaunch
// resumes the same record and claude session (the next call carries the first message); Restart clean then starts a
// new record on a new claude session whose first call carries neither earlier message.
test("NO-7: Restart session resumes the same claude session; Restart clean starts a new record", { timeout: 240_000 }, async (t) => {
	const op = await nativeOperator(t, [{ kind: "text", text: "NO7 one" }, { kind: "text", text: "NO7 two" }, { kind: "text", text: "NO7 three" }]);
	const reply = (text: string) => op.view("/api/sessions?view=you&transcript=1", (view) => JSON.stringify(view.entries).includes(text), text);
	assert.equal((await op.send("send", { kind: "message", text: "NO7-ONE" })).ok, true);
	await reply("NO7 one");
	const [first] = records(op.state);
	await restart(op, false);
	assert.equal((await op.send("send", { kind: "message", text: "NO7-TWO" })).ok, true);
	assert.ok(userTexts(await op.seen("NO7-TWO")).some((text) => text.includes("NO7-ONE")), "the resumed call carries the first message");
	await reply("NO7 two");
	assert.deepEqual(records(op.state), [first], "Restart session keeps the record");
	assert.equal(sessionIds(first!).length, 1, "one claude session across the restart");

	await restart(op, true);
	assert.equal((await op.send("send", { kind: "message", text: "NO7-THREE" })).ok, true);
	assert.ok(!userTexts(await op.seen("NO7-THREE")).some((text) => /NO7-(ONE|TWO)/.test(text)), "a clean session carries no history");
	await reply("NO7 three");
	const [latest, earlier] = records(op.state);
	assert.equal(earlier, first);
	assert.match(latest!, /native-operator-\d+\.jsonl$/);
	assert.notEqual(latest, first);
	assert.notEqual(sessionIds(latest!)[0], sessionIds(first!)[0], "a new claude session");
});

/** One message through the operator, to its reply; resolves to the model call that carried it. */
async function say(op: NativeOperator, text: string, reply: string) {
	assert.equal((await op.send("send", { kind: "message", text })).ok, true);
	const call = await op.seen(text);
	await op.view("/api/sessions?view=you&transcript=1", (view) => JSON.stringify(view.entries).includes(reply), reply);
	return call;
}

// Scenario: Given a Claude CLI operator that exchanged one message and was stopped (a reboot), When the dashboard's
// Resume last session runs `cp-operator -c` (and `--continue`), Then the same record and claude session resume and the next
// call carries the first message. Negative control: `cp-operator` with no flag starts a new record with no history.
test("NO-15: cp-operator -c (Resume last session) resumes the newest Claude CLI record and its claude session", { timeout: 240_000 }, async (t) => {
	const op = await nativeOperator(t, [{ kind: "text", text: "NO15 one" }, { kind: "text", text: "NO15 two" }, { kind: "text", text: "NO15 three" }, { kind: "text", text: "NO15 four" }]);
	await say(op, "NO15-ONE", "NO15 one");
	const [first] = records(op.state);
	for (const [flag, text, reply] of [["-c", "NO15-TWO", "NO15 two"], ["--continue", "NO15-THREE", "NO15 three"]] as const) {
		await op.stop();
		await op.relaunch([flag]);
		assert.ok(userTexts(await say(op, text, reply)).some((turn) => turn.includes("NO15-ONE")), `${flag}: the resumed call carries the first message`);
		assert.deepEqual(records(op.state), [first], `${flag} keeps the record`);
		assert.equal(sessionIds(first!).length, 1, `${flag}: one claude session`);
	}

	await op.stop();
	await op.relaunch([]);
	assert.ok(!userTexts(await say(op, "NO15-FOUR", "NO15 four")).some((turn) => /NO15-(ONE|TWO|THREE)/.test(turn)), "no flag starts clean");
	const [latest, earlier] = records(op.state);
	assert.equal(earlier, first);
	assert.notEqual(latest, first);
});

// Scenario: Given the newest recorded operator session is a pi file, When `cp-operator -c` runs on the claude driver, Then it
// starts a new record and says on stderr why, instead of silently dropping the flag.
test("NO-15: -c with a pi session newest starts a new Claude CLI record and says so on stderr", { timeout: 240_000 }, async (t) => {
	const op = await nativeOperator(t, [{ kind: "text", text: "NO15 one" }, { kind: "text", text: "NO15 two" }]);
	await say(op, "NO15-ONE", "NO15 one");
	const [first] = records(op.state);
	await op.stop();
	recordOperatorSession(join(op.state, "sessions"), join(op.home, "pi-session.jsonl"));
	const lines: string[] = [];
	const stderr = process.stderr.write;
	process.stderr.write = ((chunk: string | Uint8Array) => { lines.push(String(chunk)); return true; }) as typeof stderr;
	try { await op.relaunch(["-c"]); } finally { process.stderr.write = stderr; }
	assert.ok(lines.some((line) => /^cp-operator: -c found no Claude CLI operator session to continue \(.*pi-session\.jsonl\); starting a new one\n$/.test(line)), lines.join(""));
	assert.ok(!userTexts(await say(op, "NO15-TWO", "NO15 two")).some((turn) => turn.includes("NO15-ONE")), "a new session carries no history");
	assert.notEqual(records(op.state).find((file) => file !== first && /native-operator-/.test(file)), undefined);
});

// Scenario: Given a restart marker the Claude CLI operator wrote for its native record, When the launcher relaunches
// with data/operator.json back on pi, Then pi starts clean on the configured model with no --session.
// Negative control: the same marker with no `driver` (a pre-O3 marker) resumes that file as before.
test("NO-7: a marker the Claude CLI operator wrote relaunches pi with no --session once the driver is pi", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "cp-no7-driver-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const home = join(dir, "home");
	const data = join(home, layoutForHome("multi", home).data);
	mkdirSync(data, { recursive: true });
	writeFileSync(join(data, "operator.json"), JSON.stringify({ driver: "pi" }));
	const session = join(dir, "native-operator-1.jsonl");
	writeFileSync(session, "");
	withEnv(t, { PI_CODING_AGENT_DIR: dir, CP_OPERATOR_VIEWER: "service", CP_OPERATOR_WEB: "0", CP_OPERATOR_MODEL: "test-model",
		FAKE_RELAUNCH_MODE: "once", FAKE_RELAUNCH_SESSION: session, FAKE_RELAUNCH_LOG: "", FAKE_RELAUNCH_DRIVER: "" });
	const builtins = OPERATOR_BUILTIN_EXTENSIONS.flatMap((entry) => ["-e", entry]);
	const lines: string[] = [];
	const stderr = process.stderr.write;
	process.stderr.write = ((chunk: string | Uint8Array) => { lines.push(String(chunk)); return true; }) as typeof stderr;
	t.after(() => { process.stderr.write = stderr; });
	for (const [driver, relaunched] of [["claude", ["--model", "test-model"]], ["", ["--session", session]]] as const) {
		const log = join(dir, `argv-${driver || "none"}.log`);
		Object.assign(process.env, { FAKE_RELAUNCH_LOG: log, FAKE_RELAUNCH_DRIVER: driver });
		await runOperator([], { piBin: join(REPO_ROOT, "tests/fixtures/fake-relaunch-pi.mjs"), viewer: { home, host: "127.0.0.1", port: 1 }, relaunchFile: join(dir, "relaunch.json") });
		const runs = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
		assert.deepEqual(runs, [[...builtins, "--model", "test-model"], [...builtins, ...relaunched]], driver || "no driver");
	}
	assert.ok(lines.includes("cp-operator: driver changed (claude → pi); starting a clean session\n"), lines.join(""));
});

const NO8_NOTE = `NO8-HANDOFF ${"keep the in-flight jobs, open decisions, held PRs and next steps. ".repeat(4)}handoff: state/operator/no8.md`;

// Scenario: Given a Claude CLI operator whose compact_at_tokens the first turn crosses, When the threshold request
// makes its model call self_compact, Then the run's settle runs the CLI's /compact with instructions carrying the
// newest state/operator/compact-*.md text.
test("NO-8: self_compact over the threshold runs /compact with the newest handoff file's text", { timeout: 180_000 }, async (t) => {
	const op = await nativeOperator(t, [
		{ kind: "text", text: "NO8 warm" },
		{ kind: "tool_use", calls: [{ name: "mcp__cp__self_compact", input: { instructions: NO8_NOTE } }] },
		{ kind: "text", text: "NO8 queued" },
		{ kind: "text", text: "NO8 SUMMARY" },
	], { seed: (home) => writeFileSync(join(home, layoutForHome("multi", home).data, "operator.json"), JSON.stringify({ driver: "claude", model: FAKE_NATIVE_MODEL, compact_at_tokens: 15 })) });
	assert.equal((await op.send("send", { kind: "message", text: "NO8-GO" })).ok, true);
	const summary = await waitFor(() => op.calls().find((call) => userTexts(call).at(-1)?.startsWith("Your task is to create a detailed summary")), Boolean, { timeoutMs: 90_000, what: "the /compact summary call" });
	const directory = join(op.state, "operator");
	const newest = readdirSync(directory).filter((name) => /^compact-.*\.md$/.test(name)).sort().at(-1);
	assert.ok(newest, "self_compact wrote a handoff");
	const handoff = readFileSync(join(directory, newest), "utf8");
	assert.match(handoff, /^NO8-HANDOFF /);
	assert.ok(userTexts(summary).at(-1)!.includes(handoff.trim()), "the /compact instructions carry the handoff text");
	assert.ok(op.calls().some((call) => userTexts(call).some((text) => text.includes("over the 15 threshold"))), "the threshold asked first");
});

const NEXT_MODEL = "anthropic/claude-picp-next";
let applies = 0;
/** `changes` through the operator's settings op, the frame the viewer forwards for a Settings save. */
async function applySettings(op: NativeOperator, changes: Record<string, unknown>): Promise<Record<string, any>> {
	const read = await op.send("settings_get", {}) as Record<string, any>;
	const frame = { mode: "set", changes, expected_revision: read.result.snapshot.revision, dry_run: false, request_id: `no-apply-${++applies}`, peer: null };
	return (await op.send("settings_apply", frame) as Record<string, any>).result;
}
const applyRows = (home: string) => existsSync(modelApplyFile(home)) ? readFileSync(modelApplyFile(home), "utf8").split("\n").filter(Boolean)
	.map((line) => JSON.parse(line) as { session: string; state: string; thinking?: string | null }) : [];

// Scenario: Given a Claude CLI operator, When Settings saves a new operator model, then a new thinking level, through
// the session's settings op (the frame the viewer forwards), Then each next turn's call names the model, then carries
// the effort (none before); a non-Claude model under the Claude CLI is refused 400 and nothing is written.
test("NO-9: a Settings model or thinking change applies on the next turn; a non-Claude model is refused and nothing is written", { timeout: 180_000 }, async (t) => {
	const op = await nativeOperator(t, [{ kind: "text", text: "NO9 before" }, { kind: "text", text: "NO9 after" }, { kind: "text", text: "NO9 effort" }]);
	assert.equal((await op.send("send", { kind: "message", text: "NO9-BEFORE" })).ok, true);
	const first = await op.seen("NO9-BEFORE");
	assert.deepEqual([first.body.model, first.body.output_config], ["claude-picp-fake", undefined]);
	await op.view("/api/sessions?view=you&transcript=1", (view) => JSON.stringify(view.entries).includes("NO9 before"), "the first reply");
	const apply = (changes: Record<string, unknown>) => applySettings(op, changes);
	const file = join(op.home, layoutForHome("multi", op.home).data, "operator.json");
	const before = readFileSync(file, "utf8");
	const refused = await apply({ "models.operator": "openai/gpt-5" });
	assert.deepEqual([refused.status, refused.errors], [400, ['models.operator: the claude operator runs only an anthropic/claude-… model, not "openai/gpt-5"']]);
	assert.equal(readFileSync(file, "utf8"), before, "nothing written");

	const applied = await apply({ "models.operator": NEXT_MODEL });
	assert.equal(applied.status, 200, JSON.stringify(applied));
	const rows = () => applyRows(op.home);
	await waitFor(rows, (seen) => seen.some((row) => row.session === "operator" && row.state === "applied"), { timeoutMs: 30_000, what: "the operator's model apply" });
	assert.equal((await op.send("send", { kind: "message", text: "NO9-AFTER" })).ok, true);
	assert.equal((await op.seen("NO9-AFTER")).body.model, "claude-picp-next");
	await op.view("/api/sessions?view=you&transcript=1", (view) => JSON.stringify(view.entries).includes("NO9 after"), "the second reply");

	assert.equal((await apply({ "models.operator_thinking": "low" })).status, 200);
	await waitFor(rows, (seen) => seen.some((row) => row.session === "operator" && row.state === "applied" && row.thinking === "low"), { timeoutMs: 30_000, what: "the operator's thinking apply" });
	assert.equal((await op.send("send", { kind: "message", text: "NO9-EFFORT" })).ok, true);
	const effort = await op.seen("NO9-EFFORT");
	assert.deepEqual([effort.body.model, effort.body.output_config], ["claude-picp-next", { effort: "low" }]);
});

// Scenario: Given a Claude CLI operator mid-turn, When Settings saves a thinking level, Then the apply is queued and
// lands at that turn's agent_settled with no further turn: the bridge reads isIdle() true while settling.
// Regression: with isIdle `!busy` alone the change stays queued until some later turn settles.
test("NO-14: a Settings change made mid-turn applies at that turn's settle, with no further turn", { timeout: 180_000 }, async (t) => {
	let op: NativeOperator | undefined;
	const midTurn = async () => {
		assert.equal((await applySettings(op!, { "models.operator_thinking": "low" })).status, 200);
		await waitFor(() => applyRows(op!.home), (seen) => seen.some((row) => row.session === "operator" && row.state === "queued"), { timeoutMs: 30_000, what: "the queued apply" });
	};
	op = await nativeOperator(t, [{ kind: "text", text: "NO14 reply", beforeAnswer: midTurn }]);
	assert.equal((await op.send("send", { kind: "message", text: "NO14-GO" })).ok, true);
	await waitFor(() => applyRows(op.home), (seen) => seen.some((row) => row.session === "operator" && row.state === "applied" && row.thinking === "low"), { timeoutMs: 30_000, what: "the apply at the settle" });
	assert.equal(op.calls().length, 1, "applied at the settle, not by a later turn");
});

// Scenario: Given a Claude CLI operator running a built-in Bash mid-turn, When the dashboard reads its status, Then the
// bridge op and the viewer route name Bash as the running tool; its result clears it while the turn is still open.
// Regression: the engine fired tool_execution_* for cp tools only, so the header showed a bare "Working". The open turn
// carries the bridge's turn_since until it settles.
test("NO-16: the Claude CLI operator's status names a running built-in tool and drops it at the tool's end", { timeout: 180_000 }, async (t) => {
	let op: NativeOperator | undefined;
	const route = "/api/operator/control?sends=0";
	const ended = async () => { await op!.view(route, (v) => v.busy === true && v.activity === undefined, "tool ended, turn open"); };
	op = await nativeOperator(t, [{ kind: "tool_use", calls: [{ name: "Bash", input: { command: "sleep 6" } }] }, { kind: "text", text: "NO16 done", beforeAnswer: ended }]);
	assert.equal((await op.send("send", { kind: "message", text: "NO16-GO" })).ok, true);
	const running = await op.view(route, (v) => v.activity?.tool === "Bash", "Bash as the running tool");
	assert.equal(running.busy, true);
	assert.ok(Date.now() - Date.parse(running.activity.since) < 30_000, running.activity.since);
	// The bridge's agent_start handler stamps turn_since (control.turnStarted) on this path too:
	// the working block's start.
	assert.ok(Date.parse(running.turn_since) <= Date.parse(running.activity.since),
		`${running.turn_since} / ${running.activity.since}`);
	const status = (await op.send("status", {})).result as { activity?: { tool?: string } } | undefined;
	assert.equal(status?.activity?.tool, "Bash", "the bridge op and the route agree");
	await op.view(route, (v) => v.busy === false && v.activity === undefined && v.turn_since === undefined,
		"settled, the turn stamp cleared");
});

// Scenario: Given an operator skill under <home>/skills, When the Claude CLI operator's model is called, Then the system
// prompt carries the skills index naming Read, the CLI is spawned with WebSearch and WebFetch, and a WebFetch call passes
// the operator's guard. Fails too if pi's "the read tool" wording drifts and the Read rewrite silently no-ops.
test("NO-13: the skills index and the web tools reach the Claude CLI operator", { timeout: 180_000 }, async (t) => {
	const op = await nativeOperator(t, [
		{ kind: "tool_use", calls: [{ name: "WebFetch", input: { url: "https://example.com", prompt: "NO13" } }] },
		{ kind: "text", text: "NO13 done" },
	], { seed: (home) => {
		mkdirSync(join(home, "skills", "brainstorming"), { recursive: true });
		writeFileSync(join(home, "skills", "brainstorming", "SKILL.md"), "---\nname: brainstorming\ndescription: NO13 skill description\n---\nbody\n");
	} });
	assert.equal((await op.send("send", { kind: "message", text: "NO13-GO" })).ok, true);
	const system = JSON.stringify((await op.seen("NO13-GO")).body.system);
	assert.match(system, /<name>brainstorming<\/name>/);
	assert.match(system, /NO13 skill description/);
	assert.ok(system.includes("Use Read to load a skill's file"), "the skills index names Read");
	assert.ok(!system.includes("the read tool"), "pi's wording, rewritten for the Claude CLI");
	assert.ok(system.includes("last visible report on that subject") && system.includes("[cp-dashboard"), "the native reporting rule");
	const [fetched] = await waitFor(() => toolResults(op.provider.requests), (seen) => seen.length >= 1, { timeoutMs: 60_000, what: "the WebFetch result" });
	assert.doesNotMatch(fetched!, /Refused/, "the guard passes WebFetch to the CLI");
	const [record] = readOperatorSessions(join(op.state, "sessions"));
	const spawns = readFileSync(join(dirname(record!.file), "native-operator-claude", "config", "fake-claude", "spawns.jsonl"), "utf8");
	const argv = (JSON.parse(spawns.split("\n")[0]!) as { argv: string[] }).argv;
	const tools = argv.find((arg) => arg.startsWith("--tools="))?.slice("--tools=".length).split(",") ?? [];
	assert.ok(tools.includes("WebSearch") && tools.includes("WebFetch"), argv.join(" "));
});

// Scenario: Given the Claude CLI operator, When its model's reply streams and fake-claude holds it after the text deltas,
// Then the status carries the text as `reply` while the native transcript has no reply yet; released, the transcript
// shows it and `reply` is gone. Fails on base: the engine never asks for partial messages, so no `reply` appears.
test("NO-16: the Claude CLI operator's streaming reply reaches the status before its assistant message lands", { timeout: 180_000 }, async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "cp-no16-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const release = join(dir, "release");
	const op = await nativeOperator(t, [{ kind: "text", text: "NO16-LIVE partial words" }], { settingsEnv: { FAKE_CLAUDE_PARTIAL_HOLD: release } });
	assert.equal((await op.send("send", { kind: "message", text: "NO16 go" })).ok, true);
	const live = await op.view("/api/operator/control", (status) => status.reply?.text === "NO16-LIVE partial words", "the streaming reply");
	assert.equal(live.busy, true);
	const before = await op.get("/api/sessions?view=you&transcript=1");
	assert.ok(!JSON.stringify(before.entries).includes("NO16-LIVE"), "the native transcript has no reply yet");
	writeFileSync(release, "");
	await op.view("/api/sessions?view=you&transcript=1", (view) => JSON.stringify(view.entries).includes("NO16-LIVE"), "the recorded reply");
	await op.view("/api/operator/control", (status) => status.busy === false && !("reply" in status), "the reply dropped at settle");
	const [record] = readOperatorSessions(join(op.state, "sessions"));
	const spawns = readFileSync(join(dirname(record!.file), "native-operator-claude", "config", "fake-claude", "spawns.jsonl"), "utf8").trim().split("\n");
	assert.ok((JSON.parse(spawns.at(-1)!) as { argv: string[] }).argv.includes("--include-partial-messages"));
});

const PROBE_SERVER = join(REPO_ROOT, "tests/fixtures/mcp-probe-server.mjs");
const PROBE_TOOLS = ["delete_thing", "odd_thing", "plain", "read_thing", "write_thing"];

// Scenario: Given the agent dir's mcp.json with a stdio server (one tool hidden by toolExposure) and one set
// enabled: false, When the Claude CLI operator's model is called, Then it is offered every mcp__probe__* tool and no
// mcp__off__*, a probe tool runs on the server and the hidden one is refused. Negative control: `off` never starts.
test("NO-11: a stdio MCP server from the agent dir's mcp.json is listed as mcp__probe__*; enabled: false is not", { timeout: 180_000 }, async (t) => {
	const agentDir = mkdtempSync(join(tmpdir(), "cp-no11-agent-"));
	t.after(() => rmSync(agentDir, { recursive: true, force: true }));
	const log = join(agentDir, "mcp.log");
	const server = (label: string) => ({ command: process.execPath, args: [PROBE_SERVER, label, log] });
	writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { probe: { ...server("probe"), toolExposure: { "delete_*": "hidden" } }, off: { ...server("off"), enabled: false } } }));
	const op = await nativeOperator(t, [
		{ kind: "tool_use", calls: [{ name: "mcp__probe__read_thing", input: {} }, { name: "mcp__probe__delete_thing", input: {} }] },
		{ kind: "text", text: "NO11 done" },
	], { env: { PI_CODING_AGENT_DIR: agentDir } });
	assert.equal((await op.send("send", { kind: "message", text: "NO11-GO" })).ok, true);
	const first = await op.seen("NO11-GO");
	const offered = ((first.body.tools ?? []) as Array<{ name: string }>).map((each) => each.name);
	assert.deepEqual(offered.filter((name) => name.startsWith("mcp__probe__")).sort(), PROBE_TOOLS.map((name) => `mcp__probe__${name}`));
	assert.deepEqual(offered.filter((name) => name.startsWith("mcp__off__")), []);
	const [ran, hidden] = await waitFor(() => toolResults(op.provider.requests), (seen) => seen.length >= 2, { timeoutMs: 60_000, what: "both MCP calls answered" });
	assert.equal(ran, "ok:read_thing");
	assert.match(hidden!, /^\[error\] Refused: mcp__probe__delete_thing is hidden in \S+mcp\.json\.$/);
	const lines = readFileSync(log, "utf8").trim().split("\n");
	assert.ok(lines.includes("call probe read_thing") && !lines.includes("call probe delete_thing"), lines.join("; "));
	assert.ok(!lines.some((line) => line.endsWith(" off")), "a disabled server never starts");
	t.diagnostic(`first model request with one MCP server: ${offered.length} tools, ${Buffer.byteLength(JSON.stringify(first.body))} bytes`);
});

/** NO-12: a Write under the operator workspace, on a CLI whose init carries `extra` (none for the control). */
async function lockedDown(t: TestContext, extra?: Record<string, unknown>) {
	const paths = { workspace: "" };
	const script: ClaudeStep[] = [{ kind: "tool_use", calls: [{ name: "Write", input: () => ({ file_path: join(paths.workspace, "no12.md"), content: "NO12-NOTE" }) }] }, { kind: "text", text: "NO12 done" }];
	const op = await nativeOperator(t, script, { settingsEnv: extra ? { FAKE_CLAUDE_INIT_EXTRA: JSON.stringify(extra) } : {} });
	paths.workspace = join(op.home, layoutForHome("multi", op.home).operatorWorkspace);
	assert.equal((await op.send("send", { kind: "message", text: "NO12-GO" })).ok, true);
	return { op, note: join(paths.workspace, "no12.md") };
}

// Scenario: Given a Claude CLI whose init lists a plugin picp never passed, When the operator's model calls Write,
// Then the lockdown refuses the surface by kind (plugins 1), the Write never runs and the turn ends on that refusal.
test("NO-12: the lockdown refuses an extra loaded surface by name before any tool runs", { timeout: 180_000 }, async (t) => {
	const { op, note } = await lockedDown(t, { plugins: [{ name: "stray", path: "/opt/stray-plugin" }] });
	const view = await op.view("/api/sessions?view=you&transcript=1", (seen) => JSON.stringify(seen.entries).includes("lockdown failed"), "the lockdown refusal");
	assert.match(JSON.stringify(view.entries), /Refused: the Claude CLI lockdown failed: it loaded a surface picp did not pass \(plugins 1\)/);
	assert.doesNotMatch(JSON.stringify(view.entries), /stray/, "counts only, never a name or path");
	assert.equal(existsSync(note), false, "the Write never ran");
	assert.ok(!toolResults(op.provider.requests).some((result) => !result.startsWith("[error]")), "no tool ran");
});

// Negative control: the same CLI with no extra surface passes the lockdown, so the same Write runs.
test("NO-12 negative control: with no extra surface the lockdown passes and the Write runs", { timeout: 180_000 }, async (t) => {
	const { op, note } = await lockedDown(t);
	await waitFor(() => existsSync(note), Boolean, { timeoutMs: 60_000, what: "the workspace Write" });
	assert.equal(readFileSync(note, "utf8"), "NO12-NOTE");
	await op.view("/api/sessions?view=you&transcript=1", (seen) => JSON.stringify(seen.entries).includes("NO12 done"), "the reply");
});

// Scenario: Given a module that calls console.log while each Claude CLI entry loads (before startClaudeSession), When
// the entry runs, Then the line lands on stderr and never on stdout (the parent's RPC channel, the operator's terminal).
// Negative control: with claude-stdout-guard.ts loaded empty, the same line reaches stdout.
test("stdout guard: a console.log before the engine starts never reaches either entry's stdout", { timeout: 60_000 }, () => {
	const preload = (dropGuard: boolean) => `data:text/javascript,${encodeURIComponent(`import { registerHooks } from "node:module";
registerHooks({ load(url, context, next) {
	const out = next(url, context);
	if (url.endsWith("/src/drivers/claude.ts")) return { ...out, source: 'console.log("GUARD-SENTINEL");\\n' + String(out.source) };
	if (${dropGuard} && url.endsWith("/src/drivers/claude-stdout-guard.ts")) return { ...out, source: "" };
	return out;
} });`)}`;
	for (const entry of ["claude-parent.ts", "claude-operator.ts"]) {
		const run = (dropGuard: boolean) => spawnSync(process.execPath, ["--import", preload(dropGuard), join(import.meta.dirname, "../../src/drivers", entry)], { encoding: "utf8", timeout: 30_000 });
		const guarded = run(false);
		assert.equal(guarded.status, 2, `${entry} should refuse to start without its arguments: ${guarded.stderr}`);
		assert.match(guarded.stderr, /GUARD-SENTINEL/, entry);
		assert.doesNotMatch(guarded.stdout, /GUARD-SENTINEL/, entry);
		assert.match(run(true).stdout, /GUARD-SENTINEL/, `${entry} negative control`);
	}
});
