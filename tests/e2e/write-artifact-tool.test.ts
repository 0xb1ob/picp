/**
 * The planner's write_artifact tool on a real dispatched pi worker: a delivery:board job writes its three files and
 * publishes; writes aimed at the worktree, a ../ sibling or through a symlink out of the artifact dir are refused.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { LAYOUT, paths } from "../../src/contracts.ts";
import { readRunEvents, routeNamed, type ScriptStep, treehouseAvailable, waitFor } from "../harness/index.ts";
import { offeredTools, packageBench } from "../harness/package-home.ts";

const SKIP = treehouseAvailable() ? false : "write-artifact-tool e2e needs treehouse on PATH";
const toolEnds = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : []).map((line) => JSON.parse(line) as { payload?: Record<string, unknown> })
	.filter((event) => event.payload?.type === "tool_execution_end")
	.map(({ payload = {} }) => ({ tool: String(payload.toolName), error: payload.isError === true, text: JSON.stringify(payload.result ?? {}) }));
const write = (args: () => { path: string; content: string }): ScriptStep => ({ kind: "tool_calls", calls: [{ name: "write_artifact", args }] });

// Scenario: a pi planner on a delivery:board job writes board.json, site/index.html and report.md with write_artifact and
//   reports; the board publishes with no parent message. Escapes to the worktree, a ../ sibling and a symlink into the
//   project clone are refused and write nothing. Catches an unscoped writer and a planner that cannot deliver a board.
test("write_artifact: a pi planner writes and publishes its board; every escape is refused", { skip: SKIP, timeout: 300_000 }, async (t) => {
	const f = await packageBench(t);
	const jobId = await f.job("board", "research", "board");
	const dir = join(f.home, paths.artifactDir(jobId));
	const clone = f.post.registry.pathOf("demo");
	mkdirSync(dir, { recursive: true });
	symlinkSync(clone, join(dir, "wt"));
	const worktree = () => f.post.fleet.require(jobId).worktree;
	const board = JSON.stringify({ title: "Board", description: "A board.", job_ids: [jobId], created_at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z") });
	const steps: ScriptStep[] = [
		write(() => ({ path: join(dir, "board.json"), content: board })),
		write(() => ({ path: "site/index.html", content: "<p>board</p>\n" })),
		write(() => ({ path: "report.md", content: "# Goal\n" })),
		write(() => ({ path: join(worktree(), "README.md"), content: "x" })),
		write(() => ({ path: "../other-job/board.json", content: "x" })),
		write(() => ({ path: "wt/escape.txt", content: "x" })),
		{ kind: "tool_calls", calls: [{ name: "report_result", args: () => ({ job_id: jobId, kind: "research", status: "done", summary: "Board written.",
			artifact_path: join(dir, "board.json") }) }] },
		{ kind: "hang" },
	];
	const model = f.script("board", steps);
	routeNamed(f.home, [model]);
	await f.post.dispatch({ jobId, task: "Publish a board of the repo.", model, fetch: false });
	const ends = await waitFor(() => toolEnds(join(f.home, paths.eventsFile(jobId))), (rows) => rows.length >= steps.length - 1,
		{ timeoutMs: 90_000, what: "every write_artifact result" });
	const [boardJson, site, report, toWorktree, sibling, viaLink] = ends;

	const offered = offeredTools(f.provider.requests("board")[0]);
	assert.ok(offered.includes("write_artifact"), "a planner is offered write_artifact");
	for (const tool of ["write", "edit", "apply_patch"]) assert.ok(!offered.includes(tool), `a planner is not offered ${tool}`);
	for (const end of [boardJson, site, report]) assert.equal(end?.error, false, end?.text);
	assert.equal(readFileSync(join(dir, "board.json"), "utf8"), board);
	assert.equal(readFileSync(join(dir, "site/index.html"), "utf8"), "<p>board</p>\n");
	assert.equal(readFileSync(join(dir, "report.md"), "utf8"), "# Goal\n");
	for (const end of [toWorktree, sibling, viaLink]) {
		assert.equal(end?.error, true, end?.text);
		assert.match(end?.text ?? "", /writes only inside the artifact directory/);
	}
	assert.equal(readFileSync(join(worktree(), "README.md"), "utf8"), "# demo\n");
	assert.equal(existsSync(join(dir, "..", "other-job")), false);
	assert.equal(existsSync(join(clone, "escape.txt")), false);

	await waitFor(() => readRunEvents(f.home, jobId).filter((event) => event.type === "envelope_received").length, (n) => n === 1,
		{ timeoutMs: 60_000, what: "the accepted board envelope" });
	const published = join(f.home, LAYOUT.state, "boards", jobId);
	assert.ok(existsSync(join(published, "board.json")) && existsSync(join(published, "site/index.html")), "the board is published");
	for (const repo of [worktree(), clone]) assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: repo, encoding: "utf8" }), "");
});

// Scenario: an implementer's tool list never carries write_artifact. Catches the tool leaking past the planner role.
test("write_artifact is not offered to an implementer", { skip: SKIP, timeout: 300_000 }, async (t) => {
	const f = await packageBench(t);
	const jobId = await f.job("impl", "ship");
	const model = f.script("impl", [{ kind: "hang" }]);
	routeNamed(f.home, [model]);
	await f.post.dispatch({ jobId, task: "Wait.", model, fetch: false });
	await waitFor(() => f.provider.requests("impl").length, (n) => n >= 1, { timeoutMs: 60_000, what: "the implementer's first request" });
	assert.ok(!offeredTools(f.provider.requests("impl")[0]).includes("write_artifact"));
});
