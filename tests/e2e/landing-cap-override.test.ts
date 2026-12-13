import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { CheckpointStore } from "../../src/checkpoint.ts";
import { isoTimestamp, SCHEMA_VERSION } from "../../src/contracts.ts";
import { capOverrideVoidFile, readFinalFixRecord } from "../../src/final-fix.ts";
import { writeWindowPass } from "../harness/review-window.ts";
import { waitFor } from "../harness/index.ts";
import { json, landOnOrigin, run, SKIP, startStack } from "./landing-helpers.ts";

type Stack = Awaited<ReturnType<typeof startStack>>;
type Live = Awaited<ReturnType<Stack["held"]>>;

const QUOTE = "Merge this exact head without a sixth review.";
const AGAIN = "Merge the returned head after all.";
const pushed = (s: Stack, jobId: string) => s.repo.git("ls-remote", "origin", `refs/heads/${jobId}`).split("\t")[0]!.trim();
const target = (jobId: string, head: string) => `aw-checkpoint-${jobId}.final-fix-${head}`;
const overrides = (s: Stack) => new CheckpointStore(s.home, { kind: "final_fix" });

/** One cp_integrate on an uncovered capped head: refused, with a pending checkpoint for exactly that sha. */
async function refused(s: Stack, live: Live, head: string, number: number) {
	s.setGh({ integration: true, runs: [run(number, head, "completed", "success")], routes: [] });
	const result = await s.post.integrate({ jobId: live.jobId });
	assert.equal(result.next, "surface", JSON.stringify(result));
	assert.match(result.reason, /past the review cap with no pass and no valid final fix/);
	assert.ok(result.reason.includes(target(live.jobId, head)));
	assert.ok(!s.ghCalls().some((call) => call.startsWith("pr merge")), "nothing merges before approval");
	assert.equal(overrides(s).get(live.jobId, { scope: head })?.decision, "pending");
	return result;
}

/** Refused, then approved through the parent's cp_decide: a mandate basis first (refused) when `mandate`. */
async function refusedThenQuoted(s: Stack, live: Live, head: string, number: number, quote: string, mandate: boolean) {
	await refused(s, live, head, number);
	const decide = (basis: object) => ({ kind: "tool_calls" as const, calls: [{ name: "cp_decide", args: { target: target(live.jobId, head), decision: "approve", basis } }] });
	const events = await s.parent(`Approve ${target(live.jobId, head)}. ${quote}`, [
		...(mandate ? [decide({ mandate: "md-abcd", clause: "merge held PRs" })] : []),
		decide({ operator_quote: quote }),
		{ kind: "text", text: "Approved on the operator's quote." },
	]);
	const replies = events.filter((event) => event.toolName === "cp_decide");
	assert.equal(replies.length, mandate ? 2 : 1);
	if (mandate) {
		assert.equal(replies[0]!.isError, true, "a mandate basis is refused");
		assert.match(JSON.stringify(replies[0]), /requires operator text/);
	}
	assert.equal(replies.at(-1)!.isError, false, JSON.stringify(replies.at(-1)));
	const approved = overrides(s).get(live.jobId, { scope: head });
	assert.deepEqual([approved?.decision, approved?.decided_by, approved?.basis], ["approved", "operator-quote", { operator_quote: quote }]);
}

/** The approved head merges, bound to its exact sha, with no sixth reviewer. */
async function merges(s: Stack, live: Live, head: string) {
	const merged = await s.post.integrate({ jobId: live.jobId });
	assert.equal(merged.step, "merge", JSON.stringify(merged));
	assert.ok(merged.facts.some((fact) => fact.includes("operator-approved cap override")), JSON.stringify(merged.facts));
	const calls = s.ghCalls().filter((call) => call.startsWith("pr merge"));
	assert.equal(calls.length, 1);
	assert.ok(calls[0]!.includes(`--match-head-commit ${head}`), "the merge is bound to the approved head");
	assert.ok(!s.provider.requests().some((request) => JSON.stringify(request.body.messages).includes("Review the diff")), "no sixth reviewer");
}

