/**
 * Idle watch (plan cp-idle-stall-watchdog slices B/C) in the real parent host: started by `src/service/supervise.ts`
 * (cp-daemon's parent role) or attached detached, its relay tick at 1 s, its clock moved by
 * tests/harness/process-clock.ts. Ledger, grants, fleet, CI watch, run logs and run status are the real stores.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { pathToFileURL } from "node:url";
import "../harness/fake-parent-tracker.ts";
import { CiWatchStore } from "../../src/ci-watch.ts";
import { EMPTY_USAGE, isoTimestamp, LAYOUT, paths } from "../../src/contracts.ts";
import { drainFile } from "../../src/drain.ts";
import { FleetStore } from "../../src/fleet.ts";
import { episodeOpen, idleWatchFile, type IdleWatchState } from "../../src/idle-watch.ts";
import { MandateStore } from "../../src/mandate.ts";
import { MergeStore } from "../../src/merges.ts";
import { OperatorRelayOutbox, operatorRelayOutboxFile } from "../../src/operator-outbox.ts";
import { attachParentHost, currentHost, parentHostPaths } from "../../src/parent-host.ts";
import { initialStatus } from "../../src/run-artifacts.ts";
import { RunRegistry } from "../../src/runs.ts";
import { teardownHome } from "../harness/parent-hosts.ts";
import { createScratchHome, createScratchLedger, REPO_ROOT, waitFor } from "../harness/index.ts";

const CLOCK = pathToFileURL(join(REPO_ROOT, "tests/harness/process-clock.ts")).href;
const SUPERVISE = join(REPO_ROOT, "src/service/supervise.ts");
const FAKE_PARENT = join(REPO_ROOT, "tests/fixtures/fake-parent.mjs");
const MIN = 60_000;

function withEnv(env: Record<string, string | undefined>): () => void {
	const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
	for (const [key, value] of Object.entries(env)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
	return () => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } };
}

async function rig(t: TestContext) {
	const home = createScratchHome();
	const { ledger } = createScratchLedger({ home: home.path, knownProjects: ["alpha", "beta"] });
	for (const project of ["alpha", "beta"]) mkdirSync(join(home.path, "projects", project), { recursive: true });
	const clock = join(home.path, "clock-offset");
	writeFileSync(clock, "0");
	const restore = withEnv({ PI_HOME: home.path, CP_HOME: home.path, CP_MODE: "multi", CP_HOST_RELAY_TICK_SECONDS: "1",
		CP_TEST_CLOCK_FILE: clock, NODE_OPTIONS: `--import ${CLOCK}` });
	const stops: Array<() => unknown> = [];
	t.after(() => teardownHome(home, ...stops, restore));
	const fleet = new FleetStore({ home: home.path });
	const outbox = new OperatorRelayOutbox(operatorRelayOutboxFile(join(home.path, LAYOUT.state)));
	const notices = (type: string, cause?: string) => outbox.read().entries.filter((e) => e.relay.notice?.type === type && (!cause || e.relay.notice.cause === cause));
	const state = () => JSON.parse(readFileSync(idleWatchFile(home.path), "utf8")) as IdleWatchState;
	const mtime = () => { try { return statSync(idleWatchFile(home.path)).mtimeMs; } catch { return 0; } };
	/** Two projection writes after the call: one whole pass saw the stores as they are now. */
	const scan = async () => {
		for (let i = 0; i < 2; i++) { const before = mtime(); await waitFor(mtime, (m) => m !== before, { timeoutMs: 15_000, what: "an idle-watch pass" }); }
	};
	const at = (ms: number) => writeFileSync(clock, String(ms));
	const grant = (project: string, ids: string[]) => new MandateStore(home.path).issue({ projects: [project], objective: `cover ${ids.length}`, job_ids: ids,
		expiry: "2099-01-01T00:00:00Z", spend_cap: { usd: 100, tokens: 10_000_000 }, job_cap: 100, ask_on: [] });
	const ready = async (title: string, project = "alpha", covered = true) => {
		const job = await ledger.create({ title, project, kind: "ship", delivery: "local" });
		if (covered) grant(project, [job.id]);
		return job.id;
	};
	const record = async (job_id: string, over: object = {}) => {
		const now = isoTimestamp();
		await fleet.add({ job_id, project: "beta", kind: "ship", delivery: "pr", origin: "terminal", phase: "waiting", reported_at: now, worktree: "/wt", branch: job_id,
			dispatched_at: now, usage: EMPTY_USAGE, worker: { pid: process.pid, session_id: job_id, session_file: "/s.jsonl", profile: "implementer", role: "implementer", model: "mock/m", started_at: now }, ...over });
	};
	/** A live worker (this test's own pid) whose run status reads `phase`; rewritten to show tool calls or usage. */
	const worker = async (job_id: string, phase: "working" | "idle" | undefined) => {
		await record(job_id);
		const started = isoTimestamp();
		const status = (patch: object, as = phase) => {
			mkdirSync(join(home.path, paths.runDir(job_id)), { recursive: true });
			writeFileSync(join(home.path, paths.statusFile(job_id)), JSON.stringify({ ...initialStatus(job_id, { pid: process.pid }, started), phase: as, ...patch }));
		};
		if (phase) status({});
		return status;
	};
	const host = async () => { const h = await attachParentHost({ home: home.path, mode: "multi", timeoutMs: 60_000 }); stops.push(() => h.disconnect()); await scan(); return h; };
	/** cp-daemon's parent role: the supervisor starts the host (and a fake parent), which runs the watch. */
	const supervised = async () => {
		const child = spawn(process.execPath, [SUPERVISE], { env: { ...process.env, CP_PARENT_MODEL: "env/m", CP_PARENT_PI_BIN: FAKE_PARENT }, stdio: "ignore" });
		stops.unshift(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
		await waitFor(() => currentHost(parentHostPaths(home.path, "multi")), Boolean, { timeoutMs: 60_000, what: "the supervised host" });
		await waitFor(mtime, (m) => m > 0, { timeoutMs: 30_000, what: "the host's first idle-watch pass" });
		await scan();
	};
	return { home: home.path, ledger, fleet, notices, state, scan, at, ready, grant, record, worker, host, supervised };
}

