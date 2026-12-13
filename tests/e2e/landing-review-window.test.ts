/** Behavior 05 landing e2e: S15/S21 review verdict delivery and the merge window. Fixtures: landing-helpers.ts. */
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { CommandPost } from "../../src/command-post.ts";
import { CheckpointStore } from "../../src/checkpoint.ts";
import { isoTimestamp, paths } from "../../src/contracts.ts";
import { isDiffReviewWait } from "../../src/diff-review.ts";
import { acceptanceDigest, cappedVerdict, finalFixFile, readFinalFixRecord, recordFinalFixPromotion, requestFinalFix } from "../../src/final-fix.ts";
import { IntegrationHolds } from "../../src/integration-hold.ts";
import { addTaskAddendum } from "../../src/task-addenda.ts";
import { routeNamed, COMMAND_POST_EXTENSION, startPiChild, git, readRunEvents, REPO_ROOT, waitFor } from "../harness/index.ts";
import { seedOperatorPick } from "../harness/operator-pick.ts";
import { writeWindowPass } from "../harness/review-window.ts";
import { SKIP, json, run, startStack, mergedCalls } from "./landing-helpers.ts";

test("landing S15 retry: real parent delivery confirms, retries withheld verdicts and expires permanent suppression", { skip: SKIP, timeout: 100_000 }, async (t) => {
	const s = await startStack(t, { env: { CP_VERDICT_DELIVERY_RETRY_SECONDS: "1", CP_REVIEW_SUPPRESSION_SECONDS: "32" } });
	const jobs: Awaited<ReturnType<typeof s.held>>[] = [];
	for (let n = 0; n < 4; n++) {
		const live = await s.held(`S15 retry ${n}`, 161 + n, { command: (branch) => `printf retry > retry-${n}.txt && git add retry-${n}.txt && git commit -q -m retry && git push -q -u origin ${branch}` });
		new IntegrationHolds(s.home).hold(live.jobId, "retry evidence collection");
		jobs.push(live);
	}
	const originals = jobs.map((live) => readFileSync(join(s.home, paths.envelopeFile(live.jobId)), "utf8"));
	const models = jobs.map((live, n) => s.provider.addScript(`s15-retry-${n}`, [{ kind: "tool_calls", calls: [{ name: "report_verdict", args: () => {
		if (n === 1 || n === 2) {
			const record = JSON.parse(originals[n]!);
			record.envelope.head_sha = "f".repeat(40);
			record.received_at = isoTimestamp(new Date(Date.now() + 3_600_000));
			writeFileSync(join(s.home, paths.envelopeFile(live.jobId)), JSON.stringify(record));
		}
		return { job_id: live.jobId, verdict: "pass", flags: { destructive_scope: false, scope_growth: false, blocking_unknowns: false }, reasons: ["S15 retry evidence"] };
	} }] }]));
	const releaseParent = join(s.home, "release-retry-parent");
	const parent = s.provider.addScript("s15-retry-parent", [
		{ kind: "tool_calls", calls: [
			...jobs.slice(0, 3).map((live, n) => ({ name: "cp_review", args: { job_id: live.jobId, model: models[n], operator_quote: seedOperatorPick(s.home, models[n]!, { jobId: live.jobId }) } })),
			{ name: "bash", args: { command: `while [ ! -f '${releaseParent}' ]; do sleep 0.1; done` } },
		] },
		{ kind: "tool_calls", calls: [{ name: "cp_review", args: { job_id: jobs[3]!.jobId, model: models[3], operator_quote: seedOperatorPick(s.home, models[3]!, { jobId: jobs[3]!.jobId }) } }] },
		{ kind: "text", text: "Review deliveries observed." },
	], { onExhausted: "repeat" });
	s.agentDir.writeModels(s.provider);
	routeNamed(s.home, models, { seed: "template" });
	const child = startPiChild({ cwd: s.home, model: parent, env: { ...s.agentDir.env, CP_HOME: s.home }, extensions: [COMMAND_POST_EXTENSION] });
	t.after(() => child.close());
	const prompted = child.prompt("Review these three branches and wait while their verdict delivery settles.");
	const events = (n: number) => readRunEvents(s.home, jobs[n]!.jobId);
	const sends = (n: number) => events(n).filter((event) => event.type === "verdict_wakeup_sent");
	const delivered = (n: number) => events(n).filter((event) => event.type === "verdict_wakeup_delivered");
	try {
		await waitFor(() => sends(0).length, (count) => count >= 2, { timeoutMs: 30_000, what: "the busy parent leaves its first verdict unconfirmed through one resend" });
	} finally {
		writeFileSync(releaseParent, "release");
	}
	await prompted;
	await assert.doesNotReject(waitFor(() => sends(1).length, (count) => count >= 2, { timeoutMs: 10_000, what: "real timer retries a withheld verdict" }), "suppression remains eligible for its configured retry window");
	assert.equal((sends(1)[0]!.payload as { sent: boolean }).sent, false);
	assert.equal((sends(1)[1]!.payload as { sent: boolean }).sent, false);
	await assert.doesNotReject(waitFor(() => sends(1).length, (count) => count >= 3, { timeoutMs: 10_000, what: "a second withheld copy never spends resend eligibility" }), "withheld copies preserve resend eligibility");
	await waitFor(() => delivered(3).length, (count) => count >= 1, { timeoutMs: 10_000, what: "the idle parent's immediate confirmation" });
	assert.equal(delivered(3).length, 1, "one arrival confirms a verdict only once");
	await waitFor(() => Date.now(), (now) => now >= Date.parse(sends(3)[0]!.ts) + 6_000, { timeoutMs: 10_000, what: "confirmed verdict's resend deadline passes" });
	assert.equal(sends(3).length, 1, "confirmation removes the key before its first resend");
	await waitFor(() => sends(1).length, (count) => count >= 6, { timeoutMs: 30_000, what: "lagging facts outlast the old five-copy bound" });
	writeFileSync(join(s.home, paths.envelopeFile(jobs[1]!.jobId)), originals[1]!);
	await waitFor(() => delivered(1).length, (count) => count === 1, { timeoutMs: 10_000, what: "withheld retry remains eligible until facts catch up" });
	assert.equal(sends(0).length, 2, "a queued unconfirmed verdict is resent exactly once");
	assert.equal(delivered(3).length, 1);
	assert.equal(sends(3).length, 1, "an immediately confirmed verdict never resends");
	assert.equal((sends(0)[1]!.payload as { resend: boolean }).resend, true);
	assert.ok(sends(1).length >= 7, "withheld copies outlast the old five-copy bound without consuming the successful resend");
	const cutoff = Date.parse(sends(2)[0]!.ts) + 32_000;
	// The product drops the key on its own clock, which may trail the first send's log stamp; wait on that drop.
	const expiry = await waitFor(() => events(2).find((event) => event.type === "verdict_wakeup_expired"), Boolean, { timeoutMs: 40_000, what: "configured suppression lifetime expires" });
	const expiredAt = events(2).findIndex((event) => event.type === "verdict_wakeup_expired");
	assert.ok(events(2).every((event, at) => event.type !== "verdict_wakeup_sent" || at < expiredAt), "permanent suppression stops at its lifetime bound");
	assert.ok(Date.parse(expiry!.ts) >= cutoff, "suppression is never dropped before its configured lifetime");
	assert.ok(Date.parse(expiry!.ts) < cutoff + 6_000, "suppression is dropped on the first tick past its configured lifetime");
	assert.ok(Date.parse(sends(2).at(-1)!.ts) >= cutoff - 6_000, "suppressed attempts remain eligible until near the configured cutoff");
	assert.ok(sends(2).length >= 7, "suppressed retries outlast the old five-copy bound");
	const counts = jobs.map((_, n) => sends(n).length);
	writeFileSync(join(s.home, paths.envelopeFile(jobs[2]!.jobId)), originals[2]!);
	const restoredAt = Date.now();
	await waitFor(() => Date.now(), (now) => now >= restoredAt + 6_000, { timeoutMs: 10_000, what: "expired verdict remains dropped after its facts recover" });
	assert.deepEqual(jobs.map((_, n) => sends(n).length), counts, "confirmed and expired verdicts never resend again");
	assert.equal(delivered(2).length, 0);
	assert.deepEqual(mergedCalls(s.ghCalls()), []);
});