/** Approve H2; the first PR read sees H2, the permission re-read H3: that alone voids H2's approval for good. */
async function permissionReadMoves(s: Stack, live: Live, head: string, number: number) {
	await refusedThenQuoted(s, live, head, number, QUOTE, false);
	const h3 = "3".repeat(40);
	const view = json({ number, url: live.prUrl, state: "OPEN", headRefName: live.jobId, headRefOid: h3, baseRefName: "main", mergeStateStatus: "CLEAN", mergeable: "MERGEABLE", isDraft: false });
	s.setGh({ integration: true, runs: [run(number, head, "completed", "success")], routes: [{ match: "pr view", replies: [{ pass: true }, view] }] });
	const moved = await s.post.integrate({ jobId: live.jobId });
	assert.deepEqual([moved.next, moved.head_sha], ["wait", h3], JSON.stringify(moved));
	assert.ok(moved.facts.some((fact) => fact.includes("during the permission check")), JSON.stringify(moved.facts));
	assert.ok(!s.ghCalls().some((call) => call.startsWith("pr merge")));
	assert.equal(overrides(s).get(live.jobId, { scope: head }), undefined, "the re-read's H3 removed H2's approval");
	assert.match(readFileSync(join(s.home, capOverrideVoidFile(live.jobId)), "utf8"), new RegExp(`the head moved to ${h3} after ${head}`));
	await refused(s, live, head, number);
}

/** Approve H2; a successful server-side update moves the branch: H2's approval is void before its new head is read. */
async function updateBranchMoves(s: Stack, live: Live, head: string, number: number) {
	await refusedThenQuoted(s, live, head, number, QUOTE, false);
	landOnOrigin(s.repo, "printf 'later main\\n' > later-main.txt", "advance main again");
	s.setGh({ integration: true, permission: "BEHIND", runs: [run(number, head, "completed", "success")], routes: [] });
	const updated = await s.post.integrate({ jobId: live.jobId });
	assert.deepEqual([updated.step, updated.next], ["fresh", "advance"], JSON.stringify(updated));
	assert.notEqual(pushed(s, live.jobId), head, "the server-side update moved the branch");
	assert.equal(overrides(s).get(live.jobId, { scope: head }), undefined, "the update removed H2's approval");
	assert.match(readFileSync(join(s.home, capOverrideVoidFile(live.jobId)), "utf8"), new RegExp(`a server-side update moved the head after ${head}`));
	s.repo.git("-C", live.worktree, "push", "--quiet", "--force", "origin", `${head}:refs/heads/${live.jobId}`);
	s.setGh({ permission: undefined });
	await refused(s, live, head, number);
}

/** Approve H2; only a pipeline advance reads pushed H3: H2's approval is void, so H2 restored is refused again. */
async function pipelineSeesMove(s: Stack, live: Live, head: string, number: number) {
	await refusedThenQuoted(s, live, head, number, QUOTE, false);
	const now = isoTimestamp(), researchId = `${live.jobId}-plan`;
	s.post.pipelines.write({ schema_version: SCHEMA_VERSION, research_id: researchId, ship_id: live.jobId, project: "demo", delivery: "pr", state: "implementing", created_at: now, updated_at: now, review: { enabled: true } });
	s.repo.git("-C", live.worktree, "commit", "--quiet", "--allow-empty", "-m", "seen only by the pipeline");
	s.repo.git("-C", live.worktree, "push", "--quiet", "origin", live.jobId);
	const h3 = pushed(s, live.jobId);
	assert.notEqual((await s.post.advancePipeline(researchId)).state, "done", "a capped H3 never finishes the pipeline");
	assert.equal(overrides(s).get(live.jobId, { scope: head }), undefined, "the pipeline's read of H3 removed H2's approval");
	assert.match(readFileSync(join(s.home, capOverrideVoidFile(live.jobId)), "utf8"), new RegExp(`the head moved to ${h3} after ${head}`));
	s.repo.git("-C", live.worktree, "reset", "--quiet", "--hard", head);
	s.repo.git("-C", live.worktree, "push", "--quiet", "--force", "origin", live.jobId);
	await refused(s, live, head, number);
}

