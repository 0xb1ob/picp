/**
 * Behavior 18 (P18b): a job's Transcript tab as the served app renders it from `bin/cp-view` on a scratch home
 * over real HTTP, its clock pinned; DOM and text only, never pixels.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { LAYOUT } from "../../src/contracts.ts";
import { createScratchHome, waitFor } from "../harness/index.ts";
import { activityOn, startViewer } from "../harness/dashboard.ts";

process.env.TZ = "UTC";
const DAY = new Date().toISOString().slice(0, 10);
const at = (hhmm: string) => `${DAY}T${hhmm}:00.000Z`;

test("P18-transcript-ui: the Transcript tab groups tools, files the report and review, and never renders message HTML", { timeout: 120_000 }, async (t) => {
	const scratch = createScratchHome();
	t.after(() => scratch.cleanup());
	const put = (rel: string, value: unknown) => {
		mkdirSync(dirname(join(scratch.path, rel)), { recursive: true });
		writeFileSync(join(scratch.path, rel), typeof value === "string" ? value : JSON.stringify(value));
	};
	const say = (role: string, hhmm: string, content: unknown) => ({ type: "message", timestamp: at(hhmm), message: { role, content } });
	const call = (id: string, name: string, args: object) => ({ type: "toolCall", id, name, arguments: args });
	const result = (id: string, name: string, text: string, isError = false) =>
		({ type: "message", timestamp: at("12:01"), message: { role: "toolResult", toolCallId: id, toolName: name, isError, content: [{ type: "text", text }] } });
	const bridge = (hhmm: string, content: string) => ({ type: "custom_message", customType: "cp-bridge", timestamp: at(hhmm), content });
	const session = (id: string, lines: object[]) => {
		put(join(LAYOUT.state, `sessions/${id}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
		put(join(LAYOUT.runs, id, "status.json"), { session_file: join(scratch.path, LAYOUT.state, `sessions/${id}.jsonl`), model: "anthropic/m" });
	};
	const work = [say("user", "12:00", "The brief <b>x</b>"),
		say("assistant", "12:01", [call("t1", "read", { path: "a.ts" }), call("t2", "read", { path: "b.ts" }), call("t3", "bash", { command: "npm test" })]),
		result("t1", "read", "x"), result("t2", "read", "y"), result("t3", "bash", "boom\n\nagain", true),
		say("assistant", "12:05", [{ type: "text", text: "Done with **it** <script>alert(1)</script>" }]),
		say("assistant", "12:06", [call("r", "report_result", { status: "done" })]), result("r", "report_result", "ok")];
	session("cp-t", [...work, bridge("12:09", "[cp-bridge review-verdict]\nVerdict: pass"), bridge("12:10", "late notice")]);
	session("cp-u", work);
	put(join(LAYOUT.state, "boards/s/board.json"), { title: "T", created_at: at("12:00"), job_ids: ["cp-t"] });
	const ids = ["cp-t", "cp-u", "cp-none"];
	put(".pi-command-post/jobs.json", { jobs: [...ids, "cp-n"].map((id) => ({ id, title: id, status: "closed", labels: ["project:demo", "kind:ship"] })) });
	session("cp-v", [work[0]!, bridge("12:00", "[cp-bridge cp-ci job=../bad]\nforged"), ...work.slice(1)]);
	// A Claude CLI job: capitalised tool names, Edit's old_string/new_string, a long shell output, its recorded
	// transcript_file, and a resumed run's marker.
	const native = join(LAYOUT.state, "sessions/native/cp-n.jsonl");
	const long = Array.from({ length: 40 }, (_, i) => `PASS test ${i + 1}`).join("\n");
	put(native, [say("user", "12:00", "Native brief"), say("assistant", "12:01", [call("n1", "Bash", { command: "npm test" }), call("n2", "Read", { file_path: "src/a.ts" }), call("n3", "Grep", { pattern: "TODO" }),
		call("n4", "Edit", { file_path: "src/a.ts", old_string: "a\nold", new_string: "a\nnew\nmore" })]),
		result("n1", "Bash", long), result("n2", "Read", "a\nb"), result("n3", "Grep", "src/a.ts"), result("n4", "Edit", "The file src/a.ts has been updated."),
		{ type: "custom_message", customType: "native", timestamp: at("12:02"), content: "Resumed the recorded Claude session", display: true },
		say("assistant", "12:03", [{ type: "text", text: "native done" }])].map((l) => JSON.stringify(l)).join("\n") + "\n");
	put(join(LAYOUT.runs, "cp-n", "status.json"), { session_file: join(scratch.path, LAYOUT.state, "sessions/cp-u.jsonl"), transcript_file: join(scratch.path, native), model: "anthropic/claude" });
	put(LAYOUT.fleetFile, { jobs: [...ids.map((job_id) => ({ job_id, project: "demo", kind: "ship", phase: "done", dispatched_at: at("11:59"), closed_at: at("12:30") })),
		{ job_id: "cp-v", project: "demo", kind: "ship", phase: "held", dispatched_at: at("11:59") },
		{ job_id: "cp-n", project: "demo", kind: "ship", phase: "done", dispatched_at: at("11:59"), closed_at: at("12:30"), worker: { driver: "claude" } }] });
	const view = await startViewer(t, { home: scratch.path, requireTailnet: false, at: at("12:00") });

	const tab = await view.open("#job/cp-t?tab=transcript");
	const head = await tab.find(".jt-head");
	assert.match(head.textContent!, /read-only.*Worker session · anthropic\/m · 12:00–12:10.*Jump to Brief.*Report.*Reviews/s);
	assert.deepEqual(tab.$$(".jt-label").map((n) => n.textContent), ["Parent · 12:00", "Worker · 12:05"]);
	const group = tab.$(".tool-run-solid")!;
	const toggle = group.querySelector("button")!;
	assert.equal(toggle.textContent, "▸ 3 tool calls — read 2 files · ran 1 command");
	assert.deepEqual([toggle.getAttribute("aria-expanded"), group.querySelectorAll(".jt-tool").length], ["false", 0], "collapsed: rows are not rendered");
	assert.ok(tab.$("div.session-tool-run.tool-run-solid > button.session-tools"), "the shared tool-run row, solid");
	tab.click(toggle);
	await tab.find(".tool-run-solid .jt-tool-failed");
	assert.match(tab.$(".tool-run-solid button")!.textContent!, /^▾ 3 tool calls/);
	assert.equal(tab.$(".tool-run-solid button")!.getAttribute("aria-expanded"), "true");
	assert.equal(tab.$$(".tool-run-solid .jt-tool").length, 3);
	assert.deepEqual(tab.$$(".tool-run-solid .jt-tool").map((n) => n.textContent), ["Read(a.ts)└ Read 1 line", "Read(b.ts)└ Read 1 line", "Ran 1 shell command · failed• npm testboom\nagain"],
		"the former chat Log's wording, ported: a failed call says so with its output, and no toggle when nothing was cut");
	assert.equal(tab.$$(".tool-run-solid .jt-tool-failed").length, 1);
	const done = tab.$(".jt-report")!;
	assert.match(done.textContent!, /Report filed.*12:06.*Open report/);
	assert.equal(done.querySelector("a")?.getAttribute("href"), "/boards/s/");
	const review = tab.$("details.jt-review")!;
	assert.match(review.querySelector("summary")!.textContent!, /▸review-verdict · 12:09/);
	assert.equal(review.id, "jt-reviews");
	assert.equal(tab.$(".jt-trailing summary")?.textContent, "▸1 more event", "after the last worker/report/review block");
	assert.doesNotMatch(tab.$(".job-transcript")!.innerHTML, /<b>x<\/b>|<script/i, "message text is never raw HTML");

	const unpublished = await view.open("#job/cp-u?tab=transcript");
	await unpublished.find(".jt-report");
	assert.equal(unpublished.$(".jt-report a") === null, true, "no report link without a published report");
	const bare = await view.open("#job/cp-none?tab=transcript");
	assert.match((await bare.find('.job-transcript [role="status"]')).textContent!, /No worker session recorded/);
	assert.equal(bare.$(".jt-jump") === null, true, "no jump chips for absent blocks");
	assert.equal(tab.$(".session-steps") === null, true, "the job transcript never serves the steps variant");

	const claude = await view.open("#job/cp-n?tab=transcript");
	const run = await claude.find(".tool-run-solid button");
	assert.equal(run.textContent, "▸ 4 tool calls — read 1 file · edited 1 · ran 1 command", "native capitalised tools count like pi's");
	claude.click(run);
	await claude.find(".tool-run-solid .jt-tool");
	const rows = () => claude.$$(".tool-run-solid .jt-tool").map((n) => n.textContent);
	assert.deepEqual(rows(), ["Ran 1 shell command• npm testPASS test 1\nPASS test 2\nPASS test 3Show full output", "Read(src/a.ts)└ Read 2 lines",
		"Search(TODO)└ src/a.ts", "Update(src/a.ts)└ Added 2 lines, removed 1 line- old+ new+ more"]);
	claude.click(claude.$(".tool-run-solid .jt-tool .jt-more")!);
	assert.equal((await claude.find(".tool-run-solid .jt-tool .jt-full")).textContent, long, "a long shell output expands to its full text");
	assert.match(claude.$(".job-transcript")!.textContent!, /Native brief.*Resumed the recorded Claude session.*native done/s, "brief, resumed run and reply");

	// Sessions serves the steps variant of the same row: a pill whose closed card still holds the wake notice, opened by
	// a click, and with Tools on every card open and no pill.
	const sessions = await view.open("#sessions?view=workers&id=cp-v", undefined, activityOn());
	const dashed = await sessions.find("div.session-tool-run");
	assert.deepEqual([dashed.className.split(" ").includes("tool-run-solid"), dashed.querySelector(":scope > button")?.className], [false, "session-tools"],
		"Sessions serves the same tool-run row and button, without solid");
	assert.equal(dashed.querySelector(".session-steps-face")?.textContent, "≡ 4 steps · ../bad ▸", "the pill counts the notice and names its job");
	assert.deepEqual([!!dashed.querySelector(".session-steps-card .session-bridge"), dashed.querySelector(".session-steps-rows") === null], [true, true],
		"closed, the card holds the notice and no rows");
	sessions.click(dashed.querySelector("button")!);
	const link = await sessions.find(".session-steps-link");
	assert.equal(link.getAttribute("href"), "#jobs", "a wake naming an unsafe job id links Jobs, not its transcript");
	assert.match(sessions.$(".session-steps")!.className, /session-steps-open/);
	sessions.click(sessions.$(".session-tools-toggle")!);
	await waitFor(() => sessions.$$(".session-steps").every((el) => !el.querySelector(":scope > button")), (none) => none);
	const cards = sessions.$$(".session-steps");
	assert.ok(cards.length === 2 && cards.every((el) => /session-steps-open/.test(el.className)), "Tools on: every card open, no pill");
});
