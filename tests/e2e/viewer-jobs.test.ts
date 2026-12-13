/**
 * Behavior 18 (P18): the dashboard's Jobs, Board and Job detail data through `bin/cp-view` on a scratch home, over real
 * HTTP; rendered-UI scenarios open the served app through tests/harness/dashboard.ts.
 */
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { type TestContext, test } from "node:test";
import { isoTimestamp, LAYOUT, paths } from "../../src/contracts.ts";
import { drainFile } from "../../src/drain.ts";
import { PRODUCTION_QUOTA_RESET_ADAPTER } from "../../src/quota-reset-signal.ts";
import { PRODUCTION_QUOTA_CAPABILITY } from "../../src/viewer/quota-view.ts";
import type { BoardResponse, JobResponse, JobsResponse, JobTranscriptResponse, OverviewResponse } from "../../src/viewer/api-types.ts";
import { routeNamed, createScratchHome, git, readRunEvents, REPO_ROOT, waitFor } from "../harness/index.ts";
import { openTab, startViewer } from "../harness/dashboard.ts";
import { writeWindowPass } from "../harness/review-window.ts";
import { json, MERGE, mergedCalls, run as ciRun, SKIP, startStack } from "./landing-helpers.ts";

process.env.TZ = "UTC";
const CLOCK = pathToFileURL(resolve(import.meta.dirname, "../harness/process-clock.ts")).href;
const HOUR = 3_600_000;
const http = globalThis.fetch.bind(globalThis);
/** The viewer's clock reads noon UTC today (tests/harness/process-clock.ts), so "today" never straddles midnight. */
const NOON = Date.parse(`${new Date().toISOString().slice(0, 10)}T12:00:00Z`);
/** ISO time `minutes` before the viewer's noon. */
const iso = (minutes: number) => new Date(NOON - minutes * 60_000).toISOString();

const freePort = (): Promise<number> => new Promise((done) => {
	const probe = createServer().listen(0, "127.0.0.1", () => {
		const { port } = probe.address() as { port: number };
		probe.close(() => done(port));
	});
});

/** A scratch home's files: `put` writes JSON (or a string) under the home; `run` names a run file. */
function seed(home: string) {
	const put = (file: string, value: unknown) => {
		const path = join(home, file);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(`${path}.tmp`, typeof value === "string" ? value : JSON.stringify(value));
		renameSync(`${path}.tmp`, path);
	};
	return {
		put,
		run: (id: string, file: string) => join(LAYOUT.runs, id, file),
		ledger: (jobs: object[]) => put(".pi-command-post/jobs.json", { jobs }),
		fleet: (jobs: object[]) => put(LAYOUT.fleetFile, { jobs }),
		grant: (id: string, status: string, extra: object = {}) => put(join(LAYOUT.mandates, `${id}.json`), {
			id, status, issued_at: iso(180), expiry: "2099-01-01T00:00:00Z", projects: ["demo"], objective: `${id} objective`, spend_cap: { usd: 20, tokens: 10000 }, ...extra,
		}),
		events: (id: string, list: object[]) => put(join(LAYOUT.runs, id, "events.jsonl"), list.map((e) => JSON.stringify({ source: "cp", job_id: id, ts: iso(30), ...e })).join("\n") + "\n"),
	};
}
type Seed = ReturnType<typeof seed>;

/**
 * `bin/cp-view` on a fresh scratch home seeded by `prepare`, its clock at NOON until `clock(ms)` moves it on;
 * given a path instead, it serves that live home on real time and leaves its cleanup to the owner.
 */
async function viewer(t: TestContext, prepare: ((s: Seed, home: string) => void) | string, env: Record<string, string> = {}) {
	const live = typeof prepare === "string";
	const home = live ? { path: prepare, cleanup: () => {} } : createScratchHome();
	const s = seed(home.path);
	if (!live) prepare(s, home.path);
	const clockFile = join(home.path, "clock-offset-ms");
	const clock = (shift = 0) => writeFileSync(clockFile, String(live ? shift : NOON + shift - Date.now()));
	clock();
	const views: Array<{ view: ChildProcess; exited: Promise<void> }> = [];
	t.after(async () => {
		for (const { view } of views) if (view.exitCode === null && view.signalCode === null) view.kill("SIGTERM");
		await Promise.all(views.map((v) => v.exited));
		home.cleanup();
	});
	let base = "";
	for (let attempt = 1; !base; attempt++) {
		const port = await freePort();
		const view: ChildProcess = spawn(join(REPO_ROOT, "bin/cp-view"), ["--home", home.path, "--host", "127.0.0.1", "--port", String(port)], {
			env: { PATH: process.env.PATH ?? "", HOME: home.path, CP_HOME: home.path, TZ: "UTC", CP_TEST_CLOCK_FILE: clockFile, NODE_OPTIONS: `--import ${CLOCK}`, ...env },
			stdio: ["ignore", "pipe", "pipe"],
		});
		let output = "";
		view.stdout!.on("data", (chunk) => (output += chunk));
		view.stderr!.on("data", (chunk) => (output += chunk));
		views.push({ view, exited: new Promise<void>((done) => view.once("exit", () => done())) });
		// Another server can take the freed port first (as in tests/harness/dashboard.ts): only this home's identity
		// counts, and our EADDRINUSE exit retries on a new port.
		const ours = () => http(`http://127.0.0.1:${port}/api/identity`, { signal: AbortSignal.timeout(5_000) }).then((r) => r.json() as Promise<{ home?: string }>)
			.then((b) => { try { return !!b.home && realpathSync(b.home) === realpathSync(home.path); } catch { return false; } }, () => false);
		for (const end = Date.now() + 60_000; ; await new Promise((done) => setTimeout(done, 100))) {
			if (view.exitCode !== null || view.signalCode !== null) {
				if (attempt < 3) break;
				throw new Error(`cp-view exited before serving, ${attempt} ports tried\n${output}`);
			}
			if (await ours()) { base = `http://127.0.0.1:${port}`; break; }
			if (Date.now() > end) throw new Error(`cp-view never answered on ${port}\n${output}`);
		}
	}
	const get = (path: string, init?: RequestInit) => http(`${base}${path}`, init);
	const json = async <T>(path: string): Promise<T> => {
		const reply = await get(path);
		assert.equal(reply.status, 200, `${path}: ${reply.status}`);
		return await reply.json() as T;
	};
	return { home: home.path, base, get, json, clock, ...s };
}

/** Every file under `dir`, as names and base64 bytes: the viewer must leave a home exactly as it found it. */
const snapshot = (dir: string): unknown => readdirSync(dir, { withFileTypes: true }).map((e) => [e.name, e.isDirectory() ? snapshot(join(dir, e.name)) : readFileSync(join(dir, e.name)).toString("base64")]);
const pick = <T extends { id: string }>(rows: T[], id: string): T => {
	const row = rows.find((r) => r.id === id);
	assert.ok(row, `no row ${id} in ${rows.map((r) => r.id).join(",")}`);
	return row;
};

test("P18-jobs-api: /api/jobs, /api/job/<id>, its run log and /api/board join the ledger with observed phases and write nothing", { timeout: 120_000 }, async (t) => {
	const head = "a".repeat(40);
	let home = "";
	const v = await viewer(t, (s, dir) => {
		home = dir;
		const entries = ["queued", "working", "launching", "held", "done", "failed", "old"].map((id) => ({
			id: `cp-${id}`, title: `Title ${id}`, status: id === "done" || id === "old" ? "closed" : "open", labels: ["project:demo", "kind:ship"],
			blocked_by: id === "queued" ? ["cp-working"] : [], closed_at: id === "old" ? "2020-01-01T00:00:00Z" : iso(5),
		}));
		s.ledger(entries);
		s.fleet(entries.filter((j) => j.id !== "cp-queued").map((j) => ({
			job_id: j.id, project: "demo", kind: "ship", phase: j.id === "cp-working" || j.id === "cp-launching" ? "waiting" : j.id === "cp-old" ? "done" : j.id.slice(3),
			dispatched_at: iso(60), closed_at: j.id === "cp-old" ? "2020-01-01T00:00:00Z" : iso(5),
		})));
		s.put(s.run("cp-working", "status.json"), { phase: "working", started_at: iso(60) });
		s.put(s.run("cp-launching", "status.json"), { phase: "starting", started_at: iso(60) });
		s.put(join(LAYOUT.projects, "demo/report ?&.md"), "Recorded artifact");
		s.put(s.run("cp-held", "envelope.json"), { envelope: { head_sha: head, summary: `\n  ${"x".repeat(100)}\nsecond line`, artifact_path: join(dir, LAYOUT.projects, "demo/report ?&.md") } });
		s.put(LAYOUT.ciWatchFile, { jobs: [{ job_id: "cp-held", head_sha: head, last_ci: "red" }] });
		s.put(s.run("cp-held", "review-1.json"), { head_sha: "b".repeat(40), verdict: "pass", diff_stat: { truncated: false } });
		s.put(s.run("cp-held", "events.jsonl"), [
			{ source: "cp", job_id: "cp-held", ts: iso(30), type: "spawned", payload: { model: "test-model", secret: "not-for-the-api" } },
			{ source: "pi", ts: iso(29), type: "message_update", payload: { text: "private prompt" } },
		].map((e) => JSON.stringify(e)).join("\n") + "\n");
		s.grant("md-active", "active", { objective: "Active goal", job_ids: ["cp-working", "cp-held", "cp-queued", "cp-launching"] });
		s.grant("md-paused", "paused", { objective: "Paused goal", job_ids: ["cp-failed", "cp-done"] });
	});
	const before = snapshot(home);
	const data = await v.json<JobsResponse>("/api/jobs");
	assert.deepEqual(data.jobs.map((j) => [j.id, j.phase]).sort(), [["cp-done", "done"], ["cp-failed", "failed"], ["cp-held", "held"], ["cp-launching", "launching"], ["cp-old", "done"], ["cp-queued", "queued"], ["cp-working", "working"]]);
	assert.equal(pick(data.jobs, "cp-old").finished_today, false);
	assert.equal(pick(data.jobs, "cp-held").summary, `${"x".repeat(79)}…`, "first non-empty line, 80 chars");
	assert.equal(pick(data.jobs, "cp-working").summary, null);
	assert.equal(pick(data.jobs, "cp-held").review, null, "a review on another head is not this head's review");
	const detail = await v.json<JobResponse>("/api/job/cp-held");
	assert.equal(detail.job.ci, "red");
	assert.equal(detail.timeline[0]?.label, "Spawned");
	assert.doesNotMatch(JSON.stringify(detail), /not-for-the-api|private prompt/);
	assert.equal(detail.files_href, "/#files?root=project%3Ademo&path=");
	assert.equal(detail.artifact_href, "/#files?root=project%3Ademo&path=report+%3F%26.md");
	const log = await v.get("/api/job/cp-held/events");
	assert.equal(log.status, 200);
	assert.match(log.headers.get("content-type") ?? "", /text\/plain/);
	assert.match(await log.text(), /spawned/);
	assert.equal((await v.get("/api/job/cp-queued/events")).status, 404, "a job with no run has no run log");
	assert.equal((await v.get("/api/job/cp-queued")).status, 200, "a ledger-only job still has a detail page");
	for (const id of ["cp-missing", "%2e%2e%2fsecret", "%E0"]) assert.equal((await v.get(`/api/job/${id}`)).status, 404, id);
	const board = await v.json<BoardResponse>("/api/board");
	assert.deepEqual(board.columns.map((c) => c.key), ["queued", "launching", "working", "waiting", "held", "awaiting_merge", "done", "failed"]);
	assert.equal(board.lanes.find((l) => l.id === "md-paused")?.active, false);
	assert.equal(board.jobs.some((j) => j.id === "cp-old"), false, "an old landed job is not on the board");
	const stream = await v.get("/api/stream?view=jobs");
	assert.equal(stream.status, 200);
	await stream.body?.cancel();
	assert.deepEqual(snapshot(home), before, "the viewer wrote nothing under the home");
});