/** Approve H2; a move (a new push, or back to capped H1) voids it for good, so H2 restored needs a fresh quote. */
async function overrideLands(s: Stack, live: Live, head: string, number: number, detour: "push" | "capped") {
	await refusedThenQuoted(s, live, head, number, QUOTE, true);
	if (detour === "push") {
		s.repo.git("-C", live.worktree, "commit", "--quiet", "--allow-empty", "-m", "later push");
		s.repo.git("-C", live.worktree, "push", "--quiet", "origin", live.jobId);
	} else {
		s.repo.git("-C", live.worktree, "reset", "--quiet", "--hard", live.head);
		s.repo.git("-C", live.worktree, "push", "--quiet", "--force", "origin", live.jobId);
	}
	const moved = pushed(s, live.jobId);
	assert.notEqual(moved, head);
	await refused(s, live, moved, number + 1);
	assert.equal(overrides(s).get(live.jobId, { scope: head }), undefined, "the move removed H2's approval");
	assert.match(readFileSync(join(s.home, capOverrideVoidFile(live.jobId)), "utf8"), new RegExp(`the head moved to ${moved} after ${head}`));
	s.repo.git("-C", live.worktree, "reset", "--quiet", "--hard", head);
	s.repo.git("-C", live.worktree, "push", "--quiet", "--force", "origin", live.jobId);
	assert.equal(pushed(s, live.jobId), head);
	await refusedThenQuoted(s, live, head, number, AGAIN, false);
	await merges(s, live, head);
}

// crypto-payments #21: review 5 passed, then a plain merge of main moved the head; cp_review refuses a sixth review.
test("cap override: a merge-only head after a fifth pass lands only on an operator quote for its exact sha", { skip: SKIP, timeout: 300_000 }, async (t) => {
	const s = await startStack(t);
	const live = await s.held("cap override merge-only head", 231);
	for (let attempt = 1; attempt <= 4; attempt++) writeWindowPass(s.home, live.jobId, live.head, "2026-01-01T00:00:00Z", { attempt, verdict: "escalate", cause: "policy", model: "mock/reviewer", reasons: ["finding"] });
	writeWindowPass(s.home, live.jobId, live.head, "2026-01-01T00:00:00Z", { attempt: 5, model: "mock/reviewer" });
	landOnOrigin(s.repo, "printf 'main advance\\n' > main-advance.txt", "advance main");
	s.repo.git("-C", live.worktree, "fetch", "--quiet", "origin");
	s.repo.git("-C", live.worktree, "merge", "--no-edit", "--quiet", "origin/main");
	s.repo.git("-C", live.worktree, "push", "--quiet", "origin", live.jobId);
	const head = pushed(s, live.jobId);
	assert.notEqual(head, live.head);
	// An approval for another sha sharing this head's first 12 hex digits never covers it.
	const twin = `${head.slice(0, 12)}${head.slice(12).replace(/./g, (c) => (c === "0" ? "1" : "0"))}`;
	overrides(s).request({ jobId: live.jobId, scope: twin, prUrl: live.prUrl, question: "twin" });
	overrides(s).decide(live.jobId, true, { by: "operator-quote", scope: twin, basis: { operator_quote: QUOTE } });
	await permissionReadMoves(s, live, head, 231);
	await overrideLands(s, live, head, 231, "push");
});

