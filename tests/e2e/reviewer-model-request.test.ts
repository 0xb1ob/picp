/**
 * Routing PR-3: a reviewer runs the reviews rule's default unless the human picks another allowed model, via a pi
 * parent's real cp_gate/cp_review/cp_mandate/cp_project/cp_pipeline tools. Mock models stand in for the default
 * (opus-5-5) and Astra (pinned to pi); the Codex CLI is unchecked (no data/native.json).
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { CommandPost } from "../../src/command-post.ts";
import { DEFAULT_ORIGIN, EMPTY_USAGE, isoTimestamp, LAYOUT, paths } from "../../src/contracts.ts";
import { initJobsDocument } from "../../src/ledger.ts";
import { modelPicksDir } from "../../src/operator-model-pick.ts";
import { COMMAND_POST_EXTENSION, createAgentDir, createScratchHome, createScratchRepo, MockProvider, REPO_ROOT, startPiChild, waitFor } from "../harness/index.ts";
import { seedOperatorPick } from "../harness/operator-pick.ts";
import { withoutRoleDefaults } from "../harness/routing-names.ts";

type End = { toolName: string; isError?: boolean; result?: unknown };
const FLAGS = { destructive_scope: false, scope_growth: false, blocking_unknowns: false };

// C1-C5, addendum 1: Given reviews (default D, Astra allowed on pi; Astra defaults project "other" and L/high only),
//   Then cp_gate without a model runs D as Default; Astra named alone is refused on cp_gate and cp_review; the
//   human's pick runs Astra on pi as Human request under the review claim; a mandate's Astra needs a quote, then runs
//   as Configured; cp_project and both S/low cp_pipeline panels refuse Astra without one.
test("reviewer model: the reviews default runs unasked; another allowed model only on the human's request", { timeout: 240_000 }, async (t) => {
	const home = createScratchHome();
	const repo = createScratchRepo({ name: "demo" });
	const provider = await MockProvider.start();
	const agent = createAgentDir({ provider });
	const post = new CommandPost({ home: home.path, packageRoot: REPO_ROOT, parentEnv: { ...process.env, ...agent.env } });
	t.after(async () => { await post.shutdown(); agent.cleanup(); await provider.stop(); repo.cleanup(); home.cleanup(); });
	initJobsDocument(home.path, "cp");
	await post.registry.register({ name: "demo", clone_url: repo.remote as string, delivery: "pr" });
	const ids: string[] = [];
	const verdict = (request: { body: unknown }) => ({ job_id: ids.find((id) => JSON.stringify(request.body).includes(id)), verdict: "pass", flags: FLAGS, reasons: ["reviewed"] });
	const reviewer = (name: string) => provider.addScript(name, [{ kind: "tool_calls", calls: [{ name: "report_verdict", args: verdict }] }], { onExhausted: "repeat" });
	const [def, astra] = [reviewer("pr3-default"), reviewer("pr3-astra")];
	mkdirSync(join(home.path, LAYOUT.data), { recursive: true });
	writeFileSync(join(home.path, LAYOUT.routingFile), JSON.stringify({ schema_version: 1, allow: ["mock/*"], rubric: [
		{ id: "other-reviews", role: "gate-reviewer", project: "other", model: astra },
		{ id: "big-reviews", role: "gate-reviewer", scope: ["L"], risk: "high", model: astra },
		{ id: "reviews", role: "gate-reviewer", model: def, fallbacks: [astra], drivers: { [astra]: "pi" } },
		{ id: "planner-default", role: "planner", model: def },
		{ id: "implementer-default", role: "implementer", model: def },
	] }));
	withoutRoleDefaults(home.path);

	const now = isoTimestamp();
	const job = async (kind: "research" | "ship") => {
		const id = (await post.ledger().create({ title: `pr3 ${kind}`, project: "demo", kind, delivery: kind === "ship" ? "pr" : "pipeline" })).id;
		ids.push(id);
		if (kind === "ship") {
			repo.git("checkout", "--quiet", "-b", id, repo.branch);
			repo.write("src/change.ts", `export const ${id.replace(/-/g, "_")} = 1;\n`);
			repo.commitAll(id);
			repo.git("push", "--quiet", "-u", "origin", id);
			repo.git("checkout", "--quiet", repo.branch);
		} else writeFileSync(post.artifacts.path(id), "# Goal\nReview this plan.\n");
		await post.fleet.add({ job_id: id, project: "demo", kind, delivery: kind === "ship" ? "pr" : "pipeline", origin: DEFAULT_ORIGIN, phase: "held", reported_at: now,
			dispatched_at: isoTimestamp(new Date(Date.now() - 3_600_000)), usage: EMPTY_USAGE, worktree: join(home.path, "recycled", id), branch: id,
			worker: { pid: process.pid, session_id: "legacy", session_file: join(home.path, "legacy.jsonl"), profile: "planner", role: "planner", model: def, started_at: now } });
		return id;
	};
	const [plain, refused, picked, mandated] = [await job("research"), await job("research"), await job("research"), await job("research")];
	const shipped = await job("ship");
	const quote = seedOperatorPick(home.path, astra, { jobId: picked });
	const grant = post.mandates.issue({ projects: ["demo"], job_ids: [mandated], objective: "review", expiry: isoTimestamp(new Date(Date.now() + 86_400_000)), spend_cap: { usd: 10, tokens: 1_000_000 }, job_cap: 10 });
	const said = `Review with ${astra} from now on.`;

	const call = (name: string, args: Record<string, unknown>) => ({ kind: "tool_calls" as const, calls: [{ name, args }] });
	const parent = provider.addScript("pr3-parent", [
		call("cp_gate", { job_id: plain }),
		call("cp_gate", { job_id: refused, model: astra }),
		call("cp_review", { job_id: shipped, model: astra }),
		call("cp_gate", { job_id: picked, model: astra, operator_quote: quote }),
		call("cp_mandate", { action: "reviewer_model", mandate_id: grant.id, reviewer_model: astra }),
		call("cp_mandate", { action: "issue", projects: ["demo"], objective: "review", reviewer_model: astra }),
		call("cp_mandate", { action: "reviewer_model", mandate_id: grant.id, reviewer_model: astra, operator_quote: said }),
		call("cp_gate", { job_id: mandated }),
		call("cp_pipeline", { action: "start", title: "pr3", project: "demo", task: "Change it.", review: { enabled: true, model: astra } }),
		call("cp_pipeline", { action: "start", title: "pr3", project: "demo", task: "Change it.", quality: { verify: true, model: astra } }),
		call("cp_project", { action: "reviewer_model", name: "demo", reviewer_model: astra }),
		call("cp_project", { action: "reviewer_model", name: "demo", reviewer_model: astra, operator_quote: said }),
		call("cp_project", { action: "show", name: "demo" }),
		{ kind: "text", text: "observed" },
	], { onExhausted: "repeat" });
	agent.writeModels(provider);
	const child = startPiChild({ cwd: home.path, model: parent, env: { ...agent.env, CP_HOME: home.path }, extensions: [COMMAND_POST_EXTENSION] });
	t.after(() => child.close());
	await child.prompt(`Run the reviewer checks. ${said}`);
	const ends = () => child.eventsOfType("tool_execution_end") as unknown as End[];
	await waitFor(() => ends().length, (n) => n >= 13, { timeoutMs: 120_000, what: "every tool result" });
	const out = ends().slice(0, 13).map((end) => [end.toolName, end.isError === true, JSON.stringify(end.result)] as const);
	const refusal = /model_not_human_requested/;

	// Addendum 1: no override and no pick -> the reviews rule's default runs as Default.
	const resolved = async (id: string) => {
		await waitFor(() => existsSync(join(home.path, paths.gateFile(id, 1))), Boolean, { timeoutMs: 90_000, what: `${id}'s gate verdict` });
		const events = readFileSync(join(home.path, paths.gateRunDir(id, 1), "events.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
		const payload = events.find((event) => event.type === "routing_resolved")?.payload;
		return [payload?.model, payload?.driver ?? "pi", payload?.chosen_as, payload?.chosen_reason];
	};
	assert.equal(out[0]![1], false, out[0]![2]);
	assert.deepEqual(await resolved(plain), [def, "pi", "default", undefined]);
	// C2: Astra the parent names alone is refused on cp_gate and cp_review, and nothing runs.
	for (const at of [1, 2]) assert.match(out[at]![2], refusal, `${out[at]![0]}`);
	assert.equal(out[1]![1] && out[2]![1], true);
	assert.equal(existsSync(join(home.path, paths.gateFile(refused, 1))), false);
	assert.equal(existsSync(join(home.path, paths.reviewFile(shipped, 1))), false);
	// C1/C3/D-6: the human's pick runs Astra on pi as Human request and spends the reviewers' claim, not the job's.
	assert.equal(out[3]![1], false, out[3]![2]);
	assert.deepEqual(await resolved(picked), [astra, "pi", "human_request", undefined]);
	assert.deepEqual(["review", "job"].map((key) => existsSync(join(modelPicksDir(home.path), "claims", `${key}-${picked}.json`))), [true, false]);
	// C4: a mandate's Astra (set or issued) needs the quote naming it; stored, it runs as Configured (mandate).
	for (const at of [4, 5]) assert.match(out[at]![2], refusal, `call ${at}`);
	assert.equal(out[6]![1], false, out[6]![2]);
	assert.deepEqual(await resolved(mandated), [astra, "pi", "configured", "mandate"]);
	// C5 and C4 (project): both pipeline panels on an S/low task and cp_project refuse Astra without a quote.
	for (const at of [8, 9, 10]) assert.match(out[at]![2], refusal, `call ${at}`);
	assert.equal(out[11]![1], false, out[11]![2]);
	assert.match(out[12]![2], new RegExp(`reviewer model: ${astra} \\(overrides the reviews rule's ${def}\\)`));
	assert.equal(provider.requests("pr3-astra").length >= 2 && provider.requests("pr3-default").length >= 1, true);
});
