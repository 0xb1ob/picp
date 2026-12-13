/**
 * cp-nxpu: a rubric row's default model runs unless it is unavailable or the human asks for another allowed model, and
 * each allowed model may name its own CLI (`drivers`). In-process CommandPosts on a fake-codex home
 * (tests/harness/codex-worker.ts); pi's registry is stubbed at its edge.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { CommandPost } from "../../src/command-post.ts";
import { isoTimestamp, LAYOUT, type OperatorModelPickReference } from "../../src/contracts.ts";
import type { DispatchPreview } from "../../src/dispatch.ts";
import { OBSERVATION_EVENT } from "../../src/drivers/claude-observation.ts";
import { codexAvailabilityFile, recordCodexObservation } from "../../src/native-availability.ts";
import { modelPicksDir } from "../../src/operator-model-pick.ts";
import { codexWorkerHome, FAKE_CODEX_REF } from "../harness/codex-worker.ts";
import { dispatchS29 } from "../harness/dispatch-s29.ts";
import { readFleet, readRunEvents, REPO_ROOT, treehouseAvailable, waitFor } from "../harness/index.ts";
import { seedOperatorPick } from "../harness/operator-pick.ts";

const skip = treehouseAvailable() ? false : "needs treehouse on PATH";
type H = Awaited<ReturnType<typeof codexWorkerHome>>;
type Request = Parameters<CommandPost["previewDispatch"]>[0];

/** An in-process CommandPost with fake codex on PATH; pi's registry knows every model. */
function post(t: TestContext, h: H): CommandPost {
	const saved = { PATH: process.env.PATH, CP_CODEX_HOME: process.env.CP_CODEX_HOME };
	Object.assign(process.env, h.env);
	t.after(() => {
		for (const [key, value] of Object.entries(saved)) value === undefined ? delete process.env[key] : (process.env[key] = value);
	});
	return h.b.ownPost(new CommandPost({
		home: h.b.home, packageRoot: REPO_ROOT, holdsParentLock: () => true, parentEnv: { ...process.env, ...h.b.agent.env, ...h.env },
		modelRegistry: () => ({ find: (provider: string, id: string) => ({ provider, id }), hasConfiguredAuth: () => true }),
	}));
}
const preview = async (p: CommandPost, request: Request): Promise<DispatchPreview & { tool_error?: string }> => {
	try {
		return (await p.previewDispatch(request)) as DispatchPreview;
	} catch (error) {
		return { tool_error: (error as Error).message } as DispatchPreview & { tool_error: string };
	}
};
const facts = (p: DispatchPreview & { tool_error?: string }) =>
	p.tool_error ?? (p.decision ? [p.decision.model, p.decision.driver ?? "pi", p.decision.chosen_as, p.decision.chosen_reason].join(" ") : `${p.error ?? p.line}`);

