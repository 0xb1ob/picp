import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { type PendingReview, paths, SCHEMA_VERSION } from "../src/contracts.ts";
import { listPendingReviews, type ReviewAttempt, ReviewRuns, ReviewRunsError, type ReviewWakeup } from "../src/review-runs.ts";
import { RunRegistry } from "../src/runs.ts";
import { createScratchHome, readRunEvents, waitFor } from "./harness/index.ts";

interface Bench {
	home: string;
	runs: RunRegistry;
	sent: ReviewWakeup[];
	registry: ReviewRuns;
	alive: Set<number>;
	finishFailures: { pending: PendingReview; reason: string }[];
}

function benchOf(
	t: { after(fn: () => void | Promise<void>): void },
	options: { failSend?: boolean; handbackTimeoutMs?: number } = {},
): Bench {
	const home = createScratchHome();
	const runs = new RunRegistry(home.path);
	const sent: ReviewWakeup[] = [];
	const alive = new Set<number>();
	const finishFailures: Bench["finishFailures"] = [];
	const registry = new ReviewRuns({
		home: home.path,
		runs,
		wakeup: (wakeup) => {
			if (options.failSend) throw new Error("transport down");
			sent.push(wakeup);
			return true;
		},
		onFinishFailure: (pending, reason) => finishFailures.push({ pending, reason }),
		now: () => new Date("2026-09-05T10:00:00Z"),
		isAlive: (pid) => alive.has(pid),
		...(options.handbackTimeoutMs === undefined ? {} : { handbackTimeoutMs: options.handbackTimeoutMs }),
	});
	t.after(() => {
		runs.closeAll();
		home.cleanup();
	});
	return { home: home.path, runs, sent, registry, alive, finishFailures };
}

function attemptOf(
	b: Bench,
	overrides: Partial<ReviewAttempt<string>> & { finished?: string[]; wake?: boolean } = {},
): { attempt: ReviewAttempt<string>; release: (outcome: string) => void; finished: string[] } {
	let release: (outcome: string) => void = () => {};
	const finished: string[] = overrides.finished ?? [];
	const attemptNumber = overrides.attempt ?? 1;
	const attempt: ReviewAttempt<string> = {
		jobId: "cp-a",
		surface: "gate",
		attempt: 1,
		model: "mock/reviewer",
		pid: 4242,
		deadline: "2026-09-05T10:15:00Z",
		wait: () => new Promise<string>((resolve) => (release = resolve)),
		finish: async (outcome) => {
			finished.push(outcome);
			const file = join(b.home, paths.gateFile("cp-a", attemptNumber));
			mkdirSync(join(file, ".."), { recursive: true });
			writeFileSync(file, JSON.stringify({ outcome }));
			if (overrides.wake === false) return undefined;
			return {
				jobId: "cp-a",
				surface: "gate",
				attempt: attemptNumber,
				content: `verdict: ${outcome}`,
				details: { outcome },
			};
		},
		...overrides,
	};
	return { attempt, release: (outcome) => release(outcome), finished };
}