test("S21b: verdict delivery precedes the merge-window notice", { skip: SKIP, timeout: 60_000 }, async (t) => {
	const s = await startStack(t, { env: { CP_REVIEW_MERGE_WINDOW_SECONDS: "30" } });
	const live = await s.held("S21b verdict ordering", 154);
	await s.post.shutdown();
	const order: string[] = [];
	const post = new CommandPost({ home: s.home, packageRoot: REPO_ROOT,
		parentEnv: { ...process.env, ...s.agentDir.env }, holdsParentLock: () => true, continuation: true,
		sendWakeup: () => { order.push("verdict"); return true; },
		onDurableWakeup: () => {
			if (post.durableWakeups.pending().some((entry) => entry.content.includes("HELD PR WAITING"))) order.push("window");
		},
	});
	t.after(() => post.shutdown());
	const model = s.provider.addScript("s21b-order", [{ kind: "tool_calls", calls: [{ name: "report_verdict", args: {
		job_id: live.jobId, verdict: "pass", flags: { destructive_scope: false, scope_growth: false, blocking_unknowns: false }, reasons: ["ordered verdict"],
	} }] }]);
	s.agentDir.writeModels(s.provider);
	routeNamed(s.home, [model]);
	const started = await post.diffReview({ jobId: live.jobId, model });
	assert.ok(isDiffReviewWait(started));
	post.reviewRuns.handBack(started.key);
	await post.reviewRuns.settled(started.key);
	assert.deepEqual(order, ["verdict", "window"], "verdict delivery precedes the window notice");
});

