import assert from "node:assert/strict";
import test from "node:test";
import { CheckpointStore } from "../../src/checkpoint.ts";
import { writeWindowPass } from "../harness/review-window.ts";
import { waitFor } from "../harness/index.ts";
import { landOnOrigin, run, SKIP, startStack } from "./landing-helpers.ts";

type Stack = Awaited<ReturnType<typeof startStack>>;
type Live = Awaited<ReturnType<Stack["held"]>>;

const QUOTE = "Merge this exact head without a sixth review.";
const pushed = (s: Stack, jobId: string) => s.repo.git("ls-remote", "origin", `refs/heads/${jobId}`).split("\t")[0]!.trim();
const target = (jobId: string, head: string) => `aw-checkpoint-${jobId}.final-fix-${head.slice(0, 12)}`;

/** cp_integrate on an uncovered capped head: refused until an operator quote approves it, never a mandate. */
async function refusedThenQuoted(s: Stack, live: Live, head: string, number: number, mandate: boolean) {
	s.setGh({ integration: true, runs: [run(number, head, "completed", "success")], routes: [] });
	const refused = await s.post.integrate({ jobId: live.jobId });
	assert.equal(refused.next, "surface", JSON.stringify(refused));
	assert.match(refused.reason, /past the review cap with no pass and no valid final fix/);
	assert.ok(refused.reason.includes(target(live.jobId, head)));
	assert.ok(!s.ghCalls().some((call) => call.startsWith("pr merge")), "nothing merges before approval");
	const checkpoints = new CheckpointStore(s.home, { kind: "final_fix" });
	assert.equal(checkpoints.get(live.jobId, { scope: head.slice(0, 12) })?.decision, "pending");
	const decide = (basis: object) => ({ kind: "tool_calls" as const, calls: [{ name: "cp_decide", args: { target: target(live.jobId, head), decision: "approve", basis } }] });
	const events = await s.parent(`Approve ${target(live.jobId, head)}. ${QUOTE}`, [
		...(mandate ? [decide({ mandate: "md-abcd", clause: "merge held PRs" })] : []),
		decide({ operator_quote: QUOTE }),
		{ kind: "text", text: "Approved on the operator's quote." },
	]);
	const replies = events.filter((event) => event.toolName === "cp_decide");
	assert.equal(replies.length, mandate ? 2 : 1);
	if (mandate) {
		assert.equal(replies[0]!.isError, true, "a mandate basis is refused");
		assert.match(JSON.stringify(replies[0]), /requires operator text/);
	}
	assert.equal(replies.at(-1)!.isError, false, JSON.stringify(replies.at(-1)));
	const approved = checkpoints.get(live.jobId, { scope: head.slice(0, 12) });
	assert.deepEqual([approved?.decision, approved?.decided_by, approved?.basis], ["approved", "operator-quote", { operator_quote: QUOTE }]);
}

/** Approved H2, then a push: H3 is refused (void), and only H3's own quoted approval merges, bound to H3. */
async function overrideLands(s: Stack, live: Live, head: string, number: number) {
	await refusedThenQuoted(s, live, head, number, true);
	s.repo.git("-C", live.worktree, "commit", "--quiet", "--allow-empty", "-m", "later push");
	s.repo.git("-C", live.worktree, "push", "--quiet", "origin", live.jobId);
	const moved = pushed(s, live.jobId);
	assert.notEqual(moved, head);
	await refusedThenQuoted(s, live, moved, number + 1, false);
	const merged = await s.post.integrate({ jobId: live.jobId });
	assert.equal(merged.step, "merge", JSON.stringify(merged));
	assert.ok(merged.facts.some((fact) => fact.includes("operator-approved cap override")), JSON.stringify(merged.facts));
	const merges = s.ghCalls().filter((call) => call.startsWith("pr merge"));
	assert.equal(merges.length, 1);
	assert.ok(merges[0]!.includes(`--match-head-commit ${moved}`), "the merge is bound to the approved head");
	assert.ok(!s.provider.requests().some((request) => JSON.stringify(request.body.messages).includes("Review the diff")), "no sixth reviewer");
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
	await overrideLands(s, live, head, 231);
});

// snipeclub-auto-bot #283: a final fix approved on the capped head, but a direct send delivered the fix: invalid.
test("cap override: a fix head the approved final fix refuses lands only on an operator quote for its exact sha", { skip: SKIP, timeout: 300_000 }, async (t) => {
	const s = await startStack(t);
	const live = await s.held("cap override invalid final fix", 233, { repair: true });
	for (let attempt = 1; attempt <= 5; attempt++) writeWindowPass(s.home, live.jobId, live.head, "2026-01-01T00:00:00Z", { attempt, verdict: "escalate", cause: "policy", model: "mock/reviewer", reasons: ["capped finding"] });
	const scope = live.head.slice(0, 12);
	const fixes = new CheckpointStore(s.home, { kind: "final_fix" });
	fixes.request({ jobId: live.jobId, scope, prUrl: live.prUrl, question: "One final fix", evidence: ["capped finding"] });
	fixes.decide(live.jobId, true, { by: "operator-quote", scope, basis: { operator_quote: "Approve one final fix." } });
	assert.equal((await s.post.sender.send({ jobId: live.jobId, message: "Fix the capped finding and report." })).receipt, "delivered");
	await waitFor(() => s.post.fleet.require(live.jobId), (record) => record.phase === "held" && !!record.reported_at, { timeoutMs: 30_000, what: "direct-send fix reported" });
	const head = pushed(s, live.jobId);
	assert.notEqual(head, live.head);
	const supersessions = s.post.fleet.require(live.jobId).supersessions;
	await overrideLands(s, live, head, 233);
	assert.equal(s.post.fleet.require(live.jobId).supersessions, supersessions, "the invalid final fix never promotes");
});
