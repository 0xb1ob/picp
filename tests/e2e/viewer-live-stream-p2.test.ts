/**
 * Dashboard perf phases 2a/2b through `bin/cp-view` and the served app with a real stream: the server's refresh
 * window (src/viewer/refresh-stream.ts) and the page's one shared EventSource (viewer-app/live-stream.ts).
 */
import assert from "node:assert/strict";
import { createServer, request, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { LAYOUT } from "../../src/contracts.ts";
import { write } from "../harness/conversations.ts";
import { seedBench } from "../harness/dashboard-bench.ts";
import { browserShims, dashboard, openTab, operatorSession, type Tab, until } from "../harness/dashboard.ts";

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const swap = (path: string, value: unknown) => { writeFileSync(`${path}.tmp`, JSON.stringify(value)); renameSync(`${path}.tmp`, path); };
const visible = (tab: Tab, shown: boolean) => {
	Object.defineProperty(tab.document, "hidden", { configurable: true, value: !shown });
	const event = tab.document.createEvent("Event");
	event.initEvent("visibilitychange");
	tab.document.dispatchEvent(event);
};

/** A raw `/api/stream` reader: each `refresh` frame's views and arrival time; `replies`: each `reply` frame's data. */
async function frames(t: { after(fn: () => unknown): void }, port: number, path: string) {
	const seen: Array<{ views: string[]; at: number }> & { replies: string[] } = Object.assign([], { replies: [] as string[] });
	let buffer = "";
	const res = await new Promise<IncomingMessage>((done, fail) => request({ host: "127.0.0.1", port, path }, done).on("error", fail).end());
	t.after(() => res.destroy());
	res.setEncoding("utf8");
	res.on("data", (chunk: string) => {
		buffer += chunk;
		for (const m of buffer.matchAll(/event: refresh\ndata: (.*)\n\n/g)) seen.push({ views: (JSON.parse(m[1]!) as { views: string[] }).views, at: performance.now() });
		for (const m of buffer.matchAll(/event: reply\ndata: (.*)\n\n/g)) seen.replies.push(m[1]!);
		buffer = buffer.replace(/[\s\S]*\n\n/, "");
	});
	return seen;
}

test("P2b-coalesce: the first change frame goes out at once, later ones in the window merge into one trailing frame", { timeout: 120_000 }, async (t) => {
	const WINDOW = 8_000, at = "2026-09-26T12:00:00.000Z";
	const fleet = (phase: string) => ({ jobs: [{ job_id: "cp-a", project: "demo", kind: "ship", phase, dispatched_at: at }] });
	const view = await dashboard(t, { at, env: { CP_VIEWER_REFRESH_WINDOW_MS: String(WINDOW) }, seed: (stateDir) => writeFileSync(join(stateDir, "fleet.json"), JSON.stringify(fleet("a"))) });
	view.pin(at); // a fresh 30 s clock bucket: no all-views frame of its own during the case
	const file = join(view.stateDir, "fleet.json");
	const seen = await frames(t, view.port, "/api/stream?views=jobs");
	await until(() => seen.length, (n) => n === 1, "the opening frame");
	swap(file, fleet("b"));
	await until(() => seen.length, (n) => n === 2, "the first change's frame, at once", 5_000);
	swap(file, fleet("c"));
	await sleep(1_200);
	swap(file, fleet("d"));
	await until(() => seen.length, (n) => n === 3, "the trailing frame", WINDOW + 5_000);
	assert.ok(seen[2]!.at - seen[1]!.at >= WINDOW - 1_000, `the trailing frame waits out the window: ${Math.round(seen[2]!.at - seen[1]!.at)} ms`);
	assert.deepEqual(seen[2]!.views, ["jobs"]);
	await sleep(1_500);
	assert.equal(seen.length, 3, "two changes in the window merged into one frame");
});

test("P2b-write-scope: only an accepted write lifts the window, and only for the writing page's stream; a refused or push call lifts none", { timeout: 120_000 }, async (t) => {
	// PR #1010 review: one module-wide flag let any POST (a 405, a push call, another page) switch coalescing off for all.
	const WINDOW = 8_000, at = "2026-09-26T12:00:00.000Z";
	const fleet = (phase: string) => ({ jobs: [{ job_id: "cp-a", project: "demo", kind: "ship", phase, dispatched_at: at }] });
	const view = await dashboard(t, { at, env: { CP_VIEWER_REFRESH_WINDOW_MS: String(WINDOW) }, seed: (stateDir) => writeFileSync(join(stateDir, "fleet.json"), JSON.stringify(fleet("a"))) });
	await operatorSession(t, view.stateDir);
	view.pin(at); // a fresh 30 s clock bucket: no all-views frame of its own during the case
	const file = join(view.stateDir, "fleet.json");
	const [A, B] = ["pageaaaa0001", "pagebbbb0002"];
	const a = await frames(t, view.port, `/api/stream?views=jobs&client=${A}`), b = await frames(t, view.port, `/api/stream?views=jobs&client=${B}`);
	await until(() => a.length + b.length, (n) => n === 2, "both opening frames");
	swap(file, fleet("b"));
	await until(() => a.length + b.length, (n) => n === 4, "both leading frames, at once", 5_000);

	const token = String((await view.get("/api/operator/control")).body.token);
	const headers = { origin: view.origin, "content-type": "application/json", "sec-fetch-site": "same-origin", "x-cp-control-token": token, "x-cp-client": A };
	assert.equal((await view.get("/api/jobs", { method: "POST", headers })).status, 405, "a refused write");
	assert.ok((await view.get("/api/push/subscription", { method: "POST", headers, body: "{}" })).status >= 400, "a refused push call");
	swap(file, fleet("c"));
	await until(() => a.length + b.length, (n) => n === 6, "both trailing frames", WINDOW + 5_000);
	for (const [name, seen] of [["A", a], ["B", b]] as const) assert.ok(seen[2]!.at - seen[1]!.at >= WINDOW - 1_000, `${name} waited out the window: ${Math.round(seen[2]!.at - seen[1]!.at)} ms`);

	const sent = await view.get("/api/operator/message", { method: "POST", headers, body: JSON.stringify({ kind: "message", text: "P2B-WRITE", client_id: "dc-20260926120000-00000001" }) });
	assert.ok(sent.status >= 200 && sent.status < 300, `an accepted write: ${sent.status} ${JSON.stringify(sent.body)}`);
	swap(file, fleet("d"));
	await until(() => a.length, (n) => n === 4, "the writing page's frame, at once", 5_000);
	assert.equal(b.length, 3, "the other page is still in its window");
	await until(() => b.length, (n) => n === 4, "the other page's trailing frame", WINDOW + 5_000);
	assert.ok(b[3]!.at - b[2]!.at >= WINDOW - 1_000, `the other page waited out the window: ${Math.round(b[3]!.at - b[2]!.at)} ms`);
});

test("P2b-reply-lift: a stream's open (its null reply) lifts no window; a real reply flushes the held frame and lifts it", { timeout: 120_000 }, async (t) => {
	// PR #1010 review: watchReply pushes null on every open, which skipped coalescing for each new stream's first 10 s.
	const WINDOW = 8_000, at = "2026-09-26T12:00:00.000Z";
	const fleet = (phase: string) => ({ jobs: [{ job_id: "cp-a", project: "demo", kind: "ship", phase, dispatched_at: at }] });
	const view = await dashboard(t, { at, env: { CP_VIEWER_REFRESH_WINDOW_MS: String(WINDOW) }, seed: (stateDir) => writeFileSync(join(stateDir, "fleet.json"), JSON.stringify(fleet("a"))) });
	const { control } = await operatorSession(t, view.stateDir);
	view.pin(at); // a fresh 30 s clock bucket: no all-views frame of its own during the case
	const file = join(view.stateDir, "fleet.json");
	const seen = await frames(t, view.port, "/api/stream?views=sessions,jobs");
	await until(() => seen.length + seen.replies.length, (n) => n === 2, "the opening frame and the idle bridge's null reply");
	assert.deepEqual(seen.replies, ["null"]);
	swap(file, fleet("b"));
	await until(() => seen.length, (n) => n === 2, "the first change's frame, at once", 5_000);
	swap(file, fleet("c"));
	await sleep(2_000);
	assert.equal(seen.length, 2, "the open's null reply did not lift the window: the change is held");
	const sent = performance.now();
	control.replyUpdated("P2B-REPLY");
	await until(() => seen.length, (n) => n === 3, "the held frame, flushed by the reply", 5_000);
	assert.ok(seen[2]!.at - sent < 2_000, `the held frame follows the reply: ${Math.round(seen[2]!.at - sent)} ms`);
	assert.equal(seen.replies.length, 2, "one reply frame for the reply");
	const changed = performance.now();
	swap(file, fleet("d"));
	await until(() => seen.length, (n) => n === 4, "a change after the reply, at once", 5_000);
	assert.ok(seen[3]!.at - changed < 3_000, `the reply lifted the window: ${Math.round(seen[3]!.at - changed)} ms`);
});

test("P2b-write-flush: an accepted write sends the writing page's held frame at once", { timeout: 120_000 }, async (t) => {
	const WINDOW = 8_000, at = "2026-09-26T12:00:00.000Z";
	const fleet = (phase: string) => ({ jobs: [{ job_id: "cp-a", project: "demo", kind: "ship", phase, dispatched_at: at }] });
	const view = await dashboard(t, { at, env: { CP_VIEWER_REFRESH_WINDOW_MS: String(WINDOW) }, seed: (stateDir) => writeFileSync(join(stateDir, "fleet.json"), JSON.stringify(fleet("a"))) });
	await operatorSession(t, view.stateDir);
	view.pin(at); // a fresh 30 s clock bucket: no all-views frame of its own during the case
	const file = join(view.stateDir, "fleet.json"), A = "pageaaaa0003";
	const seen = await frames(t, view.port, `/api/stream?views=jobs&client=${A}`);
	await until(() => seen.length, (n) => n === 1, "the opening frame");
	swap(file, fleet("b"));
	await until(() => seen.length, (n) => n === 2, "the first change's frame, at once", 5_000);
	swap(file, fleet("c"));
	await sleep(1_500);
	assert.equal(seen.length, 2, "the change is held in the window");
	const token = String((await view.get("/api/operator/control")).body.token);
	const headers = { origin: view.origin, "content-type": "application/json", "sec-fetch-site": "same-origin", "x-cp-control-token": token, "x-cp-client": A };
	const before = performance.now();
	const sent = await view.get("/api/operator/message", { method: "POST", headers, body: JSON.stringify({ kind: "message", text: "P2B-FLUSH", client_id: "dc-20260926120000-00000002" }) });
	assert.ok(sent.status >= 200 && sent.status < 300, `an accepted write: ${sent.status} ${JSON.stringify(sent.body)}`);
	await until(() => seen.length, (n) => n === 3, "the held frame, at once", 5_000);
	assert.ok(seen[2]!.at - before < 3_000, `the held frame went out with the write: ${Math.round(seen[2]!.at - before)} ms`);
});

test("P2b-page-write: a page's composer send names the same client id as its stream, so its write lifts its own window", { timeout: 120_000 }, async (t) => {
	// The server half is P2b-write-scope; this pins the page half (viewer-app/live-stream.ts CLIENT_HEADER).
	const at = new Date().toISOString(), chat = (home: string) => join(home, "pi-sessions", "chat.jsonl");
	const d = await dashboard(t, { seed: (stateDir, home) => {
		write(chat(home), `${JSON.stringify({ type: "message", timestamp: at, message: { role: "assistant", content: [{ type: "text", text: "REPLY-CARD" }] } })}\n`);
		write(join(stateDir, "sessions", "operator-sessions.jsonl"), `${JSON.stringify({ at, session_file: chat(home) })}\n`);
	} });
	await operatorSession(t, d.stateDir);
	const tab = await openTab(t, d.port, "#sessions?view=you&transcript=1", new Map(), undefined, {}, true, { liveStream: true });
	browserShims(t, tab);
	await tab.waitText(/REPLY-CARD/);
	const field = await tab.find(".operator-composer textarea");
	Object.defineProperty(field, "selectionStart", { configurable: true, writable: true, value: 9 });
	tab.type(field, "P2B-PAGE!");
	tab.click(await tab.find(".operator-composer-send", (b) => !b.hasAttribute("disabled")));
	const post = await until(() => tab.requests.find((r) => r.method === "POST" && r.path === "/api/operator/message"), Boolean, "the composer's send");
	assert.ok(post!.status >= 200 && post!.status < 300, `the send is accepted: ${post!.status}`);
	const client = new URL(tab.streams.at(-1)!.path, "http://x").searchParams.get("client");
	assert.match(String(client), /^[0-9a-f]{24}$/, "the stream names the page");
	assert.equal(post!.headers["x-cp-client"], client, "the write names the same page");
});

test("P2a-stream-opens: the bench's route loop on a real stream opens it at most 4 times, then never again", { timeout: 180_000 }, async (t) => {
	// PR #1009 measured 10 opens before and 4 after; this loop is the bench's (tests/harness/dashboard-bench.ts).
	// Negative control: with the close grace back at 100 ms, the Board's big render outlasts it and rounds 2-5 reopen.
	const at = new Date(Math.floor(Date.now() / 30_000) * 30_000).toISOString();
	const d = await dashboard(t, { at, seed: (stateDir, home) => seedBench(stateDir, home) });
	d.pin(at); // a fresh 30 s clock bucket: no clock frame while the counts below are taken
	// A proxy holds the stream until both mount reads are done, so the open's re-reads cannot overlap them. It then sends
	// the headers at once and holds the body (the opening frame) until `deliver`: past 1 s after the open, by position.
	let release = () => {}, deliver = () => {};
	const gate = new Promise<void>((done) => { release = done; }), held = new Promise<void>((done) => { deliver = done; });
	const proxy = createServer((req, res) => {
		const stream = req.url?.startsWith("/api/stream");
		const forward = () => {
			const upstream = request({ host: "127.0.0.1", port: d.port, path: req.url, method: req.method, headers: { ...req.headers, host: `127.0.0.1:${d.port}` } }, (reply) => {
				res.writeHead(reply.statusCode ?? 502, reply.headers);
				res.flushHeaders();
				if (stream) void held.then(() => reply.pipe(res)); else reply.pipe(res);
			});
			upstream.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end(); });
			// A replaced EventSource closes only its leg: end the dashboard's stream too, or it serves obsolete views.
			res.on("close", () => { if (!res.writableFinished) upstream.destroy(); });
			req.pipe(upstream);
		};
		if (stream) void gate.then(() => { if (!req.socket.destroyed) forward(); }); else forward();
	});
	await new Promise<void>((done) => proxy.listen(0, "127.0.0.1", done));
	t.after(() => { proxy.closeAllConnections(); proxy.close(); });
	const tab = await openTab(t, (proxy.address() as AddressInfo).port, "#sessions", new Map(), undefined, {}, true, { liveStream: true });
	await tab.waitText(/BENCH-LAST-ENTRY/);
	const reads = (path: string) => tab.started.filter((r) => r === `GET ${path}`).length; // aborted reads count too
	const frames = () => tab.streams.reduce((n, s) => n + s.data.length, 0);
	const screens = ["/api/sessions", "/api/overview"];
	const answered = (path: string) => tab.requests.some((r) => r.method === "GET" && r.path.split("?")[0] === path && r.read);
	await until(() => screens.every(answered), Boolean, "both mount reads answered", 30_000);
	// The page asks for the Chat page's views as it mounts: the last stream it builds names them all.
	await until(() => tab.streams.at(-1)?.path, (path) => path?.includes("views=jobs,overview,sessions") ?? false, "the page's full view set", 30_000);
	assert.deepEqual(screens.map(reads), [1, 1], "no stream has opened: each screen has only its mount read");
	release();
	await until(() => tab.openStreams(), (n) => n === 1, "the open", 30_000);
	const openedAt = performance.now();
	// The one open re-reads each mounted screen once; the server's opening frame naming every view adds none.
	const settled = (path: string) => tab.requests.filter((r) => r.method === "GET" && r.path.split("?")[0] === path && (r.read || r.status === 304)).length;
	await until(() => screens.map(settled), (n) => n.every((c) => c >= 2), "each screen's re-read after the open, answered", 30_000);
	// Past 1 s after the open: a skip by time, not by position, would take the frame for a change and re-read.
	await sleep(Math.max(0, 1_100 - (performance.now() - openedAt)));
	deliver();
	await until(frames, (n) => n === 1, "the held opening frame", 30_000);
	assert.deepEqual([frames(), ...screens.map(reads)], [1, 2, 2], "the opening frame, and exactly mount + open reads per screen");
	// Why a read or stream failed: the page's requests and streams at that moment.
	const shown = (pattern: RegExp) => tab.waitText(pattern).catch((e: Error) => { throw new Error(`${e.message}\n${JSON.stringify({ failed: tab.requests.filter((r) => r.status >= 400).map((r) => [r.path, r.status]), unanswered: tab.started.length - tab.requests.length, streams: tab.streams.map((s) => s.path) })}`); });
	const visits: number[] = []; // Board reads started per visit
	const round = async () => {
		tab.go("#jobs"); await shown(/BENCH-LIVE-0/);
		const from = tab.started.length, framesFrom = frames();
		tab.go("#board"); await tab.find(".board-columns");
		await sleep(1_000); // the mount read answers; a second read queued behind it would start here
		// The server's 30 s clock bucket refreshes every view: a frame in the visit explains one more read.
		visits.push(tab.started.slice(from).filter((r) => r === "GET /api/board").length - (frames() > framesFrom ? 1 : 0));
		tab.go("#jobs"); await shown(/BENCH-LIVE-0/);
		tab.go("#sessions"); await shown(/BENCH-LAST-ENTRY/);
		await sleep(300); // a reopen waits REOPEN_MS; let one show if it is coming
	};
	await round();
	const opened = tab.streams.length;
	assert.ok(opened <= 4, `the first round opened ${opened} streams: ${JSON.stringify(tab.streams.map((s) => s.path))}`);
	visits.length = 0;
	for (let i = 1; i < 5; i++) await round();
	assert.equal(tab.streams.length, opened, `rounds 2-5 reuse the stream: ${JSON.stringify(tab.streams.map((s) => s.path))}`);
	assert.equal(tab.openStreams(), 1, "one stream for the page");
	// The Board joins the open source each visit: its `joined` open queues no second read behind its mount read.
	assert.ok(visits.some((n) => n === 1) && visits.every((n) => n <= 1), `at most one Board read per visit: ${visits}`);
});

