/**
 * Branch continuation (cp-56l7, slice 1): `cp_dispatch pr` binds only a branch a same-project ledger job created, records
 * `continues`, and a bound pi worker's pushes pass a per-job pre-push guard (fast-forward from the head it last saw).
 * gh is faked at the boundary; workers are the mock provider through the real worker-reporter guard and real git hooks.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { CommandPost } from "../../src/command-post.ts";
import { DEFAULT_ORIGIN, EMPTY_USAGE, isoTimestamp, LAYOUT, paths } from "../../src/contracts.ts";
import type { DispatchRequest, DispatchResult } from "../../src/dispatch-types.ts";
import { FAKE_NATIVE_MODEL, installClaudeStub } from "../harness/claude-mock-provider.ts";
import { git, REPO_ROOT, routeNamed, type ScriptStep, waitFor } from "../harness/index.ts";
import { routeDriver } from "../harness/routing-names.ts";
import { json, MERGE, SKIP, startFakeGitlab, startStack } from "./landing-helpers.ts";

type Stack = Awaited<ReturnType<typeof startStack>>;
const bash = (command: string): ScriptStep => ({ kind: "tool_calls", calls: [{ name: "bash", args: { command } }] });
const waitGate = (gate: string): ScriptStep =>
	bash(`node -e 'const fs=require("node:fs");fs.writeFileSync(${JSON.stringify(`${gate}.entered`)},"x");const t=setInterval(()=>{if(fs.existsSync(${JSON.stringify(gate)}))clearInterval(t)},100)'`);
const remoteHead = (s: Stack, branch: string) => execFileSync("git", ["ls-remote", s.remote, `refs/heads/${branch}`], { encoding: "utf8" }).split("\t")[0]?.trim() ?? "";
const prView = (url: string, head: string, sha: string, number = 301) =>
	({ match: `pr view ${number}`, replies: [json({ number, url, state: "OPEN", isDraft: false, isCrossRepository: false, headRefName: head, headRefOid: sha, baseRefName: "main" })] });
const toolResults = (s: Stack, script: string) => JSON.stringify(s.provider.requests(script).map((request) => request.body.messages));

/** A ledger job's branch with one commit on origin; no worker ran it. */
async function source(s: Stack): Promise<{ id: string; head: string; url: string }> {
	const id = (await s.post.ledger().create({ title: `source ${Math.random()}`, project: "demo", kind: "ship", delivery: "pr" })).id;
	s.repo.git("switch", "-q", "-c", id, "main");
	s.repo.write("source.txt", `${id}\n`);
	const head = s.repo.commitAll("source work");
	s.repo.git("push", "-q", "origin", id);
	s.repo.git("switch", "-q", "main");
	return { id, head, url: "https://github.com/example/demo/pull/301" };
}

/** Dispatch a continuation of `src` whose worker runs `steps`, then stands by. */
async function bind(s: Stack, src: { id: string; head: string; url: string }, script: string, steps: (jobId: string) => ScriptStep[]) {
	const job = await s.post.ledger().create({ title: `continue ${src.id}`, project: "demo", kind: "ship", delivery: "pr" });
	s.setGh({ routes: [prView(src.url, src.id, src.head)] });
	const model = s.provider.addScript(script, [...steps(job.id), { kind: "text", text: "standing by" }], { onExhausted: "repeat" });
	s.agentDir.writeModels(s.provider);
	routeNamed(s.home, [model]);
	const dispatched = await s.post.dispatch({ jobId: job.id, task: `Continue the PR on ${src.id}.`, model, pr: "301" });
	assert.equal(dispatched.receipt, "accepted", JSON.stringify(dispatched));
	return { id: job.id, script, dispatched: dispatched as typeof dispatched & { continues?: string; mandate_id?: string } };
}

const report = (s: Stack, jobId: string, branch: string, url: string): ScriptStep => ({ kind: "tool_calls", calls: [{ name: "report_result",
	args: () => ({ job_id: jobId, kind: "ship", status: "done", summary: "Continued the PR.", branch, pr_url: url, head_sha: remoteHead(s, branch) }) }] });

