/**
 * A native worker driven over its own stdin RPC with the test as its parent (as J6 does), for orderings the real parent
 * never produces on cue. A live fleet record lets the worker's real admission pass until a freeze drain refuses it.
 */
import assert from "node:assert/strict";
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { TestContext } from "node:test";
import { DEFAULT_ORIGIN, EMPTY_USAGE, isoTimestamp, LAYOUT, paths } from "../../src/contracts.ts";
import { NATIVE_FOLLOWUPS_FILE, queuedFollowUps } from "../../src/drivers/claude-followup.ts";
import { FleetStore } from "../../src/fleet.ts";
import { ENVELOPE_FILE } from "../../extensions/worker-reporter/index.ts";
import { waitFor } from "./index.ts";

export type WorkerLine = { type?: string; id?: unknown; success?: boolean; error?: string; data?: { disposition?: string }; count?: number; reason?: string };

/** A research job's run dir, worktree and artifact path under `home`, and its live native fleet record. */
export async function liveNativeJob(t: TestContext, home: string, driver: "claude" | "codex", model: string) {
	const jobId = `cp-driven-${driver}-${Math.random().toString(36).slice(2, 8)}`;
	const runDir = join(home, paths.runDir(jobId));
	const worktree = mkdtempSync(join(tmpdir(), "cp-driven-worktree-"));
	t.after(() => rmSync(worktree, { recursive: true, force: true }));
	mkdirSync(runDir, { recursive: true });
	mkdirSync(join(home, paths.artifactDir(jobId)), { recursive: true });
	writeFileSync(join(worktree, "README.md"), "demo\n");
	const now = isoTimestamp();
	await new FleetStore({ home }).add({
		job_id: jobId, project: "demo", kind: "research", delivery: "local", origin: DEFAULT_ORIGIN, phase: "waiting", dispatched_at: now, usage: EMPTY_USAGE,
		worker: { pid: process.pid, session_id: jobId, session_file: join(runDir, "session"), profile: "planner", role: "planner", model, started_at: now, driver },
		worktree, branch: jobId,
	});
	const env = {
		CP_HOME: home, CP_JOB_ID: jobId, CP_RUN_DIR: runDir, CP_WORKTREE: worktree, CP_KIND: "research", CP_ROLE: "planner", CP_DELIVERY: "local",
		CP_ARTIFACT_PATH: join(home, paths.artifactFile(jobId)),
	};
	return { jobId, runDir, worktree, env };
}

/** `entry` spawned on `env` with piped stdio; `send` writes its records in one write, so they are read in order. */
export function drivenWorker(t: TestContext, entry: string, env: Record<string, string>) {
	// As workerEnvironment: the host env minus every CP_ key, then the job's identity.
	const host = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("CP_")));
	const worker: ChildProcessWithoutNullStreams = spawn(process.execPath, [entry], { env: { ...host, ...env }, stdio: ["pipe", "pipe", "pipe"] });
	const out: WorkerLine[] = [];
	let stderr = "";
	worker.stderr.on("data", (chunk: Buffer) => void (stderr += chunk.toString("utf8")));
	createInterface({ input: worker.stdout }).on("line", (line) => void out.push(JSON.parse(line) as WorkerLine));
	const exited = new Promise<number | null>((done) => worker.once("exit", (code) => done(code)));
	t.after(() => void (worker.exitCode === null && worker.kill("SIGKILL")));
	const send = (...records: Array<Record<string, unknown>>) => worker.stdin.write(records.map((record) => `${JSON.stringify(record)}\n`).join(""));
	const of = (type: string) => out.filter((line) => line.type === type);
	const reply = (id: number) => out.find((line) => line.type === "response" && line.id === id);
	const until = <T>(what: string, read: () => T, done: (value: T) => boolean, timeoutMs = 60_000) =>
		waitFor(read, done, { timeoutMs, what }).catch((error: Error) => assert.fail(`${error.message}\n${out.map((line) => JSON.stringify(line)).join("\n")}\n${stderr}`));
	return { worker, out, send, of, reply, until, exited, stderr: () => stderr };
}

/**
 * Three turns each queue a busy follow-up whose 1 ms slot handshake times out (late ids A, B, C), then a freeze drain:
 * `[ok A, ok B]` and `[prompt, ok C]` each owe a late ok to a refused admission. `held(n)` resolves once turn n is busy.
 */
