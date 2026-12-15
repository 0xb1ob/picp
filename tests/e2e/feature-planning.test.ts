import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { CommandPost } from "../../src/command-post.ts";
import { LAYOUT, paths, SCHEMA_VERSION } from "../../src/contracts.ts";
import { workspaceReceiptPath } from "../../src/workspace.ts";
import { assertFeatureIntegrated, readIntegration, verifyForPublication } from "../../src/feature-integration.ts";
import { type ScriptStep } from "../harness/index.ts";
import { codexWorkerHome, FAKE_CODEX_REF } from "../harness/codex-worker.ts";
import { nativeWorkerHome, NATIVE } from "../harness/native-worker.ts";
import { toolResults, FAKE_NATIVE_MODEL } from "../harness/claude-mock-provider.ts";
import { fakePrompts, fakeThreads } from "../harness/codex-mock.ts";
import { renderEvents } from "../../src/watch.ts";
import { readContribution } from "../../src/feature-outputs.ts";
import { readWorkerTranscript } from "../../src/viewer/sessions-view.ts";
import { featureForJob } from "../../src/feature-plan.ts";
import {
	COMMAND_POST_EXTENSION, createAgentDir, createScratchHome, createScratchLedger, createScratchRepo, enableTreehouse,
	git, MockProvider, readRunEvents, readRunStatus, REPO_ROOT, routeDriver, startPiChild, treehouseAvailable, waitFor,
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
	const post = new CommandPost({ home: home.path, packageRoot: REPO_ROOT, holdsParentLock: () => true, parentEnv: { ...process.env, ...agent.env } });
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
	const root = join(post.home, LAYOUT.state, "..");
	const backup = join(root, "before-collaboration-v1", "runtime", "jobs.json");
	assert.equal(JSON.parse(readFileSync(backup, "utf8")).jobs.length, 1, "the pre-upgrade ledger precedes planning");
	assert.equal(JSON.parse(readFileSync(join(root, "collaboration-version.json"), "utf8")).format, 1);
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

test("a recorded single PR cannot acquire a dependency on the lead through another job", async t => {
	const { post, owner } = await setup(t);
	await post.pipeline().plan({ jobId: owner.id });
	const { manifest } = featureForJob(post.home, owner.id)!;
	const contributor = manifest.members.find(m => m.role === "contributor")!.job_id;
	const ledger = post.ledger();
	const other = await ledger.create({ title: "External prerequisite", project: "demo", kind: "research", delivery: "local" });
	await ledger.addDep(contributor, other.id);
	await assert.rejects(ledger.addDep(other.id, owner.id), /unplanned feature dependency/);
	await assert.rejects(ledger.addDep(contributor, owner.id), /unplanned feature dependency/);
	assert.deepEqual((await ledger.show(other.id)).blocked_by, []);
	assert.deepEqual((await ledger.show(contributor)).blocked_by, [other.id]);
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
			"echo '{\"cursor\":42}' > response.json && git add response.json && git commit -qm schema" } }] },
		{ kind: "tool_calls", calls: [{ name: "cp_finish_slice", args: {} }] },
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

const finish: ScriptStep = { kind: "tool_calls", calls: [{ name: "cp_finish_slice", args: {} }] };
const pause: ScriptStep = { kind: "text", text: "slice complete" };
const shell = (command: string): ScriptStep => ({ kind: "tool_calls", calls: [{ name: "bash", args: { command } }] });
const change = (name: string, file = name + ".txt") => shell(`echo ${name} > ${file} && git add ${file} && git commit -qm ${name}`);