// Scenario: Given an Auto codex row allowing a pi model pinned to pi, and a codex row allowing it with no CLI,
//   Then the default runs as Default; when it is unavailable the allowed model runs on pi as Failover; the human's pick
//   runs on pi as Human request (a parent driver beside it and a pick on the codex row refuse), also with codex
//   unchecked; a stray `drivers` key refuses the load, and a launch records chosen_as.
test("allowed models: default first, failover in order, per-model CLI for picks and an unchecked CLI", { skip, timeout: 300_000 }, async (t) => {
	const h = await codexWorkerHome(t);
	const piModel = h.b.provider.addScript(`allowed-pi-${Math.random().toString(36).slice(2, 8)}`, Array.from({ length: 6 }, () => ({ kind: "text" as const, text: "idle" })));
	const rows = (entry: Record<string, unknown> = {}) => JSON.stringify({ schema_version: 1, allow: ["mock/*", FAKE_CODEX_REF], rubric: [
		{ id: "entry", role: "planner", scope: ["S"], model: FAKE_CODEX_REF, fallbacks: [piModel], drivers: { [piModel]: "pi" }, ...entry },
		{ id: "bare", role: "planner", scope: ["L"], model: FAKE_CODEX_REF, fallbacks: [piModel], driver: "codex" },
	] });
	writeFileSync(join(h.b.home, LAYOUT.routingFile), rows());
	mkdirSync(join(h.b.home, LAYOUT.state), { recursive: true });
	// The journal line stands in for a home that already ran worker-clis-v1, which would otherwise pin Auto rows to pi.
	writeFileSync(join(h.b.home, LAYOUT.routingMigrationsFile), `${JSON.stringify({ migration: "worker-clis-v1", at: isoTimestamp(), outcome: "covered" })}\n`);
	const [first, second, picked, refused, launched] = await Promise.all([h.job(), h.job(), h.job(), h.job(), h.job()]);
	const S = { task: "Report.", scope: "S" as const };

	// A2: no model asked, the default runs on its CLI.
	assert.equal(facts(await preview(post(t, h), { jobId: first.id, ...S })), `${FAKE_CODEX_REF} codex default `);
	// A3: the default unavailable -> the allowed model, on the CLI its entry names.
	const limit = (on: boolean) => on
		? assert.ok(recordCodexObservation(h.b.home, { type: OBSERVATION_EVENT, kind: "limit", reached: "usageLimitExceeded", observed_at: Date.now(), resets_at: Date.now() + 3_600_000 }))
		: rmSync(codexAvailabilityFile(h.b.home), { force: true });
	limit(true);
	const failover = await preview(post(t, h), { jobId: second.id, ...S });
	limit(false);
	assert.equal(facts(failover), `${piModel} pi failover availability`);
	// A5: the human's pick of an allowed model runs on that model's CLI; on a codex row without one it refuses with the remedy.
	const quote = seedOperatorPick(h.b.home, piModel, { jobId: picked.id });
	assert.equal(facts(await preview(post(t, h), { jobId: picked.id, ...S, model: piModel, operatorQuote: quote })), `${piModel} pi human_request `);
	// The pick's CLI is its entry's; a parent's driver beside the same v1 quote is still a parent's choice.
	assert.match(facts(await preview(post(t, h), { jobId: picked.id, ...S, model: piModel, operatorQuote: quote, driver: "codex" })),
		/configured to run on pi \(rule entry\), and a parent's driver choice is not an override/);
	const bare = seedOperatorPick(h.b.home, piModel, { jobId: refused.id });
	assert.match(facts(await preview(post(t, h), { jobId: refused.id, task: "Report.", scope: "L", model: piModel, operatorQuote: bare })),
		/set this model's CLI to pi in Settings → Model routing/);
	// An explicit model the parent names is Configured.
	assert.equal(facts(await preview(post(t, h), { jobId: first.id, ...S, model: FAKE_CODEX_REF })), `${FAKE_CODEX_REF} codex configured explicit model`);
	// A3: the Codex CLI unchecked -> the Auto default moves to pi, and the pinned allowed model stays reachable on pi.
	writeFileSync(h.nativeFile, JSON.stringify({}));
	assert.equal(facts(await preview(post(t, h), { jobId: first.id, ...S })), `${FAKE_CODEX_REF} pi default `);
	const late = seedOperatorPick(h.b.home, piModel, { jobId: second.id });
	assert.equal(facts(await preview(post(t, h), { jobId: second.id, ...S, model: piModel, operatorQuote: late })), `${piModel} pi human_request `);
	writeFileSync(h.nativeFile, JSON.stringify({ codex_research: true }));

	// A1: a `drivers` key outside the row's fallbacks is refused at load.
	writeFileSync(join(h.b.home, LAYOUT.routingFile), rows({ drivers: { "mock/other": "pi" } }));
	assert.match(facts(await preview(post(t, h), { jobId: first.id, ...S })), /rubric row entry: every `drivers` key must be one of that row's `fallbacks`/);
	writeFileSync(join(h.b.home, LAYOUT.routingFile), rows());

	// A8: a launched failover records chosen_as on its fleet row and its routing_resolved event.
	limit(true);
	writeFileSync(join(h.b.agent.path, "models.json"), JSON.stringify(h.b.provider.modelsJson()));
	await post(t, h).dispatch({ jobId: launched.id, ...S });
	const record = (await waitFor(() => readFleet(h.b.home).jobs.find((each) => each.job_id === launched.id), Boolean, { timeoutMs: 60_000, what: "the fleet row" }))!;
	assert.deepEqual([record.worker.model, record.routing?.driver, record.routing?.chosen_as], [piModel, "pi", "failover"]);
	assert.equal(record.routing?.chosen_reason, failover.decision?.chosen_reason);
	const resolved = readRunEvents(h.b.home, launched.id).find((event) => event.type === "routing_resolved")?.payload as Record<string, unknown>;
	assert.deepEqual([resolved.chosen_as, resolved.chosen_reason], ["failover", failover.decision?.chosen_reason]);
	// A6: the shipped template carries no `drivers`, so an existing routing.json needs no rewrite.
	assert.doesNotMatch(readFileSync(join(REPO_ROOT, "defaults/routing.default.json"), "utf8"), /"drivers"/);
});

// PR-2 Scenario: Given rule implementer-default (default D, allowed Astra pinned to pi) and a real parent, Then Astra the
//   parent names alone is refused on cp_dispatch, its preview, an armed dispatch and cp_ask; D named runs as Default; the
//   human's pick runs Astra as Human request and a relaunch replays it; a parent-authored proof or a parent's driver
//   refuses. Mock models on a pi-only home stand in for opus-5-5 and Astra.
test("human choice: a non-default model the parent names runs only on the human's pick", { skip, timeout: 300_000 }, async (t) => {
	const b = await dispatchS29(t);
	const idle = [{ kind: "text" as const, text: "idle" }];
	const def = b.provider.addScript("pr2-default", idle, { onExhausted: "repeat" });
	const astra = b.provider.addScript("pr2-astra", idle, { onExhausted: "repeat" });
	writeFileSync(join(b.home, LAYOUT.routingFile), JSON.stringify({ schema_version: 1, allow: ["mock/*"], rubric: [
		{ id: "implementer-default", role: "implementer", model: def, fallbacks: [astra], drivers: { [astra]: "pi" } },
		{ id: "planner-default", role: "planner", model: def },
	] }));
	const job = async () => (await b.ledger.create({ title: "pr2", project: "demo", delivery: "local", kind: "ship" })).id;
	const [refused, armed, blocker, named, picked, parentPick] = [await job(), await job(), await job(), await job(), await job(), await job()];
	await b.ledger.addDep(armed, blocker);
	const quote = seedOperatorPick(b.home, astra, { jobId: picked });
	const proof = (ref: OperatorModelPickReference) => join(modelPicksDir(b.home), `${ref.proof_id}.json`);
	const base = seedOperatorPick(b.home, astra, { jobId: parentPick });
	const forged = { ...base, proof_id: `omp-${"7".repeat(32)}` };
	const original = JSON.parse(readFileSync(proof(base), "utf8"));
	writeFileSync(proof(forged), JSON.stringify({ ...original, proof_id: forged.proof_id, source: { ...original.source, session_file: join(b.home, LAYOUT.sessions, "cp-parent.jsonl") } }));
	const dispatch = (args: Record<string, unknown>) => ({ kind: "tool_calls" as const, calls: [{ name: "cp_dispatch", args: { task: "Do it.", ...args } }] });
	const ends = await b.run([
		dispatch({ job_id: refused, model: astra }),
		dispatch({ job_id: refused, model: astra, dry_run: true }),
		dispatch({ job_id: armed, model: astra }),
		{ kind: "tool_calls", calls: [{ name: "cp_ask", args: { project: "demo", question: "What does the README say?", model: astra } }] },
		dispatch({ job_id: named, model: def }),
		dispatch({ job_id: parentPick, model: astra, operator_quote: forged }),
		dispatch({ job_id: parentPick, model: astra, operator_quote: base, driver: "codex" }),
		dispatch({ job_id: picked, model: astra, operator_quote: quote }),
	]);
	const said = ends.map((end) => [end.isError === true, JSON.stringify(end.result)] as const);
	const refusal = (model: string) => new RegExp(`model_not_human_requested: ${model} is allowed for implementer \\(rule implementer-default\\) only when the human ` +
		`requests it: ask them to run cp_parent model_pick, then pass operator_quote — or omit model to use the default ${def}\\.`);
	// B1/B2: dispatch, preview, arming and cp_ask all refuse; the preview reports it, and nothing is armed or started.
	for (const at of [0, 1, 2]) assert.match(said[at]![1], refusal(astra), `call ${at}`);
	assert.equal(said[3]![0], true, said[3]![1]);
	assert.match(said[3]![1], new RegExp(`model_not_human_requested: ${astra} is allowed for planner`));
	assert.equal(existsSync(join(b.home, LAYOUT.armedDispatchFile)) ? JSON.parse(readFileSync(join(b.home, LAYOUT.armedDispatchFile), "utf8")).entries.length : 0, 0);
	// B5: a parent-authored proof and a parent's driver are refused as before.
	assert.match(said[5]![1], /operator_pick_parent_authored/);
	assert.match(said[6]![1], /a parent's driver choice is not an override/);
	// B3/B4: the default named runs as Default; the human's pick runs Astra on pi as Human request.
	const row = (id: string) => waitFor(() => readFleet(b.home).jobs.find((each) => each.job_id === id), Boolean, { timeoutMs: 60_000, what: `${id}'s fleet row` });
	const facts = (record: Awaited<ReturnType<typeof row>>) => [record?.worker.model, record?.routing?.driver ?? "pi", record?.routing?.chosen_as];
	assert.deepEqual(facts(await row(named)), [def, "pi", "default"]);
	assert.deepEqual(facts(await row(picked)), [astra, "pi", "human_request"]);
	assert.equal(readFleet(b.home).jobs.some((each) => each.job_id === refused), false, "a refusal spawns nothing");
	await b.closeParents();
	// B4: a relaunch the parent asks with the same model and no quote replays the pick.
	const p = b.ownPost(new CommandPost({ home: b.home, packageRoot: REPO_ROOT, holdsParentLock: () => true, parentEnv: { ...process.env, ...b.agent.env } }));
	await p.tearDown(picked, { force: true });
	execFileSync("git", ["-C", b.clone, "branch", "-D", picked], { stdio: "ignore" });
	await p.dispatch({ jobId: picked, task: "Again.", model: astra, modelFrom: "parent", fetch: false });
	assert.deepEqual(facts(p.fleet.get(picked)), [astra, "pi", "human_request"]);
});
