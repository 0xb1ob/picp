/**
 * Behavior 01 (docs/testing-migration.md): a red CI fact names exactly the current head's failing run — in the CI
 * watch wake, the held continuation's cp_integrate record and the promote. Real CommandPost, workers, git; fake gh.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { actionsCheckIdentity, readActionsCi } from "../../src/actions-ci.ts";
import { MERGE_GATING, NO_WORKER_INSTALL } from "../../src/worktree-deps.ts";
import { CiWatch, formatCiNotice, type CiObservation } from "../../src/ci-watch.ts";
import { ciCompletion } from "../../src/ci-completion.ts";
import { codexWorkerHome, FORGE_PR_URL } from "../harness/codex-worker.ts";
import { CommandPost } from "../../src/command-post.ts";
import { LAYOUT, paths, SCHEMA_VERSION } from "../../src/contracts.ts";
import { FORGE_PR_FILE, ghRead } from "../../src/drivers/native-gh-read.ts";
import { initJobsDocument } from "../../src/ledger.ts";
import {
	createAgentDir,
	createScratchHome,
	createScratchRepo,
	enableTreehouse,
	MockProvider,
	routeNamed,
	readFleet,
	REPO_ROOT,
	type ScriptStep,
	treehouseAvailable,
	waitFor,
} from "../harness/index.ts";

const SKIP = treehouseAvailable() ? false : "the ci-evidence e2e needs treehouse on PATH";
const OLD = `0123456789ab${"b".repeat(28)}`;

interface RunRow {
	id?: number;
	run_attempt: number;
	/** A literal sha, or `HEAD` for whatever the branch's pushed head is when gh is asked. */
	head_sha: string;
	status: string;
	conclusion: string | null;
	name: string;
	/** The run's workflow file and its one job's name (default `test`). */
	path?: string;
	job?: string;
}
interface GhJob {
	number: number;
	url: string;
	omitHead?: boolean;
	prFailure?: boolean;
	state?: string;
	runs: RunRow[];
	branchRuns?: RunRow[];
}
type GhState = Record<string, GhJob>;

function run(id: number | undefined, head: string, status: string, conclusion: string | null, name = "ci"): RunRow {
	return { ...(id === undefined ? {} : { id }), run_attempt: 1, head_sha: head, status, conclusion, name };
}

/** A `gh` serving PR views, REST pulls and Actions runs/jobs per branch from `state`; anything else exits 1. */
function writeFakeGh(bin: string, stateFile: string, logFile: string): void {
	mkdirSync(bin, { recursive: true });
	writeFileSync(
		join(bin, "gh"),
		`#!/usr/bin/env node
const { execFileSync } = require("child_process");
const { appendFileSync, readFileSync } = require("fs");
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + "\\n");
const state = JSON.parse(readFileSync(${JSON.stringify(stateFile)}, "utf8"));
const heads = {};
for (const line of execFileSync("git", ["ls-remote", "--heads", "origin"], { encoding: "utf8" }).split("\\n")) {
  const [sha, ref] = line.split("\\t");
  if (sha && ref) heads[ref.replace("refs/heads/", "")] = sha;
}
const out = (value) => { process.stdout.write(JSON.stringify(value)); process.exit(0); };
const rows = (branch, list) => (list || []).map((row) => ({ ...row, head_sha: row.head_sha === "HEAD" ? heads[branch] : row.head_sha }));
const all = Object.entries(state).flatMap(([branch, job]) => rows(branch, job.runs));
const path = args[1] || "";
if (args[0] === "pr" && args[1] === "view") {
  const hit = Object.entries(state).find(([branch, job]) => job.url === args[2] || branch === args[2]);
  if (hit) {
    const [branch, job] = hit;
    out({ number: job.number, ...(args[2].startsWith("https://") ? { url: args[2] } : {}), state: "OPEN",
      mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", headRefName: branch, headRefOid: job.omitHead ? "" : heads[branch],
      baseRefName: "main", isDraft: false, autoMergeRequest: null });
  }
}
if (args[0] === "api" && /\\/pulls\\/\\d+$/.test(path)) {
  const number = Number(path.split("/pulls/")[1]);
  const hit = Object.entries(state).find(([, job]) => job.number === number);
  if (hit?.[1].prFailure) process.exit(1);
  if (hit) out({ number, html_url: hit[1].url, state: hit[1].state || "open", merged: false, head: { ...(hit[1].omitHead ? {} : { sha: heads[hit[0]] }), ref: hit[0] } });
}
if (args[0] === "api" && path === "graphql" && args.join(" ").includes("requiresStatusChecks")) out({ data: { repository: { defaultBranchRef: { branchProtectionRule: null, rules: { pageInfo: { hasNextPage: false }, nodes: [] } } } } });
if (args[0] === "api" && path.includes("/actions/runs?head_sha=")) {
  const sha = path.split("head_sha=")[1].slice(0, 40);
  const runs = all.filter((row) => row.head_sha === sha);
  out({ total_count: runs.length, workflow_runs: runs });
}
if (args[0] === "api" && path.includes("/actions/runs?branch=")) {
  const branch = decodeURIComponent(path.split("branch=")[1].split("&")[0]);
  const runs = rows(branch, (state[branch] || {}).branchRuns);
  out({ total_count: runs.length, workflow_runs: runs });
}
const jobs = /\\/actions\\/runs\\/(\\d+)\\/attempts\\/(\\d+)\\/jobs\\?/.exec(path);
if (args[0] === "api" && jobs) {
  const row = all.find((entry) => entry.id === Number(jobs[1]));
  const list = row ? [{ id: row.id * 10, run_id: row.id, run_attempt: Number(jobs[2]), name: row.job || "test", status: row.status,
    conclusion: row.conclusion, steps: [{ name: "npm test", status: row.status, conclusion: row.conclusion }] }] : [];
  out({ total_count: list.length, jobs: list });
}
process.stderr.write("unexpected gh " + args.join(" ") + "\\n");
process.exit(1);
`,
	);
	chmodSync(join(bin, "gh"), 0o755);
}