// S1/S2/S3/S5/S7/S8: a finished schedule-style child opened PR #301; a later job under its own mandate continues it. A live
//   holder is refused first; once done, the bound worker's force push, --no-verify and env -i/-u pushes are refused by
//   the bash guard and a plain push fast-forwards through the hook. The unbound source's --no-verify push is unrefused.
test("continuation: a done child's PR branch is continued fast-forward under its own mandate", { skip: SKIP, timeout: 240_000 }, async (t) => {
	const s = await startStack(t, { github: true });
	const a = await s.held("continuation source", 301, { command: (branch) => `printf 'v1\\n' > change.txt && git add -A && git commit -q -m v1 && git push -q --no-verify -u origin ${branch}` });
	const gate = join(s.home, "continue-gate");
	const b = await s.post.ledger().create({ title: "continue the source PR", project: "demo", kind: "ship", delivery: "pr" });
	s.setGh({ routes: [prView(a.prUrl, a.jobId, a.head)] });
	const script = "continuation-done";
	const model = s.provider.addScript(script, [
		bash(`git push --force origin ${a.jobId}`),
		bash(`git push --no-verify origin ${a.jobId}`),
		bash(`env -i git push origin ${a.jobId}`),
		bash(`env -u HOME git push origin ${a.jobId}`),
		bash(`printf 'v2\\n' > change.txt && git commit -qam v2 && git push -q origin ${a.jobId}`),
		waitGate(gate), report(s, b.id, a.jobId, a.prUrl), { kind: "text", text: "standing by" },
	], { onExhausted: "repeat" });
	s.agentDir.writeModels(s.provider);
	routeNamed(s.home, [model]);
	const dispatch = () => s.post.dispatch({ jobId: b.id, task: "Continue PR 301.", model, pr: "301" });
	await assert.rejects(dispatch(), new RegExp(`job ${a.jobId} \\(held\\) holds it`));
	assert.equal((await s.post.tearDown(a.jobId, { force: true })).torn_down, true);
	const grant = s.post.mandates.issue({ projects: ["demo"], objective: "Continue the source PR", expiry: "2099-01-01T00:00:00Z", spend_cap: { usd: 10, tokens: 1_000_000 }, job_cap: 3 });
	const clone = s.post.registry.pathOf("demo");
	git(clone, "switch", "-q", "-c", "side");
	routeNamed(s.home, [model]);
	const dispatched = await dispatch() as Awaited<ReturnType<typeof dispatch>> & { continues?: string; mandate_id?: string };
	assert.deepEqual([dispatched.receipt, dispatched.continues, dispatched.mandate_id], ["accepted", a.jobId, grant.id]);
	assert.equal(git(clone, "branch", "--show-current"), "side", "the primary checkout is never switched");
	assert.deepEqual(s.post.fleet.require(b.id).bound_pr, { number: 301, url: a.prUrl, base: "main", head_sha: a.head, continues: a.jobId });

	await waitFor(() => existsSync(`${gate}.entered`), Boolean, { timeoutMs: 90_000, what: "the bound worker pushed v2" });
	const v2 = remoteHead(s, a.jobId);
	assert.notEqual(v2, a.head);
	git(clone, "fetch", "-q", "origin");
	git(clone, "merge-base", "--is-ancestor", a.head, v2);
	s.setGh({ routes: [prView(a.prUrl, a.jobId, v2)] });
	writeFileSync(gate, "go");
	const record = await waitFor(() => s.post.fleet.get(b.id), (row) => row?.phase === "held" || row?.envelope_correction !== undefined, { timeoutMs: 90_000, what: "the continuation is held" });
	assert.equal(record?.phase, "held", JSON.stringify(record?.envelope_correction));
	assert.equal(record?.receipts?.find((receipt) => receipt.kind === "pr")?.url, a.prUrl);
	const results = toolResults(s, script);
	assert.match(results, /never rewrites its branch/);
	assert.match(results, /never skips or replaces git hooks/);
	for (const shape of ["env -i", "env -u HOME"]) assert.ok(results.includes(`git hooks (${shape} git push origin ${a.jobId})`), shape);
	assert.ok(s.ghCalls().every((call) => !call.startsWith("pr create")));
	assert.deepEqual(readFileSync(join(s.home, paths.runDir(b.id), "bound-pushes"), "utf8").trim().split("\n"), [a.head, v2]);
});