test("resendDue reads CP_VERDICT_DELIVERY_RETRY_SECONDS and CP_REVIEW_SUPPRESSION_SECONDS", async (t) => {
	// A call site that bypasses a knob would keep the 120 s / 1200 s defaults and fail here.
	const b = benchOf(t);
	let clock = new Date("2026-09-05T10:00:00Z");
	const registry = new ReviewRuns({ home: b.home, runs: b.runs, wakeup: (wakeup) => (b.sent.push(wakeup), true), now: () => clock });
	const { attempt, release } = attemptOf(b);
	const wait = registry.start(attempt);
	registry.handBack(wait.key);
	release("pass");
	await registry.settled(wait.key);
	process.env.CP_VERDICT_DELIVERY_RETRY_SECONDS = "5";
	t.after(() => {
		delete process.env.CP_VERDICT_DELIVERY_RETRY_SECONDS;
		delete process.env.CP_REVIEW_SUPPRESSION_SECONDS;
	});
	clock = new Date("2026-09-05T10:00:10Z");
	assert.deepEqual(registry.resendDue(clock), ["cp-a|gate|1"], "retry knob shortens the window");
	assert.equal(b.sent.length, 2);

	const second = attemptOf(b, { attempt: 2 });
	const wait2 = registry.start({
		...second.attempt,
		finish: async () => ({ jobId: "cp-a", surface: "gate", attempt: 2, content: "v", details: {} }),
	});
	registry.handBack(wait2.key);
	second.release("pass");
	await registry.settled(wait2.key);
	process.env.CP_REVIEW_SUPPRESSION_SECONDS = "5";
	clock = new Date("2026-09-05T10:00:20Z");
	assert.deepEqual(registry.resendDue(clock), [], "suppression knob drops the key past its lifetime");
	assert.equal(b.sent.length, 3);
});
// Restart replay keeps the suppression lifetime its first send started: within it a withheld verdict is replayed,
// past it the next parent journals the expiry and never sends. Unit-level because the bound is wall-clock time.
test("restart replay: a withheld verdict keeps its first-send lifetime across parent restarts", async (t) => {
	const b = benchOf(t);
	let clock = new Date("2026-09-05T10:00:00Z");
	const withheld = new ReviewRuns({ home: b.home, runs: b.runs, wakeup: () => false, now: () => clock });
	const { attempt, release } = attemptOf(b);
	const wait = withheld.start(attempt);
	withheld.handBack(wait.key);
	release("pass");
	await withheld.settled(wait.key);
	process.env.CP_REVIEW_SUPPRESSION_SECONDS = "60";
	t.after(() => delete process.env.CP_REVIEW_SUPPRESSION_SECONDS);
	const tried: string[] = [];
	clock = new Date("2026-09-05T10:00:30Z");
	await new ReviewRuns({ home: b.home, runs: b.runs, wakeup: (wakeup) => (tried.push(wakeup.content), false), now: () => clock }).sweepOrphans({}, ["cp-a"]);
	assert.deepEqual(tried, ["verdict: pass"], "within the lifetime the next parent replays it");
	clock = new Date("2026-09-05T10:01:30Z");
	await new ReviewRuns({ home: b.home, runs: b.runs, wakeup: (wakeup) => (b.sent.push(wakeup), true), now: () => clock }).sweepOrphans({}, ["cp-a"]);
	assert.deepEqual(b.sent, [], "past the lifetime of its first send, a restart never revives it");
	assert.ok(readRunEvents(b.home, "cp-a").some((event) => event.type === "verdict_wakeup_expired"));
});

// A port that confirms the arrival while it sends (the in-process benches) leaves nothing in flight to resend.
test("a synchronous arrival during the send is never resent", async (t) => {
	const b = benchOf(t);
	let clock = new Date("2026-09-05T10:00:00Z");
	const registry: ReviewRuns = new ReviewRuns({ home: b.home, runs: b.runs, now: () => clock,
		wakeup: (wakeup) => (b.sent.push(wakeup), registry.confirm([ReviewRuns.deliveryKey(wakeup)]), true) });
	const { attempt, release } = attemptOf(b);
	const wait = registry.start(attempt);
	registry.handBack(wait.key);
	release("pass");
	await registry.settled(wait.key);
	process.env.CP_VERDICT_DELIVERY_RETRY_SECONDS = "5";
	t.after(() => delete process.env.CP_VERDICT_DELIVERY_RETRY_SECONDS);
	clock = new Date("2026-09-05T10:00:10Z");
	assert.deepEqual(registry.resendDue(clock), []);
	assert.equal(b.sent.length, 1);
});

// An accepted, unconfirmed verdict whose first retry tick lands past the suppression lifetime only leaves memory:
// its record stays, so the next parent still replays it. A withheld one would have been expired instead.
test("live expiry keeps the restart record of a send a transport accepted", async (t) => {
	const b = benchOf(t);
	let clock = new Date("2026-09-05T10:00:00Z");
	const accepted = new ReviewRuns({ home: b.home, runs: b.runs, wakeup: () => true, now: () => clock });
	const { attempt, release } = attemptOf(b);
	const wait = accepted.start(attempt);
	accepted.handBack(wait.key);
	release("pass");
	await accepted.settled(wait.key);
	process.env.CP_REVIEW_SUPPRESSION_SECONDS = "60";
	t.after(() => delete process.env.CP_REVIEW_SUPPRESSION_SECONDS);
	clock = new Date("2026-09-05T10:02:00Z");
	assert.deepEqual(accepted.resendDue(clock), []);
	assert.equal(readRunEvents(b.home, "cp-a").some((event) => event.type === "verdict_wakeup_expired"), false);
	await new ReviewRuns({ home: b.home, runs: b.runs, wakeup: (wakeup) => (b.sent.push(wakeup), true), now: () => clock }).sweepOrphans({}, ["cp-a"]);
	assert.deepEqual(b.sent.map((wakeup) => wakeup.content), ["verdict: pass"]);
});