test("H0/H6: the supervised host raises one fleet warning after five minutes of covered ready work; every control holds it", { timeout: 240_000 }, async (t) => {
	const r = await rig(t);
	// Controls present throughout: uncovered, deferred and blocked work, and an idle waiting worker.
	const blocker = await r.ready("H6 uncovered work", "beta", false);
	const deferred = await r.ready("H6 deferred work");
	await r.ledger.update(deferred, { status: "deferred" });
	const blocked = await r.ready("H6 blocked work");
	await r.ledger.addDep(blocked, blocker);
	await r.worker("cp-idle1", "idle");
	// A live worker with no run status yet: not proven idle, so it holds the fleet clock.
	const nostat = await r.worker("cp-nostat1", undefined);
	await r.supervised();
	assert.equal(r.state().fleet, undefined, "uncovered, deferred and blocked work are not ready");
	const id = await r.ready("H6 ready work");
	await r.scan();
	assert.equal(r.state().fleet, undefined, "a live worker without run status is not proven idle");
	r.at(5 * MIN + 10_000);
	await r.scan();
	const [unknown] = r.notices("warning", "status_unknown");
	assert.match(unknown!.relay.text, /cp-nostat1: worker pid \d+ is alive but its run status has been missing for .*unconfirmed/);
	assert.equal(r.notices("warning", "fleet_idle").length, 0, "no fleet warning while a worker's status is unknown");

	nostat({}, "idle");
	await r.scan();
	const since = r.state().fleet?.since;
	assert.ok(since, "an idle waiting worker does not hold the clock");
	assert.equal(episodeOpen(r.home, unknown!.relay.notice!.key), false, "the status episode closed when status appeared");
	r.at(10 * MIN);
	await r.scan();
	assert.equal(r.notices("warning", "fleet_idle").length, 0, "no warning one scan before five minutes");
	r.at(10 * MIN + 30_000);
	await r.scan();
	await r.scan();
	const [warning, ...extra] = r.notices("warning", "fleet_idle");
	assert.equal(extra.length, 0, "exactly one fleet warning across repeated scans");
	assert.equal(warning!.relay.notice!.key, `fleet:${since}`);
	assert.deepEqual(warning!.relay.notice!.subjects, [id]);
	assert.match(warning!.relay.text, new RegExp(`^\\[alpha\\] 1 ready job and no worker running for .*Oldest: ${id}`));
	assert.equal(warning!.relay.informational, undefined, "a warning is actionable");

	// A live script, a drain and a working worker each hold it; none of them resolves silently into a new warning.
	await r.record("cp-script1", { delivery: "local", worker: undefined, executor: "script", script_path: "scripts/run.sh",
		script_process: { pid: process.pid, started_at: isoTimestamp() } });
	await r.scan();
	assert.equal(r.state().fleet, undefined, "a running script is work");
	await r.fleet.remove("cp-script1");
	writeFileSync(drainFile(r.home), JSON.stringify({ state: "draining", started_at: isoTimestamp(), deadline: isoTimestamp(), timeout_s: 600, jobs: [] }));
	await r.scan();
	assert.equal(r.state().fleet, undefined, "draining is intentional");
	await r.worker("cp-busy1", "working");
	rmSync(drainFile(r.home));
	r.at(16 * MIN);
	await r.scan();
	assert.equal(r.state().fleet, undefined, "a working worker stops the fleet clock");
	assert.equal(r.notices("warning", "fleet_idle").length, 1, "no second fleet warning");
});