// S3 (CAS): an outside push lands after the bind; the worker merges it and pushes, and the hook refuses the push because
//   origin's advertised head is not one this job recorded. Origin keeps the outside commit.
test("continuation: a push after an outside push is refused because origin moved", { skip: SKIP, timeout: 180_000 }, async (t) => {
	const s = await startStack(t, { github: true });
	const src = await source(s);
	const gate = join(s.home, "moved-gate");
	const b = await bind(s, src, "continuation-moved", () => [waitGate(gate),
		bash(`git fetch -q origin && git merge -q --no-edit origin/${src.id} && git commit -q --allow-empty -m mine && git push origin ${src.id}`)]);
	s.repo.git("switch", "-q", src.id);
	s.repo.write("outside.txt", "outside\n");
	const outside = s.repo.commitAll("outside push");
	s.repo.git("push", "-q", "origin", src.id);
	s.repo.git("switch", "-q", "main");
	writeFileSync(gate, "go");
	const results = await waitFor(() => toolResults(s, b.script), (text) => text.includes("bound push refused"), { timeoutMs: 90_000, what: "the hook refusal reaches the worker" });
	assert.ok(results.includes(`bound push refused: origin moved to ${outside}`), results);
	assert.equal(remoteHead(s, src.id), outside);
});

// S3 on revive (prepareBoundHooks reseed=false): the bound worker pushes v2, the post restarts, an outside push
//   lands, and the revived worker's merge-and-push is refused by the re-installed hook. bound-pushes keeps the
//   bind head and v2 (no reseed).
test("continuation: a revived bound worker's push after an outside push is refused", { skip: SKIP, timeout: 240_000 }, async (t) => {
	const s = await startStack(t, { github: true });
	const src = await source(s);
	const b = await bind(s, src, "continuation-revived", () => [
		bash(`printf 'v2\\n' > v2.txt && git add v2.txt && git commit -qm v2 && git push -q origin ${src.id}`), { kind: "text", text: "pushed v2" },
		bash(`git fetch -q origin && git merge -q --no-edit origin/${src.id} && git commit -q --allow-empty -m mine && git push origin ${src.id}`)]);
	const v2 = await waitFor(() => remoteHead(s, src.id), (head) => head !== src.head, { timeoutMs: 90_000, what: "the bound worker pushed v2" });
	await waitFor(() => s.provider.requests(b.script).length, (n) => n >= 2, { timeoutMs: 30_000, what: "the v2 turn ended" });
	await s.post.shutdown();
	s.repo.git("fetch", "-q", "origin", src.id);
	s.repo.git("switch", "-q", "-c", "outside", "FETCH_HEAD");
	s.repo.write("outside.txt", "outside\n");
	const outside = s.repo.commitAll("outside push");
	s.repo.git("push", "-q", "origin", `HEAD:refs/heads/${src.id}`);
	s.repo.git("switch", "-q", "main");
	const restarted = new CommandPost({ home: s.home, packageRoot: REPO_ROOT, parentEnv: { ...process.env, ...s.agentDir.env }, holdsParentLock: () => true });
	t.after(() => restarted.shutdown());
	await restarted.revive(b.id);
	await restarted.send({ jobId: b.id, message: "Merge origin and push again." });
	const results = await waitFor(() => toolResults(s, b.script), (text) => text.includes("bound push refused"), { timeoutMs: 90_000, what: "the revived hook refuses" });
	assert.ok(results.includes(`bound push refused: origin moved to ${outside}`), results);
	assert.equal(remoteHead(s, src.id), outside);
	assert.deepEqual(readFileSync(join(s.home, paths.runDir(b.id), "bound-pushes"), "utf8").trim().split("\n"), [src.head, v2]);
});

