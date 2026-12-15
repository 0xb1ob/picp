import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { CommandPost } from "../../src/command-post.ts";
import { LAYOUT, paths, SCHEMA_VERSION } from "../../src/contracts.ts";
import { featureForJob } from "../../src/feature-plan.ts";
import {
	COMMAND_POST_EXTENSION, createAgentDir, createScratchHome, createScratchLedger, createScratchRepo, enableTreehouse,
	git, MockProvider, REPO_ROOT, startPiChild, treehouseAvailable, waitFor,
} from "../harness/index.ts";

const task = "Build the frontend and backend for the new activity feed.";
const skip = treehouseAvailable() ? false : "requires treehouse";

async function setup(t: TestContext, options: { cap?: number; parallel?: number; named?: boolean; risk?: "high" } = {}) {
	const home = createScratchHome();
	const repo = createScratchRepo({ name: "demo", branch: "trunk" });
	const provider = await MockProvider.start();
	const worker = provider.addScript("feature-worker", [{ kind: "text", text: "ready" }], { onExhausted: "repeat" });
	const agent = createAgentDir({ provider });
	const ledger = createScratchLedger({ home: home.path, knownProjects: ["demo"] });
	mkdirSync(join(home.path, LAYOUT.data), { recursive: true });
	writeFileSync(join(home.path, LAYOUT.routingFile), JSON.stringify({
		schema_version: SCHEMA_VERSION, allow: ["mock/*"],
		rubric: ["planner", "implementer"].map(role => ({ id: role, role, model: worker })),
	}));
	const post = new CommandPost({ home: home.path, packageRoot: REPO_ROOT, parentEnv: { ...process.env, ...agent.env } });
	await post.registry.register({ name: "demo", clone_url: repo.remote!, delivery: "pr" });
	const clone = post.registry.pathOf("demo");
	execFileSync("git", ["clone", "--quiet", repo.remote!, clone]);
	const pool = treehouseAvailable() ? enableTreehouse(clone) : undefined;
	t.after(async () => {
		await post.shutdown();
		await provider.stop();
		agent.cleanup();
		pool?.cleanup();
		ledger.cleanup();
		repo.cleanup();
		home.cleanup();
	});
	const owner = await post.ledger().create({ title: "Activity feed", project: "demo", kind: "ship", delivery: "pr", description: task, risk: options.risk });
	const grant = post.mandates.issue({
		projects: ["demo"], objective: task, ...(options.named ? { job_ids: [owner.id] } : {}),
		expiry: "2099-01-01T00:00:00Z", spend_cap: { usd: 100, tokens: 10_000_000 },
		job_cap: options.cap ?? 5, dispatch_parallelism: options.parallel ?? 2, ask_on: ["risk:high"],
	});
	return { owner, post, provider, agent, grant, clone };
}

test("a parent can classify a small request and record a two-job plan once without a planning model", async t => {
	const { owner, post, provider, agent, grant, clone } = await setup(t, { named: true, parallel: 1 });
	const plan = { action: "plan", job_id: owner.id };
	const model = provider.addScript("feature-parent", [
		{ kind: "tool_calls", calls: [{ name: "cp_pipeline", args: { action: "classify", task: "Fix one typo." } }] },
		{ kind: "tool_calls", calls: [{ name: "cp_pipeline", args: plan }] },
		{ kind: "tool_calls", calls: [{ name: "cp_pipeline", args: plan }] },
		{ kind: "text", text: "recorded" },
	]);
	agent.writeModels(provider);
	const child = startPiChild({ cwd: post.home, model, env: { ...agent.env, CP_HOME: post.home }, extensions: [COMMAND_POST_EXTENSION] });
	try {
		await child.prompt("classify and plan");
		await child.waitForSettled(60_000);
		const calls = child.eventsOfType("tool_execution_end").filter(e => e.toolName === "cp_pipeline");
		assert.equal(calls.length, 3);
		for (const event of calls) assert.ok(!event.isError, JSON.stringify(event.result));
		assert.match(JSON.stringify(calls[0]!.result), /"strategy":"single"/);
		assert.match(JSON.stringify(calls[2]!.result), /"replay":true/);
	} finally { await child.close(); }
	const { manifest } = featureForJob(post.home, owner.id)!;
	assert.equal(manifest.strategy, "collaborative");
	assert.equal(manifest.target, "trunk");
	assert.equal(manifest.base_sha, git(clone, "rev-parse", "HEAD"));
	assert.deepEqual(manifest.members.map(m => m.role), ["contributor", "lead"]);
	const contributor = manifest.members[0]!.job_id;
	assert.deepEqual((await post.ledger().ready()).map(job => job.id), [contributor]);
	assert.deepEqual(post.mandates.require(grant.id).job_ids, [owner.id, contributor]);
	assert.equal(post.ledger().read().jobs.length, 2);
	assert.equal(provider.requests("feature-worker").length, 0);
	await assert.rejects(post.dispatch({ jobId: contributor, task: "Ignore agreement" }), /immutable feature/);
	await assert.rejects(post.dispatch({ jobId: owner.id }), /blocked by/);
	await assert.rejects(post.ledger().removeDep(owner.id, contributor), /feature dependency/);
});

test("the single PR owner cannot be a prerequisite for its own contributor", async t => {
	const { post, owner } = await setup(t);
	for (const edge of [{ depends_on: ["api"] }, { inputs: [{ from: "api", output: "schema" }] }]) {
		await assert.rejects(post.pipeline().plan({ jobId: owner.id, feature: {
			feature: "Feed", owner: "api", strategy: "collaborative", delivery: "single_pr",
			acceptance: ["Render activity"], interfaces: ["Feed"], members: [
				{ slice_id: "api", responsibility: "API", outputs: [{ name: "schema", path: "schema.json", format: "json" }] },
				{ slice_id: "web", responsibility: "UI", ...edge },
			],
		} }), /cannot depend on the final delivery owner/);
	}
	assert.deepEqual(post.ledger().read().jobs.map(j => j.id), [owner.id]);
});

