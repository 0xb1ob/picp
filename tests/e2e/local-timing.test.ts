import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CommandPost } from "../../src/command-post.ts";
import { DEFAULT_BUDGET_CONFIG, LAYOUT, paths } from "../../src/contracts.ts";
import { dispatchS29 } from "../harness/dispatch-s29.ts";
import { enableTreehouse, readRunEvents, readRunStatus, REPO_ROOT, routeNamed, waitFor, type ScriptStep } from "../harness/index.ts";
import { siblingFixtures } from "../harness/siblings.ts";

/** One host state; `sda` is [sectors read, sectors written, io ms]; decoys move by a different, large amount. */
interface Fx { stat: number[]; psi: [number, number, number]; load: [number, number, number]; mem: number; swapFree: number; pswp: [number, number]; sda: [number, number, number]; decoy: number }

function proc(f: Fx, omit: readonly string[] = []): Record<string, string | undefined> {
	const psi = (total: number) => `some avg10=12.00 avg60=1.00 avg300=0.50 total=${total}\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n`;
	const disk = (name: string, [r, w, io]: number[]) => `   8       0 ${name} 100 0 ${r} 50 200 0 ${w} 60 0 ${io} 110 0 0 0 0\n`;
	const files: Record<string, string> = {
		"/proc/stat": `cpu  ${f.stat.join(" ")}\n${[0, 1, 2, 3, 4, 5].map((n) => `cpu${n} 1 1 1 1 1 1 1 1 0 0\n`).join("")}intr 1\n`,
		"/proc/loadavg": `${f.load.join(" ")} 2/300 4242\n`,
		"/proc/meminfo": `MemTotal:       16000000 kB\nMemAvailable:   ${f.mem} kB\nSwapTotal:      4194304 kB\nSwapFree:       ${f.swapFree} kB\n`,
		"/proc/vmstat": `nr_free_pages 1\npswpin ${f.pswp[0]}\npswpout ${f.pswp[1]}\n`,
		"/proc/pressure/cpu": psi(f.psi[0]), "/proc/pressure/memory": psi(f.psi[1]), "/proc/pressure/io": psi(f.psi[2]),
		"/proc/diskstats": (omit.includes("sda") ? "" : disk("sda", f.sda)) + disk("sda1", [f.decoy, f.decoy * 3, f.decoy]) + disk("dm-0", [f.decoy * 7, f.decoy * 5, f.decoy * 2]),
	};
	for (const path of omit) delete files[path];
	return files;
}

const X_START: Fx = { stat: [100, 10, 40, 500, 20, 5, 5, 10, 30, 5], psi: [1_000_000, 300_000, 400_000], load: [1.5, 2, 3], mem: 8_388_608, swapFree: 3_932_160, pswp: [100, 200], sda: [1000, 2000, 300], decoy: 10_000 };
const X_END: Fx = { stat: [160, 10, 60, 560, 40, 15, 15, 30, 45, 5], psi: [1_500_000, 320_000, 500_000], load: [4.5, 5, 6], mem: 6_291_456, swapFree: 3_670_016, pswp: [106, 210], sda: [5096, 10192, 800], decoy: 900_000 };
// Y starts between X's edges with readings that would change every X value if they overwrote X's start.
const Y_START: Fx = { stat: [150, 10, 45, 505, 22, 6, 6, 12, 30, 5], psi: [1_200_000, 310_000, 450_000], load: [3, 3.5, 4], mem: 7_340_032, swapFree: 3_801_088, pswp: [103, 205], sda: [3000, 6000, 550], decoy: 400_000 };
const Y_END: Fx = { ...X_END, stat: [200, 12, 80, 600, 50, 20, 20, 40, 50, 5], psi: [2_000_000, 340_000, 600_000], decoy: 1_900_000 };

const PACKAGE = JSON.stringify({ name: "demo", private: true, scripts: { "test:one": "node hold.mjs" } });
const HOLD = "import { existsSync } from \"node:fs\";\nwhile (!existsSync(process.argv[2])) await new Promise((r) => setTimeout(r, 20));\n";