async function featureDelivery(t: TestContext, count: number, serial: boolean, conflict = false, dedicated = false, publish = false) {
	const { owner, post, provider, agent, clone } = await setup(t, { cap: count + 1, parallel: serial ? 1 : 2 });
	await post.pipeline().plan({ jobId: owner.id, feature: {
		feature: "Activity feed", strategy: "collaborative", delivery: "single_pr", owner: "lead", dedicated,
		interfaces: ["Stable feed contract"], acceptance: ["Verify all slices."],
		members: [{ slice_id: "lead",
			...(publish ? { paths: ["lead.txt"], outputs: [{name: "summary", path: "lead.txt", format: "file" as const}] } : {}),
			responsibility: dedicated ? "Integrate the feed" : "Implement API and combine" },
			...Array.from({ length: count }, (_, i) => ({ slice_id: "ui" + i, ...(publish ? { paths: ["ui" + i + ".txt"] } : {}), responsibility: "Feed view " + i }))],
	} });
	const { manifest } = featureForJob(post.home, owner.id)!;
	const contributors = manifest.members.filter(m => m.role === "contributor");
	const url = "https://github.com/example/demo/pull/1";
	const fixture = join(post.home, "fake-forge");
	const create = join(fixture, "gh");
	if (publish) {
		mkdirSync(fixture);
		writeFileSync(create, "#!/bin/sh\nprintf '%s\\n' \"$*\" >> " + JSON.stringify(join(fixture, "calls")) + "\necho " + url + "\n", { mode: 0o700 });
	}
	const publishSteps: ScriptStep[] = publish ? [
		shell("git push -qu origin HEAD && " + JSON.stringify(create) + " pr create --draft --base trunk --head " + owner.id),
		{ kind: "tool_calls", calls: [{ name: "report_result", args: () => ({
			job_id: owner.id, kind: "ship", status: "done", summary: "Published feed", branch: owner.id, pr_url: url,
			head_sha: git(post.fleet.require(owner.id).worktree, "rev-parse", "HEAD"),
		}) }] },
	] : [];
	const leadSteps: ScriptStep[] = [
		...(dedicated ? [] : [change("lead")]), finish, pause,
		...(conflict ? [shell("echo resolved > lead.txt && git add lead.txt && git commit -qm resolved"), finish, pause] : []),
		...publishSteps, { kind: "text", text: "combined" },
	];
	const lead = provider.addScript("lead", leadSteps, { onExhausted: "repeat" });
	const producers = contributors.map(({ job_id, slice_id }) => provider.addScript(slice_id, [
		change(slice_id, conflict && slice_id === "ui0" ? "lead.txt" : undefined), finish,
		{ kind: "tool_calls", calls: [{ name: "report_result", args: () => ({
			job_id, kind: "ship", status: "done", summary: "Published changes", branch: job_id,
			head_sha: git(post.fleet.require(job_id).worktree, "rev-parse", "HEAD"),
		}) }] }, pause,
	]));
	agent.writeModels(provider);
	const routingFile = join(post.home, LAYOUT.routingFile);
	const routing = JSON.parse(readFileSync(routingFile, "utf8"));
	routing.rubric[1].fallbacks = [lead, ...producers];
	writeFileSync(routingFile, JSON.stringify(routing));
	const startOwner = async () => {
		await post.dispatch({ jobId: owner.id, model: lead });
		const initial = post.fleet.require(owner.id);
		if (!serial) {
			await waitFor(() => post.fleet.require(owner.id), r => r.phase === "awaiting_contributions" && !!r.worker.exited_at,
				{ timeoutMs: 20_000, what: "observed lead park" });
			assert.equal(post.fleet.require(owner.id).reported_at, undefined);
			assert.equal(post.manager.get(owner.id), undefined);
			assert.equal((await post.tearDown(owner.id)).torn_down, false);
			await assert.rejects(post.dispatch({ jobId: owner.id }), /waiting|exists|lease/);
			await post.reconcile();
		}
		return initial;
	};
	const produce = async (index: number) => {
		const id = contributors[index]!.job_id;
		assert.equal((await post.dispatch({ jobId: id, model: producers[index] })).state, "dispatched");
		await waitFor(() => post.fleet.get(id), r => r?.phase === "held", { timeoutMs: 20_000, what: `${id} report` });
		const job = post.fleet.require(id);
		const head = git(job.worktree, "rev-parse", "HEAD");
		const closed = await post.tearDown(id);
		assert.ok(closed.torn_down, JSON.stringify(closed));
		return { id, head, worktree: job.worktree };
	};
	return { owner, post, contributors, startOwner, produce, clone };
}