/** Real CommandPost (continuation on) over a registered scratch project, treehouse pool and the scripted `gh`. */
async function startStack(t: TestContext, continuation = true, files: Record<string, string> = {}) {
	const home = createScratchHome();
	const repo = createScratchRepo({ name: "demo", files: { "README.md": "# demo\n", ...files } });
	const provider = await MockProvider.start();
	const agentDir = createAgentDir({ provider });
	initJobsDocument(home.path, "cp");
	const reviewer = provider.addScript("ci-evidence-review", [{ kind: "hang" }]);
	agentDir.writeModels(provider);
	mkdirSync(join(home.path, LAYOUT.data), { recursive: true });
	writeFileSync(
		join(home.path, LAYOUT.data, "routing.json"),
		JSON.stringify({ schema_version: SCHEMA_VERSION, allow: ["mock/*"], rubric: [{ id: "gate-reviewer", role: "gate-reviewer", model: reviewer }] }),
	);
	const stateFile = join(home.path, "gh-state.json");
	const logFile = join(home.path, "gh-calls.log");
	const gh: GhState = {};
	const setGh = (branch: string, job: GhJob) => {
		gh[branch] = job;
		writeFileSync(stateFile, JSON.stringify(gh));
	};
	writeFileSync(stateFile, "{}");
	const bin = join(home.path, "bin");
	writeFakeGh(bin, stateFile, logFile);
	const saved = { PATH: process.env.PATH, CP_CI_WATCH_SECONDS: process.env.CP_CI_WATCH_SECONDS };
	process.env.PATH = `${bin}:${saved.PATH ?? ""}`;
	process.env.CP_CI_WATCH_SECONDS = "1";
	const post = new CommandPost({
		home: home.path,
		packageRoot: REPO_ROOT,
		parentEnv: { ...process.env, ...agentDir.env },
		continuation,
		holdsParentLock: () => true,
	});
	t.after(async () => {
		process.env.PATH = saved.PATH;
		if (saved.CP_CI_WATCH_SECONDS === undefined) delete process.env.CP_CI_WATCH_SECONDS;
		else process.env.CP_CI_WATCH_SECONDS = saved.CP_CI_WATCH_SECONDS;
		await post.shutdown();
		await provider.stop();
		agentDir.cleanup();
		repo.cleanup();
		home.cleanup();
	});
	await post.registry.register({ name: "demo", clone_url: repo.remote as string, delivery: "pr" });
	const clone = post.registry.pathOf("demo");
	execFileSync("git", ["clone", "--quiet", repo.remote as string, clone]);
	const pool = enableTreehouse(clone, { maxTrees: 4 });
	t.after(() => pool.cleanup());

	const remoteHead = (branch: string) =>
		execFileSync("git", ["ls-remote", repo.remote as string, `refs/heads/${branch}`], { encoding: "utf8" }).split("\t")[0]?.trim() ?? "";
	const report = (jobId: string, prUrl: string): ScriptStep => ({
		kind: "tool_calls",
		calls: [{ name: "report_result", args: () => ({ job_id: jobId, kind: "ship", status: "done", summary: "Changed and opened a PR.", branch: jobId, pr_url: prUrl, head_sha: remoteHead(jobId) }) }],
	});
	const push = (jobId: string, content: string): ScriptStep => ({
		kind: "tool_calls",
		calls: [{ name: "bash", args: { command: `printf '${content}\\n' > change.txt && git add -A && git commit -q -m '${content}' && git push -q -u origin ${jobId}` } }],
	});
	/** One implementer script for a fresh ledger job; `after(jobId)` are the steps it takes once promoted. */
	const ship = async (title: string, prUrl: string, after: (jobId: string) => ScriptStep[] = () => []) => {
		const job = await post.ledger().create({ title, project: "demo", delivery: "pr", kind: "ship" });
		const script = `ci-evidence-${job.id}`;
		const steps = [push(job.id, "v1"), report(job.id, prUrl), ...after(job.id), { kind: "text", text: "standing by" } as ScriptStep];
		const model = provider.addScript(script, steps, { onExhausted: "repeat" });
		agentDir.writeModels(provider);
		return { jobId: job.id, script, model };
	};
	const dispatch = async (jobId: string, model: string) => {
		routeNamed(home.path, [model]);
		const dispatched = await post.dispatch({ jobId, task: "Change change.txt and open a PR.", model, fetch: false });
		assert.equal(dispatched.receipt, "accepted");
		await waitFor(() => readFleet(home.path).jobs.find((job) => job.job_id === jobId), (job) => job?.phase === "held" && job.reported_at !== undefined, {
			timeoutMs: 90_000,
			what: `${jobId} held after its envelope`,
		});
	};
	/** CI watch ticks (the extension timer's call) until `jobId` was checked; its observations for that job. */
	const tickUntilChecked = async (jobId: string, what: string) => {
		const deadline = Date.now() + 60_000;
		while (Date.now() < deadline) {
			const tick = await post.ciTick();
			if (tick.checked.includes(jobId)) return { tick, observations: tick.observations.filter((o) => o.job_id === jobId) };
			await new Promise((resolve) => setTimeout(resolve, 200));
		}
		assert.fail(`the CI watch never checked ${jobId} (${what})`);
	};
	type Integration = NonNullable<ReturnType<typeof post.integrator.get>>;
	const integration = async (jobId: string, ok: (record: Integration) => boolean, what: string): Promise<Integration> =>
		(await waitFor(() => post.integrator.get(jobId), (record) => record !== undefined && ok(record), { timeoutMs: 90_000, what })) as Integration;
	const promptsTo = (script: string) => provider.requests(script).map((request) => JSON.stringify(request.body.messages ?? []));
	const ghCalls = () => (existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[]) : []);
	/** A delivery-local ship job whose worker only replies; resolves once dispatch accepted it (its brief is written). */
	const dispatchLocal = async (title: string) => {
		const job = await post.ledger().create({ title, project: "demo", delivery: "local", kind: "ship" });
		const model = provider.addScript(`ci-evidence-${job.id}`, [{ kind: "text", text: "received" }], { onExhausted: "repeat" });
		agentDir.writeModels(provider);
		routeNamed(home.path, [model]);
		assert.equal((await post.dispatch({ jobId: job.id, task: "Change change.txt.", model, fetch: false })).receipt, "accepted");
		return job.id;
	};
	return { post, reviewer, setGh, ship, push, report, dispatch, dispatchLocal, remoteHead, tickUntilChecked, integration, promptsTo, ghCalls };
}