// A parent that died during the handback wait ran neither hook: the next parent's replay keeps the live order
// (beforeWakeup, send, afterWakeup); a later ordinary replay of the now-sent verdict runs neither hook again.
test("replaying a never-sent verdict runs beforeWakeup and afterWakeup around the transport, once", async (t) => {
	const b = benchOf(t);
	const first = new ReviewRuns({ home: b.home, runs: b.runs, wakeup: () => true, handbackTimeoutMs: 3_600_000 });
	const { attempt, release } = attemptOf(b);
	first.start(attempt);
	release("pass");
	await waitFor(() => existsSync(join(b.home, paths.pendingReviewFile("cp-a", "gate", 1))), (there) => !there, { timeoutMs: 5_000, what: "the decision filed" });
	const order: string[] = [];
	const restarted = () => new ReviewRuns({ home: b.home, runs: b.runs, beforeWakeup: () => void order.push("beforeWakeup"),
		afterWakeup: () => void order.push("afterWakeup"), wakeup: () => (order.push("send"), true) });
	await restarted().sweepOrphans({}, ["cp-a"]);
	assert.deepEqual(order, ["beforeWakeup", "send", "afterWakeup"]);
	await restarted().sweepOrphans({}, ["cp-a"]);
	assert.deepEqual(order, ["beforeWakeup", "send", "afterWakeup", "send"], "an ordinary replay never retriggers the hooks");
});

// The earlier parent's transport accepted it; the restarted parent's replay is withheld and its retry tick lands past
// the lifetime. Still accepted, its record stays: a later parent delivers it, and the arrival ends it for good.
test("an accepted verdict survives a withheld replay's live expiry until a later replay is acknowledged", async (t) => {
	const b = benchOf(t);
	let clock = new Date("2026-09-05T10:00:00Z");
	const accepted = new ReviewRuns({ home: b.home, runs: b.runs, wakeup: () => true, now: () => clock });
	const { attempt, release } = attemptOf(b);
	const wait = accepted.start(attempt);
	accepted.handBack(wait.key);
	release("pass");
	await accepted.settled(wait.key);
	process.env.CP_REVIEW_SUPPRESSION_SECONDS = "60";
	t.after(() => delete process.env.CP_REVIEW_SUPPRESSION_SECONDS);
	const withheld = new ReviewRuns({ home: b.home, runs: b.runs, wakeup: () => false, now: () => clock });
	await withheld.sweepOrphans({}, ["cp-a"]);
	clock = new Date("2026-09-05T10:02:00Z");
	withheld.resendDue(clock);
	assert.equal(readRunEvents(b.home, "cp-a").some((event) => event.type === "verdict_wakeup_expired"), false);
	const delivering: ReviewRuns = new ReviewRuns({ home: b.home, runs: b.runs, now: () => clock, wakeup: (wakeup) => (b.sent.push(wakeup), true) });
	await delivering.sweepOrphans({}, ["cp-a"]);
	assert.deepEqual(b.sent.map((wakeup) => wakeup.content), ["verdict: pass"]);
	assert.deepEqual(delivering.confirm(["cp-a|gate|1"]), ["cp-a|gate|1"]);
	await new ReviewRuns({ home: b.home, runs: b.runs, now: () => clock, wakeup: (wakeup) => (b.sent.push(wakeup), true) }).sweepOrphans({}, ["cp-a"]);
	assert.equal(b.sent.length, 1, "an acknowledged verdict is never replayed");
});