for (const [count, serial, conflict, dedicated] of [[1, false, false, false], [2, true, false, true], [3, false, true, false]] as const) {
	test(`one PR with ${count} contributor(s), serial=${serial}, conflict=${conflict}, dedicated=${dedicated}`, { skip, timeout: 120_000 }, async t => {
		const { owner, post, startOwner, produce } = await featureDelivery(t, count, serial, conflict, dedicated);
		if (count === 1) await post.registry.update("demo", { workspace: {
			contribution_validate: [[process.execPath, "-e", "require('fs').readFileSync('ui0.txt')"]],
			validate: [[process.execPath, "-e", "for(const f of ['lead.txt','ui0.txt']) require('fs').readFileSync(f)"]],
		} });
		const before = serial ? undefined : await startOwner();
		const produced = [];
		for (let i = 0; i < count; i++) produced.push(await produce(i));
		const initial = before ?? await startOwner();
		await waitFor(() => readRunEvents(post.home, owner.id), events =>
			events.filter(e => e.type === "feature_resume").length >= (conflict ? 2 : 1) || events.some(e => e.type === "feature_blocked"),
			{ timeoutMs: 35_000, what: "lead reactivation" });
		const events = readRunEvents(post.home, owner.id).filter(e => e.type.startsWith("feature_"));
		assert.ok(!events.some(e => e.type === "feature_blocked"), JSON.stringify(events));
		assert.ok(readIntegration(post.home, owner.id)?.combined, JSON.stringify(events));
		const current = post.fleet.require(owner.id);
		assert.equal(current.worktree, initial.worktree);
		assert.equal(current.lease_id, initial.lease_id);
		assert.equal(current.worker.session_file, initial.worker.session_file);
		assert.equal(current.reported_at, undefined);
		for (const c of produced) {
			if (!serial) assert.notEqual(c.worktree, current.worktree);
			git(current.worktree, "merge-base", "--is-ancestor", c.head, "HEAD");
		}
		assert.equal(post.fleet.read().jobs.length, count + 1);
		const combined = git(current.worktree, "rev-parse", "HEAD");
		await assertFeatureIntegrated(post.home, post.fleet, owner.id, current.worktree, combined);
		await assert.rejects(assertFeatureIntegrated(post.home, post.fleet, owner.id, current.worktree, produced[0]!.head), /missing exact/);
		if (count === 1) {
			const contributor = produced[0]!;
			const step = workspaceReceiptPath({ home: post.home, jobId: contributor.id }, "contribution_validate");
			const check = JSON.parse(readFileSync(step, "utf8"));
			assert.equal(check.phase, "contribution_validate");
			assert.equal(check.head, contributor.head);
			assert.equal(check.outcome, "passed");
			const validation = workspaceReceiptPath({ home: post.home, jobId: owner.id }, "validate");
			await verifyForPublication(post.home, post.fleet, owner.id, current.worktree, combined);
			const receipt = JSON.parse(readFileSync(validation, "utf8"));
			assert.equal(receipt.outcome, "passed");
			const expired = JSON.stringify({ ...receipt, head: initial.branch });
			writeFileSync(validation, expired);
			await assert.rejects(verifyForPublication(post.home, post.fleet, owner.id, current.worktree, combined), /cp_finish_slice/);
			assert.equal(readFileSync(validation, "utf8"), expired);
		}
		if (conflict) assert.equal(readFileSync(join(current.worktree, "lead.txt"), "utf8").trim(), "resolved");
	});
}

test("two implementers deliver one combined draft with disjoint paths and a lead output", { skip, timeout: 90_000 }, async t => {
	const { owner, post, startOwner, produce } = await featureDelivery(t, 1, false, false, false, true);
	const initial = await startOwner();
	const contributor = await produce(0);
	await waitFor(() => post.fleet.require(owner.id), r => r.phase === "held", { timeoutMs: 30_000, what: "combined accepted report" });
	const lead = post.fleet.require(owner.id);
	assert.equal(readFileSync(join(post.home, "fake-forge", "calls"), "utf8").trim(), "pr create --draft --base trunk --head " + owner.id);
	assert.equal(lead.receipts?.filter(r => r.kind === "pr").length, 1);
	assert.equal(post.fleet.require(contributor.id).receipts?.some(r => r.kind === "pr") ?? false, false);
	const head = git(initial.worktree, "rev-parse", "HEAD");
	git(initial.worktree, "merge-base", "--is-ancestor", contributor.head, head);
	assert.equal(git(initial.worktree, "show", head + ":lead.txt"), "lead");
	assert.equal(git(initial.worktree, "show", head + ":ui0.txt"), "ui0");
	assert.equal((await post.ledger().show(owner.id)).status, "in_progress");
	await post.reconcile();
	assert.equal(readFileSync(join(post.home, "fake-forge", "calls"), "utf8").trim().split("\n").length, 1);
});

