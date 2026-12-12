/**
 * Dashboard perf plan P0: the benchmark every later phase gates on (tests/harness/dashboard-bench.ts). It runs the
 * real `bin/cp-view` and the served app with no model; each phase adds its metric to GATED (or sets CP_BENCH_GATE).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { gate, METRICS, type MetricKey, report, runBench } from "../harness/dashboard-bench.ts";

/** Metrics held to their 5x target. P0 records the baseline only; each phase appends the metric it improves. */
// P1: the client snapshot cache shows a revisited route at once; P2b: the server coalesces idle refresh frames.
const GATED: MetricKey[] = ["route_board_ms", "idle_requests_per_min"];
const fromEnv = (process.env.CP_BENCH_GATE ?? "").split(",").filter(Boolean) as MetricKey[];

test("dashboard bench: every plan metric is measured through bin/cp-view and the served app; gated ones meet target", { timeout: 240_000 }, async (t) => {
	const unknown = fromEnv.filter((key) => !(key in METRICS));
	assert.deepEqual(unknown, [], `CP_BENCH_GATE names unknown metrics; known: ${Object.keys(METRICS).join(", ")}`);
	const results = await runBench(t);
	for (const line of report(results)) t.diagnostic(line);
	for (const key of ["cold_load_ms", "chat_open_ms", "route_jobs_ms", "route_board_ms", "jobs_payload_bytes", "jobs_ms", "bundle_js_bytes", "bundle_css_bytes", "transcript_dom_nodes"] as const) {
		assert.ok(Number.isFinite(results[key]) && results[key]! > 0, `${key} measured: ${results[key]}`);
	}
	// Root cause 3: live workers' writes reach an idle Chat tab as refreshes and refetches; zero means a blind bench.
	assert.ok(results.idle_refreshes_per_min! > 0 && results.idle_requests_per_min! > 0, `idle tab sees worker writes: ${JSON.stringify(results)}`);
	assert.deepEqual(gate(results, [...new Set([...GATED, ...fromEnv])]), [], "gated metrics meet their 5x target");
});
