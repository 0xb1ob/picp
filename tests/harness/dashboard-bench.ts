/**
 * Dashboard benchmark (perf plan P0): `bin/cp-view` on a seeded scratch home and the served app in a linkedom tab
 * measure the plan's metrics; later phases gate on `METRICS[key].target` (tests/e2e/dashboard-bench.test.ts).
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { brotliCompressSync } from "node:zlib";
import { LAYOUT } from "../../src/contracts.ts";
import { operatorSessionsFile } from "../../src/viewer/operator-sessions.ts";
import { REFRESH_WINDOW_MS } from "../../src/viewer/refresh-stream.ts";
import { jsonl, write } from "./conversations.ts";
import { dashboard, openTab, until } from "./dashboard.ts";

type Context = Parameters<typeof dashboard>[0];

/** Seeded home: the shape the plan measured (a ~1 MB jobs list, live workers, a 120-entry operator transcript). */
export const SHAPE = { jobs: 1300, live: 4, transcript: 120, chatOpens: 5, idleMs: 30_000, eventMs: 1_000 } as const;

type Metric = { unit: string; board: number | null; baseline: number; target: number | null; what: string };
/**
 * `board`: the plan's live-viewer number; `baseline`: this harness on base e70ecd65 (local, not CI); `target`: the
 * baseline / 5 that a later phase's gate asserts, null where the plan sets none (recorded only).
 */
export const METRICS = {
	cold_load_ms: { unit: "ms", board: 1767, baseline: 391, target: 78, what: "fresh tab at #sessions until the last transcript entry shows" },
	chat_open_ms: { unit: "ms", board: 930, baseline: 563, target: 113, what: "Jobs → Chat until the last transcript entry shows, p50" },
	route_jobs_ms: { unit: "ms", board: 1869, baseline: 1372, target: 274, what: "Chat → Jobs until a live job's title shows" },
	route_board_ms: { unit: "ms", board: 1185, baseline: 696, target: 139, what: "Jobs → Board until its columns show" },
	jobs_payload_bytes: { unit: "B", board: 1_230_000, baseline: 1_228_178, target: 245_636, what: "GET /api/jobs body, raw" },
	jobs_ms: { unit: "ms", board: 290, baseline: 285, target: 57, what: "GET /api/jobs, best of 5 warm" },
	idle_requests_per_min: { unit: "/min", board: 182, baseline: 332, target: 66, what: "fetches an idle Chat tab makes while workers write" },
	idle_refreshes_per_min: { unit: "/min", board: 51, baseline: 57, target: 11.4, what: "SSE refresh frames that idle Chat tab receives" },
	viewer_cpu_pct: { unit: "%", board: 42.5, baseline: 55, target: 11, what: "cp-view process CPU over the idle window" },
	viewer_rss_mb: { unit: "MB", board: null, baseline: 598, target: null, what: "cp-view resident memory after the run (server-memo cap)" },
	bundle_js_bytes: { unit: "B", board: 411_000, baseline: 377_157, target: null, what: "served app script, raw" },
	bundle_js_br_bytes: { unit: "B", board: 127_000, baseline: 100_352, target: null, what: "served app script, brotli" },
	bundle_css_bytes: { unit: "B", board: 238_000, baseline: 227_880, target: null, what: "served stylesheet, raw" },
	bundle_css_br_bytes: { unit: "B", board: 42_000, baseline: 30_946, target: null, what: "served stylesheet, brotli" },
	transcript_dom_nodes: { unit: "nodes", board: 1400, baseline: 937, target: null, what: "elements in the app after Chat opens" },
} satisfies Record<string, Metric>;
export type MetricKey = keyof typeof METRICS;
export type Results = Record<MetricKey, number | null>;

const LAST = "BENCH-LAST-ENTRY";
const liveId = (i: number) => `cp-bench-live-${i}`;
const liveTitle = (i: number) => `BENCH-LIVE-${i} keep the dashboard fast`;