// S3 (force via config): a `+` refspec from `-c remote.origin.push` slips past the bash guard, so the pre-push hook must
//   refuse the amended, non-fast-forward head itself. Origin keeps the bound head.
test("continuation: a real non-fast-forward + force push is refused by the push guard", { skip: SKIP, timeout: 180_000 }, async (t) => {
	const s = await startStack(t, { github: true });
	const src = await source(s);
	const b = await bind(s, src, "continuation-refspec", () => [
		bash(`git commit -q --amend --allow-empty -m rewritten && git -c remote.origin.push=+HEAD:refs/heads/${src.id} push origin`)]);
	const results = await waitFor(() => toolResults(s, b.script), (text) => text.includes("bound push refused"), { timeoutMs: 90_000, what: "the hook refusal reaches the worker" });
	assert.match(results, new RegExp(`bound push refused: [0-9a-f]{40} is not a fast-forward of ${src.head}`));
	assert.doesNotMatch(results, /never rewrites its branch/, "the bash guard did not see it; the hook refused it");
	assert.equal(remoteHead(s, src.id), src.head);
});

// S9 (backstop): after a legitimate push, the branch is force-rewritten from outside to an unrelated commit and the PR shows
//   it; the worker adopts and reports that head, and intake corrects it: it does not descend from the bind-time head.
test("continuation: intake refuses a reported head that does not descend from the bound head", { skip: SKIP, timeout: 180_000 }, async (t) => {
	const s = await startStack(t, { github: true });
	const src = await source(s);
	const gate = join(s.home, "rewrite-gate");
	const b = await bind(s, src, "continuation-rewrite", (id) => [
		bash(`printf 'v2\\n' > v2.txt && git add v2.txt && git commit -qm v2 && git push -q origin ${src.id}`),
		waitGate(gate), bash(`git fetch -q origin && git checkout -q -B ${src.id} origin/${src.id}`), report(s, id, src.id, src.url)]);
	await waitFor(() => existsSync(`${gate}.entered`), Boolean, { timeoutMs: 90_000, what: "the bound worker pushed v2" });
	s.repo.git("switch", "-q", "-c", "unrelated", "main");
	s.repo.write("unrelated.txt", "rewritten\n");
	const rewritten = s.repo.commitAll("unrelated");
	s.repo.git("push", "-q", "-f", "origin", `HEAD:refs/heads/${src.id}`);
	s.setGh({ routes: [prView(src.url, src.id, rewritten)] });
	writeFileSync(gate, "go");
	const record = await waitFor(() => s.post.fleet.get(b.id), (row) => row?.envelope_correction !== undefined || row?.phase === "held", { timeoutMs: 90_000, what: "the report is resolved" });
	assert.match(record?.envelope_correction?.reason ?? "", /does not descend from the bound head/);
	assert.equal(record?.phase, "waiting");
});

// S4 and the bind rule: a protected head, main, and a branch no ledger job of the project created are refused before any lease.
test("continuation: protected, main and non-ledger heads are refused before any lease", { skip: SKIP, timeout: 120_000 }, async (t) => {
	const s = await startStack(t, { github: true });
	const src = await source(s);
	const job = await s.post.ledger().create({ title: "refused continuation", project: "demo", kind: "ship", delivery: "pr" });
	const model = s.provider.addScript("refused", [{ kind: "text", text: "must not start" }]);
	s.agentDir.writeModels(s.provider);
	const dispatch = (pr: string) => (routeNamed(s.home, [model]), s.post.dispatch({ jobId: job.id, task: "x", model, pr }));
	s.setGh({ routes: [{ match: `api repos/example/demo/branches/${src.id}`, replies: [{ stdout: "true\n" }] }, prView(src.url, src.id, src.head)] });
	await assert.rejects(dispatch("301"), new RegExp(`protected head ${src.id} \\(or protection unknown\\)`));
	s.setGh({ routes: [prView("https://github.com/example/demo/pull/302", "main", s.repo.head("main"), 302)] });
	await assert.rejects(dispatch("302"), /protected head main/);
	s.repo.git("push", "-q", "origin", "main:refs/heads/outside-branch");
	s.setGh({ routes: [prView("https://github.com/example/demo/pull/303", "outside-branch", s.repo.head("main"), 303)] });
	await assert.rejects(dispatch("303"), /branch outside-branch: no demo ledger job created it/);
	assert.equal(s.post.fleet.get(job.id), undefined);
	assert.equal(s.provider.requests("refused").length, 0);
});

