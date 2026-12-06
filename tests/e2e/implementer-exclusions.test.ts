/**
 * A native implementer binds the home default and only the grants covering its own job: another job's grant that lists
 * `.github/workflows/` never taints it. Through the real `cp_dispatch` of a pi parent with fake-claude at the boundary.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { paths } from "../../src/contracts.ts";
import { REPORT_TOOL } from "../../src/drivers/claude-spike.ts";
import type { ClaudeToolUse } from "../harness/claude-mock-provider.ts";
import { NATIVE, nativeWorkerHome } from "../harness/native-worker.ts";

const blocked = (id: string) => ({ job_id: id, kind: "ship", status: "blocked", summary: "Exclusions case done.", blockers: ["the e2e case ends here"] });

// Scenario: Given fresh defaults and two live grants, one omitting .github/workflows/ and one listing it, When the
//   implementer under the omitting grant Writes .github/workflows/x.yml, Then the write lands; When the one under the
//   listing grant does, Then it is refused as an excluded path and the file is absent.
for (const listed of [false, true]) {
	test(`EX-1${listed ? "b" : "a"}: a workflow write is ${listed ? "refused" : "allowed"} when the job's grant ${listed ? "lists" : "omits"} .github/workflows/`, {
		skip: NATIVE, timeout: 300_000,
	}, async (t) => {
		let id = "";
		const file = () => join(h.worktree(id), ".github", "workflows", "x.yml");
		const h = await nativeWorkerHome(t, [
			{ kind: "tool_use", calls: [{ name: "Write", input: { file_path: ".github/workflows/x.yml", content: "on: push\n" } }] },
			{ kind: "tool_use", calls: [{ name: REPORT_TOOL, input: () => blocked(id) } as ClaudeToolUse] },
			{ kind: "text", text: "Reported." },
		], { mandateDefaults: "scaffold", files: { ".github/workflows/ci.yml": "on: push\n" } });
		const [job, other] = [await h.job("ship"), await h.job("ship")];
		id = job.id;
		const grant = (jobId: string, lists: boolean) => ({ name: "cp_mandate", args: {
			action: "issue", projects: ["demo"], objective: jobId, job_ids: [jobId], ...(lists ? { exclude_paths: [".github/workflows/", "secrets/", "**/.env*"] } : {}),
		} });
		// The other job's grant is live in both cases: it must bind only its own job.
		const ends = await h.run([
			{ kind: "tool_calls", calls: [grant(id, listed), grant(other.id, !listed)] },
			job.dispatch("Write the workflow."), h.awaitEnvelope(id),
		]);
		assert.notEqual(ends[0]?.isError, true, JSON.stringify(ends[0]?.result.content));
		const denied = await h.denials(id);
		if (listed) {
			assert.equal(existsSync(file()), false, JSON.stringify(denied));
			assert.equal(denied.count, 1, JSON.stringify(denied));
			assert.match(denied.lines[0] ?? "", / an excluded path /);
		} else {
			assert.equal(readFileSync(file(), "utf8"), "on: push\n", JSON.stringify(denied));
			assert.equal(denied.count, 0, JSON.stringify(denied));
		}
	});
}

test("EX-2: a declared excluded workflow check names its owner before lease", { skip: NATIVE, timeout: 300_000 }, async (t) => {
	let id = "";
	const h = await nativeWorkerHome(t, [
		{ kind: "tool_use", calls: [{ name: REPORT_TOOL, input: () => blocked(id) } as ClaudeToolUse] },
		{ kind: "text", text: "Reported." },
	], { mandateDefaults: "scaffold" });
	const job = await h.job("ship");
	id = job.id;
	const ends = await h.run([
		{ kind: "tool_calls", calls: [{ name: "cp_mandate", args: { action: "issue", projects: ["demo"], objective: job.id, job_ids: [job.id], exclude_paths: [".github/workflows/"] } }] },
		job.dispatch("Files: fixtures/build.yml, .github/workflows/build.yml"),
		job.dispatch("Checks:\n- fixtures/build.yml\n- `.github/workflows/build.yml`"),
		job.dispatch("Checks:\n- fixtures/build.yml\n\n- .github/workflows/build.yml"),
		job.dispatch("```inline example```\nChecks: .github/workflows/build.yml"),
	]);
	const denied = ends.filter((each) => each.toolName === "cp_dispatch");
	assert.equal(denied.length, 4);
	for (const end of denied) assert.match(JSON.stringify(end.result.content), /\.github\/workflows\/build\.yml is excluded by mandate md-.*\(\.github\/workflows\/\).*operator/i);
	assert.equal(existsSync(join(h.b.home, paths.runDir(id))), false);
	await h.b.closeParents();
	const admitted = await h.run([
		job.dispatch("Checks:\n- fixtures/build.yml\n\nEdit fixtures/build.yml to contain the string '.github/workflows/build.yml'; leave the following path untouched:\n- .github/workflows/build.yml"), h.awaitEnvelope(id),
		job.dispatch("Edits: .github/workflows/build.yml"),
	]);
	assert.match(JSON.stringify(admitted.filter((each) => each.toolName === "cp_dispatch")[1]?.result.content), /excluded.*operator/i);
	assert.notEqual(admitted.find((each) => each.toolName === "cp_dispatch")?.isError, true);
	const note = admitted.find((each) => each.toolName === "cp_dispatch")?.result.details?.admission_note;
	assert.equal(typeof note, "string");
	assert.match(String(note), /build\.yml is excluded by mandate md-.*owner: operator.*file a blocked/i);
	assert.ok(readFileSync(join(h.b.home, paths.briefFile(id)), "utf8").includes(String(note)));
	assert.ok(h.record(id)?.worktree);
});

test("EX-3: a fenced Checks line is fixture data, not a dispatch target", { skip: NATIVE, timeout: 300_000 }, async (t) => {
	let id = "";
	const h = await nativeWorkerHome(t, [
		{ kind: "tool_use", calls: [{ name: REPORT_TOOL, input: () => blocked(id) } as ClaudeToolUse] },
		{ kind: "text", text: "Reported." },
	]);
	const job = await h.job("ship");
	id = job.id;
	const fixture = "Write fixture.txt with this literal body:\n```text\nChecks: .github/workflows/build.yml\n```";
	const ends = await h.run([job.dispatch(fixture), h.awaitEnvelope(id)]);
	const admission = ends.find((each) => each.toolName === "cp_dispatch");
	assert.notEqual(admission?.isError, true, JSON.stringify(admission?.result.content));
	const note = admission?.result.details?.admission_note;
	assert.match(String(note), /build\.yml is excluded by home mandate defaults.*owner: operator.*file a blocked/i);
	assert.ok(readFileSync(join(h.b.home, paths.briefFile(id)), "utf8").includes(String(note)));
});
