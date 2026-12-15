import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { CheckpointStore } from "../../src/checkpoint.ts";
import { LAYOUT, paths } from "../../src/contracts.ts";
import type { FeatureRequest } from "../../src/contracts/feature.ts";
import { featureForJob } from "../../src/feature-plan.ts";
import { readCombinedValidation } from "../../src/viewer/combined-validation.ts";
import { createScratchRepo, enableTreehouse, git, routeNamed, waitFor } from "../harness/index.ts";
import { writeWindowPass } from "../harness/review-window.ts";
import { json, mergedCalls, run, SKIP, startStack } from "./landing-helpers.ts";

const options = { skip: SKIP, timeout: 180_000 };

async function group(t: TestContext, configured = true, parallel = 2) {
	const s = await startStack(t);
	const { post, home } = s;
	const client = createScratchRepo({ name: "client", files: { "README.md": "Client" } });
	await post.registry.register({ name: "client", clone_url: client.remote!, delivery: "pr" });
	const clone = post.registry.pathOf("client");
	execFileSync("git", ["clone", "--quiet", client.remote!, clone]);
	const pool = enableTreehouse(clone);
	t.after(() => { pool.cleanup(); client.cleanup(); });
	const log = join(home, "compared");
	const command = [process.execPath, "-e", `
		const fs = require("fs");
		fs.appendFileSync(process.argv[1], process.cwd() + "\\n");
		if (fs.readFileSync("../client/contract", "utf8") !== fs.readFileSync("contract", "utf8")) process.exit(8);`, log];
	const configure = (flag: string) => post.registry.update("demo", { workspace: {
		validate: [["true"]], combined_validate: [{ argv: [...command, flag], resources: ["gpu"] }],
	} });
	if (configured) await configure("first");
	else await post.registry.update("demo", { workspace: { validate: [["false"]] } });
	const task = "Ship the API and client contract.";
	const owner = await post.ledger().create({ title: task, description: task, project: "demo", kind: "ship", delivery: "pr" });
	post.mandates.issue({ projects: ["demo", "client"], objective: task, expiry: "2099-01-01T00:00:00Z",
		spend_cap: { usd: 10, tokens: 1_000_000 }, job_cap: 3, dispatch_parallelism: parallel, ask_on: ["risk:high"] });
	const feature: FeatureRequest = {
		feature: task, strategy: "independent", delivery: "independent", owner: "api", interfaces: ["contract"], acceptance: ["match"],
		members: [{ slice_id: "api", responsibility: "API" }, { slice_id: "ui", responsibility: "Client", project: "client" }],
	};
	if (configured) {
		const serial = structuredClone(feature);
		serial.members[1]!.depends_on = ["api"];
		await assert.rejects(post.pipeline().plan({ jobId: owner.id, feature: serial }), /Replan with independent/);
		assert.equal(post.ledger().read().jobs.length, 1);
	}
	await post.pipeline().plan({ jobId: owner.id, feature });
	const members = featureForJob(home, owner.id)!.manifest.members;
	const [api, ui] = members.map(m => m.job_id) as [string, string];
	const pathsById = new Map<string, string>();
	const heads = new Map<string, string>();
	const state = () => readCombinedValidation(join(home, LAYOUT.state), owner.id)!;
	const green = (id: string, head: string) => {
		heads.set(id, head);
		writeWindowPass(home, id, head, "2026-01-01T00:00:00Z", { target_branch: members.find(m => m.job_id === id)!.target });
		s.setGh({ integration: true, runs: [...heads.values()].map((sha, i) => run(441 + i, sha, "completed", "success")) });
	};
	const dispatch = async (id: string, content: string) => {
		const member = members.find(m => m.job_id === id)!;
		const number = id === api ? 441 : 442;
		const url = `https://github.com/example/${member.project}/pull/${number}`;
		s.gh.prs[id] = { number, url, baseRefName: member.target };
		s.setGh({});
		const head = () => git(post.fleet.get(id)!.worktree, "rev-parse", "HEAD");
		const model = s.provider.addScript(member.project, [
			{ kind: "tool_calls", calls: [{ name: "bash", args: { command: `echo ${content} > contract && git add contract && git commit -qm contract && git push -qu origin ${id}` } }] },
			{ kind: "tool_calls", calls: [{ name: "report_result", args: () => ({
				job_id: id, status: "done", kind: "ship", branch: id, summary: "Ready", head_sha: head(), pr_url: url,
			}) }] },
			{ kind: "text", text: "ready" },
		]);
		routeNamed(home, [model]);
		s.agentDir.writeModels(s.provider);
		const result = await post.dispatch({ jobId: id, model, fetch: false });
		pathsById.set(id, result.worktree);
		await waitFor(() => post.fleet.get(id), r => r?.phase === "held", { timeoutMs: 45_000, what: `${id} accepted` });
		green(id, head());
	};
	const move = (id: string, value: string) => {
		const path = pathsById.get(id)!;
		writeFileSync(join(path, "contract"), value + "\n");
		git(path, "commit", "-am", "new contract");
		git(path, "push", "--quiet", "origin", id);
		green(id, git(path, "rev-parse", "HEAD"));
	};
	return { s, api, ui, dispatch, move, configure, log, state, heads };
}

test("combined: ledger edits cannot make a member wait for another member to merge", options, async t => {
	const { s, api, ui } = await group(t);
	const ledger = s.post.ledger();
	const other = await ledger.create({ title: "Later work", project: "demo", kind: "research", delivery: "local" });
	await ledger.addDep(other.id, api);
	await assert.rejects(ledger.addDep(ui, api), /unplanned feature dependency/);
	await assert.rejects(ledger.addDep(ui, other.id), /unplanned feature dependency/);
	assert.deepEqual((await ledger.ready()).map(job => job.id).sort(), [api, ui].sort());
});

