/**
 * The implementer's apply_patch tool on a real dispatched pi worker: the model's calls go through the worker-reporter
 * extension, and the outcome is read from the worktree and the run log's tool results.
 */
import assert from "node:assert/strict";
import fs, { chmodSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import { applyPatch } from "../../src/apply-patch.ts";
import { LAYOUT, paths } from "../../src/contracts.ts";
import { SCAFFOLD_MANDATE_DEFAULTS } from "../../src/mandate-defaults.ts";
import { routeNamed, type ScriptStep, treehouseAvailable, waitFor } from "../harness/index.ts";
import { offeredTools, packageBench } from "../harness/package-home.ts";

const SKIP = treehouseAvailable() ? false : "apply-patch-tool e2e needs treehouse on PATH";
// A legal 240-byte name: scratch names must stay bounded, never grow from it past the 255-byte NAME_MAX.
const LONG = `L${"x".repeat(239)}`;
const envelope = (body: string[]) => ({ input: ["*** Begin Patch", ...body, "*** End Patch"].join("\n") });
const patch = (...body: string[]): ScriptStep => ({ kind: "tool_calls", calls: [{ name: "apply_patch", args: envelope(body) }] });
const bash = (command: string | (() => string)): ScriptStep =>
	({ kind: "tool_calls", calls: [{ name: "bash", args: typeof command === "string" ? { command } : () => ({ command: command() }) }] });
const toolEnds = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : []).map((line) => JSON.parse(line) as { payload?: Record<string, unknown> })
	.filter((event) => event.payload?.type === "tool_execution_end")
	.map(({ payload = {} }) => ({ tool: String(payload.toolName), error: payload.isError === true, text: JSON.stringify(payload.result ?? {}) }));
const sidecarsIn = (dir: string) => readdirSync(dir).filter((name) => name.startsWith(".apply_patch-")).sort();

// Scenario: an implementer adds, updates and deletes files with apply_patch; a patch with one bad hunk, a path outside
//   the worktree, an excluded path or a key path changes nothing and says why. Catches partial writes and a tool that
//   escapes the worktree or the job's exclude_paths.
test("apply_patch: add/update/delete land; a bad hunk, an escape, an excluded or key path change nothing", { skip: SKIP, timeout: 300_000 }, async (t) => {
	const f = await packageBench(t);
	const steps: ScriptStep[] = [
		patch("*** Add File: notes/a.txt", "+alpha", "+beta", "+gamma", "*** Add File: notes/b.txt", "+bye",
			"*** Add File: docs/example.md", "+Example:", "+*** Delete File: README.md", "+end",
			"*** Add File: src/x.py", "+def f():", "+    if a:", "+        b()", "+    c()",
			"*** Add File: tool.sh", "+#!/bin/sh", "+echo one",
			"*** Update File: README.md", "@@", " # demo", "+", "+Patched by apply_patch."),
		bash(`ln notes/a.txt notes/link.txt && chmod 755 tool.sh && printf 'long\\n' > ${LONG}`),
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
		patch(`*** Delete File: ${LONG}`),
		{ kind: "hang" },
	];
	const jobId = await f.job("patch", "ship");
	const model = f.script("patch", steps);
	routeNamed(f.home, [model]);
	await f.post.dispatch({ jobId, task: "Edit with apply_patch.", model, fetch: false });
	const worktree = f.post.fleet.require(jobId).worktree;
	const ends = await waitFor(() => toolEnds(join(f.home, paths.eventsFile(jobId))), (rows) => rows.length >= steps.length - 1,
		{ timeoutMs: 90_000, what: "every apply_patch result" });
	const [added, setup, updated, example, indent, rollback, escape, excluded, key, shell, long] = ends;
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

	assert.equal(long?.error, false, long?.text);
	assert.equal(existsSync(join(worktree, LONG)), false, "a legal long name is deletable: scratch names are bounded");
	assert.deepEqual([...sidecarsIn(worktree), ...sidecarsIn(join(worktree, "notes"))], [], "no sidecar or backup stays behind");
});