test("landing S15 order: a real verdict wakes the parent before its deadline continuation merges", { skip: SKIP, timeout: 60_000 }, async (t) => {
	const s = await startStack(t, { env: { CP_REVIEW_MERGE_WINDOW_SECONDS: "5" } });
	const live = await s.held("S15 verdict ordering", 153);
	s.setGh({ integration: true, permission: "CLEAN", runs: [run(153, live.head, "completed", "success")] });
	const reviewer = s.provider.addScript("s15-order-reviewer", [{ kind: "tool_calls", calls: [{ name: "report_verdict", args: { job_id: live.jobId, verdict: "pass", flags: { destructive_scope: false, scope_growth: false, blocking_unknowns: false }, reasons: ["S15 scoped pass"] } }] }]);
	s.agentDir.writeModels(s.provider);
	routeNamed(s.home, [reviewer], { seed: "template" });
	await s.parent("Review the S15 ordering branch.", [
		{ kind: "tool_calls", calls: [{ name: "cp_review", args: { job_id: live.jobId, model: reviewer, operator_quote: seedOperatorPick(s.home, reviewer, { jobId: live.jobId }) } }] },
		{ kind: "text", text: "Review started." },
	], async () => {
		await waitFor(() => readRunEvents(s.home, live.jobId).some((event) => event.type === "verdict_wakeup_delivered"), Boolean, { timeoutMs: 30_000, what: "real verdict reaches parent context" });
		const file = join(s.home, paths.reviewFile(live.jobId, 1));
		const original = readFileSync(file, "utf8");
		const verdict = JSON.parse(original);
		assert.ok(Date.parse(readRunEvents(s.home, live.jobId).find((event) => event.type === "verdict_wakeup_delivered")!.ts) < Date.parse(verdict.decided_at) + 5_000, "the raw verdict reaches parent context before its deadline continuation");
		assert.equal(existsSync(join(s.home, paths.pendingReviewFile(live.jobId, "review", 1))), false);
		assert.deepEqual(mergedCalls(s.ghCalls()), [], "the verdict arrives while the merge window is open");
		await waitFor(() => mergedCalls(s.ghCalls()).length, (count) => count === 1, { timeoutMs: 45_000, what: "real deadline continuation merges" });
		assert.ok(Date.now() >= Date.parse(verdict.decided_at) + 5_000);
		assert.equal(readFileSync(file, "utf8"), original);
		assert.equal(readRunEvents(s.home, live.jobId).filter((event) => event.type === "review_started").length, 1);
		await waitFor(() => JSON.stringify(s.provider.requests("landing-parent-1").map((request) => request.body.messages)).includes("HELD PR LANDED"), Boolean, { timeoutMs: 30_000, what: "completed deadline integration reaches the parent" });
	});
	assert.equal(mergedCalls(s.ghCalls()).length, 1);
	const context = JSON.stringify(s.provider.requests("landing-parent-1").map((request) => request.body.messages));
	const verdictAt = context.indexOf("S15 scoped pass");
	assert.ok(verdictAt >= 0, "the parent receives the actual verdict reason");
	assert.ok(context.includes("HELD PR LANDED"), "the parent receives completed deadline integration");
});

test("landing S15: durable review evidence owns the merge window across parent restarts", { skip: SKIP, timeout: 60_000 }, async (t) => {
	const s = await startStack(t, { env: { CP_REVIEW_MERGE_WINDOW_SECONDS: "20" } });
	const live = await s.held("S15 durable review window", 151);
	s.setGh({ integration: true, permission: "CLEAN", runs: [run(151, live.head, "completed", "success")] });
	assert.equal((await s.integrate(live.jobId)).record.next, "review");
	const file = join(s.home, paths.reviewFile(live.jobId, 1));
	const at = new Date().toISOString();
	writeWindowPass(s.home, live.jobId, live.head, at, { diff_stat: { files: 1, truncated: true } });
	assert.equal((await s.integrate(live.jobId)).record.next, "review", "a truncated pass cannot arm a window");
	for (const body of ["{", JSON.stringify({ verdict: "pass" })]) {
		writeFileSync(file, body);
		assert.equal((await s.integrate(live.jobId)).record.next, "review", "malformed evidence cannot arm a window");
	}
	const other = "b".repeat(40);
	writeWindowPass(s.home, live.jobId, other, at);
	assert.equal((await s.integrate(live.jobId)).record.next, "review", "another head's pass cannot arm this window");
	const fresh = isoTimestamp();
	writeWindowPass(s.home, live.jobId, live.head, fresh);
	const original = readFileSync(file, "utf8");
	const deadline = new Date(Date.parse(fresh) + 20_000).toISOString();
	for (let replay = 0; replay < 2; replay++) {
		const result = await s.integrate(live.jobId);
		assert.equal(result.record.next, "wait", result.text);
		assert.equal(result.record.review_resume_at, deadline);
	}
	const ends = await s.parent("Check the durable S15 review deadline after restart.", [
		{ kind: "tool_calls", calls: [{ name: "cp_integrate", args: { job_id: live.jobId, action: "advance" } }] },
		{ kind: "text", text: "Deadline checked." },
	]);
	assert.ok(JSON.stringify(ends).includes(deadline), "the fresh parent reads the original durable deadline");
	assert.equal(readFileSync(file, "utf8"), original);
	assert.deepEqual(mergedCalls(s.ghCalls()), []);
	writeWindowPass(s.home, live.jobId, live.head, fresh, { equivalent_to: { head_sha: other, attempt: 1 } });
	rmSync(file);
	const equivalentWait = await s.integrate(live.jobId);
	assert.equal(equivalentWait.record.next, "wait", equivalentWait.text);
	assert.equal(equivalentWait.record.review_resume_at, deadline);
	const expired = new Date(Date.now() - 21_000).toISOString();
	writeWindowPass(s.home, live.jobId, live.head, expired, { equivalent_to: { head_sha: other, attempt: 1 } });
	const ready = await s.integrate(live.jobId);
	assert.equal(ready.record.next, "advance", ready.text);
	assert.equal(ready.record.review_resume_at, undefined, "elapsed equivalent passes do not renew the window");
	const mismatched = await s.held("S15 mismatched equivalence", 152, { command: (branch) => `printf mismatch > mismatch.txt && git add mismatch.txt && git commit -q -m mismatch && git push -q -u origin ${branch}` });
	s.setGh({ integration: true, permission: "CLEAN", runs: [run(152, mismatched.head, "completed", "success")] });
	const wrong = writeWindowPass(s.home, mismatched.jobId, other, new Date().toISOString(), { equivalent_to: { head_sha: mismatched.head, attempt: 1 } });
	writeFileSync(join(s.home, paths.reviewEquivalenceFile(mismatched.jobId, mismatched.head)), JSON.stringify(wrong));
	assert.equal((await s.integrate(mismatched.jobId)).record.review_resume_at, undefined, "mismatched equivalence cannot arm a window");
});

