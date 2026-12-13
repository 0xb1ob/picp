/**
 * Fleet groups in the Chats sidebar (cp-4qfg) through `bin/cp-view` on a scratch home with a pinned clock: the
 * `/api/sessions` `fleet_group` and `done_workers` fields, and the served sidebar and phone drawer they group.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { operatorSessionsFile } from "../../src/viewer/operator-sessions.ts";
import { browserShims, openTab, type Tab, until } from "../harness/dashboard.ts";
import { type Json, jsonl, viewer, write } from "../harness/conversations.ts";

const PINNED = "2026-11-30T12:00:00.000Z";
const NOW = Date.parse(PINNED);
const ago = (seconds: number) => new Date(NOW - seconds * 1000).toISOString();
const HOUR = 3600;
const HEAD = "0123456789abcdef0123456789abcdef01234567";
const PR = (n: number) => `https://github.com/acme/demo/pull/${n}`;
const PARENT = "/api/sessions?view=parent";

type Seeder = (stateDir: string, home: string) => void;
const job = (job_id: string, phase: string, extra: Json = {}) => ({
	job_id, project: "demo", kind: "ship", delivery: "pr", phase, dispatched_at: ago(10 * HOUR),
	worker: { profile: "implementer", role: "implementer", model: "acme/x" }, ...extra,
});
const parked = (n: number, extra: Json = {}) => ({ handed_at: ago(2 * HOUR), head_sha: HEAD, pr_url: PR(n), base: "main", cycle: 1, frozen_seconds: 60, ...extra });
const run = (stateDir: string, id: string, ...parts: string[]) => join(stateDir, "runs", id, ...parts);
const status = (stateDir: string, id: string, phase: string, extra: Json = {}) =>
	write(run(stateDir, id, "status.json"), { job_id: id, phase, started_at: ago(9 * HOUR), ...extra });
const integration = (stateDir: string, id: string, next: string, extra: Json = {}) =>
	write(run(stateDir, id, "integration.json"), { schema_version: 1, job_id: id, branch: id, step: "review", next, resolve_attempts: 0, facts: [], reason: `${id}: ${next}`, started_at: ago(HOUR), updated_at: ago(600), ...extra });
const envelope = (stateDir: string, id: string) => write(run(stateDir, id, "envelope.json"), { envelope: { head_sha: HEAD } });
const escalation = (id: string, kind: string, jobId: string, createdAt: string) =>
	({ id, kind, status: "open", job_ids: [jobId], question: `Demo question for ${jobId}?`, created_at: createdAt });
/** One operator transcript, so the phone's Conversations drawer (operator Full transcript only) can open. */
function operatorChat(stateDir: string, home: string) {
	const chat = join(home, "pi-sessions", "chat.jsonl");
	write(chat, jsonl([{ type: "message", timestamp: ago(60), message: { role: "assistant", content: [{ type: "text", text: "DEMO-REPLY" }] } }]));
	write(operatorSessionsFile(join(stateDir, "sessions")), jsonl([{ at: ago(120), session_file: chat }]));
}

/**
 * One job per group: live, review owed, parked with the team 7 h after its `next: wait` record, failed, merged, closed;
 * Waiting for team also gets operator rows (an escalation, 1 h holds over `wait` and `review`), seeded first.
 */