test("a missing contribution keeps the lead parked until restart observes the verified tip", { skip, timeout: 90_000 }, async t => {
	const { owner, post, startOwner, produce, clone } = await featureDelivery(t, 2, false);
	const initial = await startOwner();
	const first = await produce(0);
	git(clone, "push", "origin", "--delete", first.id);
	await produce(1);
	const events = () => readRunEvents(post.home, owner.id);
	await waitFor(events, rows => rows.some(e => e.type === "feature_blocked"), { timeoutMs: 20_000, what: "blocked integration" });
	assert.equal(post.fleet.require(owner.id).phase, "awaiting_contributions");
	assert.equal(readIntegration(post.home, owner.id), undefined);
	assert.equal(post.manager.get(owner.id), undefined);
	git(clone, "push", "origin", first.head + ":refs/heads/" + first.id);
	await post.reconcile();
	await waitFor(events, rows => rows.some(e => e.type === "feature_resume"), { timeoutMs: 20_000, what: "recovered owner" });
	await post.reconcile();
	assert.equal(events().filter(e => e.type === "feature_resume").length, 1);
	assert.equal(post.fleet.require(owner.id).lease_id, initial.lease_id);
	git(initial.worktree, "merge-base", "--is-ancestor", first.head, "HEAD");
});

async function planPeers(post: CommandPost) {
	const home = post.home;
	const owner = await post.ledger().create({ title: "Feed", project: "demo", kind: "ship", delivery: "pr", description: task });
	const grant = post.mandates.issue({
		projects: ["demo"], objective: task, expiry: "2099-01-01T00:00:00Z", spend_cap: { usd: 100, tokens: 10_000_000 },
		job_cap: 3, dispatch_parallelism: 2, ask_on: ["risk:high"],
	});
	await post.pipeline().plan({ jobId: owner.id, workers: 2 });
	const contributor = featureForJob(home, owner.id)!.manifest.members.find(m => m.role === "contributor")!.job_id;
	return { owner, grant, contributor };
}

function assertPrivatePeerCall(home: string, id: string, native = true) {
	const events = readRunEvents(home, id);
	for (const mode of ["compact", "detailed"] as const) {
		const log = renderEvents(events, { mode }).join("\n");
		assert.match(log, /cp_message/);
		assert.ok(!log.includes("fixture-secret"), mode + " watch exposed a refused message");
	}
	assert.ok(!JSON.stringify(events).includes("fixture-secret"), "run events exposed a refused message");
	const transcript = readWorkerTranscript({ home, stateDir: join(home, LAYOUT.state) }, id);
	assert.ok(transcript.entries.some(e => e.name?.endsWith("cp_message")), transcript.warning ?? "missing peer tool in Log");
	assert.ok(!JSON.stringify(transcript).includes("fixture-secret"), "dashboard exposed a refused message");
	if (native) {
		const file = readRunStatus(home, id).transcript_file!;
		assert.ok(!readFileSync(file, "utf8").includes("fixture-secret"), "native log exposed a refused message");
	}
}