// Scenario (A6): Given an opted-in parent with controlled /proc and monotonic inputs, When two real dispatched workers
// overlap timed `npm run test:one` calls held by file barriers, Then each persisted row carries its own 2,000 ms, the
// exact host deltas for the selected disk only, and worker/command counts at both edges; an isolated probe is (1,1)
// with null-and-flagged missing counters, and a worker idle between commands counts as (2,1).
test("A6: overlapping workers persist exact elapsed, host deltas and edge counts", { timeout: 300_000 }, async (t) => {
	const b = await dispatchS29(t, { files: { "package.json": `${PACKAGE}\n`, "hold.mjs": HOLD } });
	const barriers = mkdtempSync(join(tmpdir(), "cp-timing-"));
	t.after(() => rmSync(barriers, { recursive: true, force: true }));
	writeFileSync(join(b.home, LAYOUT.budgetsFile), JSON.stringify({ ...DEFAULT_BUDGET_CONFIG, spawn_cap: 10 }));
	writeFileSync(join(b.home, LAYOUT.data, "local-timing.json"), JSON.stringify({ enabled: true, projects: { demo: "demo" }, device: "sda" }));
	let clock = 0;
	let fixture = proc(X_START);
	const post = b.ownPost(new CommandPost({ home: b.home, packageRoot: REPO_ROOT, parentEnv: { ...process.env, ...b.agent.env },
		localTiming: { readProc: (path) => fixture[path], monotonic: () => clock } }));
	const rowsFile = join(b.home, LAYOUT.state, "local-timing", "commands.jsonl");
	const rows = () => (existsSync(rowsFile) ? readFileSync(rowsFile, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>).filter((row) => row.kind === "command") : []);
	const keyOf = (id: string) => createHash("sha256").update(id).digest("hex").slice(0, 16);
	const events = (id: string) => (existsSync(join(b.home, paths.eventsFile(id))) ? readRunEvents(b.home, id) : []);
	const bash = (id: string, type: string) => waitFor(() => events(id), (seen) => seen.some((e) => e.type === type && (e.payload as { toolName?: string }).toolName === "bash"), { timeoutMs: 90_000, what: `${id} bash ${type}` });
	const settled = (id: string) => waitFor(() => readRunStatus(b.home, id), (s) => s.reported && s.phase === "idle", { timeoutMs: 90_000, what: `${id} settled after its report` });
	const start = async (name: string, steps: ScriptStep[], project = "demo") => {
		const job = await (project === "demo" ? b.ledger : post.ledger()).create({ title: name, project, delivery: "local", kind: "ship" });
		const report = { kind: "tool_calls" as const, calls: [{ name: "report_result", args: { job_id: job.id, kind: "ship", status: "blocked", summary: "Timing fixture.", blockers: ["the e2e case ends here"] } }] };
		const model = b.provider.addScript(name, [...steps, report, { kind: "text", text: "reported" }]);
		b.agent.writeModels(b.provider);
		routeNamed(b.home, [model]);
		assert.equal((await post.dispatch({ jobId: job.id, task: "Run the fixture check.", model, fetch: false })).state, "dispatched");
		return job.id;
	};
	const timed = (name: string) => ({ kind: "tool_calls" as const, calls: [{ name: "bash", args: { command: `npm run test:one -- ${join(barriers, name)}` } }] });
	const release = (name: string) => writeFileSync(join(barriers, name), "");
	const rowOf = (id: string) => rows().find((row) => row.job_key === keyOf(id));
	const counts = (row: Record<string, unknown> | undefined) => [row?.workers_start, row?.commands_start, row?.workers_end, row?.commands_end];

	clock = 10_000;
	const x = await start("x", [timed("x")]);
	await bash(x, "tool_execution_start");
	clock = 11_000;
	fixture = proc(Y_START);
	const y = await start("y", [timed("y")]);
	await bash(y, "tool_execution_start");
	clock = 12_000;
	fixture = proc(X_END);
	release("x");
	await bash(x, "tool_execution_end");
	await settled(x);
	clock = 13_000;
	fixture = proc(Y_END);
	release("y");
	await bash(y, "tool_execution_end");
	await settled(y);

	const rx = rowOf(x), ry = rowOf(y);
	assert.deepEqual([rx?.elapsed_ms, ry?.elapsed_ms], [2000, 2000]);
	assert.deepEqual(counts(rx), [1, 1, 2, 2]);
	assert.deepEqual(counts(ry), [2, 2, 1, 1]);
	assert.deepEqual({ cpus: rx?.cpus, busy: rx?.cpu_busy_pct, idle: rx?.cpu_idle_pct, iowait: rx?.cpu_iowait_pct, steal: rx?.cpu_steal_pct },
		{ cpus: 6, busy: 50, idle: 30, iowait: 10, steal: 10 });
	assert.deepEqual([rx?.cpu_psi_pct, rx?.mem_psi_pct, rx?.io_psi_pct, rx?.pressure_band, rx?.cpu_psi_avg10_start], [25, 1, 5, "10-<30", 12]);
	assert.deepEqual([rx?.load_start, rx?.load_end], [[1.5, 2, 3], [4.5, 5, 6]]);
	// KiB / 1048576 = GiB; swap used = SwapTotal - SwapFree.
	assert.deepEqual([rx?.mem_available_gib_start, rx?.mem_available_gib_end, rx?.swap_used_gib_start, rx?.swap_used_gib_end], [8, 6, 0.25, 0.5]);
	assert.deepEqual([rx?.swap_in_per_s, rx?.swap_out_per_s, rx?.swap_pages_per_s], [3, 5, 8]);
	// 512-byte sectors / 1 MiB per second over 2 s; busy = io ms / elapsed ms. sda1 and dm-0 never contribute.
	assert.deepEqual([rx?.disk_read_mib_s, rx?.disk_write_mib_s, rx?.disk_mib_s, rx?.disk_busy_pct], [1, 2, 3, 25]);
	assert.deepEqual(rx?.missing, []);
	assert.notDeepEqual(ry?.cpu_busy_pct, undefined);
	assert.notEqual(ry?.cpu_idle_pct, rx?.cpu_idle_pct, "Y's own start, not X's");
	for (const row of [rx, ry]) {
		assert.deepEqual([row?.project_alias, row?.family, row?.outcome, row?.exit_code, row?.workload, row?.workload_ordinal, row?.generation, row?.surface, row?.role, row?.driver, row?.sample_scope, row?.device],
			["demo", "test:one", "returned", null, "first", 1, 1, "worker", "implementer", "pi", "host", "sda"]);
		assert.equal(typeof row?.seq_start, "number");
		assert.ok((row?.seq_end as number) > (row?.seq_start as number));
	}

	// The isolated probe: one edge loses the selected disk and memory PSI; the call itself is unaffected.
	clock = 20_000;
	fixture = proc(X_END);
	const p = await start("p", [timed("p")]);
	await bash(p, "tool_execution_start");
	clock = 21_500;
	fixture = proc({ ...X_END, stat: Y_END.stat }, ["sda", "/proc/pressure/memory"]);
	release("p");
	await bash(p, "tool_execution_end");
	await settled(p);
	const rp = rowOf(p);
	assert.deepEqual(counts(rp), [1, 1, 1, 1], "no stale worker or command slots");
	assert.equal(rp?.elapsed_ms, 1500);
	assert.deepEqual([rp?.disk_read_mib_s, rp?.disk_write_mib_s, rp?.disk_mib_s, rp?.disk_busy_pct, rp?.mem_psi_pct], [null, null, null, null, null]);
	assert.deepEqual(rp?.missing, ["disk", "memory_psi"]);
	assert.equal(typeof rp?.cpu_busy_pct, "number");
	assert.equal(rp?.outcome, "returned");
	assert.notEqual((events(p).find((e) => e.type === "tool_execution_end" && (e.payload as { toolName?: string }).toolName === "bash")?.payload as { isError?: boolean }).isError, true);

	// A worker held between commands (its model call hangs) is active but runs no timed command.
	let unblock!: () => void;
	const hold = new Promise<void>((resolve) => (unblock = resolve));
	const w = await start("w", [{ kind: "hang", until: hold }]);
	await waitFor(() => events(w), (seen) => seen.some((e) => e.type === "agent_start"), { timeoutMs: 60_000, what: "held worker started" });
	clock = 30_000;
	const q = await start("q", [timed("q")]);
	await bash(q, "tool_execution_start");
	clock = 31_000;
	// A user-tick reset hidden by a rising total (user -100, idle +150): no share is computed and cpu is missing.
	fixture = proc({ ...X_END, stat: [100, 12, 80, 750, 50, 20, 20, 40, 50, 5] });
	release("q");
	await bash(q, "tool_execution_end");
	assert.deepEqual(counts(rowOf(q)), [2, 1, 2, 1]);
	assert.deepEqual([rowOf(q)?.cpu_busy_pct, rowOf(q)?.cpu_idle_pct], [null, null]);
	assert.ok((rowOf(q)?.missing as string[]).includes("cpu"));
	unblock();
	await settled(w);
	await settled(q);

	// A project named like an Object.prototype member is still unlisted: its call counts as load and writes no row.
	await siblingFixtures(t, b.home).cloneAs("constructor", undefined, { "package.json": `${PACKAGE}\n`, "hold.mjs": HOLD });
	const pool = enableTreehouse(post.registry.pathOf("constructor"), { maxTrees: 4 });
	t.after(() => pool.cleanup());
	clock = 40_000;
	const c = await start("c", [timed("c")], "constructor");
	await bash(c, "tool_execution_start");
	const r = await start("r", [timed("r")]);
	await bash(r, "tool_execution_start");
	clock = 41_000;
	release("r");
	await bash(r, "tool_execution_end");
	assert.deepEqual(counts(rowOf(r)), [2, 2, 2, 2], "the unlisted worker and its call count");
	release("c");
	await bash(c, "tool_execution_end");
	await settled(c);
	await settled(r);
	assert.equal(rowOf(c), undefined, "an unlisted constructor project writes no row");

	const text = readFileSync(rowsFile, "utf8");
	assert.equal(rows().length, 5, "one row per listed timed call, none for the held worker or the unlisted project");
	for (const leak of [barriers, b.home, x, y, c, "npm run", "hold.mjs", "constructor"]) assert.ok(!text.includes(leak), `row leaks ${leak}`);
	assert.equal(statSync(rowsFile).mode & 0o777, 0o600);
	assert.equal(statSync(join(b.home, LAYOUT.state, "local-timing")).mode & 0o777, 0o700);
});