const CATEGORIES: Seeder = (stateDir, home) => {
	operatorChat(stateDir, home);
	write(join(stateDir, "fleet.json"), { jobs: [
		job("cp-live-a1b2", "waiting"),
		job("cp-owed-c3d4", "held", { reported_at: ago(HOUR) }),
		job("cp-asked-m3n4", "held"),
		job("cp-hold-n5p6", "held"),
		job("cp-hold-q7r8", "held"),
		job("cp-team-e5f6", "awaiting_merge", { awaiting_merge: parked(7) }),
		job("cp-review-s9t0", "held"),
		job("cp-failed-g7h8", "failed", { failure: { class: "spawn_failed", message: "worker exited 1\nat spawn" } }),
		job("cp-merged-i9j0", "done", { closed_at: ago(HOUR) }),
		job("cp-closed-k1l2", "done", { closed_at: ago(2 * HOUR) }),
	] });
	status(stateDir, "cp-live-a1b2", "working", { last_activity_at: ago(60) });
	for (const id of ["cp-owed-c3d4", "cp-asked-m3n4", "cp-hold-n5p6", "cp-hold-q7r8", "cp-review-s9t0"]) status(stateDir, id, "exited");
	envelope(stateDir, "cp-owed-c3d4");
	integration(stateDir, "cp-owed-c3d4", "review");
	integration(stateDir, "cp-team-e5f6", "wait", { step: "start", updated_at: ago(7 * HOUR) });
	integration(stateDir, "cp-asked-m3n4", "done", { step: "close" });
	write(join(stateDir, "escalations.json"), { items: [escalation("es-plan4", "plan_approval", "cp-asked-m3n4", ago(HOUR))] });
	integration(stateDir, "cp-hold-n5p6", "wait", { step: "ci", updated_at: ago(7 * HOUR) });
	write(run(stateDir, "cp-hold-n5p6", "integration-hold.json"), { job_id: "cp-hold-n5p6", reason: "demo release freeze", held_at: ago(HOUR) });
	integration(stateDir, "cp-hold-q7r8", "review", { updated_at: ago(7 * HOUR) });
	write(run(stateDir, "cp-hold-q7r8", "integration-hold.json"), { job_id: "cp-hold-q7r8", reason: "waiting on the demo security sign-off", held_at: ago(HOUR) });
	integration(stateDir, "cp-review-s9t0", "surface", { step: "permit",
		reason: "cp-review-s9t0: GitHub blocks this merge: 2 approving review(s) still required (reviewDecision=REVIEW_REQUIRED)" });
	write(join(stateDir, "awaiting-merge-watch.json"), { prs: [{ job_id: "cp-team-e5f6", cycle: 1, head_sha: HEAD, approvals: 1, approvals_required: 2 }] });
	write(run(stateDir, "cp-merged-i9j0", "merge.json"), { job_id: "cp-merged-i9j0", merged_at: ago(HOUR), pr_url: PR(9), merge_commit_sha: "f".repeat(40) });
};
const CATEGORY_GROUPS = {
	"cp-live-a1b2": { group: "in_progress", reason: "working" },
	"cp-owed-c3d4": { group: "automated_review", reason: "review owed on 0123456789ab" },
	"cp-team-e5f6": { group: "waiting_for_team", reason: "with team 2h 0m · 1/2 approvals" },
	"cp-review-s9t0": { group: "waiting_for_team", reason: "merge waits on team review" },
	"cp-asked-m3n4": { group: "waiting_for_team", reason: "awaiting operator: plan approval (es-plan4)" },
	"cp-hold-n5p6": { group: "waiting_for_team", reason: "held by operator: demo release freeze" },
	"cp-hold-q7r8": { group: "waiting_for_team", reason: "held by operator: waiting on the demo security sign-off" },
	"cp-failed-g7h8": { group: "stuck", reason: "failed: worker exited 1" },
};
const DONE_GROUPS = { "cp-merged-i9j0": { group: "done", reason: "merged" }, "cp-closed-k1l2": { group: "done", reason: "closed" } };

const groupsOf = (rows: Json[]) => Object.fromEntries(rows.map((w) => [w.id, w.fleet_group]));
async function sessions(d: Awaited<ReturnType<typeof viewer>>, path = PARENT): Promise<Json> {
	const got = await d.send(path);
	assert.equal(got.status, 200, path);
	return got.body;
}
/** Each rendered group of `scope`: id, header label, count and the row ids it renders. */
const shown = (tab: Tab, scope: string) => tab.$$(`${scope} .fleet-group`).map((g) => ({
	group: g.getAttribute("data-group"), name: g.querySelector(".fleet-group-name")?.textContent,
	count: g.querySelector(".fleet-group-count")?.textContent, open: g.querySelector(".fleet-group-head")?.getAttribute("aria-expanded"),
	rows: [...g.querySelectorAll(".shell-fleet-row")].map((s) => s.getAttribute("title")),
}));
const CATEGORY_DOM = [
	{ group: "in_progress", name: "In progress", count: "1", open: "true", rows: ["cp-live-a1b2"] },
	{ group: "automated_review", name: "Automated review", count: "1", open: "true", rows: ["cp-owed-c3d4"] },
	{ group: "waiting_for_team", name: "Waiting for team", count: "5", open: "true",
		rows: ["cp-team-e5f6", "cp-review-s9t0", "cp-asked-m3n4", "cp-hold-n5p6", "cp-hold-q7r8"] },
	{ group: "stuck", name: "Stuck", count: "1", open: "true", rows: ["cp-failed-g7h8"] },
	{ group: "done", name: "Done", count: "2", open: "false", rows: [] },
];

// Scenario FG-1: Given the CATEGORIES fleet, When the parent view loads, Then /api/sessions groups every worker and
//   lists the done ones newest first; desktop and phone show the five groups in order with counts. A team-parked PR's
//   7 h `next: wait` and a 1 h hold over `wait` or `review` never read Automated review; team rows list first.
test("FG-1: the Fleet groups each job by recorded state, in order, with counts, on desktop and phone", { timeout: 120_000 }, async (t) => {
	const d = await viewer(t, { at: PINNED, seed: CATEGORIES });
	const body = await sessions(d);
	assert.deepEqual(groupsOf(body.workers), CATEGORY_GROUPS, "workers[].fleet_group");
	assert.deepEqual(body.done_workers.map((w: Json) => w.id), ["cp-merged-i9j0", "cp-closed-k1l2"], "done_workers newest first");
	assert.deepEqual(groupsOf(body.done_workers), DONE_GROUPS, "done_workers[].fleet_group");
	const chat = await sessions(d, "/api/sessions?view=you&transcript=1");
	assert.deepEqual([groupsOf(chat.workers), groupsOf(chat.done_workers)], [CATEGORY_GROUPS, DONE_GROUPS], "the operator transcript carries the same");

	const desk = await d.open("#sessions?view=parent");
	await desk.find(".session-sidebar .fleet-group");
	assert.deepEqual(shown(desk, ".session-sidebar"), CATEGORY_DOM, "desktop sidebar");
	assert.deepEqual(desk.$$(".session-sidebar .shell-group").map((h) => h.textContent), ["ProjectsAll projects", "Fleet1 running"], "the rail's Projects and Fleet headers");
	assert.equal(desk.$$(".session-sidebar .session-stuck-reason").length, 1, "only the stuck row carries a reason");

	const phone = await d.open("#sessions?view=you&transcript=1");
	browserShims(t, phone);
	phone.click(await phone.find(".session-bar .workspace-sessions-open"));
	await phone.find("dialog.workspace-sessions[open] .fleet-group");
	assert.deepEqual(shown(phone, ".workspace-sessions"), CATEGORY_DOM, "phone Conversations drawer");
});