// A handed-back orphan is finished by the next parent, which dies after clearing its marker and before the send
// (here: stuck in beforeWakeup). The intent was recorded first, so a third parent still delivers it once.
test("a recovered orphan's verdict survives a second restart between marker cleanup and delivery", async (t) => {
	const b = benchOf(t);
	seedOrphan(b, { attempt: 1 });
	const finisher = async () => ({ jobId: "cp-a", surface: "gate" as const, attempt: 1, content: "orphan: operational", details: {} });
	const stuck = new ReviewRuns({ home: b.home, runs: b.runs, isAlive: () => false, wakeup: () => true,
		beforeWakeup: () => new Promise<void>(() => {}), beforeWakeupTimeoutMs: 3_600_000 });
	void stuck.sweepOrphans({ gate: finisher }, ["cp-a"]);
	await waitFor(() => existsSync(join(b.home, paths.pendingReviewFile("cp-a", "gate", 1))), (there) => !there, { timeoutMs: 5_000, what: "the orphan marker cleared" });
	await new ReviewRuns({ home: b.home, runs: b.runs, isAlive: () => false, wakeup: (wakeup) => (b.sent.push(wakeup), true) }).sweepOrphans({}, ["cp-a"]);
	assert.deepEqual(b.sent.map((wakeup) => wakeup.content), ["orphan: operational"]);
});

// While the record cannot be written (a full disk), no send happens, live or after a restart, and pending.json stays
// the marker. Once space frees, the retry tick writes the intent, sends once, releases the marker; the arrival ends it.
test("a full disk sends nothing and keeps the marker; the retry after it frees sends once, and the arrival ends it", async (t) => {
	const b = benchOf(t);
	let clock = new Date("2026-09-05T10:00:00Z");
	const registry = new ReviewRuns({ home: b.home, runs: b.runs, now: () => clock, wakeup: (wakeup) => (b.sent.push(wakeup), true) });
	const { attempt, release } = attemptOf(b);
	const wait = registry.start(attempt);
	// The record's file name is internal; occupying it with a directory makes its atomic rename fail like a full disk.
	const blocker = join(b.home, paths.reviewAttemptDir("cp-a", "gate", 1), "verdict-unacked.json");
	mkdirSync(join(blocker, "blocker"), { recursive: true });
	registry.handBack(wait.key);
	release("pass");
	await registry.settled(wait.key);
	const marker = join(b.home, paths.pendingReviewFile("cp-a", "gate", 1));
	assert.equal(b.sent.length, 0, "no durable intent, so the port was never called");
	assert.ok(existsSync(marker), "the decision stays recoverable");
	const rebuilt = { jobId: "cp-a", surface: "gate" as const, attempt: 1, content: "rebuilt: pass", details: {} };
	const restarted = () => new ReviewRuns({ home: b.home, runs: b.runs, isAlive: () => false, recover: () => rebuilt, now: () => clock,
		wakeup: (wakeup) => (b.sent.push(wakeup), true) });
	const recovering = restarted();
	await recovering.sweepOrphans({}, ["cp-a"]);
	assert.equal(b.sent.length, 0, "a restart on the still-full disk sends nothing either");
	assert.ok(existsSync(marker));
	rmSync(blocker, { recursive: true, force: true });
	process.env.CP_VERDICT_DELIVERY_RETRY_SECONDS = "5";
	t.after(() => delete process.env.CP_VERDICT_DELIVERY_RETRY_SECONDS);
	clock = new Date("2026-09-05T10:00:10Z");
	recovering.resendDue(clock);
	assert.deepEqual(b.sent.map((wakeup) => wakeup.content), ["rebuilt: pass"], "the retry writes the intent, then sends");
	assert.equal(existsSync(marker), false, "a durable record releases the marker");
	assert.deepEqual(recovering.confirm(["cp-a|gate|1"]), ["cp-a|gate|1"]);
	await restarted().sweepOrphans({}, ["cp-a"]);
	assert.equal(b.sent.length, 1, "an acknowledged verdict is never rebuilt");
});

// The attempt directory turns read-only, so the arrival cannot unlink the record: confirm reports nothing delivered
// and the record stays; once writable again, the next arrival observation acknowledges it and nothing replays it.
test("an acknowledgement whose record cannot be unlinked is retried, never claimed", async (t) => {
	const b = benchOf(t);
	const registry = new ReviewRuns({ home: b.home, runs: b.runs, wakeup: () => true });
	const { attempt, release } = attemptOf(b);
	const wait = registry.start(attempt);
	registry.handBack(wait.key);
	release("pass");
	await registry.settled(wait.key);
	const dir = join(b.home, paths.reviewAttemptDir("cp-a", "gate", 1));
	chmodSync(dir, 0o500);
	try {
		assert.deepEqual(registry.confirm(["cp-a|gate|1"]), [], "a failed unlink is not an acknowledgement");
	} finally {
		chmodSync(dir, 0o700);
	}
	assert.deepEqual(registry.confirm(["cp-a|gate|1"]), ["cp-a|gate|1"]);
	await new ReviewRuns({ home: b.home, runs: b.runs, wakeup: (wakeup) => (b.sent.push(wakeup), true) }).sweepOrphans({}, ["cp-a"]);
	assert.deepEqual(b.sent, [], "acknowledged once the unlink succeeded, so no restart replays it");
});