/** A `lab` project on a fake GitLab, a ledger job's branch pushed there, and its open MR !7. */
async function gitlabSource(t: TestContext) {
	const s = await startStack(t, { env: { NODE_TLS_REJECT_UNAUTHORIZED: "0", GIT_SSL_NO_VERIFY: "1" } });
	const lab = await startFakeGitlab(t, s.remote);
	await s.project("lab", { cloneUrl: `${lab.web}/o/lab.git`, forge: { kind: "gitlab", web_base_url: lab.web } });
	const id = (await s.post.ledger().create({ title: "gitlab source", project: "lab", kind: "ship", delivery: "pr" })).id;
	s.repo.git("switch", "-q", "-c", id, "main");
	s.repo.write("source.txt", `${id}\n`);
	const head = s.repo.commitAll("source work");
	s.repo.git("push", "-q", "origin", id);
	s.repo.git("switch", "-q", "main");
	const url = `${lab.web}/o/lab/-/merge_requests/7`;
	const mr = { id: 7, iid: 7, project_id: 42, source_project_id: 42, target_project_id: 42, state: "opened", source_branch: id, target_branch: "main", sha: head, web_url: url };
	lab.mrs[7] = { body: mr };
	return { s, lab, mr, src: { id, head, url } };
}

// S10: a ledger job's GitLab MR is bound by url; the pi worker pushes over https through the same pre-push guard, and
//   intake verifies the MR head through the GitLab observer. No gh call names the MR.
test("continuation (GitLab): a ledger job's MR branch is continued fast-forward and verified on the MR", { skip: SKIP, timeout: 180_000 }, async (t) => {
	const { s, lab, mr, src } = await gitlabSource(t);
	const gate = join(s.home, "gitlab-gate");
	const b = await s.post.ledger().create({ title: "continue the MR", project: "lab", kind: "ship", delivery: "pr" });
	const model = s.provider.addScript("continuation-gitlab", [
		bash(`printf 'v2\\n' > v2.txt && git add v2.txt && git commit -qm v2 && git push -q origin ${src.id}`),
		waitGate(gate), report(s, b.id, src.id, src.url), { kind: "text", text: "standing by" }], { onExhausted: "repeat" });
	s.agentDir.writeModels(s.provider);
	routeNamed(s.home, [model]);
	const dispatched = await s.post.dispatch({ jobId: b.id, task: "Continue MR 7.", model, pr: src.url }) as DispatchResult;
	assert.deepEqual([dispatched.receipt, dispatched.continues], ["accepted", src.id]);
	assert.deepEqual(s.post.fleet.require(b.id).bound_pr, { number: 7, url: src.url, base: "main", head_sha: src.head, continues: src.id });
	await waitFor(() => existsSync(`${gate}.entered`), Boolean, { timeoutMs: 90_000, what: "the bound worker pushed v2" });
	const v2 = remoteHead(s, src.id);
	assert.notEqual(v2, src.head);
	mr.sha = v2;
	writeFileSync(gate, "go");
	const record = await waitFor(() => s.post.fleet.get(b.id), (row) => row?.phase === "held" || row?.envelope_correction !== undefined, { timeoutMs: 90_000, what: "the continuation is held" });
	assert.equal(record?.phase, "held", JSON.stringify(record?.envelope_correction));
	assert.equal(record?.receipts?.find((receipt) => receipt.kind === "pr")?.url, src.url);
	assert.deepEqual(readFileSync(join(s.home, paths.runDir(b.id), "bound-pushes"), "utf8").trim().split("\n"), [src.head, v2]);
	assert.ok(lab.asked.some((ask) => ask.path.endsWith(`/protected_branches/${src.id}`)), JSON.stringify(lab.asked));
	assert.ok(s.ghCalls().every((call) => !call.includes("merge_requests")));
});