/** Each Fleet row of `scope` by its title: the dot's class, then the row's child classes and texts. */
const fleetRows = (tab: Tab, scope: string) => Object.fromEntries(tab.$$(`${scope} .shell-fleet .shell-fleet-row`).map((a) =>
	[a.getAttribute("title"), [...a.children].map((c) => `${c.className}${c.textContent ? `:${c.textContent}` : ""}`)]));
const FLEET_ROWS = {
	"CP parent": ["session-dot session-dot-unknown", "shell-fleet-title:CP parent", "shell-fleet-time:idle"],
	"cp-live-a1b2": ["session-dot session-dot-working", "shell-fleet-title:cp-live-a1b2", "shell-fleet-time:9h 0m", "shell-fleet-id:cp-live-a1b2"],
	"cp-owed-c3d4": ["session-dot session-dot-held", "shell-fleet-title:cp-owed-c3d4", "shell-fleet-time:9h 0m", "shell-fleet-id:cp-owed-c3d4"],
};

// Scenario FG-10 (cp-fleet-drawer-phone-82z4): Given the CATEGORIES fleet, When the desktop rail and the phone drawer
//   render, Then both draw the same rows (dot, title, elapsed, mono id; green, blue ring, grey parent) and heads in one
//   `.shell-fleet`, and the served CSS turns the chevron › collapsed and ⌄ open, rotates it only without reduced motion,
//   and puts heads and rows on one grid outside every width query. Control: the legacy drawer rows fail the first two.
test("FG-10: the phone drawer's Fleet is the desktop rail's: rows, chevrons, reduced motion and columns", { timeout: 120_000 }, async (t) => {
	const d = await viewer(t, { at: PINNED, seed: CATEGORIES });
	const desk = await d.open("#sessions?view=parent");
	await desk.find(".session-sidebar .fleet-group");
	const phone = await d.open("#sessions?view=you&transcript=1");
	browserShims(t, phone);
	phone.click(await phone.find(".session-bar .workspace-sessions-open"));
	await phone.find("dialog.workspace-sessions[open] .fleet-group");
	for (const [surface, tab, scope] of [["desktop", desk, ".session-sidebar"], ["phone", phone, ".workspace-sessions"]] as const) {
		const rows = await until(() => fleetRows(tab, scope), (r) => r["cp-owed-c3d4"]?.[2] === "shell-fleet-time:9h 0m", `${surface}: the /api/jobs elapsed join`);
		assert.deepEqual(Object.fromEntries(Object.keys(FLEET_ROWS).map((k) => [k, rows[k]])), FLEET_ROWS, `${surface}: dot, title, elapsed, id`);
		assert.deepEqual(tab.$$(`${scope} .shell-fleet .fleet-group-head`).map((h) => [...h.children].map((c) => c.className)),
			Array(5).fill(["fleet-group-chevron", "fleet-group-name", "fleet-group-count"]), `${surface}: heads share the rows' container`);
		assert.equal(tab.$$(`${scope} .role-badge, ${scope} .session-choice-nested, ${scope} .session-model`).filter((e) => e.closest(".shell-fleet")).length, 0, `${surface}: no legacy row parts`);
	}
	assert.deepEqual(fleetRows(phone, ".workspace-sessions"), fleetRows(desk, ".session-sidebar"), "the same rows on both surfaces");

	const css = (await d.get(String(/<link rel="stylesheet" href="([^"]+)"/.exec((await d.get("/")).text)?.[1]))).text;
	const media = [...css.matchAll(/@media([^{]*)\{((?:[^{}]*\{[^{}]*\})*)[^{}]*\}/g)];
	const blocks = (query: RegExp) => media.filter((m) => query.test(m[1]!)).map((m) => m[2]!).join("");
	const top = media.reduce((sheet, m) => sheet.replace(m[0], ""), css);
	const rule = (sheet: string, selector: string) => [...sheet.matchAll(/(?<=^|[{}])([^{}@]+)\{([^{}]*)\}/g)].filter((m) => m[1] === selector).map((m) => m[2]).join(";");
	assert.match(rule(top, ".fleet-group-chevron"), /transform:rotate\(45deg\);transition:transform \.15s ease/, "› collapsed, turning in 150 ms");
	assert.equal(rule(top, ".fleet-group-head[aria-expanded=true]>.fleet-group-chevron"), "transform:rotate(135deg)", "⌄ open");
	assert.match(rule(blocks(/min-width: ?900px/), ".shell-group-chevron"), /transform:rotate\(45deg\);transition:transform \.15s ease/, "the rail's Fleet header turns too");
	const reduced = blocks(/prefers-reduced-motion: ?reduce/);
	assert.deepEqual([rule(reduced, ".fleet-group-chevron"), rule(reduced, ".shell-group-chevron")], ["transition:none", "transition:none"], "no turn under reduced motion");
	const grid = /display:grid;grid-template-columns:8px minmax\(0,1fr\) auto;column-gap:10px;align-items:center;/;
	for (const selector of [".fleet-group-head", ".shell-fleet-row"]) {
		assert.match(rule(top, selector), grid, `${selector}: dot, title, elapsed columns on both surfaces`);
		assert.match(rule(top, selector), /padding:6px 8px;/, `${selector}: the same 8 px inset`);
	}
	assert.match(rule(top, ".fleet-group-chevron"), /^justify-self:center;/, "the chevron centred in the dot column");
	assert.match(rule(top, ".shell-fleet-id"), /^grid-column:2;/, "the id under the title");
	assert.doesNotMatch(blocks(/./), /(?:\.fleet-group-head|\.shell-fleet-row)\{[^}]*padding/, "no width query moves a head or row off the columns");
	assert.equal(rule(top, ".workspace-sessions-list .shell-fleet"), "margin:0 10px", "the drawer insets the Fleet like the rail");
});

/** One Stuck job per rule ST-1…ST-10 (two for ST-7, ST-8 and ST-9). */
const STUCK: Seeder = (stateDir) => {
	write(join(stateDir, "fleet.json"), { jobs: [
		job("cp-st1-fail", "failed", { failure: { class: "bounds_exceeded" } }),
		job("cp-st2-loop", "held"),
		job("cp-st3-gone", "awaiting_merge", { awaiting_merge: parked(3, { pending: { kind: "closed_unmerged", event_id: "ev-3", observed_at: ago(60) } }) }),
		job("cp-st4-refused", "held"),
		job("cp-st5-capped", "held"),
		job("cp-st6-red", "held"),
		job("cp-st7-exited", "waiting"),
		job("cp-st7-settled", "waiting", { unreported_settles: 2, unreported_work: { state: "dirty", files: ["a.ts"], file_count: 1, commits_ahead: 0 } }),
		job("cp-st8-quiet", "waiting"),
		job("cp-st8-tool", "waiting"),
		job("cp-st9-asked", "held"),
		job("cp-st9-held", "held"),
		job("cp-st10-queued", "held"),
	] });
	for (const id of ["cp-st2-loop", "cp-st4-refused", "cp-st5-capped", "cp-st6-red", "cp-st9-asked", "cp-st9-held", "cp-st10-queued"]) status(stateDir, id, "exited");
	write(join(stateDir, "escalations.json"), { items: [
		escalation("es-loop2", "loop_exhausted", "cp-st2-loop", ago(60)),
		escalation("es-ask9", "product_ambiguity", "cp-st9-asked", ago(25 * HOUR)),
	] });
	integration(stateDir, "cp-st4-refused", "surface", { step: "permit", reason: "cp-st4-refused: the repository refuses this merge (mergeStateStatus=DIRTY)" });
	envelope(stateDir, "cp-st5-capped");
	for (let n = 1; n <= 5; n++) write(run(stateDir, "cp-st5-capped", `review-${n}.json`), { job_id: "cp-st5-capped", attempt: n, head_sha: HEAD, verdict: "revise", diff_stat: { truncated: false }, decided_at: ago(6000 - n) });
	envelope(stateDir, "cp-st6-red");
	write(join(stateDir, "ci-watch.json"), { jobs: [{ job_id: "cp-st6-red", head_sha: HEAD, last_ci: "failed" }] });
	integration(stateDir, "cp-st6-red", "resolve", { step: "ci", resolve_attempts: 1 });
	status(stateDir, "cp-st7-exited", "exited");
	status(stateDir, "cp-st7-settled", "idle");
	status(stateDir, "cp-st8-quiet", "working", { last_activity_at: ago(1800) });
	status(stateDir, "cp-st8-tool", "working", { last_activity_at: ago(2000), current_tool: { name: "bash", tool_call_id: "call-1", started_at: ago(2400) } });
	write(run(stateDir, "cp-st9-held", "integration-hold.json"), { job_id: "cp-st9-held", reason: "operator asked to wait for the release train", held_at: ago(24 * HOUR) });
	write(join(stateDir, "native-wait.json"), { schema_version: 1, entries: [
		{ kind: "review", job_id: "cp-st10-queued", driver: "codex", text: "waiting for Codex CLI capacity", request: {}, queued_at: ago(6 * HOUR) },
	] });
};
const STUCK_REASONS = {
	"cp-st1-fail": "failed: bounds_exceeded",
	"cp-st2-loop": "loop exhausted (es-loop2)",
	"cp-st3-gone": "PR closed without merge",
	"cp-st4-refused": "merge refused: the repository refuses this merge (mergeStateStatus=DIRTY)",
	"cp-st5-capped": "5 reviews, no pass on 0123456789ab",
	"cp-st6-red": "CI red on 0123456789ab after a repair",
	"cp-st7-exited": "worker exited with no report",
	"cp-st7-settled": "settled 2× without a report, uncommitted work on disk",
	"cp-st8-quiet": "no activity for 30m",
	"cp-st8-tool": "tool bash silent 33m",
	"cp-st9-asked": "es-ask9 product ambiguity unanswered 25h 0m",
	"cp-st9-held": "integration held 24h 0m: operator asked to wait for the release train",
	"cp-st10-queued": "waiting for Codex CLI capacity for 6h 0m",
};

// Scenario FG-2: Given one job per stuck rule, When the parent view loads, Then each is Stuck with its rule's exact
//   reason in the payload and in one `small.session-stuck-reason` (full text in its title) under the rail row's id.
test("FG-2: every stuck rule fires with its one-line reason under the rail row", { timeout: 120_000 }, async (t) => {
	const d = await viewer(t, { at: PINNED, seed: STUCK });
	const body = await sessions(d);
	assert.deepEqual(Object.fromEntries(body.workers.map((w: Json) => [w.id, w.fleet_group?.group])), Object.fromEntries(Object.keys(STUCK_REASONS).map((id) => [id, "stuck"])));
	assert.deepEqual(Object.fromEntries(body.workers.map((w: Json) => [w.id, w.fleet_group?.reason])), STUCK_REASONS, "payload reasons");
	const tab = await d.open("#sessions?view=parent");
	await tab.find(".session-sidebar .fleet-group-stuck .session-stuck-reason");
	const rows = tab.$$(".session-sidebar .fleet-group-stuck .shell-fleet-row");
	const read = (row: Element) => [row.querySelector("code.shell-fleet-id")?.textContent, {
		reason: row.querySelector("small.session-stuck-reason")?.textContent, title: row.querySelector("small.session-stuck-reason")?.getAttribute("title") }];
	assert.deepEqual(Object.fromEntries(rows.map(read)), Object.fromEntries(body.workers.map((w: Json) => [w.id, { reason: STUCK_REASONS[w.id as keyof typeof STUCK_REASONS], title: STUCK_REASONS[w.id as keyof typeof STUCK_REASONS] }])), "one reason line per stuck row");
	assert.equal(tab.$(".session-sidebar .fleet-group-stuck .fleet-group-count")?.textContent, "13");
});

// Scenario FG-7: Given three jobs at the review cap — a live one whose review 5 passed with no head recorded but the
//   review's, and two operator-held ones (head moved past a pass; review 5 with no verdict) — When the parent view
//   loads, Then none is Stuck: the live one is In progress, the held ones wait on the operator, and the dashboard
//   renders no Stuck group.
test("FG-7: a capped job that passed, or is held for the operator, is never Stuck", { timeout: 120_000 }, async (t) => {
	const MOVED = "b7c78c7b7c78c7b7c78c7b7c78c7b7c78c7b7c78";
	const reviews = (id: string, verdicts: (string | undefined)[], heads: string[], stateDir: string) =>
		verdicts.forEach((verdict, i) => write(run(stateDir, id, `review-${i + 1}.json`), { job_id: id, attempt: i + 1, head_sha: heads[i], ...(verdict ? { verdict } : {}), diff_stat: { truncated: false }, decided_at: ago(6000 - i) }));
	const d = await viewer(t, { at: PINNED, seed: (stateDir) => {
		write(join(stateDir, "fleet.json"), { jobs: [job("cp-cap-live", "waiting"), job("cp-cap-moved", "held"), job("cp-cap-nopass", "held")] });
		status(stateDir, "cp-cap-live", "working", { last_activity_at: ago(60) });
		status(stateDir, "cp-cap-moved", "exited");
		status(stateDir, "cp-cap-nopass", "exited");
		reviews("cp-cap-live", ["revise", "revise", "revise", "revise", "pass"], Array(5).fill(HEAD), stateDir);
		reviews("cp-cap-moved", ["revise", "revise", "revise", "revise", "pass"], Array(5).fill(HEAD), stateDir);
		write(run(stateDir, "cp-cap-moved", "envelope.json"), { envelope: { head_sha: MOVED } });
		reviews("cp-cap-nopass", ["revise", "revise", "pass", "pass", undefined], Array(5).fill(HEAD), stateDir);
		envelope(stateDir, "cp-cap-nopass");
		for (const id of ["cp-cap-moved", "cp-cap-nopass"]) write(run(stateDir, id, "integration-hold.json"), { job_id: id, reason: "operator merge after CI", held_at: ago(HOUR) });
	} });
	const body = await sessions(d);
	assert.deepEqual(groupsOf(body.workers), {
		"cp-cap-live": { group: "in_progress", reason: "working" },
		"cp-cap-moved": { group: "waiting_for_team", reason: "held by operator: operator merge after CI" },
		"cp-cap-nopass": { group: "waiting_for_team", reason: "held by operator: operator merge after CI" },
	});
	const tab = await d.open("#sessions?view=parent");
	await tab.find(".session-sidebar .fleet-group-waiting_for_team");
	assert.equal(tab.$(".session-sidebar .fleet-group-stuck"), null, "no Stuck group");
});

// Scenario FG-8: Given a reported planner (pipeline) and a reported research job (local), both held with an idle
//   session and no integration record, When the parent view loads, Then both wait under Waiting for team as
//   `reported, awaiting close`, not Automated review, even past STUCK_PICP_STEP_HOURS; a gate-running research job
//   and a held ship with no record still read Automated review. Regression: cp-pkx6, cp-operator-wake-stall-4pl9.
test("FG-8: a reported research or plan job awaiting close is never Automated review", { timeout: 120_000 }, async (t) => {
	const research = (id: string, delivery: string) =>
		job(id, "held", { kind: "research", delivery, reported_at: ago(8 * HOUR), worker: { profile: "planner", role: "planner", model: "acme/x" } });
	const d = await viewer(t, { at: PINNED, seed: (stateDir) => {
		write(join(stateDir, "fleet.json"), { jobs: [
			research("cp-plan-done", "pipeline"), research("cp-research-done", "local"), research("cp-research-gating", "local"),
			job("cp-ship-unreviewed", "held", { reported_at: ago(HOUR) }),
		] });
		for (const id of ["cp-plan-done", "cp-research-done", "cp-research-gating", "cp-ship-unreviewed"]) status(stateDir, id, "idle");
		write(run(stateDir, "cp-research-gating", "gate-1", "pending.json"), { attempt: 1 });
	} });
	assert.deepEqual(groupsOf((await sessions(d)).workers), {
		"cp-plan-done": { group: "waiting_for_team", reason: "reported, awaiting close" },
		"cp-research-done": { group: "waiting_for_team", reason: "reported, awaiting close" },
		"cp-research-gating": { group: "automated_review", reason: "review running" },
		"cp-ship-unreviewed": { group: "automated_review", reason: "review not started" },
	});
	const tab = await d.open("#sessions?view=parent");
	await tab.find(".session-sidebar .fleet-group-waiting_for_team");
	assert.deepEqual(shown(tab, ".session-sidebar").map((g) => [g.group, g.rows]), [
		["automated_review", ["cp-research-gating", "cp-ship-unreviewed"]],
		["waiting_for_team", ["cp-plan-done", "cp-research-done"]],
	]);
});

// Scenario FG-3: Given the category fixture, When Done is opened and In progress collapsed, Then Done's rows link to
//   their job pages and a collapsed group renders no rows; the choice survives a reopen, and opening a worker of a
//   collapsed group shows that group open whatever its stored state.
test("FG-3: groups collapse, Done starts collapsed, the choice persists and the selected group stays open", { timeout: 120_000 }, async (t) => {
	const d = await viewer(t, { at: PINNED, seed: CATEGORIES });
	const tab = await d.open("#sessions?view=parent");
	const head = (id: string) => tab.$(`.session-sidebar .fleet-group-${id} .fleet-group-head`)!;
	const rowsOf = (id: string) => tab.$$(`.session-sidebar .fleet-group-${id} .shell-fleet-row`);
	await tab.find(".session-sidebar .fleet-group-done");
	assert.deepEqual([head("done").getAttribute("aria-expanded"), rowsOf("done").length], ["false", 0], "Done collapsed on first load");
	// cp-fleet-sidebar-vc7r: each header is the Apple v2 disclosure, a decorative chevron (CSS turns it on aria-expanded),
	//   the label and the count; the retired `::before` triangle left no chevron element.
	assert.deepEqual(tab.$$(".session-sidebar .fleet-group-head").map((h) => [...h.children].map((c) => `${c.className}:${c.getAttribute("aria-hidden")}`)),
		Array(5).fill(["fleet-group-chevron:true", "fleet-group-name:null", "fleet-group-count:null"]), "chevron, label, count");
	tab.click(head("done"));
	await until(() => rowsOf("done").length, (n) => n === 2, "Done rows");
	assert.deepEqual(rowsOf("done").map((a) => a.getAttribute("href")), ["#job/cp-merged-i9j0", "#job/cp-closed-k1l2"], "Done rows open the job page");
	tab.click(head("in_progress"));
	await until(() => rowsOf("in_progress").length, (n) => n === 0, "In progress collapsed");
	assert.equal(head("in_progress").getAttribute("aria-expanded"), "false");
	assert.deepEqual(JSON.parse(tab.storage.get("cp-sessions-fleet-collapsed")!), ["in_progress"], "stored collapse state");

	const again = await tab.reopen();
	await again.find(".session-sidebar .fleet-group-done .shell-fleet-row");
	assert.deepEqual(shown(again, ".session-sidebar").map((g) => [g.group, g.open, g.rows.length]),
		[["in_progress", "false", 0], ["automated_review", "true", 1], ["waiting_for_team", "true", 5], ["stuck", "true", 1], ["done", "true", 2]], "after reopen");

	const picked = await tab.reopen("#sessions?view=workers&id=cp-live-a1b2");
	const row = await picked.find('.session-sidebar .fleet-group-in_progress .shell-fleet-row[aria-current="page"]');
	assert.equal(row.getAttribute("href"), "#sessions?view=workers&id=cp-live-a1b2", "the selected worker's group renders open");
	picked.click(picked.$(".session-sidebar .fleet-group-in_progress .fleet-group-head")!);
	await new Promise((done) => setTimeout(done, 100));
	assert.equal(picked.$$(".session-sidebar .fleet-group-in_progress .shell-fleet-row").length, 1, "the selected group does not collapse");
});

// Scenario FG-4: Given a silent live worker, an owed review, an escalation, holds and a team-parked PR whose record
//   says `next: wait`, all from T0, When the clock moves to 1 s before and onto each threshold, Then each row keeps its
//   group until its threshold and is Stuck from it; the parked PR and the held review never pass Automated review.
test("FG-4: each threshold is a boundary: one second before it the row keeps its group, at it the row is Stuck", { timeout: 120_000 }, async (t) => {
	const T0 = ago(0);
	const d = await viewer(t, { at: PINNED, seed: (stateDir) => {
		write(join(stateDir, "fleet.json"), { jobs: [
			job("cp-silent", "waiting"), job("cp-owed", "held"), job("cp-held-review", "held"),
			job("cp-asked", "awaiting_merge", { awaiting_merge: parked(4, { handed_at: T0 }) }),
			job("cp-holding", "awaiting_merge", { awaiting_merge: parked(5, { handed_at: T0 }) }),
			job("cp-parked-wait", "awaiting_merge", { awaiting_merge: parked(6, { handed_at: T0 }) }),
		] });
		status(stateDir, "cp-silent", "working", { last_activity_at: T0 });
		status(stateDir, "cp-owed", "exited");
		status(stateDir, "cp-held-review", "exited");
		integration(stateDir, "cp-owed", "review", { updated_at: T0 });
		integration(stateDir, "cp-held-review", "review", { updated_at: T0 });
		integration(stateDir, "cp-parked-wait", "wait", { step: "start", updated_at: T0 });
		write(join(stateDir, "escalations.json"), { items: [escalation("es-wait4", "merge_refused", "cp-asked", T0)] });
		write(run(stateDir, "cp-holding", "integration-hold.json"), { job_id: "cp-holding", reason: "release freeze", held_at: T0 });
		write(run(stateDir, "cp-held-review", "integration-hold.json"), { job_id: "cp-held-review", reason: "demo hold", held_at: T0 });
	} });
	const read = async (seconds: number, key = "group") => {
		d.pin(new Date(NOW + seconds * 1000).toISOString());
		return Object.fromEntries((await sessions(d)).workers.map((w: Json) => [w.id, w.fleet_group?.[key]]));
	};
	const at = (seconds: number) => read(seconds);
	const groups = { "cp-silent": "in_progress", "cp-owed": "automated_review", "cp-held-review": "waiting_for_team",
		"cp-asked": "waiting_for_team", "cp-holding": "waiting_for_team", "cp-parked-wait": "waiting_for_team" };
	assert.deepEqual(await at(1799), groups, "1 s before STUCK_SILENT_SECONDS");
	assert.deepEqual(await at(1800), { ...groups, "cp-silent": "stuck" }, "at STUCK_SILENT_SECONDS");
	assert.deepEqual(await at(6 * HOUR - 1), { ...groups, "cp-silent": "stuck" }, "1 s before STUCK_PICP_STEP_HOURS");
	assert.deepEqual(await at(6 * HOUR), { ...groups, "cp-silent": "stuck", "cp-owed": "stuck" }, "at STUCK_PICP_STEP_HOURS");
	const held = await read(6 * HOUR, "reason");
	assert.deepEqual([held["cp-held-review"], held["cp-parked-wait"]], ["held by operator: demo hold", "with team 6h 0m · ?/? approvals"],
		"a held review and a team-parked `next: wait` never reach ST-10");
	const late = { ...groups, "cp-silent": "stuck", "cp-owed": "stuck" };
	assert.deepEqual(await at(24 * HOUR - 1), late, "1 s before STUCK_HOLD_HOURS");
	assert.deepEqual(await at(24 * HOUR), { ...late, "cp-asked": "stuck", "cp-holding": "stuck", "cp-held-review": "stuck" }, "at STUCK_HOLD_HOURS");
	assert.deepEqual(await read(24 * HOUR, "reason"), { "cp-silent": "no activity for 24h 0m", "cp-owed": "review owed on unknown head for 24h 0m",
		"cp-asked": "es-wait4 merge refused unanswered 24h 0m", "cp-holding": "integration held 24h 0m: release freeze",
		"cp-held-review": "integration held 24h 0m: demo hold", "cp-parked-wait": "with team 24h 0m · ?/? approvals" });
});

// Scenario FG-5: Given 300 parked jobs with the team, When the parent view loads, Then Waiting for team counts 300, and
//   collapsing it leaves none of those rows in the DOM.
test("FG-5: 300 parked jobs count 300 and a collapsed group renders none of them", { timeout: 120_000 }, async (t) => {
	const ids = Array.from({ length: 300 }, (_, i) => `cp-park-${String(i).padStart(3, "0")}`);
	const d = await viewer(t, { at: PINNED, seed: (stateDir) => {
		write(join(stateDir, "fleet.json"), { jobs: ids.map((id, i) => job(id, "awaiting_merge", { awaiting_merge: parked(100 + i) })) });
	} });
	const body = await sessions(d);
	assert.equal(body.workers.filter((w: Json) => w.fleet_group?.group === "waiting_for_team").length, 300);
	const tab = await d.open("#sessions?view=parent");
	await tab.find(".session-sidebar .fleet-group-waiting_for_team .shell-fleet-row");
	assert.equal(tab.$(".session-sidebar .fleet-group-waiting_for_team .fleet-group-count")?.textContent, "300");
	assert.equal(tab.$$(".session-sidebar .fleet-group .shell-fleet-row").length, 300);
	tab.click(tab.$(".session-sidebar .fleet-group-waiting_for_team .fleet-group-head")!);
	await until(() => tab.$$(".session-sidebar .fleet-group .shell-fleet-row").length, (n) => n === 0, "the collapsed group's rows gone");
});

// Scenario FG-9: Given a ledger-titled worker 2 h 5 m into its run and an untitled one with no recorded start, When a
//   worker route opens, Then the rail rows read the job title (else the id) and the elapsed (else the last activity's
//   time), and the Projects fold starts collapsed. Controls: `w.id` as title, `""` as time or no worker fold fail it.
test("FG-9: on a worker route the rail rows read the job title and elapsed, and Projects starts folded", { timeout: 120_000 }, async (t) => {
	const d = await viewer(t, { at: PINNED, seed: (stateDir, home) => {
		write(join(home, ".pi-command-post", "jobs.json"), { jobs: [{ id: "cp-titled-a1b2", title: "Rail title demo", status: "in_progress",
			labels: ["project:demo", "kind:ship"], blocked_by: [] }] });
		write(join(stateDir, "fleet.json"), { jobs: [job("cp-titled-a1b2", "waiting"), { ...job("cp-bare-c3d4", "waiting"), dispatched_at: undefined }] });
		status(stateDir, "cp-titled-a1b2", "working", { started_at: ago(2 * HOUR + 300), last_activity_at: ago(60) });
		write(run(stateDir, "cp-bare-c3d4", "status.json"), { job_id: "cp-bare-c3d4", phase: "working", last_activity_at: ago(120) });
	} });
	const tab = await d.open("#sessions?view=workers&id=cp-titled-a1b2");
	await tab.find('.session-sidebar .shell-fleet-row[title="cp-titled-a1b2"] .shell-fleet-title', (s) => s.textContent === "Rail title demo");
	const at = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" }).format(new Date(ago(120)));
	const rows = Object.fromEntries(tab.$$(".session-sidebar .fleet-group .shell-fleet-row").map((a) =>
		[a.getAttribute("title"), [a.querySelector(".shell-fleet-title")?.textContent, a.querySelector(".shell-fleet-time")?.textContent]]));
	assert.deepEqual(rows, { "cp-titled-a1b2": ["Rail title demo", "2h 5m"], "cp-bare-c3d4": ["cp-bare-c3d4", at] }, "title else id; elapsed else time");
	assert.equal(tab.$(".session-sidebar .project-rows-head")?.getAttribute("aria-expanded"), "false", "a worker's rail starts with Projects folded");
});

// Scenario FG-6: Given an unparseable integration.json, no escalations.json, a native-wait.json that is an array and a
//   job no predicate matches, When the parent view loads, Then it answers 200, the malformed rows fall through to their
//   phase-based group and the unmatched row has no group and renders after the groups: no fleet row is missing.
test("FG-6: malformed files never crash the view, never hide a row and never guess a group", { timeout: 120_000 }, async (t) => {
	const d = await viewer(t, { at: PINNED, seed: (stateDir) => {
		write(join(stateDir, "fleet.json"), { jobs: [job("cp-bad-int", "held"), job("cp-live-ok", "waiting"), job("cp-landed", "held")] });
		status(stateDir, "cp-bad-int", "exited");
		status(stateDir, "cp-live-ok", "working", { last_activity_at: ago(60) });
		status(stateDir, "cp-landed", "exited");
		write(run(stateDir, "cp-bad-int", "integration.json"), "{not json");
		integration(stateDir, "cp-landed", "done", { step: "close" });
		write(join(stateDir, "native-wait.json"), "[]");
	} });
	const body = await sessions(d);
	assert.deepEqual(groupsOf(body.workers), {
		"cp-bad-int": { group: "automated_review", reason: "review not started" },
		"cp-live-ok": { group: "in_progress", reason: "working" },
		"cp-landed": undefined,
	});
	const tab = await d.open("#sessions?view=parent");
	await tab.find(".session-sidebar .fleet-group");
	const all = tab.$$(".session-sidebar code.shell-fleet-id").map((c) => c.textContent);
	assert.deepEqual(all, ["cp-live-ok", "cp-bad-int", "cp-landed"], "every fleet row rendered, the unmatched one last");
	const landed = tab.$$(".session-sidebar .shell-fleet-row").find((a) => a.textContent!.includes("cp-landed"))!;
	assert.equal(landed.closest(".fleet-group"), null, "the unmatched row sits outside every group");
});