// The parent dies after its transport took the verdict but before that outcome reached disk (the record as it stood
// at the port call is restored). Past the lifetime, the next parent still replays it, and its arrival ends it.
test("a send interrupted after the transport took it is replayed past the lifetime, never expired as withheld", async (t) => {
	const b = benchOf(t);
	let clock = new Date("2026-09-05T10:00:00Z");
	const record = join(b.home, paths.reviewAttemptDir("cp-a", "gate", 1), "verdict-unacked.json");
	let atPortCall = "";
	const dying = new ReviewRuns({ home: b.home, runs: b.runs, now: () => clock, wakeup: () => ((atPortCall = readFileSync(record, "utf8")), true) });
	const { attempt, release } = attemptOf(b);
	const wait = dying.start(attempt);
	dying.handBack(wait.key);
	release("pass");
	await dying.settled(wait.key);
	writeFileSync(record, atPortCall);
	process.env.CP_REVIEW_SUPPRESSION_SECONDS = "60";
	t.after(() => delete process.env.CP_REVIEW_SUPPRESSION_SECONDS);
	clock = new Date("2026-09-05T10:05:00Z");
	const restarted = () => new ReviewRuns({ home: b.home, runs: b.runs, now: () => clock, wakeup: (wakeup) => (b.sent.push(wakeup), true) });
	const replaying = restarted();
	await replaying.sweepOrphans({}, ["cp-a"]);
	assert.deepEqual(b.sent.map((wakeup) => wakeup.content), ["verdict: pass"]);
	assert.equal(readRunEvents(b.home, "cp-a").some((event) => event.type === "verdict_wakeup_expired"), false);
	replaying.confirm(["cp-a|gate|1"]);
	await restarted().sweepOrphans({}, ["cp-a"]);
	assert.equal(b.sent.length, 1, "the arrival stops any further replay");
});

// A record that cannot be written, then a withheld send past the lifetime: the expiry never throws on the obstruction,
// and it releases the kept marker, so a later sweep can rebuild nothing from the expired verdict.
test("a withheld verdict whose record could not be written expires cleanly and is never rebuilt", async (t) => {
	const b = benchOf(t);
	let clock = new Date("2026-09-05T10:00:00Z");
	const registry = new ReviewRuns({ home: b.home, runs: b.runs, wakeup: () => false, now: () => clock });
	const { attempt, release } = attemptOf(b);
	const wait = registry.start(attempt);
	mkdirSync(join(b.home, paths.reviewAttemptDir("cp-a", "gate", 1), "verdict-unacked.json", "blocker"), { recursive: true });
	registry.handBack(wait.key);
	release("pass");
	await registry.settled(wait.key);
	const marker = join(b.home, paths.pendingReviewFile("cp-a", "gate", 1));
	assert.ok(existsSync(marker));
	process.env.CP_REVIEW_SUPPRESSION_SECONDS = "60";
	t.after(() => delete process.env.CP_REVIEW_SUPPRESSION_SECONDS);
	clock = new Date("2026-09-05T10:02:00Z");
	assert.doesNotThrow(() => registry.resendDue(clock));
	assert.ok(readRunEvents(b.home, "cp-a").some((event) => event.type === "verdict_wakeup_expired"));
	assert.equal(existsSync(marker), false, "the expiry releases the kept marker");
	await new ReviewRuns({ home: b.home, runs: b.runs, isAlive: () => false, now: () => clock,
		recover: () => ({ jobId: "cp-a", surface: "gate", attempt: 1, content: "rebuilt", details: {} }),
		wakeup: (wakeup) => (b.sent.push(wakeup), true) }).sweepOrphans({}, ["cp-a"]);
	assert.deepEqual(b.sent, []);
});

