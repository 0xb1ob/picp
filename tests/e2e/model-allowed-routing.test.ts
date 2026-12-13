/**
 * cp-nxpu: a rubric row's default model runs unless it is unavailable or the human asks for another allowed model, and
 * each allowed model may name its own CLI (`drivers`). In-process CommandPosts on a fake-codex home
 * (tests/harness/codex-worker.ts); pi's registry is stubbed at its edge.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { CommandPost } from "../../src/command-post.ts";
import { isoTimestamp, LAYOUT } from "../../src/contracts.ts";
import type { DispatchPreview } from "../../src/dispatch.ts";
import { OBSERVATION_EVENT } from "../../src/drivers/claude-observation.ts";
import { codexAvailabilityFile, recordCodexObservation } from "../../src/native-availability.ts";
import { codexWorkerHome, FAKE_CODEX_REF } from "../harness/codex-worker.ts";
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
