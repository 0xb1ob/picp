/**
 * R1 D2: the operator's one-job model pick, issued by the real cp-bridge (`cp_parent model_pick`) in an RPC operator
 * with a persisted session, then honoured once by a real CommandPost dispatch over the mock provider.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { saveOperatorTarget } from "../../extensions/cp-bridge/index.ts";
import { CommandPost } from "../../src/command-post.ts";
import { LAYOUT, type OperatorModelPickReference, THINKING_LEVELS } from "../../src/contracts.ts";
import { modelPicksDir } from "../../src/operator-model-pick.ts";
import { OperatorRelayOutbox, operatorRelayOutboxFile } from "../../src/operator-outbox.ts";
import { recordOperatorSession } from "../../src/operator-session-log.ts";
import { acquireParentLock } from "../../src/parent-lock.ts";
import { controlJournalFile, readControlRecord } from "../../src/viewer/control-files.ts";
import { renderEvents } from "../../src/watch.ts";
import { dispatchS29 } from "../harness/dispatch-s29.ts";
import { CP_BRIDGE_EXTENSION, readRunEvents, REPO_ROOT, startPiChild, waitFor } from "../harness/index.ts";
import { toolResults } from "../harness/claude-mock-provider.ts";
import { nativeOperator } from "../harness/native-operator.ts";
import { seedOperatorPick } from "../harness/operator-pick.ts";

type End = { toolCallId: string; isError?: boolean; result: { details?: { operator_quote?: OperatorModelPickReference }; content?: Array<{ text?: string }> } };
const textOf = (end: End | undefined): string => (end?.result.content ?? []).map((part) => part.text ?? "").join("\n");

test("D2-pick: the bridge issues a pick only from the human's own words; the parent honours it once, previews read-only, refuses reuse, edits and old bridges, and keeps every other gate", { timeout: 300_000 }, async (t) => {
	const b = await dispatchS29(t);
	const picked = b.provider.addScript("d2-picked", [{ kind: "text", text: "working" }], { onExhausted: "repeat" });
	const routed = b.provider.addScript("d2-routed", [{ kind: "text", text: "working" }], { onExhausted: "repeat" });
	const prefix = picked.slice(0, -1);
	const quote = `use ${picked} for this one`;
	const pickCall = (id: string, args: Record<string, unknown>) => ({ id, name: "cp_parent", args: { action: "model_pick", model: picked, quote, ...args } });
	const titles = ["pick a model", "reuse a pick", "queue a pick", "dashboard pick", "dashboard edited", "forged source"];
	const [ship, other, queued, dashJob, dashEdited, forgedJob] = (await Promise.all(titles.map(async (title) => (await b.ledger.create({ title, project: "demo", delivery: "pr", kind: "ship" })).id))) as [string, string, string, string, string, string];
	const DASH_ID = "dc-20260101000000-0123abcd";
	const dashQuote = `use ${picked} from the dashboard`;
	const esc = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
	const operatorModel = b.provider.addScript("d2-operator", [
		{ kind: "text", text: `I suggest ${picked} for this one.` },
		{ kind: "tool_calls", calls: [{ id: "assistant", name: "cp_parent", args: { action: "model_pick", model: picked, quote: `${picked} for this one` } }] },
		{ kind: "text", text: "refused" },
		{ kind: "tool_calls", calls: [pickCall("bound", { job_id: ship }), pickCall("free", {}), pickCall("queue", {}), pickCall("prefix", { model: prefix })] },
		{ kind: "text", text: "issued" },
		{ kind: "tool_calls", calls: [pickCall("dash", { job_id: dashJob, control_id: DASH_ID, quote: dashQuote }), pickCall("dash2", { control_id: DASH_ID, quote: dashQuote })] },
		{ kind: "text", text: "dashboard issued" },
	]);
	b.agent.writeModels(b.provider);
	writeFileSync(join(b.home, LAYOUT.routingFile), JSON.stringify({ schema_version: 1, allow: ["mock/*"], rubric: [{ id: "small-ship", role: "implementer", model: routed }] }));
	const routingBytes = readFileSync(join(b.home, LAYOUT.routingFile), "utf8");
	const state = join(b.home, LAYOUT.state);

	// The operator: a real cp-bridge whose session persists, so the parent can re-read the human's entry.
	saveOperatorTarget({ home: b.home, mode: "multi", hostPid: 0, parentPid: 0 }, { PI_HOME: b.home });
	const op = startPiChild({ cwd: b.home, model: operatorModel, extensions: [CP_BRIDGE_EXTENSION], sessionDir: join(b.home, "operator-sessions"), env: { ...b.agent.env, PI_HOME: b.home, CP_HOME: b.home } });
	t.after(() => op.close());
	for (const [n, message] of ["hello", "pick it", `Please ${quote}.`].entries()) {
		await op.prompt(message);
		await waitFor(() => op.eventsOfType("agent_settled").length, (count) => count > n, { timeoutMs: 60_000, what: `operator turn ${n}` });
	}
	// The dashboard path: a human message through the bridge's own control socket, audited before injection.
	await waitFor(() => readControlRecord(state).state, (s) => s === "ok", { timeoutMs: 30_000, what: "the dashboard control socket" });
	assert.equal((await control(state, "send", { kind: "message", text: `Please ${dashQuote}.`, client_id: DASH_ID })).ok, true);
	await waitFor(() => op.eventsOfType("agent_settled").length, (count) => count > 3, { timeoutMs: 60_000, what: "the dashboard turn" });
	const ends = op.eventsOfType("tool_execution_end") as unknown as End[];
	const end = (id: string) => ends.find((each) => each.toolCallId === id);
	assert.match(textOf(end("assistant")), /operator_pick_main_session_authored/, "the operator's model saying it is no pick");
	assert.match(textOf(end("prefix")), new RegExp(`operator_pick_fabricated: the quote does not name ${esc(prefix)} as a whole provider/model token`));
	const [bound, free, queuedRef, dash, dash2] = ["bound", "free", "queue", "dash", "dash2"].map((id) => {
		assert.notEqual(end(id)?.isError, true, textOf(end(id)));
		return end(id)!.result.details!.operator_quote!;
	}) as [OperatorModelPickReference, OperatorModelPickReference, OperatorModelPickReference, OperatorModelPickReference, OperatorModelPickReference];
	await op.close();

	const lock = acquireParentLock({ home: b.home });
	assert.equal(lock.ok, true);
	if (lock.ok) t.after(() => lock.lock.release());
	const post = b.ownPost(new CommandPost({ home: b.home, packageRoot: REPO_ROOT, parentEnv: { ...process.env, ...b.agent.env } }));
	const claims = () => (existsSync(join(modelPicksDir(b.home), "claims")) ? readdirSync(join(modelPicksDir(b.home), "claims")).sort() : []);
	const refusal = (request: Parameters<CommandPost["dispatch"]>[0]) => post.dispatch(request).then(() => "accepted", (error: Error) => error.message);
	const unrouted = new RegExp(`override names ${esc(picked)}, which data/routing\\.json does not route`);

	// Preserved gate: without a quote the unrouted model is refused exactly as before; a preview never spends the pick.
	const plain = await post.previewDispatch({ jobId: ship, task: "tidy", model: picked });
	assert.match(`${plain.error ?? ""}`, unrouted);
	assert.match(await refusal({ jobId: ship, task: "tidy", model: picked }), unrouted);
	const preview = await post.previewDispatch({ jobId: ship, task: "tidy", model: picked, operatorQuote: bound });
	assert.deepEqual([preview.decision?.model, preview.decision?.source, claims()], [picked, "override", []]);
	// Old bridges: no proof behind a reference, or a reference version this parent does not read, is a named refusal.
	assert.match(await refusal({ jobId: ship, task: "tidy", model: picked, operatorQuote: { ...bound, proof_id: `omp-${"f".repeat(32)}` } }), /operator_pick_missing: .*an older bridge cannot/);
	assert.match(await refusal({ jobId: ship, task: "tidy", model: picked, operatorQuote: { ...bound, version: 2 as 1 } }), /operator_pick_bridge_unsupported/);
	assert.match(await refusal({ jobId: ship, task: "tidy", model: prefix, operatorQuote: bound }), new RegExp(`operator_pick_fabricated: proof \\S+ picks ${esc(picked)}, not ${esc(prefix)};`));
	assert.match(await refusal({ jobId: other, task: "tidy", model: picked, operatorQuote: bound }), /operator_pick_fabricated: proof \S+ is bound to /);
	// Role deny still gates a pick.
	writeFileSync(join(b.home, LAYOUT.routingFile), JSON.stringify({ schema_version: 1, deny_by_role: { implementer: [picked] }, rubric: [{ id: "small-ship", role: "implementer", model: routed }] }));
	assert.match(await refusal({ jobId: ship, task: "tidy", model: picked, operatorQuote: bound }), /not allowed for role implementer/);
	writeFileSync(join(b.home, LAYOUT.routingFile), JSON.stringify({ schema_version: 1, allow: ["mock/*"], rubric: [{ id: "small-ship", role: "implementer", model: routed }] }));
	// Availability and effort still gate a pick: pi's registry, stubbed at its edge, lacks auth, then serves low only.
	const thinkingLevelMap = Object.fromEntries(THINKING_LEVELS.map((level) => [level, level === "low" ? "low" : null]));
	const gated = (auth: boolean) => b.ownPost(new CommandPost({ home: b.home, packageRoot: REPO_ROOT, parentEnv: { ...process.env, ...b.agent.env },
		modelRegistry: () => ({ find: (provider: string, id: string) => ({ provider, id, reasoning: true, thinkingLevelMap }), hasConfiguredAuth: () => auth }) }));
	const via = (p: CommandPost, request: Parameters<CommandPost["dispatch"]>[0]) => p.dispatch(request).then(() => "accepted", (error: Error) => error.message);
	assert.match(await via(gated(false), { jobId: ship, task: "tidy", model: picked, operatorQuote: bound }), new RegExp(`${esc(picked)} \\(override, .*is not usable`));
	assert.match(await via(gated(true), { jobId: ship, task: "tidy", model: picked, thinking: "high", operatorQuote: bound }), /asks for thinking=high, which .* cannot serve/);
	assert.deepEqual(claims(), [], "no refusal spent a pick");

	// Bad sources: a proof naming a parent, worker or relay entry is refused by author, with guidance, unspawned.
	const proofOf = (ref: OperatorModelPickReference) => JSON.parse(readFileSync(join(modelPicksDir(b.home), `${ref.proof_id}.json`), "utf8"));
	const base = proofOf(free);
	const forge = (n: number, source: Record<string, string>): OperatorModelPickReference => {
		const proof_id = `omp-${String(n).repeat(32)}`;
		writeFileSync(join(modelPicksDir(b.home), `${proof_id}.json`), JSON.stringify({ ...base, proof_id, source: { ...base.source, ...source } }));
		return { version: 1, proof_id, quote };
	};
	const said = (id: string, entry: object) => appendFileSync(base.source.session_file, `${JSON.stringify({ id, parentId: null, timestamp: new Date().toISOString(), ...entry })}\n`);
	said("relay1", { type: "custom_message", customType: "cp-bridge", content: `[cp-bridge wake job=cp-x receipt=none] Please ${quote}.` });
	said("send1", { type: "custom_message", customType: "cp-bridge", content: `[cp-bridge send send=ps-1 receipt=none] Please ${quote}.` });
	said("tool1", { type: "message", message: { role: "toolResult", toolName: "cp_parent", content: [{ type: "text", text: `Please ${quote}.` }] } });
	for (const [n, source, code] of [
		[1, { session_file: join(b.home, LAYOUT.sessions, "cp-parent.jsonl") }, "operator_pick_parent_authored"],
		[2, { session_file: join(b.home, LAYOUT.sessions, "cp-worker.jsonl") }, "operator_pick_worker_authored"],
		[3, { entry_id: "relay1" }, "operator_pick_worker_authored"],
		[4, { entry_id: "send1" }, "operator_pick_parent_authored"],
		[5, { entry_id: "tool1" }, "operator_pick_parent_authored"],
	] as const) {
		assert.match(await refusal({ jobId: forgedJob, task: "tidy", model: picked, operatorQuote: forge(n, source) }), new RegExp(`^${code}: .*does not route`), `${code} (${n})`);
	}
	assert.deepEqual([post.fleet.get(forgedJob), claims()], [undefined, []], "no bad source spawned or spent anything");

	// Dashboard: honoured with its source; once the audit shows an edit, the same request's other proof is refused.
	assert.equal(await refusal({ jobId: dashJob, task: "tidy", model: picked, operatorQuote: dash, fetch: false }), "accepted");
	assert.deepEqual([post.fleet.require(dashJob).routing?.operator_pick?.source.kind, post.fleet.require(dashJob).routing?.operator_pick?.source.control_id], ["dashboard", DASH_ID]);
	assert.match(renderEvents(readRunEvents(b.home, dashJob)).join("\n"), /operator pick \(dashboard entry \S+\) "use mock/);
	assert.equal((await post.tearDown(dashJob, { force: true })).torn_down, true);
	appendFileSync(controlJournalFile(state), `${JSON.stringify({ type: "edited", by: "bridge", id: DASH_ID, at: new Date().toISOString(), peer: null, text: "changed" })}\n`);
	assert.match(await refusal({ jobId: dashEdited, task: "tidy", model: picked, operatorQuote: dash2 }), new RegExp(`operator_pick_edited: dashboard request ${DASH_ID} was edited`));

	// Honoured once, recorded truthfully: the fleet record, the run event and /watch carry the verbatim quote.
	assert.equal(await refusal({ jobId: ship, task: "tidy", model: picked, operatorQuote: bound, fetch: false }), "accepted");
	const record = post.fleet.require(ship);
	assert.deepEqual([record.worker?.model, record.routing?.operator_pick?.proof_id, record.routing?.operator_pick?.quote], [picked, bound.proof_id, quote]);
	const events = readRunEvents(b.home, ship);
	assert.equal((events.find((event) => event.type === "routing_resolved")?.payload as { operator_pick?: { quote?: string } })?.operator_pick?.quote, quote);
	assert.match(renderEvents(events).join("\n"), new RegExp(`source=override, .* operator pick \\(terminal entry \\S+\\) "${esc(quote.slice(0, 10))}`));
	assert.equal((await post.tearDown(ship, { force: true })).torn_down, true);

	// One use: a spent proof refuses another job; a picked job refuses a second pick.
	assert.equal(await refusal({ jobId: other, task: "tidy", model: picked, operatorQuote: free, fetch: false }), "accepted");
	assert.equal((await post.tearDown(other, { force: true })).torn_down, true);
	assert.match(await refusal({ jobId: queued, task: "tidy", model: picked, operatorQuote: free }), /operator_pick_consumed: proof \S+ was already used/);
	assert.match(await refusal({ jobId: ship, task: "tidy", model: picked, operatorQuote: queuedRef }), /operator_pick_consumed: \S+ already had its one operator pick/);
	// A legacy retry record (no operator_pick) and no attempt snapshot: the picked CLI and effort cannot be recovered, so
	// a retry is refused before admission, whatever CLI or effort it asks. Negative control: today's defaults spawn it.
	await post.fleet.mutate((jobs) => void delete jobs.find((job) => job.job_id === ship)!.routing!.operator_pick);
	const legacy = () => [JSON.stringify(post.fleet.require(ship)), claims(), b.provider.requests("d2-picked").length, existsSync(join(b.home, LAYOUT.runs, ship, "attempts"))];
	const unspawned = legacy();
	for (const over of [{ thinking: "high" as const }, { driver: "codex" as const }, {}]) {
		assert.match(await refusal({ jobId: ship, task: "tidy", fetch: false, ...over }), /operator_pick_consumed: .*attempt's CLI and effort are not on record.*refusing rather than guessing/);
	}
	assert.deepEqual([...legacy(), post.manager.get(ship)], [...unspawned, undefined], "nothing spawned, reserved, spent or rewritten");
	// A snapshot counts only when it matches the backed claim: matching ids around an empty worker and no routing are
	// refused before admission. Negative control: the unchecked snapshot replays on pi with no saved effort and spawns.
	const attemptId = record.routing!.operator_pick!.attempt_id;
	execFileSync("git", ["-C", b.clone, "branch", "-D", ship], { stdio: "ignore" });
	mkdirSync(join(b.home, LAYOUT.runs, ship, "attempts"), { recursive: true });
	writeFileSync(join(b.home, LAYOUT.runs, ship, "attempts", `${attemptId}.json`), JSON.stringify({ version: 1, job_id: ship, attempt_id: attemptId, worker: {} }));
	const unsnapped = legacy();
	assert.match(await refusal({ jobId: ship, task: "tidy", fetch: false }), /operator_pick_consumed: .*does not match its claim\); refusing rather than guessing: dispatch a new job id/);
	assert.deepEqual([...legacy(), post.manager.get(ship)], [...unsnapped, undefined], "the incomplete snapshot spawned, reserved or spent nothing");
	// A picked record with no saved thinking level: today's profile (medium) is no evidence, so even an explicit medium is
	// refused; without one the retry runs at the profile's level, flagged. Negative control: medium passes as if saved.
	await post.fleet.mutate((jobs) => {
		const job = jobs.find((each) => each.job_id === ship)!;
		job.routing = { ...job.routing!, operator_pick: record.routing!.operator_pick! };
		delete job.routing.thinking;
	});
	assert.match(await refusal({ jobId: ship, task: "tidy", thinking: "medium", fetch: false }), /operator_pick_consumed: .*not thinking medium \(the attempt saved no thinking level\)/);
	assert.equal(await refusal({ jobId: ship, task: "tidy", fetch: false }), "accepted");
	const retried = readRunEvents(b.home, ship).filter((event) => event.type === "routing_resolved").at(-1)?.payload as Record<string, unknown> | undefined;
	assert.deepEqual([retried?.model, retried?.replayed_pick, retried?.effort_source], [picked, attemptId, "profile"]);
	assert.equal((await post.tearDown(ship, { force: true })).torn_down, true);

	// Queued admission re-verifies: the human's entry edited after enqueue drops the entry, spending and spawning nothing.
	await post.previewDispatch({ jobId: queued, task: "tidy", model: picked, operatorQuote: queuedRef });
	post.dispatchQueue.enqueue(queued, { task: "tidy", model: picked, operator_quote: queuedRef });
	const proof = JSON.parse(readFileSync(join(modelPicksDir(b.home), `${queuedRef.proof_id}.json`), "utf8")) as { source: { session_file: string } };
	writeFileSync(proof.source.session_file, readFileSync(proof.source.session_file, "utf8").replace(`Please ${quote}.`, `Please ${quote}, edited.`));
	const before = claims();
	await post.dispatchQueue.drain();
	assert.deepEqual([post.dispatchQueue.ids(), post.fleet.get(queued), claims()], [[], undefined, before]);
	assert.match(post.durableWakeups.pending().map((entry) => entry.content).join("\n"), new RegExp(`QUEUED DISPATCH DROPPED: operator_pick_edited: .* — ${queued}`));
	assert.equal(readFileSync(join(b.home, LAYOUT.routingFile), "utf8"), routingBytes, "no pick was ever written to routing.json");
});

// cp_ask and an armed cp_dispatch, called by a real parent: the quote is verified before anything is stored, the armed
// request carries only the reference, and the release spends it once. Negative control: arming unverified.
test("D2-pick-tools: cp_ask and an armed cp_dispatch carry the quote, verify it before storing, and honour it once", { timeout: 300_000 }, async (t) => {
	const b = await dispatchS29(t);
	const picked = b.provider.addScript("d2-tools-picked", [{ kind: "text", text: "working" }], { onExhausted: "repeat" });
	const blocker = (await b.ledger.create({ title: "blocker", project: "demo", delivery: "local", kind: "ship" })).id;
	const armed = (await b.ledger.create({ title: "armed pick", project: "demo", delivery: "local", kind: "ship" })).id;
	await b.ledger.addDep(armed, blocker);
	const askRef = seedOperatorPick(b.home, picked);
	const armRef = seedOperatorPick(b.home, picked, { jobId: armed });
	const dispatchCall = (quote: OperatorModelPickReference) => ({ kind: "tool_calls" as const, calls: [{ name: "cp_dispatch", args: { job_id: armed, task: "Do it.", model: picked, operator_quote: quote } }] });
	const ends = await b.run([
		dispatchCall({ ...armRef, quote: `${armRef.quote}!` }),
		dispatchCall(armRef),
		{ kind: "tool_calls", calls: [{ name: "cp_ask", args: { project: "demo", question: "What does the README say?", model: picked, operator_quote: { ...askRef, version: 2 } } }] },
		{ kind: "tool_calls", calls: [{ name: "cp_ask", args: { project: "demo", question: "What does the README say?", model: picked, operator_quote: askRef } }] },
	]);
	const routingBytes = readFileSync(join(b.home, LAYOUT.routingFile), "utf8");
	const [forged, arming, oldBridge, asked] = ends.map((end) => [end.isError, JSON.stringify(end.result)] as const);
	assert.deepEqual([forged?.[0], /operator_pick_fabricated: operator_quote does not match proof .*nothing was spawned/.test(forged?.[1] ?? "")], [true, true], forged?.[1]);
	assert.match(arming?.[1] ?? "", /"state":"armed"/);
	assert.deepEqual(JSON.parse(readFileSync(join(b.home, LAYOUT.armedDispatchFile), "utf8")).entries.map((entry: { request: { operator_quote?: unknown } }) => entry.request.operator_quote), [armRef]);
	assert.deepEqual([oldBridge?.[0], /operator_pick_bridge_unsupported/.test(oldBridge?.[1] ?? "")], [true, true], oldBridge?.[1]);
	assert.equal(asked?.[0], false, asked?.[1]);
	await b.closeParents();

	const lock = acquireParentLock({ home: b.home });
	assert.equal(lock.ok, true);
	if (lock.ok) t.after(() => lock.lock.release());
	const post = b.ownPost(new CommandPost({ home: b.home, packageRoot: REPO_ROOT, parentEnv: { ...process.env, ...b.agent.env } }));
	const askJob = post.fleet.read().jobs.find((record) => record.kind === "research");
	assert.deepEqual([askJob?.worker.model, askJob?.routing?.operator_pick?.proof_id, askJob?.routing?.operator_pick?.quote], [picked, askRef.proof_id, askRef.quote], "cp_ask bound the unbound proof to its new job");
	assert.equal(post.fleet.get(armed), undefined, "armed, not started");
	await post.ledger().close(blocker, "done");
	await post.armedDispatches.release();
	const started = await waitFor(() => post.fleet.get(armed), Boolean, { timeoutMs: 60_000, what: "the armed release" });
	assert.deepEqual([started?.worker.model, started?.routing?.operator_pick?.proof_id], [picked, armRef.proof_id]);
	assert.equal(readFileSync(join(b.home, LAYOUT.routingFile), "utf8"), routingBytes, "no pick was written to routing.json");
});

// cp-qmry review: a driver pick is the human's alone. Through the real `cp_parent model_pick` with `driver`, a quote
// only the parent relayed (a `[cp-bridge send]` message) and one the operator's own model wrote are both refused
// before any proof exists; the human's own words naming the driver issue one.
test("D2-driver-pick: cp_parent model_pick with driver refuses the parent's relayed words and the operator model's own", { timeout: 300_000 }, async (t) => {
	const b = await dispatchS29(t);
	const picked = b.provider.addScript("d2-driver-picked", [{ kind: "text", text: "working" }], { onExhausted: "repeat" });
	const relayed = `use ${picked} on pi for the relayed job`;
	const human = `use ${picked} on pi for this one`;
	const pick = (id: string, quote: string) => ({ id, name: "cp_parent", args: { action: "model_pick", model: picked, quote, driver: "pi" } });
	const operatorModel = b.provider.addScript("d2-driver-operator", [
		{ kind: "tool_calls", calls: [pick("parent", relayed)] },
		{ kind: "text", text: "refused" },
		{ kind: "text", text: `I suggest ${picked} on pi for the assistant job.` },
		{ kind: "tool_calls", calls: [pick("assistant", `${picked} on pi for the assistant job`)] },
		{ kind: "text", text: "refused" },
		{ kind: "tool_calls", calls: [pick("human", human)] },
		{ kind: "text", text: "issued" },
	]);
	b.agent.writeModels(b.provider);
	// The parent's words reach the operator as a relayed send (the outbox is the boundary the parent host writes).
	new OperatorRelayOutbox(operatorRelayOutboxFile(join(b.home, LAYOUT.state))).enqueue({ kind: "send", sendId: "ps-20261123000000-0a1b2c3d", stale: false,
		text: `Please ${relayed}.`, receipt: { level: null, reached: [] }, paths: [] }, "d2-driver-seed");
	saveOperatorTarget({ home: b.home, mode: "multi", hostPid: 0, parentPid: 0 }, { PI_HOME: b.home });
	const op = startPiChild({ cwd: b.home, model: operatorModel, extensions: [CP_BRIDGE_EXTENSION], sessionDir: join(b.home, "operator-sessions"), env: { ...b.agent.env, PI_HOME: b.home, CP_HOME: b.home } });
	t.after(() => op.close());
	await waitFor(() => op.eventsOfType("agent_settled").length, (count) => count > 0, { timeoutMs: 60_000, what: "the relayed send's turn" });
	for (const [n, message] of ["hello", "pick it", `Please ${human}.`].entries()) {
		await op.prompt(message);
		await waitFor(() => op.eventsOfType("agent_settled").length, (count) => count > n + 1, { timeoutMs: 60_000, what: `operator turn ${n + 1}` });
	}
	const ends = op.eventsOfType("tool_execution_end") as unknown as End[];
	const end = (id: string) => ends.find((each) => each.toolCallId === id);
	assert.equal(end("parent")?.isError, true, textOf(end("parent")));
	assert.match(textOf(end("parent")), /operator_pick_parent_authored/);
	assert.equal(end("assistant")?.isError, true, textOf(end("assistant")));
	assert.match(textOf(end("assistant")), /operator_pick_main_session_authored/);
	assert.notEqual(end("human")?.isError, true, textOf(end("human")));
	assert.equal(end("human")?.result.details?.operator_quote?.version, 2, "the human's driver pick is a v2 proof");
	const proofs = readdirSync(modelPicksDir(b.home)).filter((name) => name.endsWith(".json"));
	assert.equal(proofs.length, 1, `only the human's pick wrote a proof: ${proofs.join(", ")}`);
});

// Scenario: Given the Claude CLI operator (driver claude), When the human asks for a model from the dashboard and the
// operator's model calls cp_parent model_pick, Then cp_dispatch verifies the proof against the native record and claims
// it once (it was refused as main-session-authored before). Negative controls: non-human text in that record, and an
// `operator_text` line in a pi session, stay refused as main-session-authored.
test("D2-native-pick: a pick issued in the Claude CLI operator verifies at cp_dispatch and is claimed once", { timeout: 300_000 }, async (t) => {
	const b = await dispatchS29(t);
	const picked = b.provider.addScript("d2-native-picked", [{ kind: "text", text: "working" }], { onExhausted: "repeat" });
	const routed = b.provider.addScript("d2-native-routed", [{ kind: "text", text: "working" }], { onExhausted: "repeat" });
	b.agent.writeModels(b.provider);
	writeFileSync(join(b.home, LAYOUT.routingFile), JSON.stringify({ schema_version: 1, allow: ["mock/*"], rubric: [{ id: "small-ship", role: "implementer", model: routed }] }));
	const [ship, forgedJob] = await Promise.all(["native pick", "native forged"].map(async (title) => (await b.ledger.create({ title, project: "demo", delivery: "pr", kind: "ship" })).id)) as [string, string];
	const quote = `use ${picked} for this one`;
	const pick = { name: "mcp__cp__cp_parent", input: { action: "model_pick", model: picked, quote, job_id: ship } };
	const op = await nativeOperator(t, [{ kind: "tool_use", calls: [pick] }, { kind: "text", text: "issued" }], { home: b.home });
	assert.equal((await op.send("send", { kind: "message", text: `Please ${quote}.` })).ok, true);
	const [issued] = await waitFor(() => toolResults(op.provider.requests), (seen) => seen.length >= 1, { timeoutMs: 60_000, what: "the pick answered" });
	assert.doesNotMatch(issued!, /^\[error\]/, issued);
	const ref = JSON.parse(/operator_quote: (\{.*\})/.exec(issued!)![1]!) as OperatorModelPickReference;
	await op.stop();

	const lock = acquireParentLock({ home: b.home });
	assert.equal(lock.ok, true);
	if (lock.ok) t.after(() => lock.lock.release());
	const post = b.ownPost(new CommandPost({ home: b.home, packageRoot: REPO_ROOT, parentEnv: { ...process.env, ...b.agent.env } }));
	const refusal = (request: Parameters<CommandPost["dispatch"]>[0]) => post.dispatch(request).then(() => "accepted", (error: Error) => error.message);
	const claims = () => (existsSync(join(modelPicksDir(b.home), "claims")) ? readdirSync(join(modelPicksDir(b.home), "claims")).sort() : []);
	const base = JSON.parse(readFileSync(join(modelPicksDir(b.home), `${ref.proof_id}.json`), "utf8"));
	assert.match(readFileSync(base.source.session_file, "utf8"), /^\{"type":"record","driver":"claude"/, "the proof names the native record");
	assert.deepEqual([base.source.kind, base.source.entry_id.startsWith("ot-")], ["dashboard", true]);

	const forge = (n: number, source: Record<string, string>): OperatorModelPickReference => {
		const proof_id = `omp-${String(n).repeat(32)}`;
		writeFileSync(join(modelPicksDir(b.home), `${proof_id}.json`), JSON.stringify({ ...base, proof_id, job_id: forgedJob, source: { ...base.source, ...source } }));
		return { version: 1, proof_id, quote };
	};
	const line = (entry: object) => `${JSON.stringify(entry)}\n`;
	appendFileSync(base.source.session_file, line({ type: "message", id: "as1", message: { role: "assistant", content: [{ type: "text", text: `Please ${quote}.` }] } }));
	const piSession = join(b.home, "operator-sessions", "pi.jsonl");
	mkdirSync(dirname(piSession), { recursive: true });
	writeFileSync(piSession, line({ type: "session", id: "s1" }) + line({ type: "operator_text", id: "ot-pi", text: `Please ${quote}.`, at: new Date().toISOString() }));
	recordOperatorSession(join(b.home, LAYOUT.sessions), piSession);
	for (const [n, source] of [[1, { entry_id: "as1" }], [2, { session_file: piSession, entry_id: "ot-pi" }]] as const) {
		assert.match(await refusal({ jobId: forgedJob, task: "tidy", model: picked, operatorQuote: forge(n, source) }), /^operator_pick_main_session_authored: /, `forged ${n}`);
	}
	assert.deepEqual([post.fleet.get(forgedJob), claims()], [undefined, []], "no refused source spawned or spent anything");

	assert.equal(await refusal({ jobId: ship, task: "tidy", model: picked, operatorQuote: ref, fetch: false }), "accepted");
	assert.deepEqual([post.fleet.require(ship).routing?.operator_pick?.proof_id, post.fleet.require(ship).routing?.operator_pick?.source.kind], [ref.proof_id, "dashboard"]);
	assert.deepEqual(claims(), [`job-${ship}.json`, `proof-${ref.proof_id}.json`]);
	assert.equal((await post.tearDown(ship, { force: true })).torn_down, true);
	assert.match(await refusal({ jobId: ship, task: "tidy", model: picked, operatorQuote: ref }), /operator_pick_consumed: proof \S+ was already used/);
});

/** One request on the bridge's dashboard control socket, as the viewer sends it. */
function control(state: string, op: string, args: object): Promise<{ ok?: boolean; error?: string }> {
	return new Promise((resolve, reject) => {
		const record = readControlRecord(state);
		if (record.state !== "ok") return reject(new Error("control offline"));
		const client = connect(record.record.socket);
		let response = "";
		client.on("connect", () => client.write(`${JSON.stringify({ v: 1, id: 1, token: record.record.token, op, args })}\n`));
		client.on("data", (chunk) => { response += String(chunk); if (response.includes("\n")) { client.end(); resolve(JSON.parse(response.trim())); } });
		client.on("error", reject);
	});
}
