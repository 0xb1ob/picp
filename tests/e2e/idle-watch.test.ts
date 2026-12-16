/**
 * Idle watch (plan cp-idle-stall-watchdog slices B/C) in the real detached parent host: no new process, its relay tick
 * at 1 s, its clock moved by tests/harness/process-clock.ts. Ledger, grants, fleet and run status are the real stores.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { pathToFileURL } from "node:url";
import { EMPTY_USAGE, isoTimestamp, LAYOUT, paths } from "../../src/contracts.ts";
import { drainFile } from "../../src/drain.ts";
import { FleetStore } from "../../src/fleet.ts";
import { idleWatchFile, type IdleWatchState } from "../../src/idle-watch.ts";
import { MandateStore } from "../../src/mandate.ts";
import { OperatorRelayOutbox, operatorRelayOutboxFile } from "../../src/operator-outbox.ts";
import { attachParentHost } from "../../src/parent-host.ts";
import { initialStatus } from "../../src/run-artifacts.ts";
import { teardownHome } from "../harness/parent-hosts.ts";
import { createScratchHome, createScratchLedger, waitFor } from "../harness/index.ts";

const CLOCK = pathToFileURL(join(import.meta.dirname, "..", "harness", "process-clock.ts")).href;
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
	t.after(() => teardownHome(home, restore));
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
	const ready = async (title: string, project = "alpha", grant = true) => {
		const job = await ledger.create({ title, project, kind: "ship", delivery: "local" });
		if (grant) new MandateStore(home.path).issue({ projects: [project], objective: title, job_ids: [job.id], expiry: "2099-01-01T00:00:00Z", spend_cap: { usd: 100, tokens: 10_000_000 }, job_cap: 10, ask_on: [] });
		return job.id;
	};
	/** A live worker (this test's own pid) whose run status reads `phase`; rewritten to show tool calls or usage. */
	const worker = async (job_id: string, phase: "working" | "idle") => {
		const now = isoTimestamp();
		await fleet.add({ job_id, project: "beta", kind: "ship", delivery: "pr", origin: "terminal", phase: "waiting", reported_at: now, worktree: "/wt", branch: job_id,
			dispatched_at: now, usage: EMPTY_USAGE, worker: { pid: process.pid, session_id: job_id, session_file: "/s.jsonl", profile: "implementer", role: "implementer", model: "mock/m", started_at: now } });
		const status = (patch: object) => {
			mkdirSync(join(home.path, paths.runDir(job_id)), { recursive: true });
			writeFileSync(join(home.path, paths.statusFile(job_id)), JSON.stringify({ ...initialStatus(job_id, { pid: process.pid }, now), phase, ...patch }));
		};
		status({});
		return status;
	};
	const host = async () => { const h = await attachParentHost({ home: home.path, mode: "multi", timeoutMs: 60_000 }); t.after(() => h.disconnect()); await scan(); return h; };
	return { home: home.path, notices, state, scan, at, ready, worker, host };
}

test("H0/H6: five minutes of covered ready work with no working worker raises one fleet warning; drain and a working worker hold it", { timeout: 180_000 }, async (t) => {
	const r = await rig(t);
	await r.ready("H6 uncovered work", "beta", false);
	await r.worker("cp-idle1", "idle");
	await r.host();
	assert.equal(r.state().fleet, undefined, "uncovered work alone is not ready: no fleet clock");
	const id = await r.ready("H6 ready work");
	await r.scan();
	const since = r.state().fleet?.since;
	assert.ok(since, "an idle waiting worker does not stop the fleet clock");
	r.at(4 * MIN + 50_000);
	await r.scan();
	assert.equal(r.notices("warning").length, 0, "no warning one scan before five minutes");
	r.at(5 * MIN + 10_000);
	await r.scan();
	await r.scan();
	const [warning, ...extra] = r.notices("warning", "fleet_idle");
	assert.equal(extra.length, 0, "exactly one fleet warning across repeated scans");
	assert.equal(warning!.relay.notice!.key, `fleet:${since}`);
	assert.deepEqual(warning!.relay.notice!.subjects, [id]);
	assert.match(warning!.relay.text, new RegExp(`^\\[alpha\\] 1 ready job and no worker running for .*Oldest: ${id}`));
	assert.equal(warning!.relay.informational, undefined, "a warning is actionable");

	// Controls: a drain closes the episode (never acked, so no resolution); a live working worker keeps the clock off.
	writeFileSync(drainFile(r.home), JSON.stringify({ state: "draining", started_at: isoTimestamp(), deadline: isoTimestamp(), timeout_s: 600, jobs: [] }));
	await r.scan();
	assert.deepEqual([r.state().fleet, Object.keys(r.state().episodes).filter((k) => k.startsWith("fleet:"))], [undefined, []], "draining is intentional");
	assert.equal(r.notices("resolution").length, 0, "an unseen warning resolves silently");
	await r.worker("cp-busy1", "working");
	rmSync(drainFile(r.home));
	r.at(12 * MIN);
	await r.scan();
	assert.equal(r.state().fleet, undefined, "a working worker stops the fleet clock");
	assert.equal(r.notices("warning", "fleet_idle").length, 1, "no second fleet warning");
	assert.ok(r.notices("action", "dispatch").some((e) => e.relay.notice!.subjects.includes("cp-busy1")), "the worker start is a quiet action notice");
});

test("H1: a queued job and a worker emitting only usage warn at ten minutes; a tool call resets only that job's clock", { timeout: 180_000 }, async (t) => {
	const r = await rig(t);
	const queued = await r.ready("H1 queued slice");
	const status = await r.worker("cp-run1", "working");
	status({ tool_calls: 3, current_tool: null });
	await r.host();
	r.at(9 * MIN);
	status({ tool_calls: 3, current_tool: null, usage: { ...EMPTY_USAGE, input: 50_000, total_tokens: 50_000 } });
	await r.scan();
	assert.equal(r.notices("warning", "job_idle").length, 0, "nothing before ten minutes");
	r.at(10 * MIN + 30_000);
	await r.scan();
	const warnings = r.notices("warning", "job_idle");
	const of = (job: string) => warnings.find((e) => e.relay.notice!.subjects.includes(job))?.relay.text ?? "";
	assert.equal(warnings.length, 2, JSON.stringify(warnings.map((e) => e.relay.text)));
	assert.match(of(queued), new RegExp(`^\\[alpha\\] ${queued} made no progress for .* Queue: ready under .* Last progress: queued \\(created\\)`));
	assert.match(of("cp-run1"), /^\[beta\] cp-run1 made no progress for .*rising token counts alone are not progress\. Last progress: worker observed running/);
	assert.equal(r.notices("warning", "fleet_idle").length, 0, "a working worker is not an idle fleet");

	status({ tool_calls: 4, current_tool: null });
	await r.scan();
	const s = r.state();
	assert.equal(s.jobs["cp-run1"]!.progress, "a tool call started or finished");
	assert.deepEqual(Object.keys(s.episodes).map((k) => k.split(":")[1]), [queued], "the reset closes only the worker's episode");
	await r.scan();
	assert.equal(r.notices("warning", "job_idle").length, 2, "no repeat warning");
});