test("landing: the review deadline resumes once and rechecks current gates", { skip: SKIP, timeout: 119_000 }, async (t) => {
	for (const fallback of [false, true]) {
		for (const change of ["hold", "unreadable-hold", "head", "ci", "permission", "none"]) await t.test(`${fallback ? "fallback" : "repository"}/${change}`, async (t) => {
			const s = await startStack(t, { continuation: true, env: { CP_REVIEW_MERGE_WINDOW_SECONDS: "3" } });
			const live = await s.held("review deadline gates", 124);
			await s.post.continuation.serialize(live.jobId, async () => {});
			const reviewedAt = new Date().toISOString();
			writeWindowPass(s.home, live.jobId, live.head, reviewedAt);
			if (fallback) {
				const store = new CheckpointStore(s.home, { kind: "merge" });
				const scope = live.head.slice(0, 12);
				store.request({ jobId: live.jobId, scope, question: "Merge this head?" });
				store.decide(live.jobId, true, { by: "operator command", scope });
			}
			s.setGh({ integration: true, permission: fallback ? null : "CLEAN", runs: [run(124, live.head, "completed", "success")] });
			await s.tick(live.jobId);
			await s.post.continuation.serialize(live.jobId, async () => {});
			assert.equal(s.post.integrator.get(live.jobId)?.next, "wait");
			assert.deepEqual(mergedCalls(s.ghCalls()), []);
			const holds = new IntegrationHolds(s.home);
			if (change === "hold" || change === "unreadable-hold") {
				holds.hold(live.jobId, "hold during review window");
				if (change === "unreadable-hold") writeFileSync(holds.file(live.jobId), "{");
			}
			if (change === "head") {
				git(live.worktree, "commit", "--quiet", "--allow-empty", "-m", "push during review window");
				git(live.worktree, "push", "--quiet", "origin", live.jobId);
			}
			if (change === "ci") s.setGh({ runs: [run(124, live.head, "in_progress", null)] });
			if (change === "permission") s.setGh({ permission: "BLOCKED" });
			await waitFor(() => Date.now(), (now) => now >= Date.parse(reviewedAt) + 4_000, { timeoutMs: 10_000, what: "configured review deadline elapses" });
			await s.post.continuation.serialize(live.jobId, async () => {});
			assert.equal(mergedCalls(s.ghCalls()).length, change === "none" ? 1 : 0, `${fallback}/${change}`);
			if (change === "hold" || change === "unreadable-hold") {
				holds.release(live.jobId);
				const result = await s.integrate(live.jobId);
				assert.equal(result.record.next, "advance", result.text);
				assert.equal(result.record.record.merge_authority?.kind, fallback ? "human_checkpoint" : "repo_derived");
			}
		});
	}
});

type Stack = Awaited<ReturnType<typeof startStack>>;
/** Five capped reviews and an operator-approved final fix; `legacy` issues the checkpoint without its task digest. */
function approveFinalFix(s: Stack, live: { jobId: string; head: string; prUrl: string }, legacy = false): void {
	for (let attempt = 1; attempt <= 5; attempt++) writeWindowPass(s.home, live.jobId, live.head, "2026-01-01T00:00:00Z", {
		attempt, verdict: "escalate", cause: "policy", model: "mock/reviewer", diff_stat: { files: 1, truncated: false }, reasons: ["S10 final finding"],
	});
	const scope = live.head.slice(0, 12);
	const decisions = new CheckpointStore(s.home, { kind: "final_fix" });
	if (legacy) decisions.request({ jobId: live.jobId, scope, prUrl: live.prUrl, question: "One final fix", evidence: ["S10 final finding"] });
	else {
		const review = { job_id: live.jobId, verdict: "revise" as const, flags: { destructive_scope: false, scope_growth: false, blocking_unknowns: false }, reasons: ["S10 final finding"] };
		const taskDigest = acceptanceDigest(s.home, live.jobId);
		const reportGeneration = (s.post.fleet.require(live.jobId).supersessions ?? 0) + 1;
		assert.equal(requestFinalFix(s.home, { verdict: cappedVerdict(s.home, live.jobId)!, review, prUrl: live.prUrl, taskDigest, reportGeneration })?.task_digest, taskDigest);
	}
	decisions.decide(live.jobId, true, { by: "operator-quote", scope, basis: { operator_quote: "Approve one final fix." } });
}
const remoteHead = (s: Stack, jobId: string) => s.repo.git("ls-remote", "origin", `refs/heads/${jobId}`).split("\t")[0]!.trim();