// snipeclub-auto-bot #283: a final fix approved on the capped head, but a direct send delivered the fix: invalid.
test("cap override: a fix head the approved final fix refuses lands only on an operator quote for its exact sha", { skip: SKIP, timeout: 300_000 }, async (t) => {
	const s = await startStack(t);
	const live = await s.held("cap override invalid final fix", 233, { repair: true });
	for (let attempt = 1; attempt <= 5; attempt++) writeWindowPass(s.home, live.jobId, live.head, "2026-01-01T00:00:00Z", { attempt, verdict: "escalate", cause: "policy", model: "mock/reviewer", reasons: ["capped finding"] });
	const scope = live.head.slice(0, 12);
	overrides(s).request({ jobId: live.jobId, scope, prUrl: live.prUrl, question: "One final fix", evidence: ["capped finding"] });
	overrides(s).decide(live.jobId, true, { by: "operator-quote", scope, basis: { operator_quote: "Approve one final fix." } });
	assert.equal((await s.post.sender.send({ jobId: live.jobId, message: "Fix the capped finding and report." })).receipt, "delivered");
	await waitFor(() => s.post.fleet.require(live.jobId), (record) => record.phase === "held" && !!record.reported_at, { timeoutMs: 30_000, what: "direct-send fix reported" });
	const head = pushed(s, live.jobId);
	assert.notEqual(head, live.head);
	const supersessions = s.post.fleet.require(live.jobId).supersessions;
	// The detour observes capped H1 itself, where the void final fix leaves H1 its own pending override.
	await overrideLands(s, live, head, 233, "capped");
	assert.equal(s.post.fleet.require(live.jobId).supersessions, supersessions, "the invalid final fix never promotes");
});

// A promoted fix reported on an unreviewed push is bound, then voided: the operator's override for that head still merges.
test("cap override: a bound final fix voided at its head never vetoes the head's own approved override", { skip: SKIP, timeout: 300_000 }, async (t) => {
	const s = await startStack(t);
	const gate = join(s.home, "fix-release");
	const live = await s.held("cap override voided bound fix", 235, { repair: true, repairGate: gate });
	for (let attempt = 1; attempt <= 5; attempt++) writeWindowPass(s.home, live.jobId, live.head, "2026-01-01T00:00:00Z", { attempt, verdict: "escalate", cause: "policy", model: "mock/reviewer", reasons: ["capped finding"] });
	const scope = live.head.slice(0, 12);
	overrides(s).request({ jobId: live.jobId, scope, prUrl: live.prUrl, question: "One final fix", evidence: ["capped finding"] });
	overrides(s).decide(live.jobId, true, { by: "operator-quote", scope, basis: { operator_quote: "Approve one final fix." } });
	await waitFor(() => s.post.manager.get(live.jobId)?.worker.busy, (busy) => busy === false, { timeoutMs: 30_000, what: "the capped worker settles" });
	s.repo.git("-C", live.worktree, "commit", "--quiet", "--allow-empty", "-m", "unreviewed B");
	s.repo.git("-C", live.worktree, "push", "--quiet", "origin", live.jobId);
	const sampled = json({ number: 235, url: live.prUrl, state: "OPEN", headRefName: live.jobId, headRefOid: live.head, baseRefName: "main", mergeStateStatus: "CLEAN", mergeable: "MERGEABLE", isDraft: false });
	s.setGh({ integration: true, runs: [run(235, live.head, "completed", "success")], routes: [{ match: "pr view", replies: [sampled] }] });
	assert.equal((await s.post.integrate({ jobId: live.jobId })).next, "resolve", "the final fix is promoted once");
	await waitFor(() => existsSync(`${gate}.entered`), Boolean, { timeoutMs: 30_000, what: "the promoted fix is running" });
	writeFileSync(gate, "release");
	await waitFor(() => s.post.fleet.require(live.jobId), (record) => record.phase === "held" && !!record.reported_at && record.supersessions === 1, { timeoutMs: 30_000, what: "the fix reports" });
	const head = pushed(s, live.jobId);
	const voided = await refused(s, live, head, 236);
	assert.match(voided.reason, /not one commit directly on the capped head/);
	const record = readFinalFixRecord(s.home, live.jobId);
	assert.equal(record?.fix_head, head, "the fix is bound to this head");
	assert.ok(record?.invalidated, "and voided there");
	await pipelineSeesMove(s, live, head, 236);
	await refusedThenQuoted(s, live, head, 236, QUOTE, true);
	await merges(s, live, head);
});