/** Ledger, fleet and run records for `SHAPE.jobs` jobs (the first `SHAPE.live` working) and the operator transcript. */
export function seedBench(stateDir: string, home: string, now = Date.now()): void {
	const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();
	const ids = Array.from({ length: SHAPE.jobs }, (_, i) => i < SHAPE.live ? liveId(i) : `cp-bench-${i}`);
	const live = (i: number) => i < SHAPE.live;
	write(join(home, LAYOUT.jobsFile), { jobs: ids.map((id, i) => ({ id, title: live(i) ? liveTitle(i) : `${id} ${"a long job title ".repeat(6)}`,
		status: live(i) ? "in_progress" : "closed", labels: ["project:demo", "kind:ship", "delivery:pr"], created_at: at(i + 30), ...(live(i) ? {} : { closed_at: at(i) }) })) });
	write(join(home, LAYOUT.fleetFile), { jobs: ids.map((id, i) => ({ job_id: id, project: "demo", kind: "ship", delivery: "pr", phase: live(i) ? "working" : "done",
		dispatched_at: at(i + 20), ...(live(i) ? {} : { closed_at: at(i) }), worker: { role: "implementer", model: "mock/worker" } })) });
	for (const [i, id] of ids.entries()) {
		write(join(home, LAYOUT.runs, id, "status.json"), runStatus(home, id, at(i + 20), live(i) ? "working" : "idle", 0));
		write(join(home, LAYOUT.runs, id, "events.jsonl"), jsonl([{ source: "cp", job_id: id, ts: at(i + 20), type: "spawned", payload: { model: "mock/worker" } }]));
		write(join(home, LAYOUT.sessions, `${id}.jsonl`), jsonl([{ type: "session", id, timestamp: at(i + 20) }]));
	}
	const file = join(home, "pi-sessions", "operator.jsonl");
	const line = (n: number, message: unknown) => ({ type: "message", timestamp: at(SHAPE.transcript - n), message });
	write(file, jsonl(Array.from({ length: SHAPE.transcript }, (_, n) => n === SHAPE.transcript - 1
		? line(n, { role: "assistant", content: [{ type: "text", text: LAST }] })
		: n % 3 === 0 ? line(n, { role: "user", content: [{ type: "text", text: `Operator message ${n}: where is job ${ids[n]}?` }] })
			: n % 3 === 1 ? line(n, { role: "assistant", content: [{ type: "toolCall", id: `t${n}`, name: "bash", arguments: { command: `git log -${n}` } }] })
				: line(n, { role: "assistant", content: [{ type: "text", text: `Reply ${n}: ${"the job is held on its PR, CI is green. ".repeat(4)}` }] }))));
	write(operatorSessionsFile(join(stateDir, "sessions")), jsonl([{ at: at(SHAPE.transcript + 1), session_file: file }]));
}

function runStatus(home: string, id: string, started: string, phase: string, events: number) {
	return { phase, model: "mock/worker", session_file: join(home, LAYOUT.sessions, `${id}.jsonl`), started_at: started, last_activity_at: new Date().toISOString(),
		event_count: events, usage: { cost_usd: 1, total_tokens: 1000, input: 600, output: 400, cache_read: 0, cache_write: 0 } };
}

/** One worker event as a live run writes it: status.json rewritten, events.jsonl and the session appended. */
function workerEvent(home: string, n: number): void {
	for (let i = 0; i < SHAPE.live; i++) {
		const id = liveId(i), ts = new Date().toISOString();
		write(join(home, LAYOUT.runs, id, "status.json"), runStatus(home, id, ts, "working", n));
		appendFileSync(join(home, LAYOUT.runs, id, "events.jsonl"), jsonl([{ source: "pi", ts, type: "tool_execution_end", payload: { n } }]));
		appendFileSync(join(home, LAYOUT.sessions, `${id}.jsonl`), jsonl([{ type: "message", timestamp: ts, message: { role: "assistant", content: [{ type: "text", text: `step ${n}` }] } }]));
	}
}

/** utime + stime of `pid` in seconds and its RSS in MB (Linux /proc); null elsewhere. */
function proc(pid: number): { cpu: number; rss: number } | null {
	try {
		const fields = readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\) /s, "").split(" ");
		const hz = Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" }).trim()) || 100;
		const rss = Number(/VmRSS:\s+(\d+) kB/.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1] ?? NaN) / 1024;
		return { cpu: (Number(fields[11]) + Number(fields[12])) / hz, rss };
	} catch { return null; }
}

const p50 = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor((values.length - 1) / 2)]!;
const round = (n: number) => Math.round(n * 10) / 10;