test("landing final fix: a direct send before promotion never lets cp_integrate merge on the old approval", { skip: SKIP, timeout: 120_000 }, async (t) => {
	// Slice 10: the approved fix is consumed only from the capped report. A competing cp_send that reopened the job
	// used to let the promote fold into that brief, whose report then merged as the "fix" without the approved findings.
	const s = await startStack(t);
	const gate = join(s.home, "direct-send-release");
	const live = await s.held("final fix direct send", 171, { repair: true, repairGate: gate });
	approveFinalFix(s, live);
	// cp_integrate passes its phase gate on the filed report; the direct send lands while it reads CI.
	const ciGate = join(s.home, "ci-release");
	s.setGh({ integration: true, runs: [run(171, live.head, "completed", "success")], routes: [{ match: "actions/runs?head_sha=", replies: [{ ...json({ total_count: 1, workflow_runs: [run(171, live.head, "completed", "success")] }), untilFile: ciGate }] }] });
	const pending = s.post.integrate({ jobId: live.jobId });
	try {
		await waitFor(() => s.ghCalls().some((call) => call.includes("actions/runs?head_sha=")), Boolean, { timeoutMs: 10_000, what: "cp_integrate reads CI" });
		const direct = await s.post.send({ jobId: live.jobId, message: "Operator: also tidy change.txt." });
		assert.equal(direct.superseded?.generation, 1, "the direct send reopened the capped report");
		await waitFor(() => existsSync(`${gate}.entered`), Boolean, { timeoutMs: 30_000, what: "the directly sent brief is running" });
	} finally {
		writeFileSync(ciGate, "release");
	}
	const raced = await pending;
	assert.equal(raced.next, "surface", raced.reason);
	assert.match(raced.reason, /generation 2 is open \(a direct send reopened the job\)/);
	assert.equal(readFinalFixRecord(s.home, live.jobId), undefined, "the approval is not consumed into another brief");
	assert.equal(s.post.fleet.require(live.jobId).supersessions, 1, "no promote was delivered");
	writeFileSync(gate, "release");
	await waitFor(() => s.post.fleet.require(live.jobId), (record) => record.phase === "held" && !!record.reported_at, { timeoutMs: 30_000, what: "the direct brief reports" });
	const head = remoteHead(s, live.jobId);
	assert.notEqual(head, live.head, "the direct brief pushed a new head");
	s.setGh({ routes: [], runs: [run(172, head, "completed", "success")] });
	const moved = await s.post.integrate({ jobId: live.jobId });
	assert.equal(moved.next, "surface", moved.reason);
	assert.match(moved.reason, /head moved to .* before promotion/);
	assert.equal(readFinalFixRecord(s.home, live.jobId), undefined);
	assert.ok(!JSON.stringify(s.provider.requests(`landing-${live.jobId}`).map((request) => request.body.messages)).includes("One final fix for"), "the worker never received the promote");
	assert.deepEqual(mergedCalls(s.ghCalls()), [], "green CI on the moved head never merges on the old approval");
});

for (const legacy of [false, true]) {
	test(`landing final fix: a task replaced at the same head after approval never inherits it (${legacy ? "legacy" : "bound"} checkpoint)`, { skip: SKIP, timeout: 120_000 }, async (t) => {
		// The replacement brief re-reports the capped head, so head and generation checks pass; only the acceptance
		// bound at the capped review (or, for a pre-binding checkpoint, the unamended task) can refuse the promote.
		const s = await startStack(t);
		const live = await s.held("final fix task replaced", legacy ? 174 : 173);
		approveFinalFix(s, live, legacy);
		await waitFor(() => s.post.manager.get(live.jobId)?.worker.busy, (busy) => busy === false, { timeoutMs: 30_000, what: "the capped worker settles" });
		const replaced = await s.post.send({ jobId: live.jobId, message: "Operator: new scope.", task: "Change change.txt and README.md, then open a PR." });
		assert.equal(replaced.task_updated?.generation, 1);
		await waitFor(() => s.post.fleet.require(live.jobId), (record) => record.phase === "held" && !!record.reported_at, { timeoutMs: 30_000, what: "the replacement brief re-reports" });
		assert.equal(remoteHead(s, live.jobId), live.head, "the replacement reported the capped head");
		s.setGh({ integration: true, runs: [run(173, live.head, "completed", "success")] });
		const result = await s.post.integrate({ jobId: live.jobId });
		assert.equal(result.next, "surface", result.reason);
		assert.match(result.reason, legacy ? /original acceptance cannot be verified/ : /conflicting acceptance/);
		assert.equal(readFinalFixRecord(s.home, live.jobId), undefined, "the approval is never consumed for the replacement task");
		assert.equal(s.post.fleet.require(live.jobId).supersessions, 1, "no promote was delivered");
		assert.deepEqual(mergedCalls(s.ghCalls()), []);
	});
}

const amend = (s: Stack, jobId: string) => {
	const quote = "Also update README.md in this job.";
	return addTaskAddendum({ ledger: s.post.ledger(), jobId, text: "Also update README.md.", quote, reason: "operator scope", operatorTexts: [quote] });
};