test("P18-job-facts: Job detail's facts — CI, review, failure, asks, receipts, skills, routing, reports, summary — read only what was recorded", { timeout: 120_000 }, async (t) => {
	const head = "c".repeat(40), sha = "e".repeat(40);
	const mr = "https://gitlab.com/group/sub/repo/-/merge_requests/7", open = "https://git.example.test/code/team/app/-/merge_requests/3";
	const routing = { scope: "S", risk: "low", provenance: { scope: "explicit", risk: "defaulted" }, rule: "fleet rule", reasons: ["fleet reason"] };
	const closed = ["cp-green", "cp-none", "cp-stale", "cp-gl", "cp-cred", "cp-http", "cp-pass", "cp-equiv", "cp-bare", "cp-events", "cp-fleet", "cp-partial", "cp-empty", "cp-report", "cp-long", "cp-fit"];
	const v = await viewer(t, (s, dir) => {
		s.ledger([
			...closed.map((id) => ({ id, title: id, status: "closed", closed_at: iso(5), labels: ["project:demo", "kind:ship"] })),
			...["cp-open", "cp-gh", "cp-skilled", "cp-plain", "cp-noreport"].map((id) => ({ id, title: id, status: "open", labels: ["project:demo", "kind:ship"] })),
			{ id: "cp-tone", title: "Tone", status: "in_progress", labels: ["project:demo"] },
		]);
		const done = (job_id: string, over: object = {}) => ({ job_id, project: "demo", kind: "ship", phase: "done", dispatched_at: iso(60), closed_at: iso(5), ...over });
		const held = (job_id: string, over: object = {}) => ({ job_id, project: "demo", kind: "ship", phase: "held", dispatched_at: iso(60), ...over });
		const receipt = (url: string) => [{ kind: "pr", status: "open", title: "MR", url }];
		s.fleet([
			{ job_id: "cp-a", project: "demo", phase: "failed", failure: { class: "wall_clock", message: "Wall clock limit", at: iso(60) } },
			...["cp-green", "cp-none", "cp-stale", "cp-pass", "cp-equiv", "cp-bare", "cp-long", "cp-fit"].map((id) => done(id)),
			done("cp-gl", { receipts: receipt(mr) }), held("cp-open", { receipts: receipt(open) }),
			held("cp-cred", { receipts: receipt("https://user:token@gitlab.com/g/r/-/merge_requests/1") }),
			held("cp-http", { receipts: receipt("http://gitlab.com/g/r/-/merge_requests/1") }), held("cp-gh", { receipts: receipt("https://github.com/acme/repo/pull/9") }),
			held("cp-skilled", { skills: [{ name: "tdd-x", dir: "/skills/tdd-x" }, { name: "lint-y", dir: "/skills/lint-y" }] }), held("cp-plain"),
			...["cp-events", "cp-fleet", "cp-partial", "cp-empty"].map((id) => done(id, { routing: id === "cp-empty" ? {} : id === "cp-partial" ? { risk: "high", provenance: { risk: "inferred" } } : routing })),
		]);
		// cp-a: two hours of wall clock up to its failure, real CI and review events, a torn last line, an escalation ask.
		s.put(s.run("cp-a", "status.json"), { started_at: iso(180) });
		s.put(s.run("cp-a", "events.jsonl"), [
			{ source: "cp", ts: iso(60), type: "ci_observed", payload: { event: "ci_failed", reason: "Test failure" } },
			{ source: "cp", ts: iso(60), type: "review_decided", payload: { attempt: 5, verdict: "revise" } },
		].map((e) => JSON.stringify(e)).join("\n") + "\n{\"partial\":");
		s.put(LAYOUT.escalationsFile, { items: [{ id: "es-a", status: "open", question: "Continue?", created_at: iso(60), job_ids: ["cp-a"] }] });
		s.put(join(LAYOUT.state, "operator/asks.jsonl"), JSON.stringify({ type: "open", id: "ask-ab", project: "demo", created_at: iso(60), question: "Continue?", options: [{ label: "Keep", consequence: "Paused" }], recommendation: "Keep", source_escalation: "es-a" }) + "\n");
		// CI facts after ci-watch pruned the row: green on this head, merged with no run, green on another head.
		for (const id of ["cp-green", "cp-none", "cp-stale", "cp-gl", "cp-pass", "cp-equiv", "cp-bare"]) s.put(s.run(id, "envelope.json"), { envelope: { head_sha: head } });
		const ci = (event: string, at = head) => ({ type: "ci_observed", payload: { event, head_sha: at } });
		s.events("cp-green", [ci("ci_green"), ci("pr_merged")]);
		s.events("cp-none", [ci("pr_merged")]);
		s.events("cp-stale", [ci("ci_green", "d".repeat(40))]);
		s.put(s.run("cp-gl", "merge.json"), { job_id: "cp-gl", pr_url: mr, merge_commit_sha: sha, head_sha: head, merged_at: iso(5), forge: { provider: "gitlab" } });
		s.put(s.run("cp-cred", "merge.json"), { job_id: "cp-cred", pr_url: "https://user:token@gitlab.com/g/r/-/merge_requests/1", merge_commit_sha: sha, merged_at: iso(5) });
		s.put(s.run("cp-pass", "review-1.json"), { head_sha: head, verdict: "pass", decided_at: iso(10), diff_stat: { truncated: false } });
		s.put(s.run("cp-equiv", `review-equivalent-${head}.json`), { head_sha: head, verdict: "pass", decided_at: iso(10), diff_stat: { truncated: false } });
		s.events("cp-tone", [{ type: "failure", payload: { reason: "Provider/model 503" } }, { type: "ci_observed", payload: { event: "ci_failed", reason: "Test failure" } }, { type: "ci_observed", payload: { event: "ci_green" } }]);
		const selected = { scope: "L", risk: "low", provenance: { scope: "inferred", risk: "explicit", secret: "private" }, rule: "latest rule", reasons: ["latest reason", 123], secret: "not-for-the-api",
			model: "openai/gpt-6.3-astra", driver: "pi", chosen_as: "failover", chosen_reason: "availability" };
		s.put(s.run("cp-events", "events.jsonl"), [[iso(30), selected], [iso(90), routing]].map(([ts, payload]) => JSON.stringify({ source: "cp", job_id: "cp-events", ts, type: "routing_resolved", payload })).join("\n") + "\n");
		const board = (slug: string, job_ids: string[], created_at: string) => s.put(join(LAYOUT.state, "boards", slug, "board.json"), { title: slug, job_ids, created_at });
		for (const [slug, ids, at] of [["old", ["cp-report"], 500], ["new", ["cp-report"], 400], ["shared", ["cp-report", "cp-other"], 300], ["unrelated", ["cp-report-extra"], 200], ["unassigned", [], 100]] as const) {
			board(slug, [...ids], iso(at));
			mkdirSync(join(dir, LAYOUT.state, "boards", slug, "site"), { recursive: true });
		}
		s.put(s.run("cp-long", "envelope.json"), { envelope: { summary: `\n${"y".repeat(700)}\nsecond` } });
		s.put(s.run("cp-fit", "envelope.json"), { envelope: { summary: "z".repeat(600) } });
	});
	const job = async (id: string) => (await v.json<JobResponse>(`/api/job/${id}`)).job;
	const a = await v.json<JobResponse>("/api/job/cp-a");
	assert.deepEqual([a.job.finished_today, a.job.failure, a.job.elapsed_seconds], [true, "Wall clock limit", 7200]);
	assert.deepEqual(a.timeline.map((e) => [e.label, e.tone]), [["CI red", "red"], ["Review 5 · changes requested", "neutral"]], "the torn last line is skipped");
	assert.equal(a.asks[0]?.id, "ask-ab", "the escalation's ask joins the job");
	assert.deepEqual(a.questions, []);
	assert.equal((await v.get("/api/job/..%2Fbad/events")).status, 404);
	v.clock(10 * 60_000);
	assert.equal((await job("cp-a")).elapsed_seconds, 7200, "a failed job's clock stops at its failure");
	v.clock();
	assert.equal((await job("cp-green")).ci, "green");
	assert.equal((await job("cp-none")).ci, null, "no CI run recorded: still not run yet");
	assert.equal((await job("cp-stale")).ci, null, "a green run on another head is not this head's CI");
	const rows = (await v.json<JobsResponse>("/api/jobs")).jobs;
	const gl = pick(rows, "cp-gl");
	assert.deepEqual([gl.pr_url, gl.pr_status, gl.merge_sha, gl.head], [mr, "merged", sha, head]);
	assert.equal((await job("cp-gl")).pr_url, mr);
	assert.deepEqual([pick(rows, "cp-open").pr_url, pick(rows, "cp-open").pr_status], [open, "open"], "a custom-host MR link shows before it merges");
	for (const id of ["cp-cred", "cp-http"]) assert.deepEqual([pick(rows, id).pr_url, pick(rows, id).pr_status, pick(rows, id).merge_sha], [null, null, null], id);
	assert.equal(pick(rows, "cp-gh").pr_url, "https://github.com/acme/repo/pull/9", "GitHub links are unchanged");
	assert.doesNotMatch(JSON.stringify(rows), /token@/);
	assert.deepEqual((await job("cp-skilled")).skills, ["tdd-x", "lint-y"], "names only, never a dir");
	assert.equal("skills" in await job("cp-plain"), false);
	for (const [id, review, attempts] of [["cp-pass", "pass", 1], ["cp-equiv", "pass", 0], ["cp-bare", null, 0]] as const) {
		const row = await job(id);
		assert.deepEqual([row.review, row.review_attempts], [review, attempts], id);
	}
	const tone = await v.json<JobResponse>("/api/job/cp-tone");
	assert.deepEqual(tone.timeline.map((e) => [e.label, e.tone]), [["Failed", "neutral"], ["CI red", "red"], ["CI green", "green"]], "provider failures are neutral; only ci_failed is red");
	// cp-nxpu A8: the chosen-as pair, model and CLI reach the facts; a legacy record (cp-fleet below) carries none of them.
	assert.deepEqual(pick(rows, "cp-events").routing_facts, { scope: "L", risk: "low", provenance: { scope: "inferred", risk: "explicit" }, rule: "latest rule", reasons: ["latest reason"],
		model: "openai/gpt-6.3-astra", driver: "pi", chosen_as: "failover", chosen_reason: "availability" });
	assert.equal(pick(rows, "cp-events").routing, "scope:L (inferred) · risk:low (explicit) · latest rule · latest reason");
	assert.deepEqual(pick(rows, "cp-fleet").routing_facts, routing);
	assert.deepEqual(pick(rows, "cp-partial").routing_facts, { scope: null, risk: "high", provenance: { scope: null, risk: "inferred" }, rule: null, reasons: [] });
	assert.deepEqual([pick(rows, "cp-empty").routing_facts, pick(rows, "cp-empty").routing], [null, null]);
	assert.doesNotMatch(JSON.stringify(rows), /not-for-the-api|private/);
	assert.deepEqual((await v.json<JobResponse>("/api/job/cp-report")).reports.map((r) => [r.slug, r.href]), [["shared", "/boards/shared/"], ["new", "/boards/new/"]]);
	assert.deepEqual((await v.json<JobResponse>("/api/job/cp-noreport")).reports, []);
	assert.equal((await v.get("/api/job/cp-missing")).status, 404);
	const long = (await job("cp-long")).summary!;
	assert.deepEqual([long.length, long], [600, `${"y".repeat(599)}…`]);
	assert.equal((await job("cp-fit")).summary, "z".repeat(600), "exactly 600 is not cut");
	assert.equal(pick(rows, "cp-long").summary, `${"y".repeat(79)}…`, "the list keeps 80");
	// A live job exposes the same routing fields as a finished one.
	v.fleet([{ job_id: "cp-live", project: "demo", phase: "held", routing }]);
	const live = pick((await v.json<JobsResponse>("/api/jobs")).jobs, "cp-live");
	assert.equal(live.routing, "scope:S (explicit) · risk:low (defaulted) · fleet rule · fleet reason");
	assert.deepEqual(live.routing_facts, routing);
	// Corrupt sources are named, never silently empty.
	const broken = await viewer(t, (s) => {
		s.put(".pi-command-post/jobs.json", "{bad");
		s.put(join(LAYOUT.mandates, "md-bad.json"), "{bad");
	});
	assert.ok((await broken.json<JobsResponse>("/api/jobs")).warnings.some((w) => w.section === "ledger"));
	assert.equal((await broken.json<BoardResponse>("/api/board")).stranded_count, null);
});