test("H1: a queued job and a worker emitting only usage warn at ten minutes; a moved head or a tool call resets only that job", { timeout: 180_000 }, async (t) => {
	const r = await rig(t);
	const ci = new CiWatchStore({ home: r.home });
	const queued = await r.ready("H1 queued slice");
	const stalled = await r.ready("H1 stalled slice");
	ci.record(queued, { head_sha: "a".repeat(40), head_observed_at: isoTimestamp() });
	ci.record(stalled, { head_sha: "c".repeat(40), head_observed_at: isoTimestamp() });
	const status = await r.worker("cp-run1", "working");
	status({ tool_calls: 3, current_tool: null });
	await r.host();
	r.at(5 * MIN);
	// A first head for the worker starts observation; a re-stamped, unchanged head is not progress.
	ci.record("cp-run1", { head_sha: "e".repeat(40), head_observed_at: isoTimestamp() });
	ci.record(stalled, { head_sha: "c".repeat(40), head_observed_at: isoTimestamp() });
	await r.scan();
	r.at(9 * MIN);
	status({ tool_calls: 3, current_tool: null, usage: { ...EMPTY_USAGE, input: 50_000, total_tokens: 50_000 } });
	ci.record(queued, { head_sha: "b".repeat(40), head_observed_at: isoTimestamp() });
	await r.scan();
	assert.equal(r.notices("warning", "job_idle").length, 0, "nothing before ten minutes");
	assert.equal(r.state().jobs[queued]!.progress, "branch head moved to bbbbbbb");
	r.at(10 * MIN + 30_000);
	await r.scan();
	const warnings = r.notices("warning", "job_idle");
	const of = (job: string) => warnings.find((e) => e.relay.notice!.subjects.includes(job))?.relay.text ?? "";
	assert.deepEqual(warnings.map((e) => e.relay.notice!.subjects[0]).sort(), ["cp-run1", stalled].sort(), "the moved head reset only its own job");
	assert.match(of(stalled), new RegExp(`^\\[alpha\\] ${stalled} made no progress for .* Queue: ready under .* Last progress: queued \\(created\\) .*branch head ccccccc`));
	assert.match(of("cp-run1"), /^\[beta\] cp-run1 made no progress for .*rising token counts alone are not progress\. Last progress: worker observed running .*branch head eeeeeee/);
	assert.equal(r.notices("warning", "fleet_idle").length, 0, "a working worker is not an idle fleet");

	status({ tool_calls: 4, current_tool: null });
	await r.scan();
	const s = r.state();
	assert.equal(s.jobs["cp-run1"]!.progress, "a tool call started or finished");
	assert.deepEqual(Object.keys(s.episodes).map((k) => k.split(":")[1]), [stalled], "the reset closes only the worker's episode");
	await r.scan();
	assert.equal(r.notices("warning", "job_idle").length, 2, "no repeat warning");
});