for (const change of ["send", "addendum", "addendum-legacy", "addendum-at-merge", "record-missing-at-merge", "record-unreadable-at-merge", "fleet-row-missing-at-merge"] as const) {
	test(`landing final fix: a promoted fix voids on a competing ${change}, never merging on the old approval`, { skip: SKIP, timeout: 120_000 }, async (t) => {
		// The promote already owns generation 2 and the worker is mid-fix: a direct steer needs no reopen and an
		// addendum moves no counter, so only the send-side void and the acceptance digest keep the fix head from merging.
		const s = await startStack(t);
		const gate = join(s.home, "fix-release");
		const live = await s.held(`final fix ${change}`, 175, { repair: true, repairGate: gate });
		approveFinalFix(s, live, change === "addendum-legacy");
		s.setGh({ integration: true, runs: [run(175, live.head, "completed", "success")] });
		const promoted = await s.post.integrate({ jobId: live.jobId });
		assert.equal(promoted.next, "resolve", promoted.reason);
		assert.equal(readFinalFixRecord(s.home, live.jobId)?.fix_generation, 2);
		await waitFor(() => existsSync(`${gate}.entered`), Boolean, { timeoutMs: 30_000, what: "the promoted fix is running" });
		if (change === "send") {
			await s.post.send({ jobId: live.jobId, message: "Operator: also tidy change.txt." });
			assert.match(readFinalFixRecord(s.home, live.jobId)?.invalidated?.reason ?? "", /direct send reached the fix generation/);
		} else if (change === "addendum" || change === "addendum-legacy") {
			if (change === "addendum-legacy") {
				// A record written before acceptance binding: no decided_at.
				const file = join(s.home, finalFixFile(live.jobId));
				const { decided_at: _, ...old } = JSON.parse(readFileSync(file, "utf8"));
				writeFileSync(file, JSON.stringify(old));
			}
			await amend(s, live.jobId);
		}
		writeFileSync(gate, "release");
		await waitFor(() => s.post.fleet.require(live.jobId), (record) => record.phase === "held" && !!record.reported_at, { timeoutMs: 30_000, what: "the fix reports" });
		const head = remoteHead(s, live.jobId);
		assert.notEqual(head, live.head, "the fix pushed a new head");
		s.setGh({ runs: [run(176, head, "completed", "success")] });
		if (change.endsWith("-at-merge")) {
			// While cp_integrate awaits the reminder withdrawal, after its review gate admitted the fix: the operator
			// amends, or the promotion record is lost or torn.
			const file = join(s.home, finalFixFile(live.jobId));
			const dropRow = () => s.post.fleet.mutate((jobs) => void jobs.splice(jobs.findIndex((job) => job.job_id === live.jobId), 1));
			const late = async () => (change === "addendum-at-merge" ? amend(s, live.jobId) : change === "record-missing-at-merge" ? rmSync(file)
				: change === "fleet-row-missing-at-merge" ? dropRow() : writeFileSync(file, "{"));
			const withdraw = s.post.awaiting.withdraw.bind(s.post.awaiting);
			s.post.awaiting.withdraw = async (id: string) => (await late(), withdraw(id));
		}
		const result = await s.post.integrate({ jobId: live.jobId });
		assert.notEqual(result.step, "merge", JSON.stringify(result));
		const expected = { send: /is void: a direct send/, addendum: /is void: conflicting acceptance/, "addendum-legacy": /is void: the original acceptance cannot be verified/,
			"addendum-at-merge": /is void: conflicting acceptance/, "record-missing-at-merge": /cannot be revalidated at merge issuance/, "record-unreadable-at-merge": /cannot be revalidated at merge issuance/,
			"fleet-row-missing-at-merge": /cannot be revalidated at merge issuance/ }[change];
		assert.match(result.reason, expected);
		assert.deepEqual(mergedCalls(s.ghCalls()), [], "green CI on the fix head never merges once the fix is void");
	});
}

test("landing final fix: an addendum during the capped review never enters the checkpoint it issues", { skip: SKIP, timeout: 120_000 }, async (t) => {
	// The addendum lands after the fifth reviewer received its packet and before its verdict is filed: hashing the live
	// files at filing time would let findings scored against the old task authorize the amended one.
	const s = await startStack(t);
	const live = await s.held("final fix review addendum", 177);
	for (let attempt = 1; attempt <= 4; attempt++) writeWindowPass(s.home, live.jobId, live.head, "2026-01-01T00:00:00Z", { attempt, verdict: "revise", model: "mock/reviewer", reasons: [`attempt ${attempt}`] });
	const packet = acceptanceDigest(s.home, live.jobId);
	let amended: Promise<unknown> | undefined;
	const reviewer = s.provider.addScript("s10-capped-reviewer", [{ kind: "tool_calls", calls: [{ name: "report_verdict", args: () => {
		amended = amend(s, live.jobId);
		return { job_id: live.jobId, verdict: "revise", flags: { destructive_scope: false, scope_growth: false, blocking_unknowns: false }, reasons: ["[severity: high] [confidence: high] S10 capped finding"], revisions: ["[severity: high] [confidence: high] Fix the capped finding."] };
	} }] }]);
	s.agentDir.writeModels(s.provider);
	routeNamed(s.home, [reviewer]);
	const started = await s.post.diffReview({ jobId: live.jobId, model: reviewer });
	assert.ok(isDiffReviewWait(started));
	s.post.reviewRuns.handBack(started.key);
	await s.post.reviewRuns.settled(started.key);
	await amended;
	const scope = live.head.slice(0, 12);
	const decisions = new CheckpointStore(s.home, { kind: "final_fix" });
	assert.equal(decisions.get(live.jobId, { scope })?.task_digest, packet, "the checkpoint binds the packet the capped reviewer read");
	assert.notEqual(acceptanceDigest(s.home, live.jobId), packet, "the addendum changed the live acceptance");
	decisions.decide(live.jobId, true, { by: "operator-quote", scope, basis: { operator_quote: "Approve one final fix." } });
	s.setGh({ integration: true, runs: [run(177, live.head, "completed", "success")] });
	const result = await s.post.integrate({ jobId: live.jobId });
	assert.equal(result.next, "surface", result.reason);
	assert.match(result.reason, /conflicting acceptance/);
	assert.equal(readFinalFixRecord(s.home, live.jobId), undefined, "no promote for the amended task");
	assert.deepEqual(mergedCalls(s.ghCalls()), []);
});

