/**
 * The implementer's apply_patch tool on a real dispatched pi worker: the model's calls go through the worker-reporter
 * extension, and the outcome is read from the worktree and the run log's tool results.
 */
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { paths } from "../../src/contracts.ts";
import { routeNamed, type ScriptStep, treehouseAvailable, waitFor } from "../harness/index.ts";
import { offeredTools, packageBench } from "../harness/package-home.ts";

const SKIP = treehouseAvailable() ? false : "apply-patch-tool e2e needs treehouse on PATH";
// A legal 240-byte name whose `.<name>.apply_patch-<pid>-old0` backup name exceeds the 255-byte NAME_MAX.
const LONG = `L${"x".repeat(239)}`;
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
	const bash = (command: string): ScriptStep => ({ kind: "tool_calls", calls: [{ name: "bash", args: { command } }] });
	const steps: ScriptStep[] = [
		patch("*** Add File: notes/a.txt", "+alpha", "+beta", "+gamma", "*** Add File: notes/b.txt", "+bye",
			"*** Add File: docs/example.md", "+Example:", "+*** Delete File: README.md", "+end",
			"*** Add File: src/x.py", "+def f():", "+    if a:", "+        b()", "+    c()",
			"*** Add File: tool.sh", "+#!/bin/sh", "+echo one",
			"*** Update File: README.md", "@@", " # demo", "+", "+Patched by apply_patch."),
		bash(`ln notes/a.txt notes/link.txt && chmod 755 tool.sh && mkdir locked && printf 'x\\n' > locked/x.txt && chmod 555 locked && mkdir bin && printf '\\377\\376\\000' > bin/tool.bin && chmod 755 bin/tool.bin && printf 'long\\n' > ${LONG}`),
		patch("*** Update File: notes/a.txt", "@@", " alpha", "-beta", "+BETA", " gamma", "*** Delete File: notes/b.txt",
			"*** Update File: tool.sh", "@@", "-echo one", "+echo two"),
		patch("*** Update File: docs/example.md", "@@", " Example:", " *** Delete File: README.md", "-end", "+END"),
		patch("*** Update File: src/x.py", "@@", " if a:", "-        b()", "+        d()"),
		patch("*** Update File: notes/a.txt", "@@", "-alpha", "+ALPHA", "*** Add File: notes/c.txt", "+new",
			"*** Update File: README.md", "@@", "-this line is not in the file", "+x"),
		patch("*** Add File: ../escape.txt", "+out"),
		patch("*** Add File: notes/ok.txt", "+ok", "*** Add File: .env.local", "+TOKEN=x"),
		patch("*** Add File: id_rsa", "+key"),
		bash("apply_patch < change.patch"),
		patch("*** Update File: notes/a.txt", "@@", "-alpha", "+ALPHA", "*** Delete File: tool.sh",
			"*** Update File: locked/x.txt", "@@", "-x", "+y"),
		bash("chmod 755 locked"),
		patch("*** Update File: notes/a.txt", "@@", "-alpha", "+ALPHA", "*** Add File: fresh/dir/new.txt", "+new",
			"*** Delete File: bin/tool.bin", `*** Delete File: ${LONG}`),
		{ kind: "hang" },
	];
	const jobId = await f.job("patch", "ship");
	const model = f.script("patch", steps);
	routeNamed(f.home, [model]);
	await f.post.dispatch({ jobId, task: "Edit with apply_patch.", model, fetch: false });
	const worktree = f.post.fleet.require(jobId).worktree;
	const ends = await waitFor(() => toolEnds(join(f.home, paths.eventsFile(jobId))), (rows) => rows.length >= steps.length - 1,
		{ timeoutMs: 90_000, what: "every apply_patch result" });
	const [added, setup, updated, example, indent, rollback, escape, excluded, key, shell, failing, , published] = ends;
	const file = (path: string) => readFileSync(join(worktree, path), "utf8");
	const mode = (path: string) => statSync(join(worktree, path)).mode & 0o777;

	assert.ok(offeredTools(f.provider.requests("patch")[0]).includes("apply_patch"), "an implementer is offered apply_patch");
	assert.equal(added?.error, false, added?.text);
	assert.match(added?.text ?? "", /A notes\/a\.txt.*A notes\/b\.txt.*M README\.md/);
	assert.equal(setup?.error, false, setup?.text);
	assert.equal(updated?.error, false, updated?.text);
	assert.equal(file("notes/a.txt"), "alpha\nBETA\ngamma\n");
	assert.equal(file("notes/link.txt"), "alpha\nbeta\ngamma\n", "a hard link to the patched file keeps its bytes");
	assert.equal(existsSync(join(worktree, "notes/b.txt")), false, "Delete File removes the file it names");
	assert.deepEqual([file("tool.sh"), mode("tool.sh")], ["#!/bin/sh\necho two\n", 0o755], "an update keeps the file's mode");
	// A context line that looks like a directive is context: README.md must survive.
	assert.equal(example?.error, false, example?.text);
	assert.equal(file("docs/example.md"), "Example:\n*** Delete File: README.md\nEND\n");
	assert.equal(file("README.md"), "# demo\n\nPatched by apply_patch.\n");
	// Context that matched only after trimming keeps the file's own indentation.
	assert.equal(indent?.error, false, indent?.text);
	assert.equal(file("src/x.py"), "def f():\n    if a:\n        d()\n    c()\n");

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

	// A filesystem failure (a read-only directory) after a valid edit and a delete: nothing changes, no temp file stays.
	if (process.getuid?.() !== 0) {
		assert.equal(failing?.error, true, failing?.text);
		assert.match(failing?.text ?? "", /no file was changed/);
		assert.equal(file("notes/a.txt"), "alpha\nBETA\ngamma\n");
		assert.deepEqual([file("tool.sh"), mode("tool.sh")], ["#!/bin/sh\necho two\n", 0o755], "the deleted executable is back as it was");
		assert.equal(file("locked/x.txt"), "x\n");
		const strays = ["notes", ".", "locked"].flatMap((dir) => readdirSync(join(worktree, dir)).filter((name) => name.includes(".apply_patch-")));
		assert.deepEqual(strays, []);
	}

	// A failure while publishing: notes/a.txt is replaced, fresh/dir/new.txt placed and bin/tool.bin moved aside before the
	//   long name's backup rename fails (ENAMETOOLONG). Rollback must restore the raw bytes and mode and remove only the
	//   directories the patch made.
	assert.equal(published?.error, true, published?.text);
	assert.match(published?.text ?? "", /no file was changed.*every change was undone/);
	assert.match(published?.text ?? "", /ENAMETOOLONG[^"]*rename/, "the failure is a publish rename, after earlier entries moved");
	assert.equal(file("notes/a.txt"), "alpha\nBETA\ngamma\n");
	assert.equal(existsSync(join(worktree, "fresh")), false, "directories the patch made are removed");
	assert.deepEqual([...readFileSync(join(worktree, "bin/tool.bin"))], [0xff, 0xfe, 0x00], "non-UTF-8 bytes are restored as they were");
	assert.equal(mode("bin/tool.bin"), 0o755);
	assert.equal(file(LONG), "long\n");
	const strays = ["notes", ".", "bin"].flatMap((dir) => readdirSync(join(worktree, dir)).filter((name) => name.includes(".apply_patch-")));
	assert.deepEqual(strays, [], "no sidecar or backup stays behind");
});