test("job cap keeps automatic work single and escalates an explicit split exactly once", async t => {
	const { owner, post } = await setup(t, { cap: 1 });
	const runner = post.pipeline();
	assert.equal((await runner.plan({ jobId: owner.id })).strategy, "single");
	for (let i = 0; i < 2; i++) await assert.rejects(runner.plan({ jobId: owner.id, workers: 2 }), /cp_decide es-/);
	assert.equal(post.escalations.list({ jobId: owner.id, kind: "scope_expansion" }).length, 1);
	assert.equal(post.ledger().read().jobs.length, 1);
	assert.equal(post.fleet.read().jobs.length, 0);
});

test("a split respects one worker and checks high risk even on the contributor", { skip }, async t => {
	const { owner, post } = await setup(t, { risk: "high" });
	const runner = post.pipeline();
	assert.equal((await runner.plan({ jobId: owner.id, workers: 1 })).strategy, "single");
	await runner.plan({ jobId: owner.id, workers: 2 });
	const { manifest } = featureForJob(post.home, owner.id)!;
	assert.deepEqual((await post.ledger().ready()).map(job => job.id).sort(), manifest.members.map(m => m.job_id).sort());
	const contributor = manifest.members.find(m => m.role === "contributor")!;
	await assert.rejects(post.dispatch({ jobId: contributor.job_id, risk: "low" }), /risk:high/);
	assert.equal(post.fleet.read().jobs.length, 0);
});

test("a pipeline planner receives the roster, replay reuses jobs, and direct contributor dispatch cannot bypass approval", { skip }, async t => {
	const { post } = await setup(t);
	const request = { title: "Feed pipeline", task, project: "demo", base: "trunk" };
	const { manifest, research_id } = await post.startPipeline(request);
	assert.ok(manifest);
	assert.match(readFileSync(join(post.home, paths.briefFile(research_id)), "utf8"), new RegExp(manifest.digest));
	assert.equal(post.fleet.get(research_id)?.base, "trunk");
	const contributor = manifest.members.find(m => m.role === "contributor")!;
	await assert.rejects(post.dispatch({ jobId: contributor.job_id }), /approved checkpoint/);
	await assert.rejects(post.startPipeline(request), /already started/);
	assert.equal(post.ledger().read().jobs.length, 4);
	assert.equal(post.fleet.read().jobs.length, 1);
});

test("dispatch hands off only verified committed output and refuses missing or unaccepted producers", { skip }, async t => {
	const { post, owner, provider, clone, agent } = await setup(t);
	await post.pipeline().plan({ jobId: owner.id, feature: {
		feature: "Activity feed", strategy: "collaborative", delivery: "single_pr", owner: "web",
		interfaces: ["Activity"], acceptance: ["Render the API output."],
		members: [
			{ slice_id: "api", responsibility: "Publish schema", paths: ["response.json"], outputs: [
				{ name: "schema", path: "response.json", format: "json", schema: {
					type: "object", required: ["cursor"], properties: { cursor: { type: "integer" } }, additionalProperties: false,
				} },
			] },
			{ slice_id: "web", responsibility: "Consume schema", inputs: [{ from: "api", output: "schema" }] },
		],
	} });
	const { manifest } = featureForJob(post.home, owner.id)!;
	const id = manifest.members.find(m => m.slice_id === "api")!.job_id;
	await assert.rejects(post.dispatch({ jobId: owner.id }), /blocked by/);
	const model = provider.addScript("produce-schema", [
		{ kind: "tool_calls", calls: [{ name: "bash", args: { command:
			"echo '{\"cursor\":42}' > response.json && git add response.json && git commit -qm schema && git push -q origin " + id } }] },
		{ kind: "tool_calls", calls: [{ name: "report_result", args: () => ({
			job_id: id, kind: "ship", status: "done", summary: "Published schema", branch: id,
			head_sha: git(post.fleet.get(id)!.worktree, "rev-parse", "HEAD"),
		}) }] },
		{ kind: "text", text: "done" },
	]);
	agent.writeModels(provider);
	const routingFile = join(post.home, LAYOUT.routingFile);
	const routing = JSON.parse(readFileSync(routingFile, "utf8"));
	routing.rubric[1].fallbacks = [model];
	writeFileSync(routingFile, JSON.stringify(routing));
	assert.equal((await post.dispatch({ jobId: id, model })).state, "dispatched");
	await waitFor(() => post.fleet.get(id), r => r?.phase === "held", { timeoutMs: 30_000, what: "schema report" });
	const closed = await post.tearDown(id);
	assert.ok(closed.torn_down, JSON.stringify(closed));
	git(clone, "fetch", "origin", id);
	const head = git(clone, "rev-parse", "FETCH_HEAD");
	git(clone, "push", "origin", "--delete", id);
	await assert.rejects(post.dispatch({ jobId: owner.id }), /missing or moved output branch/);
	assert.equal(post.fleet.get(owner.id), undefined);
	git(clone, "push", "origin", head + ":refs/heads/" + id);
	assert.equal((await post.dispatch({ jobId: owner.id })).state, "dispatched");
	const brief = readFileSync(join(post.home, paths.briefFile(owner.id)), "utf8");
	assert.ok(brief.includes(head));
	assert.equal(readFileSync(brief.split("\n").find(line => line.endsWith("/derived.api.schema"))!, "utf8"), '{"cursor":42}\n');
});