test("landing final fix: a competing send that already re-reported never becomes the promote's base", { skip: SKIP, timeout: 120_000 }, async (t) => {
	// The direct brief pushes and files its report after cp_integrate sampled the PR head: reported_at is set again,
	// but on a generation the capped review never scored, so its unreviewed commit must not ride the approved fix.
	const s = await startStack(t);
	const live = await s.held("final fix completed competing send", 179, { repair: true });
	approveFinalFix(s, live);
	await waitFor(() => s.post.manager.get(live.jobId)?.worker.busy, (busy) => busy === false, { timeoutMs: 30_000, what: "the capped worker settles" });
	await s.post.send({ jobId: live.jobId, message: "Operator: also tidy change.txt." });
	await waitFor(() => s.post.fleet.require(live.jobId), (record) => record.phase === "held" && !!record.reported_at && record.supersessions === 1, { timeoutMs: 30_000, what: "the competing brief re-reports" });
	assert.notEqual(remoteHead(s, live.jobId), live.head, "the competing brief pushed");
	const sampled = json({ number: 179, url: live.prUrl, state: "OPEN", headRefName: live.jobId, headRefOid: live.head, baseRefName: "main", mergeStateStatus: "CLEAN", mergeable: "MERGEABLE", isDraft: false });
	s.setGh({ integration: true, runs: [run(179, live.head, "completed", "success")], routes: [{ match: "pr view", replies: [sampled] }] });
	const result = await s.post.integrate({ jobId: live.jobId });
	assert.equal(result.next, "surface", result.reason);
	assert.match(result.reason, /envelope generation 2, not the generation 1 the capped review scored/);
	assert.equal(readFinalFixRecord(s.home, live.jobId), undefined, "no claim on another brief's report");
	assert.equal(s.post.fleet.require(live.jobId).supersessions, 1, "no promote was delivered");
	assert.ok(!JSON.stringify(s.provider.requests(`landing-${live.jobId}`).map((request) => request.body.messages)).includes("One final fix for"));
	assert.deepEqual(mergedCalls(s.ghCalls()), []);
});

test("landing final fix: a fix built on an unreviewed push never merges despite green CI", { skip: SKIP, timeout: 120_000 }, async (t) => {
	// B lands over reviewed A after cp_integrate sampled A but before the promote; the generation is unchanged, so the
	// worker's fix C rides on B. Only C's single parent being A keeps B from merging under the approval.
	const s = await startStack(t);
	const gate = join(s.home, "base-release");
	const live = await s.held("final fix unreviewed base", 180, { repair: true, repairGate: gate });
	approveFinalFix(s, live);
	await waitFor(() => s.post.manager.get(live.jobId)?.worker.busy, (busy) => busy === false, { timeoutMs: 30_000, what: "the capped worker settles" });
	git(live.worktree, "commit", "--quiet", "--allow-empty", "-m", "unreviewed B");
	git(live.worktree, "push", "--quiet", "origin", live.jobId);
	const unreviewed = remoteHead(s, live.jobId);
	const sampled = json({ number: 180, url: live.prUrl, state: "OPEN", headRefName: live.jobId, headRefOid: live.head, baseRefName: "main", mergeStateStatus: "CLEAN", mergeable: "MERGEABLE", isDraft: false });
	s.setGh({ integration: true, runs: [run(180, live.head, "completed", "success")], routes: [{ match: "pr view", replies: [sampled] }] });
	const promoted = await s.post.integrate({ jobId: live.jobId });
	assert.equal(promoted.next, "resolve", promoted.reason);
	await waitFor(() => existsSync(`${gate}.entered`), Boolean, { timeoutMs: 30_000, what: "the promoted fix is running" });
	writeFileSync(gate, "release");
	await waitFor(() => s.post.fleet.require(live.jobId), (record) => record.phase === "held" && !!record.reported_at, { timeoutMs: 30_000, what: "the fix reports" });
	const head = remoteHead(s, live.jobId);
	assert.equal(git(live.worktree, "rev-parse", `${head}^`), unreviewed, "the fix commit sits on the unreviewed push");
	s.setGh({ routes: [], runs: [run(181, head, "completed", "success")] });
	const result = await s.post.integrate({ jobId: live.jobId });
	assert.notEqual(result.step, "merge", JSON.stringify(result));
	assert.match(result.reason, /is not one commit directly on the capped head/);
	assert.match(readFinalFixRecord(s.home, live.jobId)?.invalidated?.reason ?? "", /unreviewed base/);
	assert.deepEqual(mergedCalls(s.ghCalls()), [], "green CI on the fix never merges the unreviewed base");
});