// S11/P2: a protected source branch, a closed MR and a native driver are refused before any lease.
test("continuation (GitLab): protected heads, closed MRs and native drivers are refused before any lease", { skip: SKIP, timeout: 120_000 }, async (t) => {
	const { s, lab, mr, src } = await gitlabSource(t);
	const job = await s.post.ledger().create({ title: "refused MR continuation", project: "lab", kind: "ship", delivery: "pr" });
	const model = s.provider.addScript("refused-gitlab", [{ kind: "text", text: "must not start" }]);
	s.agentDir.writeModels(s.provider);
	const dispatch = (over: Partial<DispatchRequest> = {}) => s.post.dispatch({ jobId: job.id, task: "x", model, pr: src.url, ...over });
	routeNamed(s.home, [model]);
	lab.protectedBranches.add(src.id);
	await assert.rejects(dispatch(), new RegExp(`protected head ${src.id} \\(or protection unknown\\)`));
	lab.protectedBranches.clear();
	mr.state = "closed";
	await assert.rejects(dispatch(), /merge_requests\/7 is closed/);
	mr.state = "opened";
	installClaudeStub(join(s.home, "bin"));
	writeFileSync(join(s.home, LAYOUT.data, "native.json"), JSON.stringify({ claude_ship: true }));
	routeDriver(s.home, "claude", FAKE_NATIVE_MODEL, { project: "lab" });
	await assert.rejects(dispatch({ model: FAKE_NATIVE_MODEL }), /a GitLab-bound job runs on the pi driver only, not claude/);
	assert.equal(s.post.fleet.get(job.id), undefined);
	assert.equal(s.provider.requests("refused-gitlab").length, 0);
});

// S1 (parked source) and the one P1 exception: an awaiting_merge source releases its branch to a continuation. When the
//   team then merges, the watch lands the parked source; its cp_integrate tail must keep origin/<branch> while the
//   continuation still holds it, instead of deleting it.
test("continuation: a parked source is continued, and its landing never deletes the branch a live continuation holds", { skip: SKIP, timeout: 180_000 }, async (t) => {
	const s = await startStack(t, { github: true });
	const src = await source(s);
	const now = isoTimestamp();
	await s.post.fleet.add({ job_id: src.id, project: "demo", kind: "ship", delivery: "pr", origin: DEFAULT_ORIGIN, phase: "awaiting_merge", branch: src.id,
		dispatched_at: now, reported_at: now, usage: EMPTY_USAGE, worktree: join(s.home, "released", src.id),
		worker: { pid: process.pid, session_id: "s", session_file: join(s.home, "s.jsonl"), profile: "implementer", role: "implementer", model: "mock/model", started_at: now, exited_at: now, exit_code: 0 },
		receipts: [{ kind: "pr", status: "open", title: "source PR", url: src.url }],
		awaiting_merge: { cycle: 1, pr_url: src.url, repo: "example/demo", branch: src.id, head_sha: src.head, base: "main", handed_at: now, released_at: now, frozen_seconds: 0, frozen_usage: EMPTY_USAGE } });
	const b = await bind(s, src, "continuation-parked", () => [bash(`printf 'v2\\n' > v2.txt && git add v2.txt && git commit -qm v2 && git push -q origin ${src.id}`)]);
	assert.equal(b.dispatched.continues, src.id);
	const v2 = await waitFor(() => remoteHead(s, src.id), (head) => head !== src.head, { timeoutMs: 90_000, what: "the continuation pushed v2" });

	const page = { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] };
	const merged = { url: src.url, number: 301, state: "MERGED", headRefOid: v2, headRefName: src.id, baseRefName: "main", mergedAt: isoTimestamp(), mergeCommit: { oid: MERGE },
		latestOpinionatedReviews: { nodes: [] }, comments: page, reviews: page };
	s.setGh({ routes: [{ match: "api user --jq .login", replies: [{ stdout: "e2e" }] },
		{ match: "api graphql", replies: [json({ data: { rateLimit: { remaining: 5000 }, p0: { pullRequest: merged, stacked: { nodes: [] } } } })] }] });
	assert.deepEqual((await s.post.awaitingMerge.sweep()).outcomes.map((o) => o.applied), ["merged"]);
	assert.equal(s.post.fleet.require(src.id).phase, "done");
	const tail = await s.integrate(src.id);
	assert.match(tail.text, new RegExp(`origin/${src.id} kept: ${b.id} \\((waiting|held)\\) continues it`), tail.text);
	assert.doesNotMatch(tail.text, new RegExp(`deleted origin/${src.id}`));
	assert.equal(remoteHead(s, src.id), v2, "the continued branch is still on origin");
});