test("feature peers exchange advisory messages across Codex and Pi without new turns or delegated authority", { skip, timeout: 150_000 }, async t => {
	const h = await codexWorkerHome(t, { native: { codex_ship: true }, ship: true });
	const { home, provider, agent } = h.b;
	const saved = { ...process.env };
	Object.assign(process.env, h.env);
	t.after(() => { for (const key of Object.keys(h.env)) if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; });
	const post = h.b.ownPost(new CommandPost({
		home, packageRoot: REPO_ROOT, holdsParentLock: () => true, parentEnv: { ...process.env, ...agent.env },
		modelRegistry: () => ({ find: (provider, id) => ({ provider, id }), hasConfiguredAuth: m => `${m.provider}/${m.id}` !== FAKE_CODEX_REF }),
	}));
	const { owner, grant, contributor } = await planPeers(post);
	const answer = { to: contributor, type: "answer", correlation_id: "", message: "Use GET /activity." };
	const tool = (name: string, args: Record<string, unknown> = {}) => ({ kind: "tool_calls" as const, calls: [{ name, args }] });
	const until = (file: string) => tool("bash", { command: `for i in $(seq 1 600); do test -f ${file} && break; sleep .1; done` });
	const model = provider.addScript("pi-lead", [
		until("ready"), tool("cp_peers"), tool("cp_message", answer), until("revoked"),
		tool("cp_message", { to: "parent", type: "warning", message: "After revocation. token=fixture-secret" }), { kind: "hang" },
	]);
	agent.writeModels(provider);
	writeFileSync(join(home, LAYOUT.routingFile), JSON.stringify({
		schema_version: SCHEMA_VERSION, allow: ["mock/*", FAKE_CODEX_REF], rubric: [{ id: "lead", role: "implementer", model }],
	}));
	await post.dispatch({ jobId: owner.id, model, fetch: false });
	await waitFor(() => provider.requests("pi-lead").length, n => n === 1, { timeoutMs: 15_000, what: "Pi model call" });
	routeDriver(home, "codex", FAKE_CODEX_REF);
	const ask = { to: owner.id, type: "question", message: "Which endpoint?", retry_id: "feed" };
	const native = (tool: string, args: Record<string, unknown> = {}) => ({ kind: "tool" as const, tool, arguments: args });
	const send = (args: Record<string, unknown>) => native("cp_message", { ...ask, ...args });
	h.setScript({ turns: [[
		native("cp_peers"), send({ sender: owner.id }), send({ to_generation: 99 }), send({ to: "cp-xxxx" }),
		send({ message: "token=fixture-secret" }), send({ message: "x".repeat(801) }), send({}), send({}),
		send({ retry_id: "loop", message: "And which method?" }),
		{ kind: "hold", marker: "asked" }, native("cp_peers"), { kind: "hold", marker: "read" },
	]] });
	await post.dispatch({ jobId: contributor, model: FAKE_CODEX_REF, driver: "codex", fetch: false });
	const marker = async (file: string) => waitFor(() => existsSync(join(h.state, file)) || h.record(contributor)?.phase === "failed", Boolean,
		{ timeoutMs: 60_000, what: file });
	await marker("asked");
	const replies = () => h.lines<{ tool: string; result: { success: boolean; contentItems: { text: string }[] } }>("tool-results.jsonl")
		.map(line => ({ ok: line.result.success, text: line.result.contentItems[0]!.text }));
	const results = replies();
	assert.deepEqual(results.map(r => r.ok), [true, false, false, false, false, false, true, true, false], JSON.stringify(results));
	assertPrivatePeerCall(home, contributor);
	assert.equal(JSON.parse(results[0]!.text).peers[0].job_id, owner.id);
	const receipt = (index: number) => JSON.parse(results[index]!.text).receipt;
	answer.correlation_id = receipt(6).message_id;
	assert.equal(receipt(7).message_id, answer.correlation_id);
	assert.equal(receipt(7).repeated, true);
	assert.match(results[8]!.text, /unanswered/);
	assert.equal(readRunStatus(home, owner.id).peer_questions?.[0]?.id, answer.correlation_id);
	assert.match(renderEvents(readRunEvents(home, owner.id)).join("\n"), /unanswered/);
	writeFileSync(join(h.worktree(owner.id), "ready"), "");
	const messages = () => readRunEvents(home, owner.id).filter(e => e.type === "peer_message").map(e => e.payload as Record<string, unknown>);
	await waitFor(() => provider.requests("pi-lead").length, n => n >= 4, { timeoutMs: 15_000, what: "Pi reply" });
	assert.match(JSON.stringify(provider.requests("pi-lead")[1]!.body.messages), /Which endpoint/);
	assert.equal(messages().filter(m => m.state === "parked" && m.type === "question").length, 1);
	assert.equal(messages().some(m => m.state === "answered" && m.message_id === answer.correlation_id), true, JSON.stringify(messages()));
	assert.equal(readRunStatus(home, owner.id).peer_questions, undefined);
	assert.equal(fakePrompts(h.state).length, 1);
	await post.send({ jobId: contributor, message: "Continue the existing work.", mode: "steer" });
	await marker("read");
	assert.match(replies().at(-1)!.text, /Use GET \/activity/);
	assert.equal(fakePrompts(h.state).length, 2);
	post.mandates.revoke(grant.id);
	writeFileSync(join(h.worktree(owner.id), "revoked"), "");
	await waitFor(() => provider.requests("pi-lead").length, n => n >= 6, { timeoutMs: 15_000, what: "revocation reply" });
	assert.match(JSON.stringify(provider.requests("pi-lead").at(-1)?.body.messages), /authority inactive/);
	assert.equal(messages().some(m => m.to === "parent"), false);
	assertPrivatePeerCall(home, owner.id, false);
});