// Reading a decided attempt to rebuild its wake throws: the marker stays and the failure is reported, never turned
// into "nothing to deliver"; the next sweep, able to read it, delivers it.
test("a recovery that throws keeps the decided attempt's marker for the next sweep", async (t) => {
	const b = benchOf(t);
	seedOrphan(b, { attempt: 1 });
	writeFileSync(join(b.home, paths.gateFile("cp-a", 1)), "{}");
	const marker = join(b.home, paths.pendingReviewFile("cp-a", "gate", 1));
	const failing = await new ReviewRuns({ home: b.home, runs: b.runs, isAlive: () => false, wakeup: () => true,
		recover: () => { throw new Error("decision unreadable"); } }).sweepOrphans({}, ["cp-a"]);
	assert.match(failing.skipped[0]?.reason ?? "", /verdict recovery failed: decision unreadable/);
	assert.ok(existsSync(marker), "the marker stays for a retry");
	assert.ok(readRunEvents(b.home, "cp-a").some((event) => event.type === "review_orphaned"));
	await new ReviewRuns({ home: b.home, runs: b.runs, isAlive: () => false, wakeup: (wakeup) => (b.sent.push(wakeup), true),
		recover: () => ({ jobId: "cp-a", surface: "gate", attempt: 1, content: "rebuilt", details: {} }) }).sweepOrphans({}, ["cp-a"]);
	assert.deepEqual(b.sent.map((wakeup) => wakeup.content), ["rebuilt"]);
	assert.equal(existsSync(marker), false);
});

function seedOrphan(b: Bench, overrides: Partial<PendingReview> = {}): PendingReview {
	const pending: PendingReview = {
		schema_version: SCHEMA_VERSION,
		job_id: "cp-a",
		surface: "gate",
		attempt: 1,
		model: "mock/reviewer",
		pid: 9999,
		started_at: "2026-09-05T09:00:00Z",
		deadline: "2026-09-05T09:15:00Z",
		handed_back: true,
		...overrides,
	};
	const file = join(b.home, paths.pendingReviewFile(pending.job_id, pending.surface, pending.attempt));
	mkdirSync(join(file, ".."), { recursive: true });
	writeFileSync(file, JSON.stringify(pending));
	return pending;
}

test("one pending per (job, surface): a second start is refused with the record", (t) => {
	const b = benchOf(t);
	b.registry.start(attemptOf(b).attempt);
	try {
		b.registry.start(attemptOf(b).attempt);
		assert.fail("second start must throw");
	} catch (error) {
		assert.ok(error instanceof ReviewRunsError);
		assert.equal(error.pending.attempt, 1);
	}
	const quality = b.registry.start({ ...attemptOf(b).attempt, surface: "quality", attempt: 1 });
	assert.equal(quality.surface, "quality");
	assert.equal(listPendingReviews(b.home, "cp-a").length, 2);
});

test("a finish that returns no wake-up sends nothing and still clears the slot", async (t) => {
	const b = benchOf(t);
	const { attempt, release } = attemptOf(b, { wake: false });
	const wait = b.registry.start(attempt);
	b.registry.handBack(wait.key);
	release("pass");
	await b.registry.settled(wait.key);
	assert.equal(b.sent.length, 0);
	assert.equal(b.registry.pending("cp-a", "gate"), undefined);
});

test("orphan sweep: a live pid, a decision already on disk, or no finisher are all left alone", async (t) => {
	const b = benchOf(t);
	seedOrphan(b, { attempt: 1, pid: 4242 });
	b.alive.add(4242);
	seedOrphan(b, { attempt: 2 });
	writeFileSync(join(b.home, paths.gateFile("cp-a", 2)), "{}");
	seedOrphan(b, { attempt: 1, surface: "quality" });
	const report = await b.registry.sweepOrphans({ gate: async () => undefined }, ["cp-a"]);
	assert.equal(report.finished.length, 0);
	assert.deepEqual(
		report.skipped.map((entry) => `${entry.pending.surface}-${entry.pending.attempt}:${entry.reason}`).sort(),
		["gate-1:reviewer still alive", "gate-2:decision already on disk", "quality-1:no finisher for quality"],
	);
	assert.ok(existsSync(join(b.home, paths.pendingReviewFile("cp-a", "gate", 1))));
	assert.equal(b.sent.length, 0);
});