/** The QA mandate fixture (cp-6fis): dispatch-recorded, run-recorded and legacy grants, one paused, one uncovered. */
function qaFixture(s: Seed) {
	const at = iso(120);
	s.fleet([
		{ job_id: "cp-recorded", mandate_id: "md-original", project: "demo", phase: "held", dispatched_at: at }, { job_id: "cp-run", project: "demo", phase: "held", dispatched_at: at },
		{ job_id: "cp-legacy", project: "demo", phase: "held", dispatched_at: at }, { job_id: "cp-uncovered", project: "other", phase: "held", dispatched_at: at },
		{ job_id: "cp-paused", mandate_id: "md-paused", project: "demo", phase: "held", dispatched_at: at },
	]);
	s.events("cp-run", [{ type: "spawned", ts: at, payload: { mandate_id: "md-original" } }]);
	const grant = (id: string, status: string, extra: object = {}) => s.grant(id, status, { expiry: iso(-240), spend_cap: { usd: 10, tokens: 1000 }, ...extra });
	grant("md-original", "active", { job_ids: ["cp-recorded", "cp-run", "cp-legacy"] });
	grant("md-paused", "paused", { job_ids: ["cp-paused"] });
	grant("md-new", "active", { issued_at: iso(60), job_ids: ["cp-recorded", "cp-run", "cp-legacy"] });
	grant("md-revoked", "revoked", { issued_at: iso(30) });
	grant("md-expired", "expired", { projects: ["other"], expiry: iso(60) });
	grant("md-empty", "active", { job_ids: ["cp-nobody"] });
	s.put(LAYOUT.escalationsFile, { items: [{ id: "es-open", status: "open", kind: "final_fix", question: "Final-fix approval open", created_at: at, job_ids: ["cp-recorded"] }] });
	return grant;
}

test("P18-lanes: a job's grant is its dispatch provenance, and Board lanes close, hide and keep work by the Map's rules", { timeout: 180_000 }, async (t) => {
	const mandate = async (v: Awaited<ReturnType<typeof viewer>>, id: string) => (await v.json<JobResponse>(`/api/job/${id}`)).job.mandate_id;
	// Dispatch provenance beats later grants; an uncovered job stays on the board.
	const qa = await viewer(t, (s) => void qaFixture(s));
	const list = (await qa.json<JobsResponse>("/api/jobs")).jobs;
	for (const id of ["cp-recorded", "cp-run", "cp-legacy"]) assert.equal(pick(list, id).mandate_id, "md-original", id);
	assert.equal(await mandate(qa, "cp-recorded"), "md-original");
	assert.equal(pick(list, "cp-uncovered").mandate_id, null);
	const qaBoard = await qa.json<BoardResponse>("/api/board");
	assert.equal(qaBoard.jobs.length, 5);
	assert.deepEqual(qaBoard.lanes.map((l) => l.id), ["md-original", "unassigned", "md-paused"]);
	// Legacy job-scoped grants keep their dispatch history after expiry or revocation.
	const legacy = await viewer(t, (s) => {
		const grant = qaFixture(s);
		s.fleet([
			{ job_id: "cp-iu4n", project: "demo", phase: "held", dispatched_at: iso(123.35) }, { job_id: "cp-expired", project: "demo", phase: "held", dispatched_at: iso(120) },
			{ job_id: "cp-before", project: "demo", phase: "held", dispatched_at: iso(120) }, { job_id: "cp-queued", project: "demo", phase: "queued" },
		]);
		grant("md-33e95b", "revoked", { issued_at: iso(123.67), job_ids: ["cp-iu4n"], revoked_at: iso(6.73) });
		grant("md-ba09b7", "revoked", { issued_at: iso(121.25), job_ids: ["cp-iu4n"], revoked_at: iso(120.92) });
		grant("md-history", "expired", { job_ids: ["cp-expired", "cp-queued"], expiry: iso(60) });
		grant("md-before", "revoked", { job_ids: ["cp-before"], revoked_at: iso(150) });
	});
	const legacyJobs = (await legacy.json<JobsResponse>("/api/jobs")).jobs;
	assert.equal(pick(legacyJobs, "cp-iu4n").mandate_id, "md-33e95b");
	assert.equal(await mandate(legacy, "cp-iu4n"), "md-33e95b");
	assert.equal(pick(legacyJobs, "cp-expired").mandate_id, "md-history");
	for (const id of ["cp-before", "cp-queued"]) assert.equal(pick(legacyJobs, id).mandate_id, null, id);
	const legacyBoard = await legacy.json<BoardResponse>("/api/board");
	assert.equal(legacyBoard.jobs.length, 4);
	assert.equal(pick(legacyBoard.jobs, "cp-iu4n").mandate_id, "md-33e95b");
	assert.ok(legacyBoard.jobs.every((j) => j.board_lane_id === "unassigned"));
	assert.deepEqual(legacyBoard.lanes.map((l) => l.id), ["unassigned"]);
	// Missing and historical recorded grants stay attached without hiding jobs.
	const history = await viewer(t, (s) => {
		const grant = qaFixture(s);
		grant("md-broad", "active");
		grant("md-old", "revoked", { revoked_at: iso(25 * 60) });
		grant("md-closed", "revoked", { revoked_at: iso(60) });
		s.fleet([
			{ job_id: "cp-missing", project: "demo", phase: "held", mandate_id: "md-missing", dispatched_at: iso(120) }, { job_id: "cp-status", project: "demo", phase: "held", dispatched_at: iso(120) },
			{ job_id: "cp-old", project: "demo", phase: "held", mandate_id: "md-old", dispatched_at: iso(120) },
			{ job_id: "cp-closed", project: "demo", phase: "done", mandate_id: "md-closed", dispatched_at: iso(120), closed_at: iso(60) },
			{ job_id: "cp-revoked", project: "demo", phase: "held", mandate_id: "md-closed", dispatched_at: iso(120) },
		]);
		s.put(s.run("cp-status", "status.json"), { mandate_id: "md-original" });
	});
	const historyJobs = (await history.json<JobsResponse>("/api/jobs")).jobs;
	assert.equal(pick(historyJobs, "cp-missing").mandate_id, "md-missing");
	assert.equal(pick(historyJobs, "cp-status").mandate_id, "md-original");
	assert.equal(await mandate(history, "cp-old"), "md-old");
	const historyBoard = await history.json<BoardResponse>("/api/board");
	assert.equal(historyBoard.jobs.length, 5);
	for (const id of ["cp-old", "cp-missing", "cp-revoked"]) assert.equal(pick(historyBoard.jobs, id).board_lane_id, "unassigned", id);
	assert.equal(pick(historyBoard.jobs, "cp-closed").board_lane_id, "md-closed");
	assert.deepEqual(historyBoard.lanes.map((l) => l.id), ["md-original", "unassigned", "md-closed"]);
	assert.deepEqual(historyBoard.hidden_mandates.map((m) => m.id).sort(), ["md-old", "md-revoked"], "revoked non-lanes are offered; the revoked-today md-closed lane is not");
	assert.equal(historyBoard.hidden_mandates[0]?.status, "revoked");
	assert.equal(historyBoard.revoked_hidden, 2);
	// A grant closed by its mission end (answered close, revoked today) is a closed lane, not a revoked one.
	const ended = await viewer(t, (s) => {
		const grant = qaFixture(s);
		grant("md-auto", "revoked", { job_ids: ["cp-auto"], revoked_at: iso(60) });
		s.fleet([{ job_id: "cp-auto", project: "demo", phase: "held", mandate_id: "md-auto", dispatched_at: iso(120) }]);
		s.put(LAYOUT.escalationsFile, { items: [{ id: "es-auto", mandate_id: "md-auto", kind: "mission_end", status: "answered", answer: "close", answered_by: "mandate:md-auto", answered_at: iso(60), options: [{ id: "close", label: "close the mandate" }] }] });
	});
	const endedBoard = await ended.json<BoardResponse>("/api/board");
	assert.deepEqual(endedBoard.lanes.map((l) => [l.id, l.status]), [["md-auto", "closed"]]);
	assert.equal(pick(endedBoard.jobs, "cp-auto").board_lane_id, "md-auto");
	// Audit P2 #10/#11: a held or landed job's old failure is history; a lane whose named jobs all closed is closed.
	const failure = { class: "model_call_failed", message: "503 upstream", at: iso(1) };
	const audit = await viewer(t, (s) => {
		s.ledger([
			{ id: "cp-held", title: "Held", status: "in_progress", labels: ["project:demo", "kind:ship"] },
			{ id: "cp-shut", title: "Shut", status: "closed", closed_at: iso(1), labels: ["project:demo", "kind:ship"] },
			{ id: "cp-live", title: "Live", status: "in_progress", labels: ["project:demo", "kind:ship"] },
		]);
		s.fleet([
			{ job_id: "cp-held", project: "demo", kind: "ship", phase: "held", dispatched_at: iso(1), failure },
			{ job_id: "cp-shut", project: "demo", kind: "ship", phase: "done", dispatched_at: iso(1), closed_at: iso(1), failure },
			{ job_id: "cp-live", project: "demo", kind: "ship", phase: "held", dispatched_at: iso(1) },
		]);
		s.put(s.run("cp-held", "status.json"), { phase: "idle", started_at: iso(1), failure });
		s.grant("md-done", "active", { issued_at: iso(1), objective: "md-done", job_ids: ["cp-shut"] });
		s.grant("md-open", "active", { issued_at: iso(1), objective: "md-open", job_ids: ["cp-live", "cp-held"] });
	});
	const auditJobs = (await audit.json<JobsResponse>("/api/jobs")).jobs;
	assert.equal(pick(auditJobs, "cp-held").failure, null, "a held job's old failure is history");
	assert.equal(pick(auditJobs, "cp-shut").failure, null, "a landed job's old failure is history");
	assert.equal((await audit.json<JobResponse>("/api/job/cp-held")).job.failure, null);
	const auditBoard = await audit.json<BoardResponse>("/api/board");
	assert.deepEqual(auditBoard.lanes.map((l) => [l.id, l.status, l.active]), [["md-open", "active", true], ["md-done", "closed", false]], "closed, sorted below active");
	assert.equal(pick(auditBoard.jobs, "cp-shut").board_lane_id, "md-done", "a closed lane keeps its landed job");
	audit.grant("md-gone", "revoked", { issued_at: iso(1), revoked_at: iso(6 * 24 * 60), objective: "Old work", spend_cap: { usd: 1 } });
	const withGone = await audit.json<BoardResponse>("/api/board");
	assert.deepEqual(withGone.hidden_mandates, [{ id: "md-gone", status: "revoked", objective: "Old work" }], "a revoked non-lane is offered; lanes are not");
	assert.equal(withGone.revoked_hidden, 1);
	audit.fleet([{ job_id: "cp-held", project: "demo", kind: "ship", phase: "failed", dispatched_at: iso(1), failure }]);
	assert.equal(pick((await audit.json<JobsResponse>("/api/jobs")).jobs, "cp-held").failure, "503 upstream", "a failed job still shows its failure");
});

