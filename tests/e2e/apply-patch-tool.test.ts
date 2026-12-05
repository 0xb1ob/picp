/**
 * The implementer's apply_patch tool on a real dispatched pi worker: the model's calls go through the worker-reporter
 * extension, and the outcome is read from the worktree and the run log's tool results.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { paths } from "../../src/contracts.ts";
import { routeNamed, type ScriptStep, treehouseAvailable, waitFor } from "../harness/index.ts";
import { offeredTools, packageBench } from "../harness/package-home.ts";

const SKIP = treehouseAvailable() ? false : "apply-patch-tool e2e needs treehouse on PATH";
const patch = (...body: string[]): ScriptStep =>
	({ kind: "tool_calls", calls: [{ name: "apply_patch", args: { input: ["*** Begin Patch", ...body, "*** End Patch"].join("\n") } }] });
const toolEnds = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : []).map((line) => JSON.parse(line) as { payload?: Record<string, unknown> })
	.filter((event) => event.payload?.type === "tool_execution_end")
	.map(({ payload = {} }) => ({ tool: String(payload.toolName), error: payload.isError === true, text: JSON.stringify(payload.result ?? {}) }));

// Scenario: an implementer adds, updates and deletes files with apply_patch; a patch with one bad hunk, a path outside
//   the worktree, an excluded path or a key path changes nothing and says why. Catches partial writes and a tool that
//   escapes the worktree or the job's exclude_paths.
test("apply_patch: add/update/delete land; a bad hunk, an escape, an excluded or key path change nothing", { skip: SKIP, timeout: 300_000 }, async (t) => {
	const f = await packageBench(t);
	const steps: ScriptStep[] = [
		patch("*** Add File: notes/a.txt", "+alpha", "+beta", "+gamma", "*** Add File: notes/b.txt", "+bye",
			"*** Update File: README.md", "@@", " # demo", "+", "+Patched by apply_patch."),
		patch("*** Update File: notes/a.txt", "@@", " alpha", "-beta", "+BETA", " gamma", "*** Delete File: notes/b.txt"),
		patch("*** Update File: notes/a.txt", "@@", "-alpha", "+ALPHA", "*** Add File: notes/c.txt", "+new",
			"*** Update File: README.md", "@@", "-this line is not in the file", "+x"),
		patch("*** Add File: ../escape.txt", "+out"),
		patch("*** Add File: notes/ok.txt", "+ok", "*** Add File: .env.local", "+TOKEN=x"),
		patch("*** Add File: id_rsa", "+key"),
		{ kind: "tool_calls", calls: [{ name: "bash", args: { command: "apply_patch < change.patch" } }] },
		{ kind: "hang" },
	];
	const jobId = await f.job("patch", "ship");
	const model = f.script("patch", steps);
	routeNamed(f.home, [model]);
	await f.post.dispatch({ jobId, task: "Edit with apply_patch.", model, fetch: false });
	const worktree = f.post.fleet.require(jobId).worktree;
	const ends = await waitFor(() => toolEnds(join(f.home, paths.eventsFile(jobId))), (rows) => rows.length >= steps.length - 1,
		{ timeoutMs: 90_000, what: "every apply_patch result" });
	const [added, updated, rollback, escape, excluded, key, shell] = ends;
	const file = (path: string) => readFileSync(join(worktree, path), "utf8");

	assert.ok(offeredTools(f.provider.requests("patch")[0]).includes("apply_patch"), "an implementer is offered apply_patch");
	assert.equal(added?.error, false, added?.text);
	assert.match(added?.text ?? "", /A notes\/a\.txt.*A notes\/b\.txt.*M README\.md/);
	assert.equal(updated?.error, false, updated?.text);
	assert.equal(file("README.md"), "# demo\n\nPatched by apply_patch.\n");
	assert.equal(file("notes/a.txt"), "alpha\nBETA\ngamma\n");
	assert.equal(existsSync(join(worktree, "notes/b.txt")), false, "Delete File removes the file it names");

	assert.equal(rollback?.error, true);
	assert.match(rollback?.text ?? "", /no file was changed/);
	assert.match(rollback?.text ?? "", /README\.md hunk 1: these 1 line\(s\) were not found/);
	assert.match(rollback?.text ?? "", /\|this line is not in the file/, "the error quotes the lines that did not match");
	assert.equal(file("notes/a.txt"), "alpha\nBETA\ngamma\n", "the valid hunk before the bad one is not written");
	assert.equal(existsSync(join(worktree, "notes/c.txt")), false, "nor is the Add File beside it");

	assert.equal(escape?.error, true);
	assert.match(escape?.text ?? "", /outside the worktree/);
	assert.equal(existsSync(join(worktree, "..", "escape.txt")), false);
	assert.equal(excluded?.error, true);
	assert.match(excluded?.text ?? "", /an excluded path \(\.env\.local matches \*\*\/\.env\*/);
	assert.equal(existsSync(join(worktree, "notes/ok.txt")), false, "a refused path refuses the whole patch");
	assert.equal(key?.error, true);
	assert.match(key?.text ?? "", /never reads a private ssh key/);
	assert.equal(existsSync(join(worktree, "id_rsa")), false);
	assert.equal(shell?.tool, "bash");
	assert.match(shell?.text ?? "", /call the apply_patch tool/, "a shell apply_patch points at the tool");
});
