import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { EMPTY_USAGE, LAYOUT, isoTimestamp, isScriptFleetRecord, paths, SCHEMA_VERSION, type DiffVerdict } from "../../src/contracts.ts";
import { PipelineStore } from "../../src/pipeline.ts";
import { atomicWriteJson } from "../../src/json-store.ts";
import { formatTeardown } from "../../src/teardown.ts";
import { readRecoveryAttempts, recordRecoveryAttempt } from "../../src/recovery.ts";
import { git, readRunEvents, routeNamed } from "../harness/index.ts";
import { seedOperatorPick } from "../harness/operator-pick.ts";
import { SKIP, startStack } from "./landing-helpers.ts";

for (const [mode, title] of [
 ["pass", "S18: teardown review pass"], ["bound", "S18: teardown review bound"],
 ["truncated", "S18: teardown review truncated"], ["flagged", "S18: teardown review flagged"],
 ["policy", "S18: teardown review policy"], ["stale", "S18: teardown review stale"],
 ["revise", "S18: teardown review revise"], ["force", "S18: teardown review force"],
 ["none", "S18: teardown review none"], ["silent", "S18: teardown review silent"], ["off", "S18: teardown review off"],
] as const) {
 test(title, { skip: SKIP, timeout: 120_000 }, async (t) => {
  const s = await startStack(t);
  const live = await s.held(`S18 review ${mode}`, 981);
  if (mode === "bound") {
   const branch = `${live.jobId}-bound`;
   git(live.worktree, "branch", "-m", branch);
   git(live.worktree, "push", "--quiet", "origin", branch);
   await s.post.fleet.patch(live.jobId, { branch, bound_pr: { number: 981, url: live.prUrl, base: "main" } });
  }
  let usage;
  if (mode === "pass") {
   await s.post.manager.shutdown(live.jobId);
   usage = JSON.parse(readFileSync(join(s.home, paths.statusFile(live.jobId)), "utf8")).usage;
   assert.ok(usage.total_tokens > 0);
   await s.post.fleet.patch(live.jobId, { usage: EMPTY_USAGE });
  }
  if (mode !== "none") new PipelineStore(s.home).write({ schema_version: SCHEMA_VERSION,
   research_id: `${live.jobId}-research`, ship_id: live.jobId, project: "demo", delivery: "pr", state: "implementing",
   created_at: isoTimestamp(), updated_at: isoTimestamp(), ...(mode === "silent" ? {} : { review: { enabled: mode !== "off" } }) });
  const review = (verdict: DiffVerdict["verdict"], attempt = 1, head = live.head) => atomicWriteJson(join(s.home, paths.reviewFile(live.jobId, attempt)), {
   schema_version: SCHEMA_VERSION, job_id: live.jobId, attempt, verdict,
   cause: verdict === "escalate" ? (mode === "policy" || mode === "none" ? "policy" : "flagged") : null,
   flags: { destructive_scope: false, scope_growth: false, blocking_unknowns: false }, reasons: ["legacy review"],
   decided_at: isoTimestamp(), head_sha: head, diff_stat: { files: 1, truncated: mode === "truncated" },
  });
  const checkpoint = (decision: "pending" | "approved") => atomicWriteJson(join(s.home, paths.checkpointFile(live.jobId, "diff")), {
   schema_version: SCHEMA_VERSION, job_id: live.jobId, question: "Ship reviewed work?", requested_at: isoTimestamp(), decision,
   ...(decision === "approved" ? { decided_at: isoTimestamp(), decided_by: "operator" } : {}),
  });
  const refused = async (code: string) => {
   const result = await s.post.tearDown(live.jobId);
   assert.deepEqual([result.torn_down, result.lease_returned, result.failure?.code], [false, false, code]);
   assert.equal(s.post.fleet.require(live.jobId).phase, "held");
   return result;
  };
  if (["pass", "bound", "force"].includes(mode)) {
	   if (mode === "pass") {
	    const input = join(live.worktree, "legacy-input.md");
	    writeFileSync(input, "preserve this input");
	    assert.match((await refused("dirty")).failure?.message ?? "", /legacy-input\.md/);
	    assert.equal(readFileSync(input, "utf8"), "preserve this input");
	    rmSync(input);
	   }
   assert.match((await refused("review_missing")).failure?.fix ?? "", /cp_review/);
   if (mode !== "force") review("pass");
  } else if (mode === "flagged" || mode === "policy") {
   review("escalate");
   await refused("review_escalated");
   checkpoint("pending");
   await refused("review_escalated");
   checkpoint("approved");
   if (mode === "policy") { const { message, fix } = (await refused("review_escalated")).failure ?? {}; assert.match(message ?? "", /policy/); assert.match(fix ?? "", /diff checkpoint for \S+, or cp_decide with an operator quote on the policy escalation's es- id/); return; }
  } else if (mode === "truncated") {
   review("pass");
   assert.match((await refused("review_escalated")).failure?.message ?? "", /truncated subject/);
   review("escalate", 2); checkpoint("approved");
   await refused("review_escalated");
   review("pass", 3, "f".repeat(40)); await refused("review_pending"); return;
  } else if (mode === "stale" || mode === "revise") {
   review(mode === "stale" ? "pass" : "revise", 1, mode === "stale" ? "0".repeat(40) : live.head);
   const result = await refused("review_pending");
   assert.match(result.failure?.message ?? "", mode === "stale" ? /HEAD is/ : /attempt 1/);
   review("pass", 2);
  } else review("escalate");
  const result = await s.post.tearDown(live.jobId, mode === "force" ? { force: true } : {});
  assert.deepEqual([result.torn_down, result.lease_returned, result.reason], [true, true, mode === "force" ? undefined : "pushed"]);
  assert.equal(s.post.fleet.require(live.jobId).closed_reason, mode === "force" ? "forced" : "gated");
  assert.notEqual((await s.post.ledger().show(live.jobId)).status, "closed");
  if (mode === "pass") assert.deepEqual(s.post.fleet.require(live.jobId).usage, usage);
  if (mode === "force") assert.ok(readRunEvents(s.home, live.jobId).some((e) => e.type === "shutdown_requested" && (e.payload as { forced?: boolean }).forced === true));
 });
}

for (const [delivery, title] of [
 ["answer", "S18: research answer ledger closure survives a write failure"],
 ["pipeline", "S18: research pipeline ledger closure survives a write failure"],
] as const) {
 test(title, { skip: SKIP, timeout: 120_000 }, async (t) => {
  const s = await startStack(t);
  const live = await s.held("S18 legacy research", 982);
  await s.post.manager.shutdown(live.jobId);
  git(live.worktree, "reset", "--soft", "origin/main");
  git(live.worktree, "restore", "--staged", ".");
  git(live.worktree, "clean", "-fd");
  await s.post.fleet.mutate((jobs) => { const r = jobs.find((r) => r.job_id === live.jobId)!; r.kind = "research"; r.delivery = delivery; });
  new PipelineStore(s.home).write({ schema_version: SCHEMA_VERSION, research_id: `${live.jobId}-research`,
   ship_id: live.jobId, project: "demo", delivery: "pr", state: "implementing", created_at: isoTimestamp(), updated_at: isoTimestamp(), review: { enabled: true } });
  const artifact = join(s.home, "findings.md");
  writeFileSync(join(s.home, paths.envelopeFile(live.jobId)), JSON.stringify({ schema_version: SCHEMA_VERSION, job_id: live.jobId,
   received_at: isoTimestamp(), attempt: 1, envelope: { job_id: live.jobId, kind: "research", status: "done", summary: "Findings ready", artifact_path: artifact } }));
  const file = s.post.ledger().file;
  const dir = dirname(file);
  const original = readFileSync(file, "utf8");
  if (delivery === "answer") chmodSync(dir, 0o555);
  else writeFileSync(file, JSON.stringify({ ...JSON.parse(original), unexpected: true }));
  let first;
  try { first = await s.post.tearDown(live.jobId); }
  finally {
   chmodSync(dir, 0o755);
   if (delivery === "pipeline") writeFileSync(file, original);
  }
  assert.equal(first.torn_down, true);
  assert.equal(first.lease_returned, true);
  assert.ok(first.ledger_close_error, "ledger write failure is visible");
  assert.doesNotMatch(first.ledger_close_error, /\n/);
  if (delivery === "pipeline") assert.equal(first.ledger_close_error, `${file} violates the jobs contract:`);
  assert.match(formatTeardown(first), /re-run cp_teardown/);
  const failures = () => {
   const wakeups = JSON.parse(readFileSync(join(s.home, LAYOUT.wakeupsFile), "utf8"));
   return [...wakeups.pending, ...wakeups.delivered].filter((r) => r.id === `ledger-close-failed:${live.jobId}`);
  };
  assert.equal(failures().length, 1);
  assert.deepEqual([failures()[0].kind, failures()[0].job_id], ["recovery", live.jobId]);
  assert.notEqual((await s.post.ledger().show(live.jobId)).status, "closed");
  const second = await s.post.tearDown(live.jobId);
  assert.deepEqual([second.torn_down, second.lease_returned, second.ledger_closed], [false, false, true]);
  assert.match(formatTeardown(second), /ledger close was retried/);
  assert.equal(failures().length, 1, "retry adds no recovery notification");
  const closed = await s.post.ledger().show(live.jobId);
  assert.equal(closed.close_reason, delivery === "answer" ? "answered: Findings ready" : `researched: ${artifact}`);
  assert.equal((await s.post.ledger().ready()).some((r) => r.id === live.jobId), false);
  assert.equal((await s.post.tearDown(live.jobId)).ledger_closed, undefined);
  assert.equal(failures().length, 1, "third call adds no recovery notification");
 });
}

/** A same-id cp_dispatch of a torn-down job, through the same entry point the parent's cp_dispatch uses. */
function redispatch(s: Awaited<ReturnType<typeof startStack>>, jobId: string, task: string) {
 const model = s.provider.addScript(`s18-reentry-${jobId}-${Math.random()}`, [{ kind: "text", text: "resuming" }], { onExhausted: "repeat" });
 routeNamed(s.home, [model]);
 s.agentDir.writeModels(s.provider);
 return s.post.dispatch({ jobId, task, model, fetch: false });
}

/** The parent's cp_next output (under a mandate, as the operator would ask it), then any further tool results. */
async function nextOutput(s: Awaited<ReturnType<typeof startStack>>, then: Array<{ name: string; args: Record<string, unknown> }> = []) {
 s.post.mandates.issue({ projects: ["demo"], objective: "S10 reopened row", expiry: new Date(Date.now() + 3_600_000).toISOString().replace(/\.\d{3}Z$/, "Z"),
  spend_cap: { usd: 100, tokens: 1_000_000 }, job_cap: 100, dispatch_parallelism: 1 });
 const events = await s.parent("What is next for demo?", [
  { kind: "tool_calls", calls: [{ name: "cp_next", args: { project: "demo", full: true } }] },
  ...then.map((call) => ({ kind: "tool_calls" as const, calls: [call] })),
  { kind: "text", text: "Reported." },
 ]) as Array<{ toolName?: string }>;
 const of = (name: string) => JSON.stringify(events.find((event) => event.toolName === name));
 return { text: of("cp_next"), of };
}

// S10: teardown left worker-less rows in_progress for every kind but reported research. Each mode pins one ship's row:
// done local closes; a GitHub PR stays naming `pr <n>`; an exact-head merge receipt closes even with the branch still
// pushed; an unparseable PR URL reopens for a decision and dispatches nothing; a failed write is retried by a re-run.
for (const [mode, title] of [
 ["local", "S18: a local ship teardown closes its ledger row"],
 ["pr", "S18: a ship with a recorded PR stays open and names its re-entry"],
 ["merged", "S18: a ship whose pushed head merged closes its ledger row on the merge receipt alone"],
 ["gitlab", "S18: a ship whose PR URL is not parseable reopens for a decision and dispatches nothing"],
 ["retry", "S18: a failed ship ledger close is retried by a re-run teardown"],
] as const) {
 test(title, { skip: SKIP, timeout: 180_000 }, async (t) => {
  const s = await startStack(t);
  const live = await s.held(`S18 torn ${mode}`, 984, mode === "local" || mode === "retry" ? { delivery: "local" } : {});
  await s.post.manager.shutdown(live.jobId);
  const envelopeFile = join(s.home, paths.envelopeFile(live.jobId));
  const mr = "https://gitlab.example/o/demo/-/merge_requests/7";
  if (mode === "merged" || mode === "gitlab") await s.post.fleet.mutate((jobs) => { delete jobs.find((r) => r.job_id === live.jobId)!.receipts; });
  if (mode === "gitlab") {
   const filed = JSON.parse(readFileSync(envelopeFile, "utf8"));
   writeFileSync(envelopeFile, JSON.stringify({ ...filed, envelope: { ...filed.envelope, pr_url: mr } }));
  }
  if (mode === "merged") {
   rmSync(envelopeFile);
   await s.post.fleet.mutate((jobs) => { const r = jobs.find((r) => r.job_id === live.jobId)!; r.phase = "waiting"; delete r.reported_at; if (!isScriptFleetRecord(r)) r.worker.exited_at = isoTimestamp(); });
   const file = join(s.home, paths.mergeFile(live.jobId));
   mkdirSync(dirname(file), { recursive: true });
   writeFileSync(file, JSON.stringify({ schema_version: SCHEMA_VERSION, job_id: live.jobId, pr_url: live.prUrl, pr_number: 984, merge_commit_sha: "e".repeat(40),
    head_sha: live.head, head_branch: live.jobId, recorded_at: isoTimestamp(), recorded_by: "gh pr view" }));
  }
  const dir = dirname(s.post.ledger().file);
  if (mode === "retry") chmodSync(dir, 0o555);
  let result;
  try { result = await s.post.tearDown(live.jobId); } finally { chmodSync(dir, 0o755); }
  assert.deepEqual([result.torn_down, result.lease_returned], [true, true]);
  assert.equal(result.ledger_close_error === undefined, mode !== "retry");
  if (mode === "retry") {
   assert.equal((await s.post.ledger().show(live.jobId)).status, "in_progress");
   // An unreadable step file is a reported failure, never the research-only fallback that left the row in_progress.
   const stepFile = join(s.home, paths.runDir(live.jobId), "ledger-step.json");
   const recorded = readFileSync(stepFile, "utf8");
   assert.equal(JSON.parse(recorded).step, "torn down unlanded: done — Opened a PR.", "the resolved step is recorded");
   // `gated: ` without a verdict is no reason the producer writes, so it must not close the row either.
   for (const malformed of ["{torn", JSON.stringify({ ...JSON.parse(recorded), step: [] }), JSON.stringify({ ...JSON.parse(recorded), schema_version: 2 }),
    JSON.stringify({ ...JSON.parse(recorded), step: "gated: " })]) {
    writeFileSync(stepFile, malformed);
    const unusable = await s.post.tearDown(live.jobId);
    assert.match(unusable.ledger_close_error ?? "", /ledger step .* is unusable/, malformed);
    assert.equal((await s.post.ledger().show(live.jobId)).status, "in_progress");
   }
   writeFileSync(stepFile, recorded);
   rmSync(envelopeFile); // the replay uses the recorded step, not a re-read that would now say "unreported"
   const again = await s.post.tearDown(live.jobId);
   assert.deepEqual([again.torn_down, again.ledger_closed, again.ledger_close_error], [false, true, undefined]);
   assert.equal((await s.post.tearDown(live.jobId)).ledger_closed, undefined, "the recorded step is spent");
  }
  const row = await s.post.ledger().show(live.jobId);
  assert.equal(result.reason, "pushed");
  assert.equal(result.reentry, mode === "pr" ? `cp_dispatch ${live.jobId} pr 984` : undefined);
  if (mode === "pr") assert.match(formatTeardown(result), new RegExp(`re-entry: cp_dispatch ${live.jobId} pr 984`));
  if (mode === "pr") return assert.equal(row.status, "in_progress");
  if (mode === "gitlab") {
   git(s.post.registry.pathOf("demo"), "branch", "-D", live.jobId); // no local job ref
   const note = `torn down (gated), PR URL not parseable on this forge: reentry needs a decision — ${mr}`;
   assert.deepEqual([row.status, row.labels.includes("torn-down:pr"), row.comments.at(-1)?.text, result.ledger_reopened], ["open", true, note, note]);
   const next = (await nextOutput(s)).text;
   assert.ok(next.includes(`blocked: ${live.jobId}: waiting on a decision — ${note}`), next);
   assert.doesNotMatch(next, new RegExp(`action: dispatch ${live.jobId}`));
   assert.equal(s.post.fleet.require(live.jobId).phase, "done", "nothing dispatched a worker for it");
   return assert.equal((await s.post.ledger().show(live.jobId)).status, "open");
  }
  assert.equal(row.status, "closed");
  assert.equal(row.close_reason, mode === "merged" ? `torn down merged: ${live.prUrl}` : "torn down unlanded: done — Opened a PR.");
 });
}

// S10 board, through the public entry points: the parent dispatches a board job whose worker never reports, and an
// operator-forced cp_teardown closes its row as `torn down unreported` instead of leaving it in_progress worker-less.
test("S18: a dispatched board job torn down unreported closes its ledger row", { skip: SKIP, timeout: 300_000 }, async (t) => {
 const s = await startStack(t);
 const job = await s.post.ledger().create({ title: "S18 torn board", project: "demo", delivery: "board", kind: "research" });
 const worker = s.provider.addScript("s18-board", [{ kind: "text", text: "No board today." }], { onExhausted: "repeat" });
 routeNamed(s.home, [worker]);
 const quote = `Force teardown ${job.id}; it filed no report.`;
 const events = await s.parent(quote, [
  { kind: "tool_calls", calls: [{ name: "cp_dispatch", args: { job_id: job.id, task: "Publish a board of the repo.", model: worker, operator_quote: seedOperatorPick(s.home, worker, { jobId: job.id }), queue: false, when_ready: false } }] },
  { kind: "tool_calls", calls: [{ name: "cp_teardown", args: { job_id: job.id, force: true, operator_quote: quote } }] },
  { kind: "text", text: "Torn down." },
 ]) as Array<{ toolName?: string; isError?: boolean }>;
 const end = (name: string) => events.find((event) => event.toolName === name);
 assert.notEqual(end("cp_dispatch")?.isError, true, JSON.stringify(end("cp_dispatch")));
 assert.match(JSON.stringify(end("cp_teardown")), /torn down/);
 assert.equal(s.post.fleet.require(job.id).phase, "done");
 const row = await s.post.ledger().show(job.id);
 assert.deepEqual([row.status, row.close_reason], ["closed", "torn down unreported"]);
});

// S10 final fix: a forced teardown that kills an unreported research worker closes its row, so the killed_unreported
// wake-up must say so instead of sending the operator to cp_job drop a row that is already closed.
test("S18: a killed_unreported wake-up follows the ledger close and never asks to drop a closed row", { skip: SKIP, timeout: 180_000 }, async (t) => {
 const s = await startStack(t);
 const job = await s.post.ledger().create({ title: "S18 killed research", project: "demo", delivery: "local", kind: "research" });
 const model = s.provider.addScript("s18-killed", [{ kind: "text", text: "No report." }], { onExhausted: "repeat" });
 routeNamed(s.home, [model]);
 s.agentDir.writeModels(s.provider);
 assert.equal((await s.post.dispatch({ jobId: job.id, task: "Investigate and never report.", model, fetch: false })).receipt, "accepted");
 const result = await s.post.tearDown(job.id, { force: true, authorization: { by: "operator-quote", quote: "Close it." } });
 assert.deepEqual([result.torn_down, result.killed_unreported], [true, true]);
 assert.equal((await s.post.ledger().show(job.id)).close_reason, "torn down unreported");
 const wakeups = JSON.parse(readFileSync(join(s.home, LAYOUT.wakeupsFile), "utf8"));
 const killed = [...wakeups.pending, ...wakeups.delivered].find((entry: { id: string }) => entry.id.startsWith(`killed-unreported:${job.id}:`));
 assert.match(killed?.content ?? "", /this teardown closed the row; there is nothing to drop/, JSON.stringify(killed));
 assert.doesNotMatch(killed?.content ?? "", /cp_job drop/);
});

// S10 (operator option 2): a blocked ship with no PR left in_progress after teardown was stuck. It returns to open with
// the teardown reason (one atomic write: a failed write leaves nothing, the re-run adds the note once), cp_next lists
// it, a same-id dispatch with the local branch intact is refused by name, and once resolved it claims the row.
test("S18: a torn-down blocked ship returns to open for a decision and re-enters only by explicit dispatch", { skip: SKIP, timeout: 300_000 }, async (t) => {
 const s = await startStack(t);
 const live = await s.held("S18 torn blocked", 985);
 await s.post.manager.shutdown(live.jobId);
 const envelopeFile = join(s.home, paths.envelopeFile(live.jobId));
 const filed = JSON.parse(readFileSync(envelopeFile, "utf8"));
 const { pr_url: _pr, head_sha: _head, ...envelope } = filed.envelope;
 writeFileSync(envelopeFile, JSON.stringify({ ...filed, envelope: { ...envelope, status: "blocked", summary: "CI needs a token.\nsecond line", blockers: ["CP_TOKEN unset"] } }));
 await s.post.fleet.mutate((jobs) => { delete jobs.find((r) => r.job_id === live.jobId)!.receipts; });
 recordRecoveryAttempt(s.home, live.jobId, "crash");
 const dir = dirname(s.post.ledger().file);
 chmodSync(dir, 0o555);
 let result;
 try { result = await s.post.tearDown(live.jobId, { force: true, authorization: { by: "operator-quote", quote: "Close it." } }); } finally { chmodSync(dir, 0o755); }
 assert.deepEqual([result.torn_down, result.lease_returned, result.reentry, result.ledger_reopened], [true, true, undefined, undefined]);
 assert.ok(result.ledger_close_error);
 const untouched = await s.post.ledger().show(live.jobId);
 assert.deepEqual([untouched.status, untouched.labels.some((label) => label.startsWith("torn-down:"))], ["in_progress", false]);
 // The reopen note replayed as a bare string starts "torn down (" but is no close reason: it must not close the ship.
 const stepFile = join(s.home, paths.runDir(live.jobId), "ledger-step.json");
 const recorded = readFileSync(stepFile, "utf8");
 writeFileSync(stepFile, JSON.stringify({ ...JSON.parse(recorded), step: JSON.parse(recorded).step.note }));
 assert.match((await s.post.tearDown(live.jobId)).ledger_close_error ?? "", /ledger step .* is unusable/);
 const stillOpen = await s.post.ledger().show(live.jobId);
 assert.deepEqual([stillOpen.status, stillOpen.labels.some((label) => label.startsWith("torn-down:"))], ["in_progress", false]);
 writeFileSync(stepFile, recorded);
 const retried = await s.post.tearDown(live.jobId);
 const note = "torn down (forced), blocked: CP_TOKEN unset";
 assert.deepEqual([retried.torn_down, retried.ledger_reopened, retried.ledger_close_error], [false, note, undefined]);
 assert.match(formatTeardown(retried), /ledger row was reopened for a decision/);
 const row = await s.post.ledger().show(live.jobId);
 assert.deepEqual([row.status, row.labels.includes("torn-down:blocked"), row.comments.filter((comment) => comment.text === note).length], ["open", true, 1]);
 const asked = await nextOutput(s, [{ name: "cp_job", args: { action: "claim", job_id: live.jobId } }]);
 const next = asked.text;
 assert.match(asked.of("cp_job"), /waits on a decision after teardown \(torn-down:blocked\): re-enter it with cp_dispatch/);
 const unclaimed = await s.post.ledger().show(live.jobId);
 assert.deepEqual([unclaimed.status, unclaimed.labels.includes("torn-down:blocked")], ["open", true], "a manual claim never clears the wait");
 assert.ok(next.includes(`blocked: ${live.jobId}: waiting on a decision — ${note}; cp_dispatch ${live.jobId} with a new brief`), next);
 assert.doesNotMatch(next, new RegExp(`action: dispatch ${live.jobId}`));
 assert.doesNotMatch(next, new RegExp(`ready: [^\\\\]*${live.jobId}`));
 assert.equal(s.post.fleet.require(live.jobId).phase, "done", "nothing re-dispatched it unattended");
 const clone = s.post.registry.pathOf("demo");
 assert.equal(git(clone, "rev-parse", `refs/heads/${live.jobId}`), live.head, "teardown keeps the local job branch");
 await assert.rejects(redispatch(s, live.jobId, "Fix it now that CP_TOKEN is set."), /branch_exists/);
 const kept = await s.post.ledger().show(live.jobId);
 assert.deepEqual([kept.status, kept.labels.includes("torn-down:blocked"), s.post.fleet.require(live.jobId).phase], ["open", true, "done"]);
 git(clone, "branch", "-D", live.jobId); // the operator resolves the leftover branch preflight named
 assert.equal((await redispatch(s, live.jobId, "Fix it now that CP_TOKEN is set.")).receipt, "accepted");
 const claimed = await s.post.ledger().show(live.jobId);
 assert.deepEqual([claimed.status, claimed.labels.some((label) => label.startsWith("torn-down:"))], ["in_progress", false]);
 assert.equal(readRecoveryAttempts(s.home, live.jobId, "crash"), 1, "the same-id dispatch keeps the spent recovery attempt");
});

test("S18: done research ledger retry respects report, envelope, edit and ship guards", { skip: SKIP, timeout: 120_000 }, async (t) => {
 const s = await startStack(t);
 const rows = new Map<string, string>();
 for (const mode of ["eligible", "startup", "unreported", "no-envelope", "edited", "ship"]) {
  const live = await s.seed(`S18 ${mode}`);
  rows.set(mode, live.jobId);
  await s.post.fleet.mutate((jobs) => {
   const r = jobs.find((r) => r.job_id === live.jobId)!;
   r.kind = mode === "ship" ? "ship" : "research";
   r.phase = "done"; r.closed_reason = "gated";
   r.closed_at = mode === "edited" ? "2020-01-01T00:00:00Z" : isoTimestamp(new Date(Date.now() + 60_000));
   if (mode === "unreported") delete r.reported_at;
  });
  mkdirSync(join(s.home, paths.runDir(live.jobId)), { recursive: true });
  if (mode !== "no-envelope") writeFileSync(join(s.home, paths.envelopeFile(live.jobId)), JSON.stringify({
   schema_version: SCHEMA_VERSION, job_id: live.jobId, received_at: isoTimestamp(), attempt: 1,
   envelope: { job_id: live.jobId, kind: mode === "ship" ? "ship" : "research", status: "done", summary: mode },
  }));
 }
 const eligible = await s.post.tearDown(rows.get("eligible")!);
 assert.deepEqual([eligible.torn_down, eligible.lease_returned, eligible.ledger_closed], [false, false, true]);
 const wakeups = () => existsSync(join(s.home, LAYOUT.wakeupsFile)) ? readFileSync(join(s.home, LAYOUT.wakeupsFile), "utf8") : "";
 const before = wakeups();
 const calls = join(s.home, "startup-treehouse-calls");
 const real = execFileSync("which", ["treehouse"], { encoding: "utf8" }).trim();
 const shim = join(s.home, "bin", "treehouse");
 writeFileSync(shim, `#!/usr/bin/env node\nconst {appendFileSync}=require('node:fs');const {spawnSync}=require('node:child_process');appendFileSync(${JSON.stringify(calls)},JSON.stringify(process.argv.slice(2))+'\\n');const r=spawnSync(${JSON.stringify(real)},process.argv.slice(2),{stdio:'inherit'});process.exit(r.status??1);\n`);
 chmodSync(shim, 0o755);
 try {
  const probe = await s.held("S18 PATH observation", 983);
  const returned = await s.post.tearDown(probe.jobId);
  assert.equal(returned.lease_returned, true);
  assert.ok(existsSync(calls), "CommandPost lease return must reach the startup shim");
  assert.ok(readFileSync(calls, "utf8").split("\n").filter(Boolean).some((line) => JSON.parse(line)[0] === "return"),
   "CommandPost lease return must be observed through the startup shim");
  rmSync(calls);
  await s.post.reconcile();
 }
 finally { rmSync(shim); }
 assert.equal(existsSync(calls), false, "startup ledger retry never touches a lease");
 assert.equal(wakeups(), before, "successful startup retry adds no recovery notification");
 for (const [mode, id] of rows) {
  assert.equal((await s.post.ledger().show(id)).status === "closed", mode === "eligible" || mode === "startup", mode);
  const result = await s.post.tearDown(id);
  assert.deepEqual([result.torn_down, result.lease_returned, result.ledger_closed], [false, false, undefined], mode);
 }
});