test("landing final fix: a promote claim the parent never confirmed surfaces instead of waiting forever", { skip: SKIP, timeout: 120_000 }, async (t) => {
	// The parent wrote its pre-delivery claim, then stopped before sending: no worker holds the promote.
	const s = await startStack(t);
	const live = await s.held("final fix stranded claim", 178);
	approveFinalFix(s, live);
	const job = s.post.fleet.require(live.jobId);
	const checkpoint = new CheckpointStore(s.home, { kind: "final_fix" }).get(live.jobId, { scope: live.head.slice(0, 12) })!;
	recordFinalFixPromotion(s.home, job, { capped: cappedVerdict(s.home, live.jobId)!, checkpoint }, new Date(), (job.supersessions ?? 0) + 2);
	s.setGh({ integration: true, runs: [run(178, live.head, "completed", "success")] });
	const result = await s.post.integrate({ jobId: live.jobId });
	assert.equal(result.next, "surface", result.reason);
	assert.match(result.reason, /never confirmed delivered/);
	assert.equal(s.post.fleet.require(live.jobId).supersessions, undefined, "nothing was promoted");
	assert.deepEqual(mergedCalls(s.ghCalls()), []);
});

test("landing final fix: a shallow boundary at the fix commit never voids a valid approval", { skip: SKIP, timeout: 120_000 }, async (t) => {
	// The integration clone holds the fix commit as a shallow boundary, so rev-list reports it parentless; its own
	// parent header still names the capped head, so the approved fix stays valid and its merge is issued.
	const s = await startStack(t);
	const live = await s.held("final fix shallow boundary", 182, { repair: true });
	approveFinalFix(s, live);
	s.setGh({ integration: true, runs: [run(182, live.head, "completed", "success")] });
	const promoted = await s.post.integrate({ jobId: live.jobId });
	assert.equal(promoted.next, "resolve", promoted.reason);
	await waitFor(() => s.post.fleet.require(live.jobId), (record) => record.phase === "held" && !!record.reported_at && record.supersessions === 1, { timeoutMs: 30_000, what: "the fix reports" });
	const head = remoteHead(s, live.jobId);
	assert.notEqual(head, live.head, "the fix pushed a new head");
	const clone = s.post.registry.pathOf("demo");
	git(clone, "fetch", "--quiet", "origin");
	writeFileSync(join(clone, git(clone, "rev-parse", "--git-path", "shallow")), `${head}\n`);
	assert.equal(git(clone, "rev-list", "--parents", "-n", "1", head), head, "rev-list sees no parent at the shallow boundary");
	s.setGh({ runs: [run(183, head, "completed", "success")] });
	const result = await s.post.integrate({ jobId: live.jobId });
	assert.equal(readFinalFixRecord(s.home, live.jobId)?.invalidated, undefined, `the approval stands: ${result.reason}`);
	assert.ok(mergedCalls(s.ghCalls()).some((call) => call.includes(head)), "the merge is issued for the fix head");
});

test("landing final fix: a competing reopen while the capped packet is built never anchors a final fix", { skip: SKIP, timeout: 120_000 }, async (t) => {
	// The filed report is pinned before the subject is sampled. A direct send that reopens the job while diff-review
	// still builds the packet (here: while it reads the PR evidence) moves that pin, so the review refuses unspawned.
	const s = await startStack(t);
	const live = await s.held("final fix packet reopen", 184);
	for (let attempt = 1; attempt <= 4; attempt++) writeWindowPass(s.home, live.jobId, live.head, "2026-01-01T00:00:00Z", { attempt, verdict: "revise", model: "mock/reviewer", reasons: [`attempt ${attempt}`] });
	const evidenceGate = join(s.home, "evidence-release");
	s.setGh({ routes: [{ match: "pr view", replies: [{ pass: true, untilFile: evidenceGate }] }] });
	const reviewer = s.provider.addScript("s10-packet-reviewer", [{ kind: "tool_calls", calls: [{ name: "report_verdict", args: {
		job_id: live.jobId, verdict: "revise", flags: { destructive_scope: false, scope_growth: false, blocking_unknowns: false },
		reasons: ["[severity: high] [confidence: high] S10 packet finding"], revisions: ["[severity: high] [confidence: high] Fix it."],
	} }] }]);
	s.agentDir.writeModels(s.provider);
	routeNamed(s.home, [reviewer]);
	await waitFor(() => s.post.manager.get(live.jobId)?.worker.busy, (busy) => busy === false, { timeoutMs: 30_000, what: "the worker settles" });
	const review = s.post.diffReview({ jobId: live.jobId, model: reviewer });
	review.catch(() => undefined);
	try {
		await waitFor(() => s.ghCalls().some((call) => call.startsWith("pr view")), Boolean, { timeoutMs: 30_000, what: "diff-review reads the PR evidence" });
		const direct = await s.post.send({ jobId: live.jobId, message: "Operator: also tidy change.txt." });
		assert.equal(direct.superseded?.generation, 1, "the direct send reopened the filed report");
	} finally {
		writeFileSync(evidenceGate, "release");
	}
	await assert.rejects(review, /filed report changed while the review packet was built/);
	assert.equal(new CheckpointStore(s.home, { kind: "final_fix" }).get(live.jobId, { scope: live.head.slice(0, 12) }), undefined, "no final fix anchors on it");
	assert.equal(s.provider.requests("s10-packet-reviewer").length, 0, "no reviewer was spawned");
});