test("combined: green PRs with incompatible contracts stop, changed inputs invalidate, partial landing is rechecked", options, async t => {
	const { s, api, ui, dispatch, move, configure, log, state, heads } = await group(t, true, 1);
	await dispatch(api, "v1");
	const pending = await s.integrate(api);
	assert.equal(pending.record.next, "wait", pending.text);
	assert.equal(state().status, "waiting");
	await dispatch(ui, "v2");
	const incompatible = await s.integrate(ui);
	assert.equal(incompatible.record.next, "surface", incompatible.text);
	assert.match(incompatible.text, /combined_validate step 1 failed: exit 8/);
	assert.deepEqual(state().failed_job_ids, [api]);
	assert.deepEqual(mergedCalls(s.ghCalls()), []);
	const failed = state().digest;
	move(ui, "v1");
	const ok = await s.integrate(api);
	assert.equal(ok.record.next, "advance", ok.text);
	assert.equal(state().status, "passed");
	assert.notEqual(state().digest, failed);
	const first = state().digest;
	const url = s.gh.prs[ui]!.url;
	s.setGh({ routes: [{ match: "pr view " + url, replies: [json({
		url, state: "OPEN", headRefName: ui, headRefOid: heads.get(ui), baseRefName: "wrong",
	})] }] });
	const retarget = await s.integrate(api);
	assert.match(retarget.text, /PR must be open.*into main/);
	assert.deepEqual(mergedCalls(retarget.calls), []);
	s.setGh({ routes: [] });
	move(api, "v3");
	const changed = await s.integrate(ui);
	assert.equal(changed.record.next, "surface", changed.text);
	assert.notEqual(state().digest, first);
	assert.equal(state().status, "failed");
	move(ui, "v3");
	await s.integrate(api);
	const second = state().digest;
	await configure("updated");
	const updated = await s.integrate(api);
	assert.equal(state().status, "passed", updated.text);
	assert.notEqual(state().digest, second);
	assert.deepEqual(mergedCalls(s.ghCalls()), []);
	const merged = await s.integrate(api);
	assert.equal(mergedCalls(merged.calls).length, 1, merged.text);
	for (let step = 0; step < 8 && !s.post.merges.get(api); step++) await s.integrate(api);
	const landed = s.post.merges.get(api)!;
	assert.ok(landed);
	assert.equal(state().status, "invalidated");
	assert.match(state().reason, /Partial delivery/);
	const partial = await s.integrate(ui);
	assert.equal(partial.record.next, "advance", partial.text);
	assert.match(partial.text, /Partial delivery/);
	const entry = state().members.find(m => m.job_id === api)!;
	assert.equal(entry.tested, landed.merge_commit_sha);
	assert.equal(entry.head, heads.get(api));
	assert.equal(state().members.find(m => m.job_id === ui)?.tested, heads.get(ui));
	assert.ok(readFileSync(log, "utf8").trim().split("\n").every(path => path.endsWith("/demo") && !existsSync(path)));
	const steps = JSON.parse(readFileSync(join(s.home, paths.runDir(api), "combined-checks.json"), "utf8")).steps;
	assert.ok(steps[0].permit_id);
});

test("combined: ordinary per-project checks do not opt into a group gate", options, async t => {
	const { s, api, dispatch, state, log } = await group(t, false);
	await dispatch(api, "v1");
	const delivery = await s.integrate(api);
	assert.equal(mergedCalls(delivery.calls).length, 1, delivery.text);
	assert.equal(state().status, "unconfigured");
	assert.equal(existsSync(log), false);
});

test("combined: a fallback approval and a human handoff both respect the cross-project failure", options, async t => {
	const { s, api, ui, dispatch, heads } = await group(t);
	await dispatch(api, "v1");
	await dispatch(ui, "v2");
	const decisions = new CheckpointStore(s.home, { kind: "merge" });
	const scope = heads.get(api)!.slice(0, 12);
	decisions.request({ jobId: api, scope, question: "Approve the API head" });
	decisions.decide(api, true, { by: "operator-quote", scope, basis: { operator_quote: "Approve this exact head." } });
	s.setGh({ permission: null });
	const fallback = await s.integrate(api);
	assert.match(fallback.text, /combined validation: failed/);
	assert.equal(fallback.record.next, "surface");
	s.setGh({ permission: "CLEAN" });
	await s.post.registry.setMergePolicy("demo", "human_handoff");
	const handoff = await s.integrate(api);
	assert.match(handoff.text, /combined validation: failed/);
	assert.equal(handoff.record.next, "surface");
	assert.equal(s.post.fleet.get(api)?.phase, "held");
	assert.deepEqual(mergedCalls(s.ghCalls()), []);
});

test("combined: automatic startup continuation cannot release two incompatible green PRs", options, async t => {
	const { s, api, ui, dispatch, state } = await group(t);
	await dispatch(api, "v1");
	await dispatch(ui, "v2");
	for (const id of [api, ui]) await s.post.manager.shutdown(id);
	await s.parent("Resume held PRs.", [{ kind: "text", text: "Observed." }], async () => {
		await waitFor(() => [api, ui].map(id => s.post.integrator.get(id)), rows => rows.every(row => row?.next === "surface"),
			{ timeoutMs: 45_000, what: "both held jobs stop" });
		assert.equal(state().status, "failed");
		assert.deepEqual(mergedCalls(s.ghCalls()), []);
	});
});