test("P18-transcript: /api/job/<id>/transcript reads only a recorded session under state/sessions, windowed, and detail keeps stored text", { timeout: 120_000 }, async (t) => {
	const line = (role: string, content: unknown, i: number) => JSON.stringify({ type: "message", timestamp: iso(60 - i / 60), message: { role, content } });
	const ids = ["cp-done", "cp-small", "cp-gone", "cp-outside", "cp-script", "cp-native", "cp-native-outside", "cp-native-txt"];
	const v = await viewer(t, (s, dir) => {
		const session = (name: string) => join(dir, LAYOUT.state, "sessions", `${name}.jsonl`);
		s.put(join(LAYOUT.state, "sessions/cp-done.jsonl"), [line("user", "The brief", 0), ...Array.from({ length: 400 }, (_, i) => line("assistant", [{ type: "text", text: `step ${i}` }], i + 1))].join("\n") + "\n");
		s.put(join(LAYOUT.state, "sessions/cp-small.jsonl"), [line("user", "Small brief", 0), line("assistant", [{ type: "text", text: "hello" }], 1)].join("\n") + "\n");
		s.put(join(LAYOUT.state, "sessions/native/cp-native.jsonl"), [line("user", "Native brief", 0), line("assistant", [{ type: "text", text: "native hello" }], 1)].join("\n") + "\n");
		s.put(join(LAYOUT.state, "sessions/native/cp-native.txt"), line("user", "secret", 0) + "\n");
		s.put("outside.jsonl", line("user", "secret", 0) + "\n");
		s.ledger([...ids, "cp-ledger-only"].map((id) => ({ id, title: id, status: "closed", closed_at: iso(5), labels: ["project:demo", "kind:ship"], ...(id === "cp-done" ? { description: "Why this  job exists\nSecond line" } : {}) })));
		s.fleet(ids.map((job_id) => ({ job_id, project: "demo", kind: "ship", phase: "done", dispatched_at: iso(60), closed_at: iso(5), ...(job_id === "cp-script" ? { executor: "script" } : {}), ...(job_id.startsWith("cp-native") ? { worker: { driver: "claude", session_file: session("cp-small") } } : {}) })));
		for (const [id, file] of [["cp-done", session("cp-done")], ["cp-small", session("cp-small")], ["cp-gone", session("missing")], ["cp-outside", join(dir, "outside.jsonl")]] as const) s.put(s.run(id, "status.json"), { session_file: file });
		// A native job reads only its recorded transcript_file, never its session_file, and only a .jsonl under sessions/.
		for (const [id, file] of [["cp-native", "native/cp-native.jsonl"], ["cp-native-outside", "../../outside.jsonl"], ["cp-native-txt", "native/cp-native.txt"]] as const) {
			s.put(s.run(id, "status.json"), { session_file: session("cp-small"), transcript_file: join(dir, LAYOUT.state, "sessions", file) });
		}
		s.grant("md-a", "active", { objective: "Goal  A\nline two", job_ids: ["cp-done"], spend_cap: { usd: 20, tokens: 10000 } });
	});
	const body = (id: string) => v.json<JobTranscriptResponse>(`/api/job/${id}/transcript`);
	const small = await body("cp-small");
	assert.deepEqual(small.entries.map((e) => [e.who, e.text]), [["Parent", "Small brief"], ["Worker", "hello"]]);
	assert.deepEqual([small.warning, small.truncated, small.from, small.to], [null, false, small.entries[0]!.at, small.entries[1]!.at]);
	assert.deepEqual((await body("cp-native")).entries.map((e) => [e.who, e.text]), [["Parent", "Native brief"], ["Worker", "native hello"]]);
	const big = await body("cp-done");
	assert.equal(big.entries.length, 301, "window 300 plus the brief the window cut");
	assert.deepEqual([big.entries[0]!.who, big.entries[0]!.text, big.entries.at(-1)!.text, big.truncated], ["Parent", "The brief", "step 399", true]);
	for (const id of ["cp-gone", "cp-outside", "cp-script", "cp-ledger-only", "cp-native-outside", "cp-native-txt"]) {
		const reply = await body(id);
		assert.deepEqual([reply.entries, reply.warning], [[], "No worker session recorded"], id);
	}
	assert.doesNotMatch(JSON.stringify(await body("cp-outside")), /secret/, "a session file outside state/sessions is never read");
	for (const id of ["cp-missing", "%2e%2e%2fsecret"]) assert.equal((await v.get(`/api/job/${id}/transcript`)).status, 404, id);
	assert.equal((await v.get("/api/job/cp-done/transcript", { method: "POST" })).status, 405);
	const detail = await v.json<JobResponse>("/api/job/cp-done");
	assert.equal(detail.description, "Why this  job exists\nSecond line", "stored spaces and line breaks reach the API untouched");
	assert.deepEqual([detail.mandate?.id, detail.mandate?.objective, detail.mandate?.cap_usd], ["md-a", "Goal  A\nline two", 20]);
	assert.equal((await v.json<JobResponse>("/api/job/cp-small")).mandate, null);
});

