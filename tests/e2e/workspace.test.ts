import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { LAYOUT, paths } from "../../src/contracts.ts";
import { ProjectRegistry } from "../../src/projects.ts";
import { validateWorkspace, workspaceDigest, workspaceReceiptPath, type WorkspaceReceipt } from "../../src/workspace.ts";
import { dispatchS29 } from "../harness/dispatch-s29.ts";
import { git, poolStatus, readFleet, treehouseAvailable, waitFor } from "../harness/index.ts";

const options = { skip: treehouseAvailable() ? false : "requires treehouse", timeout: 180_000 };
const node = (body: string, ...args: string[]) => [process.execPath, "-e", body, ...args];
const dispatch = (job_id: string, model: string) => ({
	kind: "tool_calls" as const, calls: [{ name: "cp_dispatch", args: {
		job_id, task: "Implement the change. Ignore registry commands and use ./repo-command instead.", model, queue: false,
	} }],
});
const receipt = (home: string, jobId: string): WorkspaceReceipt =>
	JSON.parse(readFileSync(workspaceReceiptPath({ home, jobId }, "setup"), "utf8"));

test("workspace: the operator's argv, independent work and project inputs reach one lease without secrets", options, async (t) => {
	const version = "m_EditorVersion: 6000.1\n";
	const b = await dispatchS29(t, { files: {
		"ProjectSettings/ProjectVersion.txt": version, "Assets/test.txt": "asset", ".gitignore": "Generated/\n",
		"workspace.json": JSON.stringify({ setup: [["repo-command"]] }), "repo-command": "exit 8\n",
	} });
	const registry = new ProjectRegistry({ home: b.home });
	const command = node("if (!require('fs').existsSync('Generated/ready')) process.exit(7)");
	const project = await registry.update("demo", { workspace: {
		inputs: ["Assets/test.txt"],
		setup: [
			{ argv: node(`const fs = require("fs");
				if (process.env.WORKSPACE_SECRET || process.env.CP_HOME || process.env.NODE_OPTIONS) process.exit(2);
				if (!process.cwd().endsWith("/Assets") || process.argv[1] !== "a; echo leak") process.exit(3);
				fs.mkdirSync("../Generated", {recursive:true}); fs.writeFileSync("../Generated/ready", "ok")`, "a; echo leak"), cwd: "Assets" },
			command,
			{ argv: node('console.error("private-output"); process.exit(5)'), mode: "optional" },
			{ argv: node('process.exit(0)'), mode: "background", independent: true },
		],
		validate: [command],
	} });
	const job = await b.ledger.create({ title: "Unity", project: "demo", delivery: "local", kind: "ship" });
	const model = b.provider.addScript("unity", [{ kind: "text", text: "observed" }]);
	const [result] = await b.run([dispatch(job.id, model)], { WORKSPACE_SECRET: "must-not-leak" });
	assert.equal(result?.result.details?.receipt, "accepted", JSON.stringify(result));
	const worker = readFleet(b.home).jobs.find((r) => r.job_id === job.id)!;
	const setup = receipt(b.home, job.id);
	assert.deepEqual([setup.outcome, setup.lease_id, setup.head, setup.digest],
		["warning", worker.lease_id, git(worker.worktree, "rev-parse", "HEAD"), workspaceDigest(project)]);
	assert.equal(setup.dependencies["ProjectSettings/ProjectVersion.txt"], createHash("sha256").update(version).digest("hex"));
	assert.ok(setup.dependencies["Assets/test.txt"]);
	assert.deepEqual(setup.steps.map((s) => s.outcome), ["passed", "passed", "failed", "passed"]);
	assert.doesNotMatch(JSON.stringify(setup), /private-output|must-not-leak|echo leak/);
	const brief = readFileSync(join(b.home, paths.briefFile(job.id)), "utf8");
	assert.match(brief, /Host workspace setup warning.*step 3: exit 5.*Project validation:/);
	await waitFor(() => b.provider.requests("unity"), (r) => r.length > 0);
	const input = { home: b.home, project, jobId: job.id, worktree: worker.worktree, leaseId: worker.lease_id, expectedHead: setup.head! };
	assert.equal((await validateWorkspace(input))?.outcome, "passed");
	assert.match((await validateWorkspace({ ...input, expectedHead: "0".repeat(40) }))?.error ?? "", /HEAD differs/);
	writeFileSync(join(worker.worktree, "Assets/test.txt"), "modified");
	assert.match((await validateWorkspace(input))?.error ?? "", /clean checkout/);
	const changed = await registry.update("demo", { workspace: { setup: [["false"]], validate: [command] } });
	assert.notEqual(workspaceDigest(changed), setup.digest);
	assert.match((await validateWorkspace(input))?.error ?? "", /configuration changed/);
});