test("Claude's feature tools show planned peers, file parent advice and close questions on report", { skip: NATIVE, timeout: 120_000 }, async t => {
	let id = "";
	const h = await nativeWorkerHome(t, [
		{ kind: "tool_use", calls: [{ name: "mcp__picp__cp_peers", input: {} }] },
		{ kind: "tool_use", calls: [{ name: "mcp__picp__cp_message", input: { to: "parent", type: "warning", message: "token=fixture-secret" } }] },
		{ kind: "tool_use", calls: [{ name: "mcp__picp__cp_message", input: { to: "parent", type: "question", message: "Is the endpoint stable?" } }] },
		{ kind: "tool_use", calls: [{ name: "mcp__picp__report_result", input: () => ({
			job_id: id, kind: "ship", status: "blocked", summary: "Waiting on the endpoint.", blockers: ["Endpoint stability."],
		}) }] },
		{ kind: "text", text: "Reported." },
	]);
	const post = h.b.ownPost(new CommandPost({ home: h.b.home, packageRoot: REPO_ROOT }));
	const { owner, contributor } = await planPeers(post);
	id = owner.id;
	const [dispatch] = await h.run([{ kind: "tool_calls", calls: [{ name: "cp_dispatch", args: {
		job_id: id, model: FAKE_NATIVE_MODEL, driver: "claude", queue: false, when_ready: false,
	} }] }, h.awaitEnvelope(id)]);
	assert.notEqual(dispatch?.isError, true, JSON.stringify(dispatch?.result.content));
	const [peers, refusal, receipt] = toolResults(h.claude.requests);
	assert.match(refusal ?? "", /without secrets/);
	assertPrivatePeerCall(h.b.home, id);
	assert.match(peers ?? "", new RegExp(contributor));
	assert.match(peers ?? "", /"can_message":false/);
	assert.match(receipt ?? "", /"state":"filed"/);
	await waitFor(() => readRunEvents(h.b.home, id).filter(e => e.type === "peer_message").map(e => e.payload),
		rows => JSON.stringify(rows).includes("cancelled"), { what: "the report closing the question" });
	assert.equal(readRunStatus(h.b.home, id).peer_questions, undefined);
	assert.equal(h.claude.overrun(), 0);
});

function nativeDelivery(id: string, driver: "codex" | "claude", wait: ScriptStep): ScriptStep[] {
	return [
		{ kind: "tool_calls", calls: [{ name: "cp_dispatch", args: {
			job_id: id, model: driver === "codex" ? FAKE_CODEX_REF : FAKE_NATIVE_MODEL, driver, queue: false, when_ready: false,
		} }] },
		wait,
		{ kind: "tool_calls", calls: [{ name: "cp_teardown", args: { job_id: id } }] },
	];
}

function verifyContribution(post: CommandPost, id: string, before: Record<string, string>, after: Record<string, string>) {
	const events = readRunEvents(post.home, id);
	assert.equal(events.filter(e => e.type === "envelope_received").length, 1);
	const { manifest, member } = featureForJob(post.home, id)!;
	const proof = readContribution(post.home, post.fleet, manifest, member);
	assert.equal(proof.branch, id);
	assert.notEqual(proof.head, member.base_sha);
	assert.deepEqual(after, { ...before, [`refs/heads/${id}`]: proof.head });
	assert.equal(post.fleet.require(id).bound_pr, undefined);
	return proof.head;
}