/** One commit pushed to `branch` on the scratch remote from a fresh clone, as a teammate would; its sha. */
function teamPush(remote: string, branch: string): string {
	const dir = mkdtempSync(join(tmpdir(), "cp-team-"));
	try {
		git(dir, "clone", "--quiet", "--branch", branch, remote, "work");
		const work = join(dir, "work");
		git(work, "commit", "--quiet", "--allow-empty", "-m", "team fixup");
		git(work, "push", "--quiet", "origin", `HEAD:refs/heads/${branch}`);
		return git(work, "rev-parse", "HEAD");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test("P18-parked: a human_handoff PR parks through cp_integrate, shows With the team, resumes through cp_send and lands by the watch", { skip: SKIP, timeout: 600_000 }, async (t) => {
	const s = await startStack(t);
	const live = await s.held("P18 parked handoff", 181);
	await s.post.registry.setMergePolicy("demo", "human_handoff");
	const v = await viewer(t, s.home);
	const overview = () => v.json<OverviewResponse>("/api/overview");
	const row = async () => pick((await v.json<JobsResponse>("/api/jobs")).jobs, live.jobId);
	const events = (type: string) => readRunEvents(s.home, live.jobId).filter((event) => event.source === "cp" && event.type === type);
	// Control: before the handoff a held PR is In flight, never With the team.
	assert.deepEqual([(await overview()).with_team, (await overview()).in_flight.some((j) => j.id === live.jobId)], [[], true]);

	writeWindowPass(s.home, live.jobId, live.head, isoTimestamp());
	s.setGh({ integration: true, runs: [ciRun(181, live.head, "completed", "success")] });
	await s.tick(live.jobId);
	const leased = s.post.fleet.require(live.jobId).lease_id;
	const parked = await s.post.integrate({ jobId: live.jobId });
	assert.equal(parked.next, "wait", parked.reason);
	assert.match(parked.facts.at(-1) ?? "", new RegExp(`parked with the team at ${live.head.slice(0, 12)} \\(awaiting_merge cycle 1\\)`));
	assert.equal(s.post.awaiting.list().filter((item) => item.job_id === live.jobId).length, 0, "a park declares no Awaiting row");
	const record = s.post.fleet.require(live.jobId);
	assert.deepEqual([record.phase, record.lease_id, record.checkpoint_ref, record.awaiting_merge?.cycle], ["awaiting_merge", undefined, undefined, 1]);
	assert.equal(record.awaiting_merge!.frozen_seconds, Math.floor((Date.parse(record.awaiting_merge!.released_at) - Date.parse(record.dispatched_at)) / 1000), "dispatch to release");
	assert.equal(typeof record.worker.exited_at, "string", "the worker is closed");
	assert.equal(existsSync(join(s.home, paths.parkIntentFile(live.jobId))), false, "the park intent is spent");
	// The released worktree is moved aside: a parked job's integrate, refusals and sweeps that entered it would fail here.
	const released = record.worktree!;
	renameSync(released, `${released}.away`);
	assert.equal(events("awaiting_merge_parked").length, 1);
	assert.equal((await s.post.ciTick()).checked.includes(live.jobId), false, "the per-job CI watch drops a parked job");
	const again = await s.integrate(live.jobId);
	assert.deepEqual([again.record.next, again.calls, events("awaiting_merge_parked").length], ["wait", [], 1], "a parked job's cp_integrate runs no gh and parks nothing");
	assert.match(again.record.reason, /awaiting_merge watch/);
	// The ci-watch row is gone once parked; the head's green comes from the journaled ci_observed event.
	rmSync(join(s.home, LAYOUT.ciWatchFile), { force: true });
	const team = (await overview()).with_team;
	assert.deepEqual(team.map((j) => [j.id, j.head, j.ci, j.frozen_seconds]), [[live.jobId, live.head, "green", record.awaiting_merge!.frozen_seconds]]);
	assert.equal((await overview()).in_flight.some((j) => j.id === live.jobId), false);
	const job = await row();
	assert.deepEqual([job.phase, job.head, job.ci, job.handed_at, job.elapsed_seconds], ["awaiting_merge", live.head, "green", record.awaiting_merge!.handed_at, record.awaiting_merge!.frozen_seconds]);
	v.clock(HOUR);
	const later = (await overview()).with_team[0]!;
	assert.deepEqual([later.frozen_seconds, (await row()).elapsed_seconds], [team[0]!.frozen_seconds, job.elapsed_seconds], "execution time is frozen");
	assert.ok(later.age_seconds >= team[0]!.age_seconds + 3_600, "team age keeps growing");
	v.clock();

	// A parked job is not this process's to tear down, revive or re-dispatch: cp_send is the one way back.
	const torn = await s.post.tearDown(live.jobId, { force: true } as never);
	assert.deepEqual([torn.torn_down, torn.failure?.code], [false, "job_parked"]);
	await assert.rejects(s.post.revive(live.jobId), /not_revivable_phase/);
	const plan = await s.post.revivePlan(live.jobId);
	assert.match(plan.ok ? "planned" : plan.message, new RegExp(`cp_send ${live.jobId} resumes it on a fresh lease`));
	assert.equal((await s.post.revivePlan(live.jobId, { continueFailed: true })).ok, false, "no option revives on the old path");
	routeNamed(s.home, [record.worker.model]);
	await assert.rejects(s.post.dispatch({ jobId: live.jobId, task: "again", model: record.worker.model, fetch: false }), /cp_send .*resumes/);
	assert.deepEqual(mergedCalls(s.ghCalls()), [], "a handoff never merges");

	// The team requests changes: one pending mark and one wake for the cycle; the job is CP work again.
	const page = { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] };
	const author = { login: "ann", __typename: "User" };
	const pr = (over: object) => ({ url: live.prUrl, number: 181, state: "OPEN", headRefOid: live.head, headRefName: live.jobId, baseRefName: "main", mergedAt: null, mergeCommit: null, latestOpinionatedReviews: { nodes: [] }, comments: page, reviews: page, ...over });
	const answer = (over: object, runs = [ciRun(181, live.head, "completed", "success")]) => s.setGh({ integration: true, runs, routes: [
		{ match: "api user --jq .login", replies: [{ stdout: "e2e" }] },
		{ match: "latestOpinionatedReviews(", replies: [json({ data: { rateLimit: { remaining: 5000 }, p0: { pullRequest: pr(over), stacked: { nodes: [] } } } })] },
	] });
	const after = isoTimestamp(new Date(Date.parse(record.awaiting_merge!.handed_at) + 1_000));
	await waitFor(() => Date.now(), (now) => now > Date.parse(after) + 1_000, { timeoutMs: 5_000, what: "a review time after the handoff, in the past" });
	answer({ reviews: { pageInfo: { hasNextPage: false, endCursor: "R1" }, nodes: [{ id: "PRR_1", state: "CHANGES_REQUESTED", body: "", createdAt: after, author, comments: { totalCount: 0 } }] } });
	const calls = s.ghCalls().length;
	const swept = await s.post.awaitingMerge.sweep();
	assert.deepEqual(swept.outcomes.map((o) => o.applied), ["changes_requested"], JSON.stringify(swept));
	assert.deepEqual(s.ghCalls().slice(calls).filter((call) => !call.startsWith("api ")), [], "the watch only reads GitHub");
	assert.deepEqual((await s.post.awaitingMerge.sweep()).outcomes.map((o) => o.applied), ["none"], "the same review is applied once");
	assert.equal(s.post.fleet.require(live.jobId).awaiting_merge?.pending?.kind, "changes_requested");
	const box = s.post.durableWakeups.read();
	assert.equal([...box.pending, ...box.delivered].filter((w) => w.id.startsWith(`awaiting-merge:pending:${live.jobId}:1:`)).length, 1);
	const wakes = box.pending.filter((w) => w.id.startsWith(`awaiting-merge:pending:${live.jobId}:1:`));
	assert.deepEqual(wakes.map((w) => [w.id, w.keys]), [[`awaiting-merge:pending:${live.jobId}:1:PRR_1`, ["parked-cycle:1"]]], "one wake, stale once the cycle ends");
	const flight = (await overview()).in_flight.find((j) => j.id === live.jobId);
	assert.deepEqual([flight?.phase, flight?.parked_pending, (await overview()).with_team], ["held", "changes_requested", []]);
	assert.equal(existsSync(released), false, "nothing re-created the released worktree");
	renameSync(`${released}.away`, released);

	// A real parent: the status block and cp_next name the pending parked job; its startup reconcile leaves it parked,
	// even with its session gone.
	const session = record.worker.session_file;
	renameSync(session, `${session}.away`);
	await s.parent("Show the status block and what is next.", [
		{ kind: "tool_calls", calls: [{ name: "cp_status_block", args: { width: 200 } }, { name: "cp_next", args: {} }] },
		{ kind: "text", text: "Shown." },
	], async (ends) => {
		const text = (name: string) => JSON.stringify(ends.find((e) => (e as { toolName: string }).toolName === name));
		assert.match(text("cp_status_block"), new RegExp(`In progress:.*${live.jobId}`));
		assert.match(text("cp_next"), new RegExp(`${live.jobId} \\(changes_requested\\) — cp_send ${live.jobId} resumes it`));
	});
	assert.equal(s.post.fleet.require(live.jobId).phase, "awaiting_merge");

	// Negative controls for resume: no session, a paused grant or a drain refuses the send and the job stays parked.
	await assert.rejects(s.post.send({ jobId: live.jobId, message: "address the team's review" }), /session/);
	assert.equal(s.post.fleet.require(live.jobId).phase, "awaiting_merge");
	renameSync(`${session}.away`, session);
	const grant = s.post.mandates.issue({ projects: ["demo"], objective: "Parked repair", expiry: "2099-01-01T00:00:00Z", spend_cap: { usd: 10, tokens: 100_000 }, job_cap: 1 });
	s.post.mandates.pause(grant.id, "spend_cap");
	await assert.rejects(s.post.send({ jobId: live.jobId, message: "go" }), /paused/);
	s.post.mandates.resume(grant.id);
	mkdirSync(dirname(drainFile(s.home)), { recursive: true });
	writeFileSync(drainFile(s.home), JSON.stringify({ state: "draining", started_at: isoTimestamp(), deadline: isoTimestamp(), timeout_s: 5, jobs: [] }));
	await assert.rejects(s.post.send({ jobId: live.jobId, message: "go" }), new RegExp(`draining for a restart.*resume of parked ${live.jobId}`, "s"));
	rmSync(drainFile(s.home));
	assert.deepEqual([s.post.fleet.require(live.jobId).phase, events("awaiting_merge_resumed").length], ["awaiting_merge", 0]);

	// The team pushed a fixup: the resume leases fresh, checks out the remote tip and revives the same session once.
	const tip = teamPush(s.remote, live.jobId);
	const resumed = await s.post.send({ jobId: live.jobId, message: "address the team's review" });
	assert.equal(resumed.receipt, "delivered");
	const back = s.post.fleet.require(live.jobId);
	assert.deepEqual([back.awaiting_merge, typeof back.lease_id, events("awaiting_merge_resumed").length, events("worker_revived").length], [undefined, "string", 1, 1]);
	assert.notEqual(back.lease_id, leased, "a fresh lease");
	assert.deepEqual([git(back.worktree!, "rev-parse", "HEAD"), git(back.worktree!, "rev-parse", "--abbrev-ref", "HEAD")], [tip, live.jobId], "the remote tip is checked out");
	const note = /\[resumed from awaiting_merge\][^"]*no longer yours[^"]*address the team's review/;
	const sent = await waitFor(() => JSON.stringify(s.provider.requests(`landing-${live.jobId}`).map((r) => r.body.messages)), (body) => note.test(body), { timeoutMs: 60_000, what: "the note-led message reaches the resumed worker" });
	assert.match(sent, note, "the coordinator's note leads the delivered message");
	await waitFor(() => s.post.fleet.require(live.jobId), (r) => r.phase === "held" && !!r.reported_at && (r.supersessions ?? 0) >= 1, { timeoutMs: 90_000, what: "the resumed worker re-reports" });
	assert.equal(events("worker_revived").length, 1, "a resumed worker is never restored again as a released one");

	// It parks again for a second cycle on the team's tip.
	writeWindowPass(s.home, live.jobId, tip, isoTimestamp());
	answer({ headRefOid: tip }, [ciRun(182, tip, "completed", "success")]);
	await s.tick(live.jobId);
	assert.equal((await s.post.integrate({ jobId: live.jobId })).next, "wait");
	assert.equal(s.post.fleet.require(live.jobId).awaiting_merge?.cycle, 2);
	const second = s.post.fleet.require(live.jobId).worktree!;
	renameSync(second, `${second}.away`);
	// A moved head's Actions pending, then red, reach the dashboard; CI alone resumes nothing.
	const moved = "d".repeat(40);
	const flying = async () => (await overview()).in_flight.filter((j) => j.id === live.jobId).map((j) => [j.head, j.ci]);
	answer({ headRefOid: moved }, [ciRun(183, moved, "in_progress", null)]);
	assert.deepEqual((await s.post.awaitingMerge.sweep()).outcomes.map((o) => o.applied), ["head_moved"]);
	assert.deepEqual(await flying(), [[moved, "in_progress"]]);
	rmSync(join(s.home, LAYOUT.ciWatchFile), { force: true }); // the pending read is not due again yet
	answer({ headRefOid: moved }, [ciRun(183, moved, "completed", "failure")]);
	await s.post.awaitingMerge.sweep();
	assert.deepEqual(await flying(), [[moved, "failed"]]);
	assert.equal(s.post.fleet.require(live.jobId).phase, "awaiting_merge", "a red parked head resumes no worker");
	assert.equal((await s.post.ciTick()).checked.includes(live.jobId), false);

	// The human merge seen by the watch lands it without a CP merge, and its wake carries the after-merge line.
	await s.post.registry.setAfterMergeDeploy("demo", { branch: "main", task: "deploy the observed merge", resources: ["host-a"] });
	answer({ state: "MERGED", headRefOid: moved, mergedAt: isoTimestamp(), mergeCommit: { oid: MERGE } }, []);
	const landing = s.ghCalls().length;
	assert.deepEqual((await s.post.awaitingMerge.sweep()).outcomes.map((o) => o.applied), ["merged"]);
	assert.equal(existsSync(second), false, "the merge never re-created the released worktree");
	renameSync(`${second}.away`, second);
	assert.deepEqual(s.ghCalls().slice(landing).filter((call) => call.includes("actions/runs")), [], "a merged snapshot reads no CI");
	assert.equal(s.post.fleet.require(live.jobId).phase, "done");
	assert.equal(s.post.ledger().read().jobs.find((j) => j.id === live.jobId)?.status, "closed");
	assert.deepEqual(mergedCalls(s.ghCalls()), []);
	const landed = s.post.durableWakeups.read().pending.filter((w) => w.content.includes(`${live.jobId}: the team merged`));
	assert.equal(landed.length, 1);
	assert.match(landed[0]!.content, /job closed\. after-merge deploy cp-\S+ created/);
	assert.equal(landed[0]!.keys, undefined, "a merged wake is always fresh");
	assert.equal((await row()).phase, "done");
});

test("P18-with-team: With the team reads this cycle's approvals, the head's current CI and frozen time; a pending row is In flight", { timeout: 120_000 }, async (t) => {
	const [a, b] = ["a".repeat(40), "b".repeat(40)];
	const at = iso(120);
	const parked = (id: string, over: object = {}) => ({
		job_id: id, project: "demo", kind: "ship", delivery: "pr", phase: "awaiting_merge", branch: id, dispatched_at: iso(130), reported_at: at,
		worker: { pid: 4242, session_id: "s", session_file: "/nonexistent/s.jsonl", model: "m/m", started_at: at, exited_at: at, exit_code: 0 },
		usage: { cost_usd: 1.5, total_tokens: 100 },
		awaiting_merge: { cycle: 2, pr_url: "https://github.com/o/r/pull/7", repo: "o/r", branch: id, head_sha: a, base: "main", handed_at: at, released_at: at, frozen_seconds: 600, frozen_usage: { cost_usd: 1.5 }, ...over },
	});
	const ciEvent = (event: string, head: string) => ({ type: "ci_observed", ts: at, payload: { event, head_sha: head } });
	const watchRow = (id: string, cycle: number, over: object) => ({ job_id: id, cycle, pr_url: "https://github.com/o/r/pull/7", state: "open", head_sha: a, base: "main", cursors: {}, observed_at: at, ...over });
	const v = await viewer(t, (s) => {
		s.fleet([parked("cp-park", { last_human_activity_at: iso(90) }), parked("cp-bare"), parked("cp-pend", { pending: { kind: "head_moved", event_id: "head:b", observed_at: at, head_sha: b } })]);
		s.put(LAYOUT.awaitingMergeWatchFile, { schema_version: 1, updated_at: at, prs: [
			watchRow("cp-park", 2, { approvals: 1, approvals_required: null, last_human_activity_at: iso(60) }), watchRow("cp-bare", 1, { approvals: 3, approvals_required: 2 }),
		] });
		s.events("cp-park", [ciEvent("ci_failed", a), ciEvent("ci_green", a)]);
		s.events("cp-pend", [ciEvent("ci_green", a)]);
		s.put(paths.ciEvidenceFile("cp-bare"), { schema_version: 1, job_id: "cp-bare", repo: "o/r", observations: [{ head_sha: a, result: "success", source: "forwarded", observed_at: at, operator_quote: "green." }] });
		// A stale run status from the exited worker: parked usage is frozen, so it must not overlay the fleet total.
		s.put(s.run("cp-park", "status.json"), { job_id: "cp-park", phase: "working", started_at: at, usage: { cost_usd: 9, total_tokens: 900 } });
	});
	const team = async () => (await v.json<OverviewResponse>("/api/overview")).with_team;
	assert.deepEqual((await team()).map((j) => [j.id, j.approvals, j.approvals_required, j.ci, j.ci_forwarded?.ci ?? null, j.last_human_activity_at]), [
		["cp-park", 1, null, "green", null, iso(60)],
		["cp-bare", null, null, null, "green", null],
	], "an older cycle's watch row is unknown, never its approvals");
	const flight = (await v.json<OverviewResponse>("/api/overview")).in_flight;
	assert.deepEqual(flight.map((j) => [j.id, j.phase, j.head, j.ci, j.parked_pending, j.elapsed_seconds]), [["cp-pend", "held", b, null, "head_moved", 600]], "only pending CP work is In flight, on its moved head");
	const job = pick((await v.json<JobsResponse>("/api/jobs")).jobs, "cp-park");
	assert.deepEqual([job.phase, job.head, job.ci, job.elapsed_seconds, job.cost_usd, job.handed_at, job.parked_pending], ["awaiting_merge", a, "green", 600, 1.5, at, null]);
	v.clock(HOUR);
	const later = (await team()).find((j) => j.id === "cp-park")!;
	assert.deepEqual([Math.round(later.age_seconds), later.frozen_seconds], [10_800, 600], "team age grows; execution time does not");
	assert.equal(pick((await v.json<JobsResponse>("/api/jobs")).jobs, "cp-park").elapsed_seconds, 600);
	assert.equal(pick((await v.json<OverviewResponse>("/api/overview")).in_flight, "cp-pend").elapsed_seconds, 600);
	v.clock();
	// The parked sweep's current CI row is the answer: an old green never hides unknown, pending or denied.
	const ciRow = (lastCi: string, head = a) => v.put(LAYOUT.ciWatchFile, { schema_version: 1, updated_at: at,
		jobs: [{ job_id: "cp-park", announced: [], head_sha: head, last_ci: lastCi }, { job_id: "cp-bare", announced: [], head_sha: a, last_ci: "unreadable" }] });
	const ci = async () => Object.fromEntries((await team()).map((j) => [j.id, [j.ci, j.ci_forwarded?.ci ?? null]]));
	for (const state of ["unknown", "in_progress", "unreadable"]) {
		ciRow(state);
		assert.deepEqual((await ci())["cp-park"], [state, null], `${state} after an old green`);
	}
	ciRow("failed", b);
	assert.deepEqual((await ci())["cp-park"], ["green", null], "a row for another head says nothing about this head");
	assert.deepEqual((await ci())["cp-bare"], ["unreadable", "green"], "a forwarded green stays separate and never hides a denial");
	// A refused read records no head; In flight still shows it (control P21-S12, moved here from the Overview render).
	v.put(LAYOUT.ciWatchFile, { schema_version: 1, updated_at: at, jobs: [{ job_id: "cp-pend", announced: [], last_ci: "unreadable" }] });
	assert.equal(pick((await v.json<OverviewResponse>("/api/overview")).in_flight, "cp-pend").ci, "unreadable", "a headless refused read is passed through");
});

test("P18-jobs-ui: the served Jobs, Job detail, Board and Overview tabs show notes, CI glyphs, grants, folds and parked PRs", { timeout: 120_000 }, async (t) => {
	const scratch = createScratchHome();
	t.after(() => scratch.cleanup());
	const s = seed(scratch.path);
	const [a, b] = ["a".repeat(40), "b".repeat(40)];
	qaFixture(s);
	const parked = (id: string, over: object) => ({ job_id: id, project: "demo", kind: "ship", delivery: "pr", phase: "awaiting_merge", dispatched_at: iso(130), reported_at: iso(120),
		awaiting_merge: { cycle: 1, pr_url: "https://github.com/o/r/pull/7", repo: "o/r", branch: id, head_sha: a, base: "main", handed_at: iso(120), released_at: iso(120), frozen_seconds: 600, frozen_usage: {}, ...over } });
	const fleet = JSON.parse(readFileSync(join(scratch.path, LAYOUT.fleetFile), "utf8")).jobs;
	// #324: three merged jobs read against a scratch clone of this checkout — in it, beside it, and absent from it.
	const clone = join(scratch.path, "checkout");
	git(scratch.path, "clone", "--quiet", "--shared", "--no-checkout", REPO_ROOT, clone);
	const [inc, out] = [git(clone, "rev-parse", "HEAD"), git(clone, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "side")];
	const merged = (id: string, sha: string) => (s.put(s.run(id, "merge.json"), { job_id: id, pr_url: "https://gitlab.com/o/r/-/merge_requests/9", merge_commit_sha: sha, merged_at: iso(5) }),
		{ job_id: id, project: "demo", kind: "ship", phase: "done", dispatched_at: iso(60), closed_at: iso(5) });
	const all = [...fleet, parked("cp-park", {}), parked("cp-pend", { pending: { kind: "head_moved", event_id: "head:b", observed_at: iso(60), head_sha: b } }), parked("cp-team", {}),
		{ job_id: "cp-idle", project: "demo", phase: "waiting", dispatched_at: iso(10) }, { job_id: "cp-work", project: "demo", phase: "held", dispatched_at: iso(10) },
		merged("cp-inc", inc), merged("cp-out", out), merged("cp-unk", "f".repeat(40))];
	s.fleet(all);
	const ledger = (deps: string[]) => s.ledger([{ id: "cp-idle", title: "idle", status: "in_progress", labels: ["project:demo", "kind:ship"], blocked_by: [] },
		{ id: "cp-work", title: "work", status: "in_progress", labels: ["project:demo", "kind:ship"], blocked_by: deps }]);
	ledger(["cp-idle"]);
	s.put(LAYOUT.awaitingMergeWatchFile, { schema_version: 1, updated_at: iso(60), prs: [{ job_id: "cp-team", cycle: 1, pr_url: "https://github.com/o/r/pull/8", state: "open",
		head_sha: a, base: "main", cursors: {}, observed_at: iso(60), approvals: 1, approvals_required: null }] });
	s.events("cp-team", [{ type: "ci_observed", payload: { event: "ci_green", head_sha: a } }]);
	s.put(s.run("cp-idle", "status.json"), { job_id: "cp-idle", phase: "idle", started_at: iso(10) });
	s.put(paths.ciEvidenceFile("cp-park"), { schema_version: 1, job_id: "cp-park", repo: "o/r", observations: [{ head_sha: a, result: "success", source: "forwarded", observed_at: iso(60), operator_quote: "green." }] });
	for (const id of ["cp-recorded", "cp-run", "cp-legacy"]) s.put(s.run(id, "envelope.json"), { envelope: { head_sha: a } });
	s.put(LAYOUT.ciWatchFile, { jobs: [{ job_id: "cp-recorded", head_sha: a, last_ci: "failed" }, { job_id: "cp-run", head_sha: a, last_ci: "green" }, { job_id: "cp-legacy", head_sha: a, last_ci: "in_progress" }] });
	const view = await startViewer(t, { home: scratch.path, requireTailnet: false, at: new Date(NOON).toISOString(), env: { CP_VERSION_REPO: clone } });
	const note = (await view.get("/api/jobs").then((r) => JSON.parse(r.text) as JobsResponse)).jobs.find((j) => j.id === "cp-recorded")!.note;

	const jobs = await view.open("#jobs");
	await jobs.find('a.jobs-li[data-job="cp-recorded"]');
	assert.doesNotMatch(jobs.root.innerHTML, /md-original|md-revoked|github\.com/, "the routing and mandate line left the list rows");
	assert.match(jobs.text(), /Final-fix approval open/);
	assert.deepEqual(jobs.$$(".job-note").map((el) => el.getAttribute("title")), ["blocked by cp-idle", note]);
	assert.equal(jobs.$$(".job-ci, .job-pr").length, 0, "CI and PR left the list for Job detail");
	assert.equal(jobs.$$('section[aria-label="With the team"] a.jobs-li').length, 2);
	assert.ok(jobs.$$('section[aria-label="Running"] a.jobs-li').length > 0);
	// The CI glyph moved from the list to Job detail: red, green and running each read there.
	for (const [id, color] of [["cp-run", "green"], ["cp-legacy", "running"]] as const) {
		const tab = await view.open(`#job/${id}`);
		assert.match((await tab.find(`.job-badges .job-ci-${color} > .job-ci-dot`)).parentElement!.textContent!, new RegExp(`CI ${color}`));
	}

	const detail = await view.open("#job/cp-recorded");
	assert.match((await detail.find(".job-badges .job-ci-red > .job-ci-dot")).parentElement!.textContent!, /CI red/);
	assert.match(detail.text(), /md-original/, "Job detail still names the recorded grant");
	assert.doesNotMatch(detail.text(), /Running here/, "no merge, no running fact");
	const running = async (id: string) => (await (await view.open(`#job/${id}`)).find(".job-fact-running dd")).textContent;
	assert.match(await running("cp-inc") ?? "", /^in this checkout since unknown.*Viewer server: loaded/, "a merge in the checkout, loaded by the viewer");
	assert.match(await running("cp-out") ?? "", /^merged · not in this checkout yet — update pending.*Viewer server: not loaded/);
	assert.equal(await running("cp-unk"), "unknown · fffffff is not in this home's checkout (another project, or not fetched)");

	const board = await view.open("#board");
	await board.find(".board-columns");
	assert.equal(board.$(".board-note")?.getAttribute("title"), note);
	assert.ok(board.$('a[href="#job/cp-paused"]'), "All mandates keeps live paused-grant work");
	assert.ok(board.$(".job-ci-red"));
	assert.ok(board.$$(".board-column h2").some((h) => /Waiting/.test(h.textContent ?? "")), "an idle job keeps the Waiting column");
	const strips = board.$$(".board-strip").map((el) => el.getAttribute("aria-label"));
	assert.ok(strips.includes("Queued · 0") && strips.includes("Failed · 0") && !strips.includes("Waiting · 0"), JSON.stringify(strips));
	const kinds = [...board.$(".board-columns")!.children].map((el) => el.classList.contains("board-strip") ? "strip" : "col");
	const cut = kinds.indexOf("strip");
	assert.ok(cut > 0 && kinds.slice(cut).every((k) => k === "strip"), `strips follow the columns with cards: ${kinds}`);
	assert.match(board.$('a[href="#job/cp-idle"]')?.textContent ?? "", /blocks cp-work/, "a blocker's card names what it blocks");

	const flying = (await view.get("/api/overview").then((r) => JSON.parse(r.text) as OverviewResponse)).in_flight;
	assert.ok(flying.some((j) => j.id === "cp-pend") && !flying.some((j) => j.id === "cp-park" || j.id === "cp-team"), "parked PRs are never In flight");

	// With no waiting or idle job left, Waiting folds to a strip too.
	s.fleet(all.filter((j) => j.job_id !== "cp-idle"));
	ledger([]);
	const folded = await view.open("#board");
	await folded.find(".board-columns");
	assert.ok(folded.$$(".board-strip").some((el) => el.getAttribute("aria-label") === "Waiting · 0"), "an empty Waiting column folds");
	assert.equal(folded.$$(".board-column h2").some((h) => /Waiting/.test(h.textContent ?? "")), false);
});

test("P3-quota-ui: Job detail serves quota continuation read-only — unsupported in production, overdue and held with UTC detail", { timeout: 120_000 }, async (t) => {
	const scratch = createScratchHome();
	t.after(() => scratch.cleanup());
	const s = seed(scratch.path);
	const failed = (job_id: string) => ({ job_id, project: "demo", kind: "ship", phase: "failed", dispatched_at: iso(60), failure: { class: "model_call_failed", message: "quota continuation pending", at: iso(50) } });
	s.ledger(["cp-due", "cp-held", "cp-plain"].map((id) => ({ id, title: id, status: "in_progress", labels: ["project:demo", "kind:ship"] })));
	s.fleet([failed("cp-due"), failed("cp-held"), failed("cp-plain")]);
	const intent = (job_id: string, delivery: string, resets: string, reason?: string) => ({ continuation_id: `${job_id}:quota:1`, job_id, generation: 1, state: "pending", delivery,
		capability_version: "mock-quota-reset/1", signal: { resetsAtUtc: resets, resetsAtEpochSeconds: Date.parse(resets) / 1000 }, attempts: 0, ...(reason ? { reason } : {}) });
	const reset = iso(30).replace(/\.\d{3}Z$/, "Z");
	s.put(join(LAYOUT.state, "quota-continuation.json"), { schema_version: 1, eligibility: {}, policy: { jobs: { "cp-due": { enabled: true, changed_at: iso(90), actor: "operator" } } },
		intents: [intent("cp-due", "waiting", reset), intent("cp-held", "ambiguous", reset, "revive refused: cannot revive cp-held (pid_alive)")] });
	const view = await startViewer(t, { home: scratch.path, requireTailnet: false, at: new Date(NOON).toISOString() });
	const api = async (id: string) => (await view.get(`/api/job/${id}`).then((r) => JSON.parse(r.text) as JobResponse)).quota_continuation;
	assert.equal(PRODUCTION_QUOTA_CAPABILITY, PRODUCTION_QUOTA_RESET_ADAPTER.capabilityVersion, "the viewer's inlined capability is production's");
	assert.deepEqual(await api("cp-plain"), { supported: false, capability_version: "none", policy: { enabled: false, source: "default" }, intent: null });
	const due = await api("cp-due");
	assert.deepEqual([due?.supported, due?.policy, due?.intent?.overdue, due?.intent?.resets_at], [false, { enabled: true, source: "job" }, true, reset]);

	const detail = await view.open("#job/cp-due");
	const fact = (await detail.find(".job-fact-quota dd")).textContent ?? "";
	assert.match(fact, /^unsupported in production \(capability none\) · policy on \(job\), schedules nothing/);
	assert.match(fact, new RegExp(`cp-due:quota:1 waiting · overdue, resets .+\\(${reset}\\)`), "local reset time with its UTC detail");
	assert.match(detail.$(".job-fact-quota a")?.getAttribute("href") ?? "", /Cancel%20the%20quota%20continuation%20for%20cp-due|Cancel\+the\+quota/, "cancel goes through the operator");
	const held = await view.open("#job/cp-held");
	const heldFact = (await held.find(".job-fact-quota dd")).textContent ?? "";
	assert.match(heldFact, /held for the operator, resets .* — revive refused: cannot revive cp-held \(pid_alive\)/);
	assert.equal(held.$(".job-fact-quota a"), null, "a held continuation offers no cancel");
});

test("S3-driver: Job detail names the driver and a claude fallback's reason; a legacy record shows nothing new", { timeout: 120_000 }, async (t) => {
	const scratch = createScratchHome();
	t.after(() => scratch.cleanup());
	const s = seed(scratch.path);
	const ids = ["cp-fellback", "cp-native", "cp-legacy"];
	s.ledger(ids.map((id) => ({ id, title: id, status: "in_progress", labels: ["project:picp", "kind:research"] })));
	const job = (job_id: string, over: object) => ({ job_id, project: "picp", kind: "research", phase: "failed", dispatched_at: iso(60), ...over });
	s.fleet([
		job("cp-fellback", { worker: { model: "mock/pi-model" }, routing: { requested_driver: "claude", driver: "pi", driver_reason: "window: five_hour rejected until 2026-11-05T14:00:00Z" } }),
		job("cp-native", { worker: { model: "anthropic/claude-opus-5-5", driver: "claude" }, routing: { requested_driver: "claude", driver: "claude", thinking: "high", driver_reason: "rule: r prefers claude; effort high" } }),
		job("cp-legacy", { worker: { model: "mock/pi-model" }, routing: { scope: "S" } }),
	]);
	const view = await startViewer(t, { home: scratch.path, requireTailnet: false, at: new Date(NOON).toISOString() });
	const note = async (id: string) => (await view.get(`/api/job/${id}`).then((r) => JSON.parse(r.text) as JobResponse)).job.driver_note;
	assert.deepEqual(await Promise.all(ids.map(note)), ["pi (preferred claude: window five_hour rejected until 2026-11-05T14:00:00Z)", "claude, effort high", null]);
	for (const [id, shown] of [["cp-fellback", /^pi \(preferred claude: window five_hour rejected until 2026-11-05T14:00:00Z\)$/], ["cp-native", /^claude, effort high$/]] as const) {
		assert.match((await (await view.open(`#job/${id}`)).find(".job-fact-driver dd")).textContent ?? "", shown, id);
	}
	const legacy = await view.open("#job/cp-legacy");
	await legacy.find(".job-fact-model");
	assert.equal(legacy.$(".job-fact-driver"), null, "a legacy record grew a Driver fact");
});

// Scenario: Given a Claude job whose run status holds a TodoWrite list and a pi job with none, When each Job detail
//   opens (phone and desktop rail), Then the first shows "Progress · step 2 of 3" with the done item checked and the
//   current one in its active form, and the second shows no Progress card and no warning.
test("Progress: Job detail shows a Claude worker's task list; a job with none shows no card", { timeout: 120_000 }, async (t) => {
	const scratch = createScratchHome();
	t.after(() => scratch.cleanup());
	const s = seed(scratch.path);
	s.ledger(["cp-progress", "cp-plain"].map((id) => ({ id, title: id, status: "in_progress", labels: ["project:picp", "kind:ship"] })));
	s.fleet([
		{ job_id: "cp-progress", project: "picp", kind: "ship", phase: "waiting", dispatched_at: iso(60), worker: { model: "anthropic/claude-opus-5-5", driver: "claude" } },
		{ job_id: "cp-plain", project: "picp", kind: "ship", phase: "waiting", dispatched_at: iso(60), worker: { model: "mock/pi-model" } },
	]);
	const todos = [
		{ content: "Read the plan", status: "completed", active_form: "Reading the plan" },
		{ content: "Edit src", status: "in_progress", active_form: "Editing src" },
		{ content: "Run tests", status: "pending", active_form: "Running tests" },
	];
	s.put(s.run("cp-progress", "status.json"), { job_id: "cp-progress", phase: "working", started_at: iso(60), todos });
	s.put(s.run("cp-plain", "status.json"), { job_id: "cp-plain", phase: "working", started_at: iso(60) });
	const view = await startViewer(t, { home: scratch.path, requireTailnet: false, at: new Date(NOON).toISOString() });
	const api = async (id: string) => JSON.parse((await view.get(`/api/job/${id}`)).text) as JobResponse;
	assert.deepEqual((await api("cp-progress")).job.todos, todos);
	const plain = await api("cp-plain");
	assert.deepEqual([plain.job.todos, plain.warnings], [undefined, []]);
	for (const tab of [await view.open("#job/cp-progress"), await openTab(t, view.port, "#job/cp-progress", new Map(), undefined, {}, true)]) {
		assert.equal((await tab.find(".job-progress h2")).textContent, "Progress · step 2 of 3");
		assert.equal(tab.$(".job-progress li[aria-current=step]")?.textContent, "Editing src");
		assert.deepEqual(tab.$$(".job-progress input[type=checkbox]").map((box) => box.hasAttribute("checked")), [true, false, false]);
	}
	const none = await view.open("#job/cp-plain");
	await none.find(".job-facts");
	assert.equal(none.$(".job-progress"), null, "a job with no list grew a Progress card");
});

test("P18-not-found: a missing job or worker is a 404 page with a way back; only observed live workers are offered", { timeout: 120_000 }, async (t) => {
	const scratch = createScratchHome();
	t.after(() => scratch.cleanup());
	const s = seed(scratch.path);
	const ids = ["working", "launching", "idle", "script"];
	s.ledger(ids.map((id) => ({ id: `cp-${id}`, title: `A long fixture title ${id} `.repeat(8), status: "open", labels: ["project:demo", "kind:ship"] })));
	const fleet = ids.map((id) => ({ job_id: `cp-${id}`, project: "demo", kind: "ship", phase: "waiting", dispatched_at: iso(10), ...(id === "script" ? { executor: "script", script_path: "script.ts" } : {}) }));
	s.fleet(fleet);
	for (const [id, phase] of [["working", "working"], ["launching", "starting"], ["idle", "idle"], ["script", "working"]]) s.put(s.run(`cp-${id}`, "status.json"), { job_id: `cp-${id}`, phase, started_at: iso(10) });
	const view = await startViewer(t, { home: scratch.path, requireTailnet: false, at: new Date(NOON).toISOString() });

	const job = await view.open("#job/cp-x");
	await job.find(".not-found");
	assert.equal(job.$("h1")?.textContent, "No job cp-x");
	assert.equal(job.$(".not-found-back")?.getAttribute("href"), "#jobs");
	assert.match(job.text(), /Back to Jobs/);
	assert.match(job.text(), /Search jobs/);
	assert.ok(job.$(".not-found-illustration svg circle"), "a job 404 has the circle icon");
	assert.equal(job.$(".not-found-workers") === null, true, "a job 404 offers no workers");
	assert.equal(job.$('[role="alert"]') === null, true);

	const worker = await view.open("#sessions?view=workers&id=cp-missing");
	await worker.find(".not-found-workers a");
	assert.equal(worker.$(".not-found-heading h1")?.textContent, "Sessions");
	assert.equal(worker.$(".not-found-heading .page-header-back")?.textContent, "← Sessions");
	assert.equal(worker.$(".not-found-heading .page-header-detail")?.textContent, "cp-missing");
	assert.equal(worker.$(".not-found-back")?.getAttribute("href"), "#sessions");
	assert.match(worker.text(), /No worker session cp-missing/);
	assert.ok(worker.$('.not-found-illustration[aria-hidden="true"] svg path'));
	const links = worker.$$(".not-found-workers a");
	assert.deepEqual(links.map((a) => a.getAttribute("href")).sort(), ["#sessions?view=workers&id=cp-launching", "#sessions?view=workers&id=cp-working"],
		"only working and launching workers, never idle, script or the missing id");
	assert.ok(links.every((a) => a.textContent?.includes("demo") && a.querySelector("code")));
	assert.doesNotMatch(worker.root.innerHTML, /role="alert"|style=|onclick=/i);

	const refused = await view.open("#sessions?view=workers&id=cp-working&transcript=1");
	await refused.waitText(/View unavailable/);
	assert.equal(refused.$(".not-found") === null, true, "a 403 is never a not-found page");

	const css = await view.get("/").then(async (page) => (await view.get(/href="(\/assets\/viewer\/[^"]+\.css)"/.exec(page.text)![1]!)).text.replace(/\s+/g, ""));
	for (const rule of [/\.not-found-illustration\{[^}]*border-radius:50%/, /\.not-found-actionsa,\.not-found-actionsbutton\{[^}]*min-height:44px/,
		/@media\(min-width:900px\)\{[^@]*\.not-found-recovery\{[^}]*max-width:468px/, /@media\(min-width:900px\)\{[^@]*\.not-found-actions\{[^}]*flex-direction:row/,
		/@media\(min-width:900px\)\{[^@]*\.not-found-heading\.page-header-back\{display:none/, /@media\(max-width:899px\)\{[^@]*\.not-found-heading\.page-header-detail\{display:block/,
		/@media\(max-width:899px\)\{[^@]*\.page-header>h1\{[^}]*clip-path:inset\(50%\)/, /@media\(max-width:899px\)\{[^@]*\.page-header-back::?after\{content:"\/"/]) {
		assert.match(css, rule, "the served stylesheet keeps phone targets and the wider desktop recovery");
	}
	assert.doesNotMatch(css, /@media\(max-width:899px\)\{[^@]*\.page-header>h1\{display:none/, "the phone title is clipped, never removed");

	for (const [file, broken] of [[LAYOUT.fleetFile, "fleet"], [".pi-command-post/jobs.json", "ledger"]] as const) {
		s.fleet(fleet);
		s.put(file, "{");
		const blind = await view.open("#sessions?view=workers&id=cp-missing");
		await blind.find(".not-found");
		assert.equal(blind.$(".not-found-workers") === null, true, `an unreadable ${broken} invents no recovery links`);
	}
});