// `block`: the page is blocked past the grace's due time, so its timer fires late (a big render).
for (const block of [0, 1_200]) test(`P2a-grace-reconnect: a source that fails closed in the close grace leaves no stale backoff; a reader that comes back connects at once${block ? " (late grace timer)" : ""}`, { timeout: 120_000 }, async (t) => {
	// PR #1009 review: the backoff an error scheduled in the grace survived the close; a rejoin waited it out (≤ 30 s).
	// Negative control: without live-stream.ts clearing `reopen` when the grace timer fires, the rejoin waits ~6.7 s.
	const d = await dashboard(t, { seed: (_stateDir, home) => {
		write(join(home, LAYOUT.jobsFile), { jobs: [{ id: "cp-one", title: "GRACE-JOB", status: "in_progress", labels: ["project:demo", "kind:ship"] }] });
		write(join(home, LAYOUT.fleetFile), { jobs: [{ job_id: "cp-one", project: "demo", kind: "ship", phase: "working", dispatched_at: new Date().toISOString() }] });
	} });
	let mode: "pass" | "hold" | "refuse" | "stall" = "hold", held: ServerResponse | null = null, stalled: ServerResponse | null = null, refused = 0;
	const hits: number[] = [];
	const proxy = createServer((req, res) => {
		if (req.url?.startsWith("/api/stream")) {
			hits.push(performance.now());
			if (mode === "refuse") { refused++; res.writeHead(502); res.end(); return; }
			if (mode === "stall") { stalled = res; return; }
			if (mode === "hold") { res.writeHead(200, { "content-type": "text/event-stream" }); res.write("retry: 1\n\n"); held = res; return; }
		}
		const upstream = request({ host: "127.0.0.1", port: d.port, path: req.url, method: req.method, headers: { ...req.headers, host: `127.0.0.1:${d.port}` } }, (reply) => { res.writeHead(reply.statusCode ?? 502, reply.headers); reply.pipe(res); });
		upstream.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end(); });
		req.pipe(upstream);
	});
	await new Promise<void>((done) => proxy.listen(0, "127.0.0.1", done));
	t.after(() => { proxy.closeAllConnections(); proxy.close(); });
	const tab = await openTab(t, (proxy.address() as AddressInfo).port, "#jobs", new Map(), undefined, {}, false, { liveStream: true });
	await tab.waitText(/GRACE-JOB/);
	await until(() => tab.openStreams(), (n) => n === 1, "the held stream");

	// A restart behind a proxy: three 502s grow the backoff to 8 s; the fourth reopen is pending when the reader leaves.
	mode = "refuse";
	held!.end(); // the stream drops; its 1 ms retry and the 1 s and 2 s backoff reopens all get a 502
	await until(() => refused, (n) => n >= 3, "three refused reopens", 10_000);
	mode = "stall";
	await until(() => stalled, (res) => res !== null, "the fourth reopen, unanswered", 10_000);
	visible(tab, false); // the last reader leaves: the close grace (CLOSE_MS) starts
	stalled!.writeHead(502); stalled!.end(); // inside the grace: the source closes and schedules an 8 s backoff
	// A blocked page: the late timer runs first, then the 502 lands.
	if (block) { for (const end = performance.now() + block; performance.now() < end;); await sleep(100); }
	else await sleep(1_300); // past CLOSE_MS: the source is closed
	mode = "pass";
	const shownAt = performance.now();
	visible(tab, true);
	const back = await until(() => hits.find((at) => at > shownAt), (at) => at !== undefined, "the rejoined stream", 15_000);
	assert.ok(back! - shownAt < 3_000, `the rejoin connects at once, not after a stale backoff: ${Math.round(back! - shownAt)} ms`);
	await until(() => tab.openStreams(), (n) => n === 1, "one open stream");
});