/** Every `(run N` reference in `text`, in order. */
function runRefs(text: string): string[] {
	return [...text.matchAll(/\(run (\d+)/g)].map((match) => match[1] as string);
}

function ciFact(record: { facts: readonly string[] }): string {
	const fact = record.facts.find((entry) => entry.startsWith("ci: "));
	assert.ok(fact, `no ci: fact in ${JSON.stringify(record.facts)}`);
	return fact;
}

test("a pending native snapshot does not consume the same run's completion receipt", { skip: SKIP, timeout: 180_000 }, async t => {
	const s = await startStack(t, false);
	const url = "https://github.com/example/demo/pull/91";
	const { jobId, model } = await s.ship("pending receipt", url);
	const set = (status: string, conclusion: string | null) => s.setGh(jobId, { number: 91, url, runs: [run(21, "HEAD", status, conclusion)] });
	set("in_progress", null);
	await s.dispatch(jobId, model);
	const head = s.remoteHead(jobId);
	const runDir = join(s.post.home, paths.runDir(jobId));
	writeFileSync(join(runDir, FORGE_PR_FILE), JSON.stringify({ url, number: 91 }));
	const reader = ghRead({ job_id: jobId, runDir, worktree: s.post.fleet.require(jobId).worktree }, process.env, { statusQueries: 0 });
	const query = { verb: "api", path: `repos/{owner}/{repo}/actions/runs?head_sha=${head}` } as const;
	assert.match((await reader.run(query)).text, /in_progress/);
	s.setGh(jobId, { number: 91, url, runs: [] });
	await s.tickUntilChecked(jobId, "empty run list");
	assert.match((await reader.run({ verb: "ci receipt" })).text, /no workflow run/);
	s.setGh(jobId, { number: 91, url, runs: [], prFailure: true });
	await s.tickUntilChecked(jobId, "PR read failed");
	assert.equal((await reader.run({ verb: "ci receipt" })).text, `CI refresh for ${url}: forge unreadable; head not verified.`);
	set("in_progress", null);
	await s.tickUntilChecked(jobId, "pending");
	assert.match((await reader.run({ verb: "ci receipt" })).text, /pending/);
	set("completed", "success");
	writeFileSync(join(runDir, "ci-completion.json"), "{");
	await s.tickUntilChecked(jobId, "completed");
	assert.equal((await reader.run(query)).isError, true);
	const receipt = (await reader.run({ verb: "ci receipt" })).text;
	assert.ok(receipt.includes(`${url} on ${head}: green (run set `));
	await s.post.diffReview({ jobId, model: s.reviewer });
	await waitFor(() => s.promptsTo("ci-evidence-review").some(p => p.includes(receipt)), Boolean, { timeoutMs: 30_000, what: "review of the completed head" });
	s.setGh(jobId, { number: 91, url, runs: [{ ...run(21, "HEAD", "in_progress", null), run_attempt: 2 }] });
	await s.tickUntilChecked(jobId, "rerun pending");
	const rerun = (await reader.run({ verb: "ci receipt" })).text;
	assert.match(rerun, /pending/);
	assert.ok(rerun.includes(receipt.replace("CI observation:", "Earlier completion:")));
	s.setGh(jobId, { number: 91, url, state: "CLOSED", runs: [] });
	const callsBeforeClose = s.ghCalls().length;
	assert.equal((await s.tickUntilChecked(jobId, "closed PR")).observations[0]?.event, "pr_closed");
	assert.ok(!s.ghCalls().slice(callsBeforeClose).some(args => args[1]?.includes("/actions/runs")));
});

const PINNED = { version: "2.0.0", integrity: "sha512-pinned" };
const DEPS_CASES = {
	digest: { installed: { ...PINNED, integrity: "sha512-other" }, dir: true, names: "node_modules/x 2.0.0 installed with an integrity digest the lock does not pin" },
	"no digest": { installed: { version: "2.0.0" }, dir: true, names: "node_modules/x 2.0.0 installed without the integrity digest the lock pins" },
	removed: { installed: PINNED, dir: false, names: "node_modules/x 2.0.0 recorded as installed but its package directory is missing" },
	"absent, partly mapped": { installed: undefined, dir: false, names: "node_modules missing: node_modules/x 2.0.0 pinned but not installed", mapped: "partly" },
	"absent, fully mapped": { installed: undefined, dir: false, names: "node_modules missing: node_modules/x 2.0.0 pinned but not installed", mapped: "fully" },
	"absent, fully mapped, local delivery": { installed: undefined, dir: false, names: "node_modules missing: node_modules/x 2.0.0 pinned but not installed", mapped: "fully", local: true },
} as const;
const CHECK = { workflow: ".github/workflows/ci.yml", workflow_revision: "a".repeat(40), app_id: 15368, job: "checks" };
const TYPECHECK = { argv: ["npm", "run", "typecheck"], cwd: ".", check: CHECK };

for (const [name, c] of Object.entries(DEPS_CASES)) {
	test(`deps ${name}: a failed install names the pin and hands off per the C1 mapping`, { skip: SKIP, timeout: 180_000 }, async t => {
		const lock = JSON.stringify({ packages: { "": {}, "node_modules/x": PINNED } });
		const s = await startStack(t, false, { ".gitignore": "node_modules/\n", "package-lock.json": lock });
		const mapped = "mapped" in c ? c.mapped : undefined;
		const commands = mapped === "fully" ? [TYPECHECK] : [TYPECHECK, { argv: ["npm", "test"], cwd: "." }];
		if (mapped) await s.post.registry.update("demo", { required_commands: commands });
		const bin = process.env.PATH!.split(":")[0]!;
		const log = join(bin, "npm-calls");
		writeFileSync(join(bin, "npm"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\necho 'npm ERR! failed' >&2\nexit 1\n`, { mode: 0o700 });
		const hidden = c.installed ? `mkdir -p node_modules; printf '%s' '${JSON.stringify({ packages: { "node_modules/x": c.installed } })}' > node_modules/.package-lock.json` : ":";
		const plant = `${hidden}; ${c.dir ? "mkdir -p node_modules/x; echo '{}' > node_modules/x/package.json" : ":"}`;
		writeFileSync(join(bin, "git"), `#!/bin/sh\n/usr/bin/git "$@" || exit $?\ncase "$*" in\n"switch --no-track -c "*) ${plant};;\nesac\n`, { mode: 0o700 });
		const url = "https://github.com/example/demo/pull/93";
		const local = "local" in c && c.local;
		const jobId = local ? await s.dispatchLocal(`deps ${name}`) : await (async () => {
			const shipped = await s.ship(`deps ${name}`, url);
			s.setGh(shipped.jobId, { number: 93, url, runs: [] });
			await s.dispatch(shipped.jobId, shipped.model);
			return shipped.jobId;
		})();
		assert.equal(readFileSync(log, "utf8"), "ci\n", "an unsatisfied pin must not count as current");
		const brief = readFileSync(join(s.post.home, paths.briefFile(jobId)), "utf8");
		assert.ok(brief.includes(c.names), brief);
		const blocked = `hand off at once, reporting status blocked with ${c.names.replace("node_modules missing: ", "")} as the missing prerequisite`;
		// The brief states the real merge gate and never implies integration enforces the mapped checks (pre-C2).
		assert.ok(brief.includes(MERGE_GATING), brief);
		assert.ok(brief.includes("merging is gated only by the default-branch required checks on the exact pushed head"), brief);
		assert.doesNotMatch(brief, /required CI|must pass|handed off to parent integration|parent owns CI verification|integration (?:verifies|enforces) (?:the|each) mapped/);
		assert.deepEqual(JSON.parse(readFileSync(join(s.post.home, paths.requiredCommandsFile(jobId)), "utf8")), mapped ? commands : null);
		// After a failed host install no case, blocked or pushing, tells the worker to retry a network-capable install.
		assert.ok(brief.includes(NO_WORKER_INSTALL), brief);
		assert.doesNotMatch(brief, /Run `npm ci` yourself|If it still fails/);
		if (!mapped) {
			assert.ok(brief.includes(`No approved command-to-check mapping exists for this project: ${blocked}`), brief);
			return;
		}
		if (local) {
			// A local delivery cannot push, so even a fully mapped project gets no push-for-CI note: it hands off blocked.
			assert.ok(brief.includes(`This delivery does not push, so no CI check can stand in: ${blocked}`), brief);
			assert.doesNotMatch(brief, /Push and report without waiting/);
			return;
		}
		// The brief's stand-in is the identity actions-ci reads off the head's pending runs, not lint.yml's same-named job.
		const head = s.remoteHead(jobId);
		const at = (id: number, path: string) => ({ ...run(id, head, "in_progress", null), path, job: CHECK.job });
		s.setGh(jobId, { number: 93, url, runs: [at(31, CHECK.workflow), at(32, ".github/workflows/lint.yml")] });
		const exec = async (command: string, args: readonly string[], options: { cwd: string }) => execFileSync(command, args, { cwd: options.cwd, encoding: "utf8" });
		const runs = await readActionsCi({ cwd: s.post.fleet.require(jobId).worktree, exec, sha: head });
		const ids = runs.flatMap(r => r.jobs.map(j => actionsCheckIdentity(r.workflowPath ?? "", j.name))).sort();
		assert.deepEqual(ids, [".github/workflows/ci.yml#checks", ".github/workflows/lint.yml#checks"]);
		assert.ok(brief.includes(`["npm","run","typecheck"] in .: CI check ${ids[0]} (app 15368, workflow blob ${CHECK.workflow_revision})`), brief);
		assert.ok(!brief.includes(ids[1]!), "a same-named job in another workflow is not the approved check");
		if (mapped === "partly") {
			assert.ok(brief.includes(`["npm","test"] in .: no approved CI stand-in`), brief);
			assert.ok(brief.includes(`A command without a stand-in cannot be proven: ${blocked}`), brief);
		} else {
			assert.match(brief, /Push and report without waiting on those checks\./);
			assert.doesNotMatch(brief, /status blocked/);
		}
	});
}

function assertNoRunLink(text: string, what: string): void {
	assert.doesNotMatch(text, /actions\/runs\//, `${what} fabricated an Actions run link`);
}

test("promoted Codex worker reads completion with its recorded PR binding", { skip: SKIP, timeout: 240_000 }, async t => {
	const h = await codexWorkerHome(t, { native: { codex_ship: true }, ship: true });
	const job = await h.job("pr", "ship");
	const tool = (name: string, args: Record<string, unknown>) => ({ kind: "tool" as const, tool: name, arguments: args });
	const report = tool("report_result", h.shipReport(job.id));
	h.setScript({ turns: [[
		{ kind: "shell", command: "printf 'fixed\\n' > fix.txt" }, tool("git_commit", { message: "fix" }), tool("git_push", {}),
		tool("pr_create", { title: "CI receipt", body: "Test receipt after resume." }), tool("gh_read", { verb: "pr checks" }), report,
	], [tool("gh_read", { verb: "ci receipt" }), report]] });
	const ready = join(h.root, "ci-ready");
	const publish = async () => {
		const record = await waitFor(() => h.record(job.id), r => r?.phase === "held", { timeoutMs: 60_000, what: "held native PR" });
		assert.ok(record);
		const head = h.git(job.id, "rev-parse", "HEAD");
		const watch = new CiWatch({ home: h.b.home, jobs: () => [record], now: () => new Date(Date.now() + 86_400_000),
			pr: async () => ({ merged: false, head_sha: head, url: FORGE_PR_URL }),
			runs: async () => [{ headSha: head, status: "completed", conclusion: "success", databaseId: 21 }] });
		assert.equal((await watch.tick()).observations[0]?.event, "ci_green");
		writeFileSync(ready, "");
	};
	await Promise.all([publish(), h.run([job.dispatch(), h.awaitFile(ready), h.waitEvent(job.id, "agent_settled"),
		{ kind: "tool_calls", calls: [{ name: "cp_send", args: { job_id: job.id, message: "Read the CI receipt and report." } }] },
		h.waitEvent(job.id, "envelope_received", 2)])]);
	const results = h.lines<{ tool: string; result: { contentItems: { text: string }[] } }>("tool-results.jsonl");
	assert.ok(results.filter(r => r.tool === "gh_read").at(-1)?.result.contentItems.some(i => i.text.includes(`${FORGE_PR_URL} on ${h.git(job.id, "rev-parse", "HEAD")}: green`)));
});

test(
	"ci evidence: wake, cp_integrate and the promote name only the current head's failing run, and none once it is gone",
	{ skip: SKIP, timeout: 600_000 },
	async (t) => {
		const stack = await startStack(t);
		const prUrl = "https://github.com/example/demo/pull/61";
		const exact = "(run 6 https://github.com/example/demo/actions/runs/6)";
		const { jobId, script, model } = await stack.ship("red, then fixed", prUrl, (id) => [stack.push(id, "v2"), stack.report(id, prUrl)]);

		// No run on the pushed head yet; the branch's only failure is on an older sha (wrong head).
		stack.setGh(jobId, { number: 61, url: prUrl, runs: [], branchRuns: [run(1, OLD, "completed", "failure")] });
		await stack.dispatch(jobId, model);
		const h1 = stack.remoteHead(jobId);
		const superseded = await stack.integration(jobId, (r) => r.head_sha === h1 && r.facts.some((f) => f.startsWith("ci: ")), "the envelope's CI read");
		assert.match(ciFact(superseded), /^ci: superseded/);
		assert.equal(superseded.next, "wait");
		assert.deepEqual(runRefs([...superseded.facts, superseded.reason].join("\n")), []);
		assert.deepEqual((await stack.tickUntilChecked(jobId, "wrong-head failure only")).observations, []);

		// Green conclusions (skipped, neutral, success) plus one unfinished run: nothing is failing yet.
		const green = [run(2, h1, "completed", "skipped", "lint"), run(3, h1, "completed", "neutral", "docs"), run(4, h1, "completed", "success")];
		stack.setGh(jobId, { number: 61, url: prUrl, runs: [...green, run(5, h1, "in_progress", null, "e2e")] });
		const unfinished = await stack.post.integrate({ jobId });
		assert.match(ciFact(unfinished), /^ci: in_progress/);
		assert.equal(unfinished.next, "wait");
		assert.deepEqual(runRefs([...unfinished.facts, unfinished.reason].join("\n")), []);
		assert.deepEqual((await stack.tickUntilChecked(jobId, "unfinished run")).observations, []);

		// The unfinished run passes and run 6 fails on h1; run 8 (on whatever head is pushed) is the fix's green run.
		stack.setGh(jobId, {
			number: 61,
			url: prUrl,
			runs: [...green, run(5, h1, "completed", "success", "e2e"), run(6, h1, "completed", "failure"), run(8, "HEAD", "completed", "success")],
		});
		const receiptPath = join(stack.post.home, paths.runDir(jobId), "ci-completion.json");
		rmSync(receiptPath);
		mkdirSync(receiptPath);
		const red = await stack.tickUntilChecked(jobId, "current failure");
		assert.equal(red.observations.length, 1, JSON.stringify(red.observations));
		const failed = red.observations[0] as CiObservation;
		assert.deepEqual([failed.event, failed.head_sha, failed.run_id, failed.run_url], ["ci_failed", h1, 6, "https://github.com/example/demo/actions/runs/6"]);
		const wake = formatCiNotice(red.observations);
		assert.ok(wake.includes(exact), wake);
		assert.deepEqual(runRefs(wake), ["6"]);
		const refused = await stack.integration(jobId, (r) => r.head_sha === h1 && r.next === "resolve", "the continuation's CI-failed refusal");
		assert.ok(ciFact(refused).endsWith(exact), ciFact(refused));
		assert.deepEqual(runRefs([...refused.facts, refused.reason].join("\n")), ["6"]);
		const promote = await waitFor(() => stack.promptsTo(script).find((p) => p.includes(exact)), Boolean, { timeoutMs: 60_000, what: "the promote naming run 6" });
		assert.deepEqual([...new Set(runRefs(promote as string))], ["6"]);
		rmSync(receiptPath, { recursive: true });

		// The promoted implementer pushes a fix: run 6 is now on a superseded head, and nothing may still name it.
		const h2 = await waitFor(() => stack.remoteHead(jobId), (sha) => sha !== h1, { timeoutMs: 60_000, what: "the fix push" });
		const fixed = await stack.integration(jobId, (r) => r.head_sha === h2 && r.facts.some((f) => f.startsWith("ci: ")), "the fixed head's CI read");
		assert.match(ciFact(fixed), /^ci: green/);
		assert.deepEqual(runRefs([...fixed.facts, fixed.reason].join("\n")), []);
		const after = await stack.tickUntilChecked(jobId, "fixed head");
		assert.deepEqual(after.observations.map((o) => [o.event, o.head_sha, o.run_id, o.run_url]), [["ci_green", h2, undefined, undefined]]);
		assert.deepEqual(runRefs(formatCiNotice(after.observations)), []);
		assert.equal(stack.ghCalls().some((args) => args[0] === "pr" && args[1] === "merge"), false, "a red or unreviewed head was merged");
	},
);

test(
	"ci evidence: absent head, absent run id, a branch-name PR ref and an enterprise host never fabricate an Actions link",
	{ skip: SKIP, timeout: 600_000 },
	async (t) => {
		const stack = await startStack(t);
		const gheUrl = "https://ghe.example.com/example/demo/pull/71";
		const branchUrl = "https://github.com/example/demo/pull/72";
		const enterprise = await stack.ship("enterprise-host PR", gheUrl);
		const byBranch = await stack.ship("branch-name PR ref", branchUrl);
		stack.setGh(enterprise.jobId, { number: 71, url: gheUrl, omitHead: true, runs: [] });
		stack.setGh(byBranch.jobId, { number: 72, url: branchUrl, omitHead: true, runs: [] });
		await stack.dispatch(enterprise.jobId, enterprise.model);
		await stack.dispatch(byBranch.jobId, byBranch.model);

		// Absent head: gh names no head commit, so there is no head to read CI for, let alone blame a run on.
		for (const jobId of [enterprise.jobId, byBranch.jobId]) {
			const noHead = await stack.integration(jobId, (r) => r.facts.some((f) => f.includes("no head commit")), `${jobId}: the envelope's no-head read`);
			assert.equal(noHead.next, "retry");
			assert.deepEqual(runRefs([...noHead.facts, noHead.reason].join("\n")), []);
		}

		// A PR ref that is a branch name, not a URL: the failing run is named by id alone.
		stack.setGh(byBranch.jobId, { number: 72, url: branchUrl, runs: [run(17, "HEAD", "completed", "failure")] });
		const named = await stack.post.integrate({ jobId: byBranch.jobId, pr: byBranch.jobId });
		assert.equal(named.next, "resolve");
		assert.ok(ciFact(named).endsWith("(run 17)"), ciFact(named));
		assertNoRunLink([...named.facts, named.reason].join("\n"), "a branch-name PR ref");
		const branchPromote = await waitFor(() => stack.promptsTo(byBranch.script).find((p) => p.includes("(run 17)")), Boolean, { timeoutMs: 60_000, what: "the promote naming run 17" });
		assertNoRunLink(branchPromote as string, "the branch-name promote");

		// A completed failing run without an id is malformed Actions data: unreadable, never a reference.
		stack.setGh(enterprise.jobId, { number: 71, url: gheUrl, runs: [run(undefined, "HEAD", "completed", "failure")] });
		const noId = await stack.post.integrate({ jobId: enterprise.jobId });
		assert.equal(noId.next, "retry");
		assert.match(noId.reason, /could not read CI/);
		assert.deepEqual(runRefs([...noId.facts, noId.reason].join("\n")), []);
		const unreadable = await stack.tickUntilChecked(enterprise.jobId, "run without id");
		assert.deepEqual(unreadable.observations, []);
		assert.ok(unreadable.tick.errors.some((error) => error.job_id === enterprise.jobId), JSON.stringify(unreadable.tick.errors));

		// An enterprise host: the wake, the continuation's refusal and its promote name run 16 with no github.com link.
		stack.setGh(enterprise.jobId, { number: 71, url: gheUrl, runs: [run(16, "HEAD", "completed", "failure")] });
		const red = await stack.tickUntilChecked(enterprise.jobId, "enterprise failure");
		assert.deepEqual(red.observations.map((o) => [o.event, o.run_id, o.run_url]), [["ci_failed", 16, undefined]]);
		const enterpriseReceipt = ciCompletion(join(stack.post.home, paths.runDir(enterprise.jobId)), gheUrl, stack.remoteHead(enterprise.jobId));
		assert.ok(enterpriseReceipt?.includes(`${gheUrl} on ${stack.remoteHead(enterprise.jobId)}: failed`));
		const wake = formatCiNotice(red.observations);
		assert.ok(wake.includes("(run 16)"), wake);
		assertNoRunLink(wake, "the enterprise wake");
		const refused = await stack.integration(enterprise.jobId, (r) => r.next === "resolve", "the enterprise CI-failed refusal");
		assert.ok(ciFact(refused).endsWith("(run 16)"), ciFact(refused));
		assertNoRunLink([...refused.facts, refused.reason].join("\n"), "the enterprise refusal");
		const promote = await waitFor(() => stack.promptsTo(enterprise.script).find((p) => p.includes("(run 16)")), Boolean, { timeoutMs: 60_000, what: "the promote naming run 16" });
		assertNoRunLink(promote as string, "the enterprise promote");
		assert.equal(stack.ghCalls().some((args) => args[0] === "pr" && args[1] === "merge"), false, "a red head was merged");
	},
);