// Scenario: final paths that clash as file and directory (either order), a read-only file, a BOM file, entries squatting
//   on scratch names, an Add aimed at the next backup name, and a delete in a read-only directory after an update, an
//   add, an executable binary's delete and a script's delete were published. Catches stranded or deleted files, widened
//   write access, a lost BOM, adopted foreign entries, and published entries left behind on a later failure.
test("apply_patch commit edges: path clashes, read-only files, BOM, squatted sidecars, a publish-time failure", { skip: SKIP, timeout: 300_000 }, async (t) => {
	const f = await packageBench(t);
	const user = process.getuid?.() !== 0;
	let jobId = "";
	const pid = () => f.post.fleet.require(jobId).worker.pid;
	// A group the worker belongs to besides its primary one; a single-group runner checks the gid it has.
	const group = process.getgroups?.().find((gid) => gid !== process.getgid?.()) ?? process.getgid?.() ?? 0;
	const steps: ScriptStep[] = [
		patch("*** Add File: scratch/s.txt", "+s", "*** Add File: notes/a.txt", "+alpha", "*** Add File: tool.sh", "+#!/bin/sh",
			"*** Add File: coll/c.txt", "+c"),
		bash(() => [
			"printf '\\357\\273\\277one\\ntwo\\n' > bom.txt && printf 'ro\\n' > ro.txt && chmod 444 ro.txt && chmod 755 tool.sh",
			"mkdir bin && printf '\\377\\376\\000' > bin/tool.bin && chmod 755 bin/tool.bin",
			"mkdir locked && printf 'x\\n' > locked/x.txt && chmod 555 locked && printf 'secret\\n' > priv.txt && chmod 600 priv.txt",
			`printf 'g\\n' > grp.txt && chgrp ${group} grp.txt && chmod 640 grp.txt`,
			"printf 'm\\n' > mv.sh && chmod 755 mv.sh && printf 'old\\n' > dst.txt && chmod 600 dst.txt",
			`ln -s /nonexistent scratch/.apply_patch-${pid()}-new0 && ln -s /nonexistent scratch/.apply_patch-${pid()}-old0`,
		].join(" && ")),
		patch("*** Add File: cx/f", "+f", "*** Add File: cx", "+c"),
		patch("*** Add File: cy", "+c", "*** Add File: cy/f", "+f"),
		patch("*** Update File: bom.txt", "@@", "-one", "+ONE", " two"),
		patch("*** Update File: ro.txt", "@@", "-ro", "+rw"),
		patch("*** Update File: scratch/s.txt", "@@", "-s", "+S"),
		{ kind: "tool_calls", calls: [{ name: "apply_patch", args: () =>
			envelope(["*** Update File: coll/c.txt", "@@", "-c", "+C", `*** Add File: coll/.apply_patch-${pid()}-old0`, "+mine"]) }] },
		patch("*** Update File: priv.txt", "@@", "-secret", "+SECRET"),
		patch("*** Update File: grp.txt", "@@", "-g", "+G"),
		patch("*** Delete File: dst.txt", "*** Update File: mv.sh", "*** Move to: dst.txt", "@@", "-m", "+M"),
		patch("*** Update File: notes/a.txt", "@@", "-alpha", "+ALPHA", "*** Add File: fresh/dir/new.txt", "+new",
			"*** Delete File: bin/tool.bin", "*** Delete File: tool.sh", "*** Delete File: locked/x.txt"),
		bash("chmod 755 locked"),
		{ kind: "hang" },
	];
	jobId = await f.job("edges", "ship");
	const model = f.script("edges", steps);
	routeNamed(f.home, [model]);
	await f.post.dispatch({ jobId, task: "Edit with apply_patch.", model, fetch: false });
	const worktree = f.post.fleet.require(jobId).worktree;
	const ends = await waitFor(() => toolEnds(join(f.home, paths.eventsFile(jobId))), (rows) => rows.length >= steps.length - 1,
		{ timeoutMs: 90_000, what: "every apply_patch result" });
	const [added, setup, clashA, clashB, bom, readOnly, squatted, collide, priv, grouped, moved, published] = ends;
	const at = (path: string) => join(worktree, path);
	const text = (path: string) => readFileSync(at(path), "utf8");
	const sidecars = (dir: string) => sidecarsIn(at(dir));

	assert.equal(added?.error, false, added?.text);
	assert.equal(setup?.error, false, setup?.text);
	for (const [clash, path] of [[clashA, "cx"], [clashB, "cy"]] as const) {
		assert.equal(clash?.error, true, clash?.text);
		assert.match(clash?.text ?? "", /no file was changed.*would be both a file and the directory of/);
		assert.equal(existsSync(at(path)), false, `${path}: a clashing patch leaves the tree unchanged`);
	}
	assert.deepEqual(sidecars("."), []);
	assert.equal(bom?.error, false, bom?.text);
	assert.deepEqual(readFileSync(at("bom.txt")), Buffer.from([0xef, 0xbb, 0xbf, ...Buffer.from("ONE\ntwo\n")]), "the leading BOM is kept");
	if (user) {
		assert.equal(readOnly?.error, true, readOnly?.text);
		assert.match(readOnly?.text ?? "", /ro\.txt is not writable/);
		assert.equal(text("ro.txt"), "ro\n");
	}
	// The squatting dangling links are skipped, never adopted or removed.
	assert.equal(squatted?.error, false, squatted?.text);
	assert.equal(text("scratch/s.txt"), "S\n");
	assert.deepEqual(sidecars("scratch"), [`.apply_patch-${pid()}-new0`, `.apply_patch-${pid()}-old0`]);
	for (const name of sidecars("scratch")) assert.ok(lstatSync(at(`scratch/${name}`)).isSymbolicLink(), name);
	// An Add of the name coll/c.txt's backup would take first: the backup moves on, and both files land.
	assert.equal(collide?.error, false, collide?.text);
	assert.equal(text("coll/c.txt"), "C\n");
	assert.equal(text(`coll/.apply_patch-${pid()}-old0`), "mine\n");
	assert.deepEqual(sidecars("coll"), [`.apply_patch-${pid()}-old0`], "only the requested file carries a scratch-shaped name");
	// A private file stays private: its new body is staged 0600 and published with the original mode.
	assert.equal(priv?.error, false, priv?.text);
	assert.deepEqual([text("priv.txt"), statSync(at("priv.txt")).mode & 0o777], ["SECRET\n", 0o600]);
	// The new copy keeps the original's group, so group access neither widens nor narrows.
	assert.equal(grouped?.error, false, grouped?.text);
	assert.deepEqual([text("grp.txt"), statSync(at("grp.txt")).gid, statSync(at("grp.txt")).mode & 0o777], ["G\n", group, 0o640]);
	// A Move onto a path the same patch deletes publishes the source's mode, never the old destination's.
	assert.equal(moved?.error, false, moved?.text);
	assert.deepEqual([text("dst.txt"), statSync(at("dst.txt")).mode & 0o777, existsSync(at("mv.sh"))], ["M\n", 0o755, false]);
	if (user) {
		// Everything before locked/x.txt is published when its backup link is refused (EACCES).
		assert.equal(published?.error, true, published?.text);
		assert.match(published?.text ?? "", /no file was changed.*EACCES[^"]*link.*every change was undone/);
		assert.equal(text("notes/a.txt"), "alpha\n");
		assert.equal(existsSync(at("fresh")), false, "directories the patch made are removed");
		assert.deepEqual([...readFileSync(at("bin/tool.bin"))], [0xff, 0xfe, 0x00], "non-UTF-8 bytes are restored as they were");
		assert.equal(statSync(at("bin/tool.bin")).mode & 0o777, 0o755);
		assert.equal(text("tool.sh"), "#!/bin/sh\n");
		assert.equal(statSync(at("tool.sh")).mode & 0o777, 0o755);
		assert.equal(text("locked/x.txt"), "x\n");
		assert.deepEqual([...sidecars("."), ...sidecars("notes"), ...sidecars("bin"), ...sidecars("locked")], []);
	}
});

// Scenario: the job's exclude_paths cover the scratch names (**/.apply_patch-*). Updating or deleting an allowed file
//   needs a scratch file beside it, so the patch is refused before any entry is made under an excluded name.
test("apply_patch scratch names obey the job's exclude_paths", { skip: SKIP, timeout: 300_000 }, async (t) => {
	const f = await packageBench(t);
	const defaults = { ...SCAFFOLD_MANDATE_DEFAULTS, exclude_paths: [...SCAFFOLD_MANDATE_DEFAULTS.exclude_paths, "**/.apply_patch-*"] };
	writeFileSync(join(f.home, LAYOUT.mandateDefaultsFile), `${JSON.stringify(defaults, null, 2)}\n`);
	const steps: ScriptStep[] = [
		patch("*** Update File: README.md", "@@", "-# demo", "+# changed"),
		patch("*** Delete File: README.md"),
		{ kind: "hang" },
	];
	const jobId = await f.job("excluded", "ship");
	const model = f.script("excluded", steps);
	routeNamed(f.home, [model]);
	await f.post.dispatch({ jobId, task: "Edit with apply_patch.", model, fetch: false });
	const worktree = f.post.fleet.require(jobId).worktree;
	const ends = await waitFor(() => toolEnds(join(f.home, paths.eventsFile(jobId))), (rows) => rows.length >= steps.length - 1,
		{ timeoutMs: 90_000, what: "every apply_patch result" });
	for (const end of ends) {
		assert.equal(end.error, true, end.text);
		assert.match(end.text, /no file was changed.*scratch file [^ ]*\.apply_patch-[^ ]* beside [^ ]*README\.md is refused: an excluded path/);
	}
	assert.equal(readFileSync(join(worktree, "README.md"), "utf8"), "# demo\n");
	assert.deepEqual(sidecarsIn(worktree), [], "no entry was made under an excluded name");
});

// Scenario: the staged copy of an existing 0644 file is 0600 the moment it is created, before any byte is written; only
//   the final chmod gives it the original's mode. A spy on fs.openSync records each scratch file's mode at creation.
test("apply_patch creates an existing file's staged copy at 0600", (t) => {
	const root = mkdtempSync(join(tmpdir(), "apply-patch-mode-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	writeFileSync(join(root, "shared.txt"), "a\n");
	chmodSync(join(root, "shared.txt"), 0o644);
	const open = fs.openSync;
	const created: number[] = [];
	mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
		const fd = open(...args);
		if (String(args[0]).includes(".apply_patch-")) created.push(fs.fstatSync(fd).mode & 0o777);
		return fd;
	});
	syncBuiltinESMExports();
	t.after(() => {
		mock.restoreAll();
		syncBuiltinESMExports();
	});
	applyPatch(envelope(["*** Update File: shared.txt", "@@", "-a", "+b"]).input, root, () => undefined);
	assert.deepEqual(created, [0o600], "the scratch copy is private from creation");
	assert.deepEqual([readFileSync(join(root, "shared.txt"), "utf8"), statSync(join(root, "shared.txt")).mode & 0o777], ["b\n", 0o644]);
});