test("Codex resumes a failed contributor on the same lease and publishes the original commit with cp_finish_slice", { skip, timeout: 130_000 }, async t => {
	const h = await codexWorkerHome(t, { native: { codex_ship: true }, ship: true });
	const post = h.b.ownPost(new CommandPost({ home: h.b.home, packageRoot: REPO_ROOT }));
	const { contributor: id } = await planPeers(post);
	const before = h.originRefs();
	h.setScript({ turns: [[
		{ kind: "shell", command: "echo feed > feed.txt" },
		{ kind: "tool", tool: "git_commit", arguments: { message: "Add feed", paths: ["feed.txt"] } },
		{ kind: "hold", marker: "committed" },
	], [
		{ kind: "tool", tool: "cp_finish_slice", arguments: {} },
		{ kind: "tool", tool: "report_result", arguments: h.shipReport(id, "local") },
		{ kind: "message", text: "Reported." },
	]] });
	const interrupt = async () => {
		await waitFor(() => existsSync(join(h.state, "committed")), Boolean, { timeoutMs: 45_000, what: "commit before publication" });
		const first = post.fleet.require(id);
		const head = h.git(id, "rev-parse", "HEAD");
		assert.deepEqual(h.originRefs(), before);
		assert.ok(first.worker.pid && first.worker.pid > 1);
		process.kill(first.worker.pid, "SIGKILL");
		return { lease: first.lease_id ?? first.worktree, head };
	};
	const [ends, initial] = await Promise.all([h.run(nativeDelivery(id, "codex", h.awaitEnvelope(id))), interrupt()]);
	assert.ok(ends.every(e => !e.isError), JSON.stringify([ends, h.lines("tool-results.jsonl")]));
	const published = h.lines<{ tool: string; result: { success: boolean } }>("tool-results.jsonl")
		.filter(e => e.tool === "cp_finish_slice");
	assert.deepEqual(published.map(p => p.result.success), [true]);
	assert.equal(verifyContribution(post, id, before, h.originRefs()), initial.head);
	const recovered = post.fleet.require(id);
	assert.equal(recovered.lease_id ?? recovered.worktree, initial.lease);
	assert.equal(readRunEvents(post.home, id).filter(e => e.type === "worker_revived").length, 1);
	const prompts = fakePrompts(h.state);
	assert.equal(prompts.length, 2);
	assert.equal(prompts[0]!.threadId, prompts[1]!.threadId);
	assert.match(prompts[1]!.text, /cp_finish_slice/);
	assert.doesNotMatch(prompts[1]!.text, /git_push|pr_create/);
	const tools = fakeThreads(h.state)[0]!.dynamicTools!;
	assert.ok(tools.includes("cp_finish_slice") && !tools.includes("git_push") && !tools.includes("pr_create"));
	assert.ok(!h.ghCalls().some(line => line.startsWith("pr create")));
});

test("Claude contributors cannot push directly or open a PR and publish only their slice with cp_finish_slice", { skip: NATIVE, timeout: 110_000 }, async t => {
	let id = "";
	let head = () => "";
	const h = await nativeWorkerHome(t, [
		{ kind: "tool_use", calls: [{ name: "Bash", input: { command: "echo feed > feed.txt && git add feed.txt && git commit -qm feed" } }] },
		{ kind: "tool_use", calls: [{ name: "mcp__picp__git_push", input: {} }] },
		{ kind: "tool_use", calls: [{ name: "mcp__picp__pr_create", input: { title: "Feed", body: "Feed contribution" } }] },
		{ kind: "tool_use", calls: [{ name: "mcp__picp__cp_finish_slice", input: {} }] },
		{ kind: "tool_use", calls: [{ name: "mcp__picp__report_result", input: () => ({
			job_id: id, kind: "ship", status: "done", summary: "Published feed", branch: id, head_sha: head(),
		}) }] },
		{ kind: "text", text: "Reported." },
	]);
	const post = h.b.ownPost(new CommandPost({ home: h.b.home, packageRoot: REPO_ROOT }));
	const { owner, contributor } = await planPeers(post);
	id = contributor;
	head = () => git(h.worktree(id), "rev-parse", "HEAD");
	const before = h.originRefs();
	const ends = await h.run(nativeDelivery(id, "claude", h.awaitEnvelope(id)));
	const results = toolResults(h.claude.requests);
	assert.ok(ends.every(e => !e.isError), JSON.stringify([ends, results]));
	const refusal = new RegExp(`only ${owner.id} may deliver the PR`);
	assert.match(results[1] ?? "", refusal);
	assert.match(results[2] ?? "", refusal);
	const published = verifyContribution(post, id, before, h.originRefs());
	assert.match(results[3] ?? "", new RegExp(`Published ${published}`));
});