export async function owedLateOkRun(t: TestContext, input: {
	home: string; entry: string; env: Record<string, string>; runDir: string; held: (turn: number) => Promise<void>; release: (turn: number) => void;
}) {
	const w = drivenWorker(t, input.entry, { ...input.env, CP_NATIVE_REPORT_SLOT_WAIT_MS: "1" });
	// Generation 1 on file: each queued turn's slot must be reopened by the parent, which never answers in time here.
	writeFileSync(join(input.runDir, ENVELOPE_FILE), "{}\n");
	let id = 0;
	for (const turn of [1, 2, 3]) {
		const prompt = ++id;
		w.send({ id: prompt, type: "prompt", message: `Turn ${turn}.` });
		await input.held(turn);
		assert.equal(w.reply(prompt)?.success, true, JSON.stringify(w.reply(prompt)));
		const queued = ++id;
		w.send({ id: queued, type: "follow_up", message: `Queued ${turn}.` });
		await w.until(`follow-up ${turn} queued`, () => w.reply(queued), Boolean);
		assert.equal(w.reply(queued)?.data?.disposition, "queued");
		input.release(turn);
		await w.until(`turn ${turn} settles`, () => w.of("agent_settled").length, (count) => count === turn);
		assert.match(w.of("native_followup_refused")[turn - 1]?.reason ?? "", /within 1 ms/);
	}
	const [a, b, c] = w.of("native_report_slot").map((line) => String(line.id));
	assert.ok(a && b && c, "three timed-out handshakes");
	assert.deepEqual(queuedFollowUps(input.runDir), ["Queued 3."]);
	const now = isoTimestamp();
	writeFileSync(join(input.home, LAYOUT.state, "drain.json"), JSON.stringify({ state: "drained", started_at: now, deadline: now, timeout_s: 0, jobs: [], cause: { reason: "freeze" } }));
	const refusals = () => w.of("native_followup_refused").length;

	// Late-turn admission: ok B lands while ok A's admission is pending; its refusal must re-check the owed ok.
	w.send({ id: ++id, type: "report_slot", for: a, ok: true }, { id: ++id, type: "report_slot", for: b, ok: true });
	await w.until("both late oks answered", () => [w.reply(id - 1), w.reply(id)], (replies) => replies.every(Boolean));
	await w.until("two late-turn refusals", refusals, (count) => count >= 5, 20_000);
	const lateTurn = w.of("native_followup_refused").slice(3);

	// Idle prompt: ok C lands while the prompt's admission is pending; the refused prompt must re-check it.
	const refusedPrompt = ++id;
	w.send({ id: refusedPrompt, type: "prompt", message: "Refused idle prompt." }, { id: ++id, type: "report_slot", for: c, ok: true });
	await w.until("the refused prompt and late ok answered", () => [w.reply(refusedPrompt), w.reply(id)], (replies) => replies.every(Boolean));
	await w.until("the owed ok re-checked after the refused prompt", refusals, (count) => count >= 6, 20_000);
	w.send({ id: ++id, type: "get_state" });
	await w.until("the idle worker answers", () => w.reply(id), Boolean);
	const lines = [...w.out];
	w.worker.stdin.end();
	return {
		lines, lateTurn, refusedPrompt: w.reply(refusedPrompt), promptRefusal: w.of("native_followup_refused")[5], exit: await w.exited,
		queue: queuedFollowUps(input.runDir), claimed: existsSync(join(input.runDir, `${NATIVE_FOLLOWUPS_FILE}.claimed`)), stderr: w.stderr(),
	};
}

/** Each owed ok was re-checked once by the refused admission's idle path: refused again by name, the claim kept queued. */
export function assertOwedLateOk(r: Awaited<ReturnType<typeof owedLateOkRun>>): void {
	const log = `${r.lines.map((line) => JSON.stringify(line)).join("\n")}\n${r.stderr}`;
	assert.deepEqual(r.lateTurn.map((line) => line.count), [1, 1], log);
	for (const line of [...r.lateTurn, r.promptRefusal]) assert.match(line?.reason ?? "", /^refused: the parent is draining .*no queued follow-up of native /, log);
	assert.equal(r.refusedPrompt?.success, false, log);
	assert.match(r.refusedPrompt?.error ?? "", /Nothing was resumed\.$/, log);
	assert.equal(r.promptRefusal?.count, 1, log);
	assert.equal(r.lines.filter((line) => line.type === "native_followup_refused").length, 6, log);
	assert.equal(r.lines.some((line) => line.type === "native_report_slot_late"), false, log);
	assert.equal(r.lines.filter((line) => line.type === "native_run").length, 3, "no turn started under the drain");
	assert.deepEqual([r.queue, r.claimed], [["Queued 3."], false], "the owed follow-up stays queued, unclaimed");
	assert.equal(r.exit, 0, log);
}