test("H6 scale and faults: 51 ready jobs enqueue durably; unreadable drain and projection hold episodes and stay visible", { timeout: 180_000 }, async (t) => {
	const r = await rig(t);
	const ids: string[] = [];
	for (let i = 0; i < 51; i++) ids.push((await r.ledger.create({ title: `scale job ${i}`, project: "alpha", kind: "ship", delivery: "local" })).id);
	r.grant("alpha", ids);
	await r.host();
	r.at(5 * MIN + 10_000);
	await r.scan();
	const [warning] = r.notices("warning", "fleet_idle");
	assert.match(warning!.id, /^notice:[0-9a-f]{20}$/, "durably enqueued under its notice id");
	assert.equal(warning!.relay.notice!.subjects.length, 50, "subjects capped at the schema's limit");
	assert.match(warning!.relay.text, new RegExp(`^\\[alpha\\] 51 ready jobs .*Oldest: ${ids[0]}`), "the text keeps the total and the oldest");

	// An unreadable drain is unknown: the fleet clock and episode stay, and a diagnostic says why.
	const since = r.state().fleet!.since;
	writeFileSync(drainFile(r.home), "{");
	await r.scan();
	assert.equal(r.state().fleet?.since, since, "the clock survives");
	assert.equal(episodeOpen(r.home, warning!.relay.notice!.key), true, "the open warning is held, not resolved");
	const [diag] = r.notices("warning", "source_unreadable");
	assert.match(diag!.relay.text, /^The idle watch cannot read drain since .* Stall warnings that depend on it are held, not cleared/);
	assert.equal(episodeOpen(r.home, diag!.relay.notice!.key), true, "the diagnostic survives the operator's recheck");
	rmSync(drainFile(r.home));
	await r.scan();
	assert.equal(episodeOpen(r.home, diag!.relay.notice!.key), false, "the diagnostic closes when the drain reads again");
	assert.equal(r.notices("warning", "fleet_idle").length, 1, "still one fleet warning");

	// An unreadable projection is kept aside and announced by a warning that stays open until an operator sees it.
	writeFileSync(idleWatchFile(r.home), "{");
	await r.scan();
	assert.ok(readdirSync(join(r.home, LAYOUT.state)).some((name) => name.startsWith("idle-watch.json.unreadable-")), "kept aside");
	const [rebuilt] = r.notices("warning", "watch_unreadable");
	assert.match(rebuilt!.relay.text, /could not read its projection .*restarts observation from now/);
	await r.scan();
	assert.equal(episodeOpen(r.home, rebuilt!.relay.notice!.key), true, "delivered on reconnect, never discarded as resolved");
});

test("H8 actions: queued sends, recoveries and a merge whose fleet record was removed each publish once; delivered sends do not", { timeout: 120_000 }, async (t) => {
	const r = await rig(t);
	await r.record("cp-act1");
	// The merged job is a ledger job, so its project outlives its fleet record.
	const merged = (await r.ledger.create({ title: "H8 merged slice", project: "beta", kind: "ship", delivery: "pr" })).id;
	await r.record(merged);
	await r.host();
	const runs = new RunRegistry(r.home);
	const run = runs.open("cp-act1");
	t.after(() => runs.closeAll());
	run.cp("follow_up_sent", { receipt: "queued", disposition: "queued", message: "SECRET-H8-BODY" });
	run.cp("steer_sent", { receipt: "delivered", message: "delivered text" });
	run.cp("recovery_attempted", { class: "provider_limit", action: "revive", attempt: 1, bound: 2, session_file: "/s.jsonl" });
	run.cp("recovery_failed", { class: "provider_limit", stage: "recover", error: "SECRET-H8-ERROR" });
	const merges = new MergeStore({ home: r.home, fleet: r.fleet });
	await merges.recordObserved(merged, { provider: "github", url: "https://github.com/acme/beta/pull/9", number: 9, state: "merged", source_branch: merged,
		target_branch: "main", head_sha: "d".repeat(40), merge_commit_sha: "f".repeat(40) }, "H8 hand merge");
	await r.fleet.remove(merged);
	await waitFor(() => r.notices("action").map((e) => e.relay.notice!.cause).sort(), (c) => c.join() === "follow_up_sent,merge,recovery_attempted,recovery_failed",
		{ timeoutMs: 30_000, what: "the four action notices" });
	await r.scan();
	const texts = r.notices("action").map((e) => e.relay.text);
	assert.equal(texts.length, 4, `published once each: ${JSON.stringify(texts)}`);
	assert.ok(texts.includes(`[beta] Message to cp-act1 queued as follow-up (queued) at ${texts.find((x) => x.includes("queued as"))!.split(" at ")[1]!.split(";")[0]}; not yet taken by the worker.`));
	assert.ok(texts.some((x) => /^\[beta\] Automatic recovery attempt 1\/2 for cp-act1 \(provider_limit\): revive at /.test(x)));
	assert.ok(texts.some((x) => x.startsWith("[beta] PR merged: https://github.com/acme/beta/pull/9 — merge fffffff")), `the merge survives the removed fleet record: ${JSON.stringify(texts)}`);
	assert.ok(!texts.join("\n").includes("SECRET-H8"), "never message text or error output");
});