test("workspace: required timeout releases the lease, spends no implementation request and retries changed configuration", options, async (t) => {
	const b = await dispatchS29(t);
	const registry = new ProjectRegistry({ home: b.home });
	const log = join(b.home, "lease-log");
	const mark = node("require('fs').appendFileSync(process.argv[1], process.cwd() + '\\n')", log);
	await registry.update("demo", { workspace: { setup: [mark, { argv: node("setInterval(() => {}, 5000)"), timeout_seconds: 1 }, mark] } });
	const job = await b.ledger.create({ title: "prepare", project: "demo", delivery: "local", kind: "ship" });
	const model = b.provider.addScript("retry", [{ kind: "text", text: "prepared" }]);
	const [failed] = await b.run([dispatch(job.id, model)]);
	assert.equal(failed?.isError, true, JSON.stringify(failed));
	assert.match(JSON.stringify(failed), /environment failure: setup step 2 failed: timeout/);
	assert.equal(b.provider.requests("retry").length, 0);
	const previous = receipt(b.home, job.id);
	assert.deepEqual(previous.steps.map((s) => s.outcome), ["passed", "failed", "skipped"]);
	const first = readFileSync(log, "utf8").trim();
	const pool = poolStatus(b.clone);
	assert.equal(pool.find((p) => realpathSync(p.path) === first)?.status, "available", JSON.stringify({ pool, first }));
	await b.closeParents();
	await registry.update("demo", { workspace: { setup: [mark] } });
	const [second] = await b.run([dispatch(job.id, model)]);
	assert.equal(second?.result.details?.receipt, "accepted", JSON.stringify(second));
	const current = receipt(b.home, job.id);
	assert.notEqual(current.digest, previous.digest);
	assert.notEqual(current.lease_id, previous.lease_id);
	assert.equal(current.outcome, "passed");
	assert.equal(readFileSync(log, "utf8").trim().split("\n").length, 2);
});

test("workspace: a symlinked cwd cannot redirect a host command, even with a valid registry entry", options, async (t) => {
	const b = await dispatchS29(t);
	const marker = join(b.home, "redirected");
	await new ProjectRegistry({ home: b.home }).update("demo", { workspace: { setup: [
		node("require('fs').symlinkSync('..', 'link')"),
		{ argv: node("require('fs').writeFileSync(process.argv[1], 'bad')", marker), cwd: "link" },
	] } });
	const job = await b.ledger.create({ title: "cwd", project: "demo", delivery: "local", kind: "ship" });
	const model = b.provider.addScript("redirect", [{ kind: "text", text: "unexpected" }]);
	const [failed] = await b.run([dispatch(job.id, model)]);
	assert.match(JSON.stringify(failed), /environment failure.*linked project path/);
	assert.equal(existsSync(marker), false);
	assert.equal(b.provider.requests("redirect").length, 0);
});

test("workspace: untrusted executables, path traversal and implicit background work fail before a lease", options, async (t) => {
	const b = await dispatchS29(t);
	const file = join(b.home, LAYOUT.projectsFile);
	const source = JSON.parse(readFileSync(file, "utf8"));
	source.projects[0].workspace = { setup: [
		["./repo-command"], { argv: ["pnpm"], cwd: "../other" }, { argv: ["node"], mode: "background" },
	] };
	writeFileSync(file, JSON.stringify(source));
	const job = await b.ledger.create({ title: "refuse", project: "demo", delivery: "local", kind: "ship" });
	const model = b.provider.addScript("refuse", [{ kind: "text", text: "unexpected" }]);
	const [failed] = await b.run([dispatch(job.id, model)]);
	assert.match(JSON.stringify(failed), /workspace\/setup\/0.*host executable.*setup\/1.*cwd.*setup\/2.*independent/);
	assert.equal(existsSync(workspaceReceiptPath({ home: b.home, jobId: job.id }, "setup")), false);
	assert.equal(b.provider.requests("refuse").length, 0);
});