/** Runs every metric once against a fresh seeded viewer; `idleMs` shortens the idle window (default `SHAPE.idleMs`). */
export async function runBench(t: Context, idleMs: number = SHAPE.idleMs): Promise<Results> {
	// The production refresh window, not the suite's per-change frames (tests/harness/hermetic-env.ts).
	const env = { CP_VIEWER_REFRESH_WINDOW_MS: String(REFRESH_WINDOW_MS) };
	const d = await dashboard(t, { env, seed: (stateDir, home) => seedBench(stateDir, home) });
	const page = (await d.get("/")).text;
	const asset = async (pattern: RegExp) => {
		const href = pattern.exec(page)?.[1];
		if (!href) throw new Error(`the served page names no ${pattern}`);
		const res = await fetch(`${d.origin}${href}`);
		const bytes = Buffer.from(await res.arrayBuffer());
		return [bytes.length, brotliCompressSync(bytes).length] as const;
	};
	const [js, jsBr] = await asset(/<script type="module" src="([^"]+)"/);
	const [css, cssBr] = await asset(/<link rel="stylesheet" href="([^"]+)"/);
	const jobs: number[] = [];
	let jobsBytes = 0;
	for (let i = 0; i < 5; i++) {
		const start = performance.now();
		const res = await fetch(`${d.origin}/api/jobs`);
		jobsBytes = (await res.arrayBuffer()).byteLength;
		if (res.status !== 200) throw new Error(`/api/jobs answered ${res.status}`);
		jobs.push(performance.now() - start);
	}

	const timed = async (run: () => unknown, ready: () => Promise<unknown>) => { const start = performance.now(); run(); await ready(); return performance.now() - start; };
	let tab!: Awaited<ReturnType<typeof openTab>>;
	const cold = await timed(() => {}, async () => { tab = await openTab(t, d.port, "#sessions", new Map(), undefined, {}, true); await tab.waitText(new RegExp(LAST)); });
	const dom = tab.$$("*").length;
	const opens: number[] = [], toJobs: number[] = [], toBoard: number[] = [];
	for (let i = 0; i < SHAPE.chatOpens; i++) {
		toJobs.push(await timed(() => tab.go("#jobs"), () => tab.waitText(/BENCH-LIVE-0/)));
		toBoard.push(await timed(() => tab.go("#board"), () => tab.find(".board-columns")));
		tab.go("#jobs");
		await tab.waitText(/BENCH-LIVE-0/);
		opens.push(await timed(() => tab.go("#sessions"), () => tab.waitText(new RegExp(LAST))));
	}
	tab.close();

	const idle = await openTab(t, d.port, "#sessions", new Map(), undefined, {}, true, { liveStream: true });
	await idle.waitText(new RegExp(LAST));
	await until(() => idle.openStreams(), (n) => n > 0, "the idle tab's stream");
	await new Promise((done) => setTimeout(done, 2_000)); // the open's own fetches settle before counting
	const before = { requests: idle.requests.length, refreshes: idle.streams.reduce((n, s) => n + s.data.length, 0), proc: proc(d.pid), at: performance.now() };
	let n = 0;
	const writer = setInterval(() => workerEvent(d.home, ++n), SHAPE.eventMs);
	await new Promise((done) => setTimeout(done, idleMs));
	clearInterval(writer);
	const after = { requests: idle.requests.length, refreshes: idle.streams.reduce((n, s) => n + s.data.length, 0), proc: proc(d.pid), at: performance.now() };
	idle.close();
	const minutes = (after.at - before.at) / 60_000, seconds = minutes * 60;

	return {
		cold_load_ms: round(cold), chat_open_ms: round(p50(opens)), route_jobs_ms: round(p50(toJobs)), route_board_ms: round(p50(toBoard)),
		jobs_payload_bytes: jobsBytes, jobs_ms: round(Math.min(...jobs)),
		idle_requests_per_min: round((after.requests - before.requests) / minutes), idle_refreshes_per_min: round((after.refreshes - before.refreshes) / minutes),
		viewer_cpu_pct: before.proc && after.proc ? round((after.proc.cpu - before.proc.cpu) / seconds * 100) : null,
		viewer_rss_mb: after.proc ? round(after.proc.rss) : null,
		bundle_js_bytes: js, bundle_js_br_bytes: jsBr, bundle_css_bytes: css, bundle_css_br_bytes: cssBr, transcript_dom_nodes: dom,
	};
}

/** Timing and CPU targets are local numbers; a loaded CI runner gets 2x, as viewer-endpoints-speed.test.ts does. */
const SLACK = process.env.CI ? 2 : 1;
const timing = (key: MetricKey) => METRICS[key].unit === "ms" || METRICS[key].unit === "%";

/** The gated metrics that miss their target (or were not measured), one line each; empty when all pass. */
export function gate(results: Results, keys: readonly MetricKey[]): string[] {
	return keys.flatMap((key) => {
		const target = METRICS[key].target, value = results[key];
		if (target === null) return [`${key}: no target to gate on`];
		const limit = target * (timing(key) ? SLACK : 1);
		return value !== null && value <= limit ? [] : [`${key}: ${value ?? "unmeasured"} ${METRICS[key].unit}, target ≤ ${round(limit)}`];
	});
}

/** One line per metric: value, harness baseline, 5x target and the plan's live-viewer number. */
export const report = (results: Results): string[] => (Object.keys(METRICS) as MetricKey[]).map((key) => {
	const m: Metric = METRICS[key];
	return `${key}: ${results[key] ?? "unmeasured"} ${m.unit} (baseline ${m.baseline}, target ${m.target ?? "none"}, board ${m.board ?? "n/a"}) — ${m.what}`;
});