// A promoted fix that reports the unchanged capped head voids the final fix; the capped sha gets its own override.
test("cap override: a final fix reported on the unmoved capped head leaves that sha an operator-only override", { skip: SKIP, timeout: 300_000 }, async (t) => {
	const s = await startStack(t);
	const gate = join(s.home, "fix-release");
	const live = await s.held("cap override unmoved fix", 237, { repairGate: gate });
	for (let attempt = 1; attempt <= 5; attempt++) writeWindowPass(s.home, live.jobId, live.head, "2026-01-01T00:00:00Z", { attempt, verdict: "escalate", cause: "policy", model: "mock/reviewer", reasons: ["capped finding"] });
	const scope = live.head.slice(0, 12);
	overrides(s).request({ jobId: live.jobId, scope, prUrl: live.prUrl, question: "One final fix", evidence: ["capped finding"] });
	overrides(s).decide(live.jobId, true, { by: "operator-quote", scope, basis: { operator_quote: "Approve one final fix." } });
	s.setGh({ integration: true, runs: [run(237, live.head, "completed", "success")], routes: [] });
	assert.equal((await s.post.integrate({ jobId: live.jobId })).next, "resolve", "the final fix is promoted once");
	await waitFor(() => existsSync(`${gate}.entered`), Boolean, { timeoutMs: 30_000, what: "the promoted fix is running" });
	writeFileSync(gate, "release");
	await waitFor(() => s.post.fleet.require(live.jobId), (record) => record.phase === "held" && !!record.reported_at && record.supersessions === 1, { timeoutMs: 30_000, what: "the fix reports" });
	assert.equal(pushed(s, live.jobId), live.head, "the fix report did not move the head");
	assert.match((await refused(s, live, live.head, 237)).reason, /did not move the head/);
	assert.equal(overrides(s).get(live.jobId, { scope })?.decision, "approved", "the promotion checkpoint stays apart");
	await updateBranchMoves(s, live, live.head, 237);
	await refusedThenQuoted(s, live, live.head, 237, QUOTE, true);
	await merges(s, live, live.head);
});

// Declining another round on the unchanged capped head used to hide its merge checkpoint: landing it was impossible.
// The decline is no merge answer: that head merges only on a fresh operator quote for its own override.
test("cap override: a declined final fix leaves the capped head an operator-only override", { skip: SKIP, timeout: 300_000 }, async (t) => {
	const s = await startStack(t);
	const live = await s.held("cap override declined fix", 239);
	for (let attempt = 1; attempt <= 5; attempt++) writeWindowPass(s.home, live.jobId, live.head, "2026-01-01T00:00:00Z", { attempt, verdict: "escalate", cause: "policy", model: "mock/reviewer", reasons: ["capped finding"] });
	const scope = live.head.slice(0, 12);
	overrides(s).request({ jobId: live.jobId, scope, prUrl: live.prUrl, question: "One final fix", evidence: ["capped finding"] });
	overrides(s).decide(live.jobId, false, { by: "operator-quote", scope, basis: { operator_quote: "No more rounds." } });
	const supersessions = s.post.fleet.require(live.jobId).supersessions;
	assert.match((await refused(s, live, live.head, 239)).reason, /declined/);
	assert.equal(overrides(s).get(live.jobId, { scope })?.decision, "declined", "the promotion checkpoint stays apart");
	await refusedThenQuoted(s, live, live.head, 239, QUOTE, true);
	await merges(s, live, live.head);
	assert.equal(s.post.fleet.require(live.jobId).supersessions, supersessions, "a declined final fix never promotes");
});
