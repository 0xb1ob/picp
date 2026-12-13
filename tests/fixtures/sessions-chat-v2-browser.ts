/**
 * Sessions chat v2 browser capture: the production app on loopback (production CSP, synthetic APIs), isolated headless
 * Chrome over CDP, PNGs plus manifest.json. `m3-transcript` serves the other screens' APIs from the real viewer.
 * `--stage <one of STAGES below> [--chrome <path>] --out <dir>`
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { crc32, deflateSync } from "node:zlib";
import { LAYOUT, SETTING_FIELDS } from "../../src/contracts.ts";
import { readSettings } from "../../src/settings.ts";
import { DRIVER_CHOICES } from "../../src/settings-control.ts";
import type { ControlStatusResponse, JobResponse, JobTranscriptResponse, PrChip, SessionEntry, SessionsResponse } from "../../src/viewer/api-types.ts";
import { APP_CSP, appPage } from "../../src/viewer/app-page.ts";
import { buildViewer } from "../../src/viewer/build.ts";
import { dispatch } from "../../src/viewer/server.ts";
import { overview } from "../../src/viewer/overview-view.ts";

const STAGES = ["pr1", "pr2", "pr3", "pr4", "pr5", "chips", "rollup", "notice", "m3-transcript", "m3-jobs", "m3-context", "m3-composer", "nav-simplify", "p3-quota", "m3-shell",
	"m3-fidelity-transcript", "m3-fidelity-surfaces", "m3-fidelity-composer", "full-match-shell", "full-match-transcript", "full-match-jobs", "full-match-log", "full-match-status",
	"full-match-diff", "full-match-commands", "project-sidebar", "reports-cards", "settings-cli", "settings-models", "working-line",
	"apple-v2-tokens", "apple-v2-chat", "apple-v2-dock", "apple-v2-dock-min", "apple-v2-shell", "apple-v2-working", "apple-v2-phone-list", "apple-v2-more", "apple-v2-jobs", "apple-v2-worker", "apple-v2-menu", "apple-v2-system-rows", "apple-v2-wake", "apple-v2-find",
	"codex-image"];
const { values: args } = parseArgs({ options: { stage: { type: "string" }, chrome: { type: "string", default: "/usr/bin/google-chrome" }, out: { type: "string" } } });
if (!args.stage || !STAGES.includes(args.stage)) throw new Error(`--stage must be one of ${STAGES.join(", ")} (later stages land with their PRs)`);
if (!args.out) throw new Error("--out <dir> is required");
const out = resolve(args.out);
const GENERATED = "2026-10-15T16:00:00Z";

const say = (id: string, at: string, who: string, text: string, over: Partial<SessionEntry> = {}): SessionEntry =>
	({ id, at, kind: "say", who, text, name: null, send_id: null, tag: null, failed: false, trace: [], ...over });
const tool = (id: string, at: string, name: string, text: string, summary?: string): SessionEntry => ({ ...say(id, at, "Assistant", text), kind: "tool", name, ...(summary ? { summary } : {}) });
/** Full match S2 shows job suffixes, so its ids end in four characters like real picp ids; S3 reuses its data. */
const S5 = args.stage === "full-match-status", S7 = args.stage === "full-match-diff", S6 = args.stage === "full-match-commands";
/** The sidebar's registered project rows (one long name), picp selected; they replaced the retired thread rail. */
const PS = args.stage === "project-sidebar", LONG_PROJECT = "billing-and-invoices-for-the-picp-drawer-slice-long-enough-to-ellipsize";
const S2 = args.stage === "full-match-transcript" || args.stage === "full-match-jobs" || args.stage === "full-match-log" || S5 || S7 || S6 || PS;
/** Reports card titles: both Reports grids with long titles, plus S3's Jobs list as the unchanged control. */
const RC = args.stage === "reports-cards";
/** Apple v2 tokens: the chat at 1440×900 and 390×844, each dark and light, with computed colors and the font stack. */
const AV = args.stage === "apple-v2-tokens";
/** Apple v2 chat (design screens 01, 02, 13): a dashboard send, a split reply, two asks open then answered. */
const AC = args.stage === "apple-v2-chat";
/** Apple v2 system rows (design `.sys`): the chat closing on a compact request, then the compaction divider. */
const SR = args.stage === "apple-v2-system-rows";
/** cp_image in the chat: one served PNG with a long alt and one the route no longer serves, the Activity fold off. */
const CI = args.stage === "codex-image";
const CI_SRC = "/api/report/cp-img-codex/files/screenshots/generated-01.png", CI_GONE = "/api/report/cp-img-gone/files/screenshots/generated-01.png";
const CI_ALT = "A flat blue circle centered on a white square, with an alt text long enough to wrap twice on a phone-width chat column";
/** A 64x64 solid blue PNG, synthetic. */
function ciPng(): Buffer {
	const chunk = (type: string, data: Buffer) => { const body = Buffer.concat([Buffer.from(type, "latin1"), data]), out = Buffer.alloc(12 + data.length);
		out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(crc32(body), 8 + data.length); return out; };
	const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(64 * 3, Buffer.from([0x1e, 0x5a, 0xd8]))]);
	const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(64, 0); ihdr.writeUInt32BE(64, 4); ihdr[8] = 8; ihdr[9] = 2;
	return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(Buffer.concat(Array(64).fill(row)))), chunk("IEND", Buffer.alloc(0))]);
}
/** Apple v2 question dock (screens 00, 08, 09, 14, 19): two open asks, one long, at 1440×900 and 390×844. */
const DOCK = args.stage === "apple-v2-dock";
/** Apple v2 minimized dock (screen 02): screen 02's two asks on an idle session, the dock and composer one card. */
const DM = args.stage === "apple-v2-dock-min";
/** Apple v2 Session menu (design screens 03, 10, 20, 21): the ⊙ popover, its Versions panel, then the phone sheet. */
const AM = args.stage === "apple-v2-menu";
/** Apple v2 working block (design screens 11, 12, 22): a busy turn after your message, three steps, a running tool. */
const AW = args.stage === "apple-v2-working";
/** A fleet wake's busy turn (cp-hide-wakeups): the relay at the turn's start, one step, a long human-facing reply streaming. */
const WAKE = args.stage === "apple-v2-wake";
/** Find in transcript (board item 01): a folded reply whose match is a long unbroken token, in Chat and a job. */
const FIND = args.stage === "apple-v2-find", FIND_TOKEN = `timeout-we-agreed-on-${"very-long-unbroken-".repeat(5)}value`;
/**
 * Apple v2 phone Sessions list (design screen 15): two open asks, two projects, an idle parent, four running
 * workers and one exited (`failed`) worker the Fleet leaves out.
 */
const PL = args.stage === "apple-v2-phone-list";
const PL_JOBS: [string, string, number][] = [["cp-qualify-pi-161-70du", "Qualify pi 1.6.1", 600], ["cp-fleet-worker-role-ku4s", "Show worker role on fleet rows", 840],
	["cp-az05", "Show queued time on the Jobs page, with a title long enough to wrap onto a second line and then ellipsize the rest of it", 360],
	["cp-d8kv", "Self-review: queued-time display", 300]];
/** Apple v2 More (screens 06, 18): two open asks, 7 projects · 4 worktrees, push on for this browser. */
const MORE = args.stage === "apple-v2-more";
/** Apple v2 Jobs (screens 05, 17): S3's jobs, two open questions (one names a queued job) and four worker slots. */
const AJ = args.stage === "apple-v2-jobs";
/** Apple v2 worker session (screens 04, 16): a running worker's brief, steps and About at 1440×900 and 390×844. */
const WK = args.stage === "apple-v2-worker", WID = "cp-fleet-worker-role-ku4s";
/** Design `.nav` (screens 13, 16): the phone top bar's controls, state line, title offset from centre, any strip. */
const TOPBAR = `(b => { const t = b.querySelector(".session-bar-id > strong").getBoundingClientRect();
	return [[...b.querySelectorAll(":scope > a, :scope > button, :scope > details > summary")].filter(e => e.getClientRects().length).map(e => e.getAttribute("aria-label")).join(", "),
		[...b.querySelector(".session-bar-sub").children].map(e => e.textContent).filter(Boolean).join(" · "),
		Math.round((t.left + t.right) / 2 - innerWidth / 2), [...document.querySelectorAll(".session-heading, .session-strip")].some(e => e.getClientRects().length) ? "strip" : "no strip"].join(" | "); })(document.querySelector("header.session-bar"))`;
/** `--background` as the shell computes it per scheme preference (Apple v2 light theme). */
const WIN = { dark: "#1c1c1e", light: "#ffffff" } as const;
/** Apple v2 shell: the 260 px sidebar on Chat, Jobs (Fleet open) and More at 1440×900; the phone tab bar at 390×844. */
const AS = args.stage === "apple-v2-shell";
/** Settings models: the pickers' own list read, loading then filled, beside a long saved model pi does not list. */
const SM = args.stage === "settings-models", LONG_MODEL = "openrouter/vendor-preview-model-with-a-very-long-identifier-2026-11-10";
const MODEL_IDS = ["anthropic/claude-fable-5-2", "anthropic/claude-haiku-5", "anthropic/claude-opus-5-5", "anthropic/claude-sonnet-5-5", "openai/gpt-5", "openai/gpt-6.1-sol"];
const modelsBody = (ids: string[] | null) => {
	const list = (models: string[] | null) => ({ models, error: null, loading: models === null, listed_at: models ? GENERATED : null });
	return { generated_at: GENERATED, pi: list(ids), claude: list(ids?.filter(id => id.startsWith("anthropic/claude-")) ?? null) };
};
let modelsLanded = false;
const JOB = S2 || RC ? "cp-sessions-v2-m4xq" : "cp-sessions-v2-pr2";
/** A cp-bridge wake as the transcript carries it: first line parsed off, `paths:` resolved (one left unresolved). */
const wake: SessionEntry = say("w1", "2026-10-15T08:03:30Z", "cp-bridge", [
	"PR #319 is waiting on CI. The diff review passed on 3f2a9c1; CI is still running on that head, so nothing is merged yet.",
	"The review left two low-confidence notes. They do not block the merge.", "paths:",
	`- /home/u/.pi-command-post/state/runs/${JOB}/artifact.md`, `- /home/u/.pi-command-post/state/runs/${JOB}`, `- /home/u/.pi-command-post/state/artifacts/${JOB}/report.md`,
].join("\n"), { kind: "system", tag: "bridge", bridge: { kind: "wake", job: JOB, id: null, receipt: "owner_observed" }, paths: [
	{ path: `/home/u/.pi-command-post/state/runs/${JOB}/artifact.md`, href: `#job/${JOB}`, read: null },
	{ path: `/home/u/.pi-command-post/state/runs/${JOB}`, href: `#job/${JOB}`, read: null },
	{ path: `/home/u/.pi-command-post/state/artifacts/${JOB}/report.md`, href: null, read: null },
] });
const TABLE = "| Job | Project | State | Head | Note |\n|---|---|---|---|---|\n"
	+ "| cp-sessions-v2-pr1 | picp | held | 3f2a9c1 | Themes, cards and dates for the Sessions transcript |\n"
	+ "| cp-very-long-job-identifier-that-keeps-going-to-force-a-scroll | demo-app | working | 9b77e02 | long cells scroll inside the table |\n"
	+ "| cp-ab12 | picp | done | 1c0ffee | merged |";
const entries: SessionEntry[] = [
	say("e1", "2026-10-14T09:12:00Z", "Operator", "Morning. Where is the Sessions redesign?"),
	say("e2", "2026-10-14T09:12:40Z", "Assistant", "PR 1 of 5 is in flight: tokens, cards and date separators. Status by job:\n\n" + TABLE),
	tool("t1", "2026-10-14T09:13:00Z", "bash", "git log --oneline -3"),
	tool("t2", "2026-10-14T09:13:05Z", "read", "viewer-app/screens/sessions.css"),
	say("e3", "2026-10-14T09:14:00Z", "Assistant", "The theme lives on `.shell-sessions` only, so Overview keeps its palette:\n\n```css\n.shell-sessions { color-scheme: light; background: var(--background); }\n```"),
	say("e4", "2026-10-15T08:02:00Z", "Operator", "Long words must wrap: https://github.com/example/picp/pull/1234/files#diff-0123456789abcdef0123456789abcdef0123456789abcdef", { project: "picp", ...(PS ? { projects: ["picp"] } : {}) }),
	say("e5", "2026-10-15T08:03:00Z", "Assistant", "They do; an inline `code-identifier-that-is-quite-long` chip wraps too.\n\nA second paragraph keeps the card readable on a phone without a horizontal page scroll, even when the reply runs to several lines of plain prose like this one."),
	wake,
	tool("k1", "2026-10-15T08:03:31Z", "thinking", "Let me verify the precedence claim before answering.", "Let me verify the precedence claim: docs say parent.json overrides CP_PARENT_MODEL"),
	tool("k2", "2026-10-15T08:03:35Z", "bash", "Arguments\n{\"command\":\"rg -n Models docs\"}\n\nResult\n## Models", "## Models"),
	tool("k3", "2026-10-15T08:03:38Z", "read", "Arguments\n{\"path\":\"src/service/supervise.ts\"}\n\nResult\n…", "src/service/supervise.ts"),
	tool("k4", "2026-10-15T08:03:40Z", "cp_integrate", `Arguments\n{"job_id":"${JOB}"}\n\nResult\nnext: wait`, `${JOB} · next: wait`),
	tool("k5", "2026-10-15T08:03:44Z", "fetch_content", "Arguments\n{\"url\":\"https://example.com/notes\"}\n\nResult\n…", "https://example.com/notes"),
	say("e6", "2026-10-15T08:04:00Z", "Assistant", "Anything else before I open the draft?"),
	tool("o1", "2026-10-15T08:04:10Z", "bash", "Arguments\n{\"command\":\"git status\"}\n\nResult\nclean", "git status"),
	tool("o2", "2026-10-15T08:04:12Z", "cp_parent", "Arguments\n{\"action\":\"status\"}\n\nResult\nrunning", "status · running"),
];
type Worker = SessionsResponse["workers"][number];
const workers: Worker[] = [
	{ id: "cp-sessions-v2-pr3", kind: "worker", job_id: "cp-sessions-v2-pr3", phase: "waiting", run_phase: "working", model: "fixture-model", live: true, last_activity: "2026-10-15T08:04:30Z" },
	{ id: "cp-held-review-with-a-long-job-id", kind: "worker", job_id: "cp-held-review-with-a-long-job-id", phase: "held", run_phase: "idle", model: "fixture-model", live: false, last_activity: "2026-10-15T07:40:00Z" },
];
const sessions: SessionsResponse = {
	generated_at: GENERATED, selected: "you", session_id: "op-session", entries, title: "Operator ↔ you", subtitle: "Full transcript", warnings: [], truncated: false,
	parent: { id: "cp-parent", kind: "parent", live: true, last_activity: "2026-10-15T08:04:20Z" }, workers, transcript: true, operator_sessions: [{ id: "op.jsonl", at: GENERATED }], operator_session: "op.jsonl",
};
/** PR 4: one open ask carded in the transcript; its options answer on the question dock, never as chips in the chat. */
const asked = (id: string, question: string) => ({ id, project: "picp", question, created_at: "2026-10-15T08:04:40Z", recommendation: "Merge after CI",
	options: [{ label: "Merge after CI", consequence: "Lands once the pushed head is green", reply: "" }, { label: "Hold for review", consequence: "Waits for a second review pass", reply: "" },
		{ label: "Close the PR without merging and file the remaining work as a new job", consequence: "Nothing lands; a long label wraps inside its chip", reply: "" }],
	source_escalation: null, job_ids: [], context: null, evidence_paths: [], reason: null, source_created_at: null, mandate_id: null, mandate_status: null, spend: null, spend_cap: null,
	mandate_objective: null, jobs: [], escalation: null, evidence: [] }) as unknown as NonNullable<SessionsResponse["open_asks"]>[number];
const askCard = (ask: ReturnType<typeof asked>, at: string): SessionEntry => ({ ...say(`c-${ask.id}`, at, "Operator → you", ask.question), kind: "ask", ask_id: ask.id, project: ask.project,
	ask: { id: ask.id, question: ask.question, options: ask.options, recommendation: ask.recommendation, state: "open", answer: null, answered_at: null, reason: null } });
const fullMatch = args.stage === "full-match-shell" || S2;
if (args.stage === "pr4" || args.stage === "pr5" || args.stage === "m3-context" || args.stage === "m3-shell" || args.stage === "m3-fidelity-transcript" || args.stage === "m3-fidelity-surfaces"
	|| args.stage === "m3-fidelity-composer" || fullMatch || DOCK) {
	const ask = asked("ask-pr4a", "PR #321 is green on its pushed head. Merge it, or hold it for another review?");
	sessions.entries = [...entries, askCard(ask, "2026-10-15T08:04:40Z")];
	sessions.open_asks = [ask];
	sessions.operator_context = { tokens: 61_000, window: 200_000, percent: 30.5, level: "ok", reason: null, model: "fixture-model", last_compact_at: null, thinking: null } as SessionsResponse["operator_context"];
}
/** Apple v2 chat: `open` gives screen 02's waiting asks; answered gives screen 01's pills and "Nothing needs you". */
const appleChat = (open: boolean) => {
	const at = (hm: string) => `2026-10-15T${hm}:00Z`;
	const asks = [asked("ask-ac01", "Raise the Claude CLI worker limit from 4 to 6?"),
		{ ...asked("ask-ac02", "Drop the stale question job cp-qth9 that has waited since last week for an answer nobody gave it?"), project: "snipeclub-auto-bot" }];
	const answers = ["Keep 4", "Drop it"];
	const card = (i: number) => { const c = askCard(asks[i]!, at("08:10"));
		return open ? c : { ...c, tag: "answered", ask: { ...c.ask!, state: "answered" as const, answer: answers[i]!, answered_at: at("08:12") } }; };
	const dashboard = (id: string, hm: string, text: string, ask?: string): SessionEntry =>
		say(id, at(hm), "Operator (dashboard)", text, { kind: "via", tag: "dashboard", dashboard_id: `dc-20261015${hm.replace(":", "")}00-0123abcd`, ...(ask ? { ask_id: ask } : {}) });
	const split = [{ text: "Three jobs are still running. One question is open: whether to raise the worker limit from 4 to 6.", projects: ["picp"], source: "header" as const },
		{ text: "Should I drop the old question job `cp-qth9`? I recommend it. J6 is still waiting for you to say \u201cdone\u201d on the MT5 steps.", projects: ["snipeclub-auto-bot"], source: "header" as const }];
	sessions.entries = [
		dashboard("a1", "07:55", "Report, then ask if I should create GitHub/GitLab issues for them and add the GitHub ones to the engineering board. Then ask if I should start working on them."),
		say("a2", at("08:10"), "Assistant", "I\u2019ve saved my working notes for the next part of this session. Three picp jobs are still running: the pi 1.6.1 upgrade, the worker-role badge, and the queued-time display on the Jobs page.\n\nTwo things need your answer:"),
		tool("a3", at("08:10"), "thinking", "Two dashboard cards are open; listing both in the update.", "Two dashboard cards are open; listing both in the update."),
		tool("a4", at("08:10"), "cp_parent", "Arguments\n{\"action\":\"ask\"}\n\nResult\nok", "asks \u2192 ask-ac01, ask-ac02"),
		card(0), card(1),
		say("a5", at("08:10"), "Assistant", split.map(p => p.text).join("\n\n"), { segments: split }),
		...(open ? [] : [dashboard("a6", "08:12", "ask-ac01: Keep 4", "ask-ac01"), dashboard("a7", "08:12", "ask-ac02: Drop it", "ask-ac02"),
			say("a8", at("08:13"), "Assistant", "Done. The worker limit stays at 4, and `cp-qth9` is dropped. Four picp jobs are still running; queued ones start as slots free up."),
			tool("a9", at("08:13"), "bash", "Arguments\n{}\n\nResult\nok", "git status")]),
	];
	sessions.open_asks = open ? asks : [];
};
if (AC || AW || WAKE || FIND) {
	appleChat(false);
	sessions.operator_context = { tokens: 72_000, window: 1_000_000, percent: 7.2, compact_at: 200_000, level: "ok", reason: null, model: "anthropic/claude-opus-5-5", last_compact_at: null, thinking: null } as SessionsResponse["operator_context"];
	sessions.operator_driver = "claude";
}
if (DM) appleChat(true);
if (CI) {
	appleChat(false);
	const made = (id: string, src: string, hm: string): SessionEntry => ({ ...tool(id, `2026-10-15T${hm}:00Z`, "cp_image", `Arguments\n{"job_id":"cp-img"}\n\nResult\nFiled.`, "Filed screenshots/generated-01.png"),
		generated_image: { src, alt: CI_ALT, width: 64, height: 64 } });
	sessions.entries.push(made("ci1", CI_SRC, "08:14"), made("ci2", CI_GONE, "08:15"));
}
if (SR) {
	appleChat(false);
	const system = (id: string, hm: string, who: string, text: string) => say(id, `2026-10-15T${hm}:00Z`, who, text, { kind: "system", tag: who === "compaction" ? null : "system" });
	sessions.entries.push(system("sr1", "08:14", "operator-compact-request", "Context is at 151536 tokens, over the 150000 threshold. Write compaction instructions from the current work: "
		+ "operator delegation and standing mandate, in-flight jobs and PRs with heads, open decisions, what's on hold, next steps, and the latest handoff paths. Then call self_compact. "
		+ "If this run settles without it, compaction runs automatically from the latest handoff."), system("sr2", "08:15", "compaction", "Context compacted (153943 tokens before)"));
}
if (PL) {
	appleChat(true);
	sessions.projects = ["picp", "snipeclub-auto-bot"];
	sessions.parent = { ...sessions.parent, live: false, context: { tokens: null, window: null, percent: null, level: null, reason: null, model: "anthropic/claude-sonnet-5-5", last_compact_at: null, thinking: null } as SessionsResponse["operator_context"] };
	sessions.workers = [...PL_JOBS.map(([id]) => ({ id, kind: "worker" as const, job_id: id, phase: "waiting", run_phase: "working", model: "fixture-model", live: true, last_activity: "2026-10-15T08:04:30Z" })),
		{ id: "cp-exited-q9zz", kind: "worker" as const, job_id: "cp-exited-q9zz", phase: "failed", run_phase: "exited", model: "fixture-model", live: false, last_activity: "2026-10-15T07:00:00Z" }];
}
/** M3 shell: committed captures name picp only, so the table's second project reads picp too. */
const picpOnly = args.stage === "m3-shell" || args.stage === "m3-fidelity-transcript" || args.stage === "m3-fidelity-surfaces" || args.stage === "m3-fidelity-composer" || fullMatch;
// Screens 08, 09 and 19: the long ask is the design's own, a question after its description, two long options.
if (DOCK) sessions.open_asks = [{ ...sessions.open_asks![0]!, context: "- CI is green on the pushed head 3f2a9c1.\n- One review attempt passed; its two notes do not block the merge." },
	{ ...asked("ask-pr4b", "Both use the same skill file and the same gates you picked: report, then a card asking whether to create GitHub/GitLab issues (GitHub ones go on the Engineering board), "
		+ "then a card asking whether to start fixes. The remaining choice is how the skill runs. Either way the skill lives in operator/skills/prod-errors-review/ and installing it needs one "
		+ "symlink command from you, which I’ll put on a card at the end. Should the error-review skill run as a fleet job with a board, or inline in my session?"),
	recommendation: "Fleet job + board", context: "- Fleet job: the 11-24 run took 14 minutes and delivered a board.\n- Inline: no job cost and no wait for dispatch, but no board.",
	options: [{ label: "Fleet job + board", reply: "", consequence: "Like 11-24: @prod-errors-review makes me start one read-only job with the skill attached. It queries production Grafana, "
		+ "checks code and releases in the named repos, and publishes a board (about 15 minutes). It keeps my session free for your follow-ups." },
	{ label: "Inline in operator", reply: "", consequence: "Like 10-29: I query Grafana myself and reply with a report link. Faster and works with the parent stopped, but there’s no board, "
		+ "code checks are shallower, and a big window fills my context." }] }];
if (picpOnly) sessions.entries = sessions.entries.map(e => ({ ...e, text: e.text.replaceAll("demo-app", "picp") }));
/** Apple v2 worker: screen 04's job; `long` swaps in a 200-character title and description to hold the layout. */
const workerJob = (long: boolean) => ({ ...job, description: long ? `${"Adds a small role badge to each worker in the sidebar Fleet list and on the Jobs list. ".repeat(6)}${"unbroken-".repeat(12)}`
	: "Adds a small role badge (planner, implementer or gate-reviewer) to each worker in the sidebar’s Fleet list and on the Jobs list.",
	ask_reference: { kind: "job", project: "picp", job_id: WID }, evidence_lookup: { supported: true, why: "fixture" },
	job: { ...job.job, id: WID, title: long ? `Show worker role on fleet rows, ${"and keep every long title inside the About inspector and the phone bar ".repeat(2)}`.slice(0, 200) : "Show worker role on fleet rows",
		phase: "waiting", elapsed_seconds: 14 * 60 + 20, limit_seconds: 180 * 60, model: "anthropic/claude-opus-5-5", worker_role: { label: "Implementer", short: "Impl" }, finished_at: null, ledger_status: "in_progress",
		todos: [{ content: "Trace where `worker.role` comes from", status: "completed", active_form: "Tracing worker.role" },
			{ content: "Read how the contract defines roles and profiles", status: "completed", active_form: "Reading the contract" },
			{ content: "Decide the design", status: "completed", active_form: "Deciding the design" },
			{ content: "Update the grids and column tests", status: "in_progress", active_form: "Checking which tests pin the column lists" },
			{ content: "Open the PR, review and CI", status: "pending", active_form: "Opening the PR" }] } }) as unknown as JobResponse;
if (WK) {
	const at = (hm: string) => `2026-10-15T${hm}:00Z`, w = (id: string, hm: string, text: string) => say(id, at(hm), "Worker", text);
	const ctx = { tokens: 180_000, window: 1_000_000, percent: 18, level: "ok", reason: null, model: "anthropic/claude-opus-5-5", last_compact_at: null, thinking: "high" } as Worker["context"];
	Object.assign(sessions, { selected: "workers", session_id: WID, title: WID, subtitle: "", transcript: undefined, operator_sessions: undefined, operator_session: undefined, open_asks: undefined,
		workers: [{ id: WID, kind: "worker", job_id: WID, project: "picp", phase: "waiting", run_phase: "working", model: "anthropic/claude-opus-5-5", thinking: "high", driver: "claude",
			worker_role: { label: "Implementer", short: "Impl" }, live: true, last_activity: at("14:12"), context: ctx }, ...workers],
		entries: [say("b1", at("13:58"), "Parent", "Show each worker’s role on fleet rows. Read `worker.role` (planner, implementer or gate-reviewer) from the fleet contract and show it as a small badge in the sidebar’s Fleet list and on the Jobs list. "
			+ "Label repair and reviewer processes too. Update the tests that pin the column lists rather than break them.\n\nRules: keep the change small, run only the touched test files, and report with the PR url."),
		w("r1", "14:07", "Reading the existing projections: the fleet `JobRow` already carries a raw `worker.role` field, so I’m checking where it comes from and who uses it."),
		tool("s1", at("14:07"), "read", "Arguments\n{}\n\nResult\nok", "src/contracts/runs.ts:340"),
		w("r2", "14:08", "The contract has three roles (`planner`, `implementer`, `gate-reviewer`) on `worker.role`, with the profile name on `worker.profile`."),
		tool("s2", at("14:09"), "bash", "Arguments\n{}\n\nResult\nok", "tests/viewer-serving-retained.test.ts:437"),
		w("r3", "14:12", "Design decided. Before touching the grids I’m checking which tests pin the current column lists and CSS tracks, so I update them rather than break them.")] });
}
/** M3 fidelity B: an own message before the ask, so one capture holds a bubble, a reply, the ask and both sends. */
if (args.stage === "m3-fidelity-transcript") sessions.entries.splice(-1, 0, say("e7", "2026-10-15T08:04:30Z", "Operator", "Hold the merge until I have read the review."));
/** Full match S2: four-character suffixes, a recorded multi-line context, and a PR chip whose CI slot is unrecorded. */
if (S2) {
	const ids: Record<string, string> = { "cp-sessions-v2-pr3": "cp-transcript-steps-t7ah", "cp-held-review-with-a-long-job-id": "cp-held-review-k2pq" };
	sessions.workers = sessions.workers.map(w => ({ ...w, id: ids[w.id] ?? w.id, job_id: w.job_id && (ids[w.job_id] ?? w.job_id) }));
	sessions.open_asks = sessions.open_asks!.map(a => ({ ...a, context: "- CI is green on the pushed head 3f2a9c1.\n- One review attempt passed; its two notes do not block the merge.\n- The PR changes viewer-app files only." }));
	const url = "https://github.com/o/picp/pull/321";
	sessions.pr_chips = { [url]: { kind: "pr", url, number: 321, repo: "o/picp", job_id: JOB, head_sha: "3f2a9c1e".padEnd(40, "0"), state: "open", merge_sha: null,
		closed_by: null, job_status: null, ci: null, review: "pass" } };
	sessions.entries.splice(-1, 0, say("e8", "2026-10-15T08:04:35Z", "Assistant", `**[picp]** ${url} passed its review; CI has not reported on that head yet.`));
}
/** Chips: every PR state, CI and review value, the three issue forms, a long repo name, and a `#7` code span. */
if (args.stage === "chips") {
	const gh = "https://github.com/o/picp", long = "https://github.com/an-organisation-with-a-long-name/a-repository-name-that-keeps-going-for-wrapping";
	const pr = (n: number, over: Partial<PrChip>, base = gh): PrChip => ({ kind: "pr", url: `${base}/pull/${n}`, number: n, repo: base.slice(19), job_id: `cp-chip-${n}`, head_sha: "3f2a9c1e".padEnd(40, "0"),
		state: "open", merge_sha: null, closed_by: null, job_status: null, ci: null, review: null, ...over });
	const issue = (n: number, over: Partial<PrChip>): PrChip => ({ ...pr(n, { kind: "issue", head_sha: null, job_id: null, state: null }), url: `${gh}/issues/${n}`, ...over });
	const chips = [pr(355, { state: "draft", ci: "green", review: "running" }), pr(356, { state: "merged", merge_sha: "9b77e02".padEnd(40, "1"), ci: "green", review: "pass" }),
		pr(357, { state: "open", ci: "pending", review: "revise" }), pr(358, { state: "closed", ci: "red", head_sha: null }), pr(359, { state: "unknown", ci: "unreadable" }),
		pr(1234567, { state: "open", ci: "red", review: "revise" }, long),
		issue(328, { state: "closed", closed_by: { url: `${gh}/pull/356`, number: 356 }, job_id: "cp-issue-328", job_status: "closed" }), issue(330, { state: "open", job_id: "cp-issue-330", job_status: "in_progress" }), issue(329, {})];
	sessions.pr_chips = Object.fromEntries(chips.map(c => [c.url, c]));
	const links = Object.fromEntries(chips.filter(c => c.repo === "o/picp").map(c => [`#${c.number}`, c.url]));
	sessions.entries = [...entries,
		say("p1", "2026-10-15T08:04:30Z", "Assistant", `**[picp]** CI is green on ${gh}/pull/355 and its review is running; #357 waits on CI after a revise.`, { links }),
		say("p2", "2026-10-15T08:04:35Z", "Assistant", "**[picp]** #356 merged and closes #328. #330 is still open, #329 has no record, and `#7` in code stays text.\n\n- #358 closed unmerged\n- #359 has a stale receipt", { links }),
		say("p3", "2026-10-15T08:04:38Z", "Assistant", `Another repo: ${long}/pull/1234567 is red.`),
	];
}
/** Rollup: three turns on one PR (a job's CI wake, its review relay, a job-less HELD PR LANDED), another job, you. */
if (args.stage === "rollup") {
	const url = "https://github.com/o/picp/pull/360", a = "cp-rollup-pr-a-long-job-identifier", b = "cp-other-job";
	sessions.pr_chips = { [url]: { kind: "pr", url, number: 360, repo: "o/picp", job_id: a, head_sha: "3f2a9c1e".padEnd(40, "0"), state: "merged", merge_sha: "9b77e02".padEnd(40, "1"),
		closed_by: null, job_status: null, ci: "green", review: "pass" } };
	const notice = (id: string, at: string, job: string | null, text: string) => say(id, at, "cp-bridge", text, { kind: "system", tag: "bridge", bridge: { kind: job ? "wake" : "held_pr_landed", job, id: null, receipt: null } });
	sessions.entries = [...entries,
		notice("u1", "2026-10-15T08:04:20Z", a, "CI finished green on the pushed head 3f2a9c1."),
		say("v1", "2026-10-15T08:04:25Z", "Assistant", `**[picp]** ${a}: CI is green on ${url}; starting the review.`),
		notice("u2", "2026-10-15T08:04:40Z", a, "Review attempt 1 started on 3f2a9c1."),
		say("v2", "2026-10-15T08:04:45Z", "Assistant", `**[picp]** ${a}: review is running on ${url}. Nothing to decide yet.`),
		notice("u3", "2026-10-15T08:05:10Z", null, "HELD PR LANDED"),
		say("v3", "2026-10-15T08:05:15Z", "Assistant", `**[picp]** ${url} merged as 9b77e02 after a passing review; the worktree is torn down and the job is closed.`),
		notice("u4", "2026-10-15T08:05:30Z", b, "Worker reported done."),
		say("v4", "2026-10-15T08:05:35Z", "Assistant", `**[picp]** ${b} finished; no PR for this one.`),
		say("v5", "2026-10-15T08:05:50Z", "Operator", "Thanks. Anything else waiting?"),
	];
}
/** Notice: a bridge wake naming a draft PR chips it like the relay's turn card below it. */
if (args.stage === "notice") {
	const url = "https://github.com/o/picp/pull/381", job = "cp-e2e-migration-p2-tyir";
	sessions.pr_chips = { [url]: { kind: "pr", url, number: 381, repo: "o/picp", job_id: job, head_sha: "5cda64f5989e".padEnd(40, "0"), state: "draft", merge_sha: null,
		closed_by: null, job_status: null, ci: "green", review: "pass" } };
	sessions.entries = [...entries,
		say("u1", "2026-10-15T08:04:20Z", "cp-bridge", `[picp] CI GREEN — ${job}: cp_review attempt 2 started on 5cda64f5989e — handled in code, no parent turn. ${url}`,
			{ kind: "system", tag: "bridge", bridge: { kind: "wake", job, id: null, receipt: null } }),
		say("v1", "2026-10-15T08:04:25Z", "Assistant", `**[picp]** ${job}: review is running on ${url}.`),
	];
}
const body = (text: string) => ({ kind: "message" as const, text });
const control: ControlStatusResponse = {
	generated_at: GENERATED, enabled: true, running: true, reason: null, token: "fixture-token", busy: true, pending: true, session_file: "op.jsonl", recent: [], images: true, files: true,
	sends: [
		{ id: "dc-queued", at: "2026-10-15T08:05:00Z", state: "queued", reason: null, ask_id: null, editable: true, body: body("Queued while the session is busy: open it as a draft.") },
		{ id: "dc-failed", at: "2026-10-15T08:06:00Z", state: "failed", reason: "Session stopped before delivery", ask_id: null, body: body("This one failed to deliver.") },
	],
	offline: false, held: 0, inbox_token: null, start_unavailable: null, launchers: { tmux: false, herdr: false }, resume: { tmux: false, herdr: false },
};
// Apple v2 chat: an idle session with nothing queued (design screens 01, 02, 13).
if (AC || AM || DM || SR || CI) Object.assign(control, { busy: false, pending: false, sends: [] });
// The Session menu's Restart rows enabled, as screen 03 draws them.
// A long session file name, as the armed "Tap again to restart · resumes <file>" names it.
if (AM) Object.assign(control, { restart: { supported: true, reason: null, blockers: [] }, session_file: `native-operator-${"1797000000000-".repeat(4)}session.jsonl` });
if (AW) {
	const at = (s: number) => new Date(Date.now() - s * 1000).toISOString();
	sessions.entries.push(say("w1", at(42), "Operator (dashboard)", "Actually, raise the limit to 6 and start the queued self-review.", { kind: "via", tag: "dashboard", dashboard_id: "dc-20261015081400-0123abcd" }),
		tool("w2", at(40), "thinking", "Raising max_concurrent to 6.", "Raising max_concurrent to 6. One-line config change, then dispatch the queued review."),
		tool("w3", at(30), "edit", "Arguments\n{}\n\nResult\nok", "data/native.json · max_concurrent 4 → 6"),
		tool("w4", at(20), "cp_parent", "Arguments\n{}\n\nResult\nok", "reload config · ok"));
	Object.assign(control, { busy: true, pending: false, sends: [], activity: { tool: "cp_parent", action: "dispatch cp-review-ku4s · waiting for the worker to start", since: at(8) },
		reply: { text: "On it.\n\nStarting the queued self-review `cp-review-ku4s`", since: at(12) }, turn_since: at(41) });
}
if (WAKE) {
	const at = (s: number) => new Date(Date.now() - s * 1000).toISOString();
	sessions.entries.push({ ...say("k1", at(9), "cp-bridge", "CI failed on cp-wake-ku4s\nRELAY BODY"), kind: "system", tag: "bridge", bridge: { kind: "wake", job: "cp-wake-ku4s", id: null, receipt: "owner_observed" } },
		tool("k2", at(6), "bash", "Arguments\n{}\n\nResult\nok", "git status"));
	Object.assign(control, { busy: true, pending: false, sends: [], activity: { tool: "bash", action: "git log", since: at(3) }, turn_since: at(9),
		reply: { text: `[picp] cp-wake-ku4s CI failed on the ${"very-long-unbroken-check-name-".repeat(4)}suite; rerunning it before asking you anything`, since: at(2) } });
}
if (FIND) {
	sessions.entries.splice(2, 0, say("f1", "2026-10-15T07:58:00Z", "Assistant", `Agreed on the limits.\nDetails:\nThe ${FIND_TOKEN} stays at 30 minutes for every job.`));
}
if (args.stage === "working-line") control.activity = { tool: "cp_parent", action: "send", since: new Date(Date.now() - 9_000).toISOString() };
/** A done job for the card's "Open job transcript →"; shaped as in tests/viewer-job-detail-render-retained.test.ts. */
const job = { generated_at: GENERATED, awaiting_count: 0, description: null, mandate: null, timeline: [], timeline_truncated: false, files_href: null, artifact_href: null, artifact_name: null, run_href: null, reports: [], asks: [], questions: [], warnings: [],
	job: { id: JOB, project: "picp", title: "Sessions chat v2 PR 2", phase: "done", model: null, script_path: null, elapsed_seconds: null, limit_seconds: null, head: null, ci: null, review: null, review_attempts: 0, routing: null, note: null, ledger_status: "closed", ledger_disagrees: false, mandate_id: null, cost_usd: null, pr_url: null, pr_status: null, finished_at: GENERATED, finished_today: false, merge_sha: null, failure: null, summary: "Steps card and the Job transcript link.", blockers: [], context: null } } as unknown as JobResponse;
const jobTranscript: JobTranscriptResponse = { entries: [say("j1", "2026-10-15T08:00:00Z", "Worker", "Reading the task file."), tool("j2", "2026-10-15T08:00:05Z", "read", "Arguments\n{}\n\nResult\nok", "Read the plan")], truncated: false, warning: null, from: null, to: null };
if (FIND) jobTranscript.entries.push(say("j3", "2026-10-15T08:00:09Z", "Worker", `Applied the ${FIND_TOKEN} from the brief.`));
/** GETs the app makes but this fixture leaves empty: answered 404, like a viewer without that feature. */
const ABSENT = new Set(["/api/version", "/api/push", "/api/devices/notices", "/api/skills", "/api/workspace/status"]);

const scratch = mkdtempSync(join(tmpdir(), "cp-sessions-v2-fixture-"));
const profile = mkdtempSync(join(tmpdir(), "cp-sessions-v2-chrome-"));
const streams = new Set<ServerResponse>();
const posts: string[] = [], unexpected: string[] = [];
let chrome: ChildProcess | undefined;
let reportGone = false;
const diffShas: Record<string, string> = {};
/** Full match S7: the job's recorded envelope; the browser never names a sha. */
const diffAt = (head: string) => {
	mkdirSync(join(scratch, LAYOUT.runs, JOB), { recursive: true });
	writeFileSync(join(scratch, LAYOUT.runs, JOB, "envelope.json"), JSON.stringify({ envelope: { base_sha: diffShas.base, head_sha: head, branch: JOB } }));
};
const server = createServer();
const deadline = <T>(what: string, ms: number, run: Promise<T>) => {
	let timer: ReturnType<typeof setTimeout> | undefined;
	return Promise.race([run, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} exceeded ${ms} ms`)), ms); })]).finally(() => clearTimeout(timer));
};
try {
	if (args.stage === "p3-quota") {
		// P3: two failed jobs and their intents on the scratch home; the real viewer projects them (overdue, held).
		const put = (file: string, value: unknown) => { mkdirSync(join(scratch, file, ".."), { recursive: true }); writeFileSync(join(scratch, file), JSON.stringify(value)); };
		const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString().replace(/\.\d{3}Z$/, "Z");
		const ids = ["cp-quota-due", "cp-quota-held"];
		put(".pi-command-post/jobs.json", { jobs: ids.map(id => ({ id, title: `${id} fixture`, status: "in_progress", labels: ["project:demo", "kind:ship"] })) });
		put(LAYOUT.fleetFile, { jobs: [...ids.map(job_id => ({ job_id, project: "demo", kind: "ship", phase: "failed", dispatched_at: ago(60), failure: { class: "model_call_failed", message: "quota continuation pending", at: ago(50) } })),
			// Native routing S3: picp research jobs for the Driver fact, a fallback reason at its
			// 200-character cap and a native run.
			{ job_id: "cp-s3-fallback-f4bk", project: "picp", kind: "research", phase: "held", dispatched_at: ago(40), worker: { model: "fixture-model" }, routing: { requested_driver: "claude",
				driver: "pi", driver_reason: `window: seven_day_opus rejected with no reset time; ${"a-long-unbroken-native-availability-reason-".repeat(4)}`.slice(0, 200) } },
			{ job_id: "cp-s3-native-n4tv", project: "picp", kind: "research", phase: "held", dispatched_at: ago(30), worker: { model: "anthropic/claude-opus-4-5", driver: "claude" },
				routing: { requested_driver: "claude", driver: "claude", thinking: "high", driver_reason: "rule: native-research prefers claude; effort high" } }] });
		put(".pi-command-post/jobs.json", { jobs: [...ids.map(id => ({ id, title: `${id} fixture`, status: "in_progress", labels: ["project:demo", "kind:ship"] })),
			{ id: "cp-s3-fallback-f4bk", title: "Research the picp Quota line's Claude item", status: "in_progress", labels: ["project:picp", "kind:research"] },
			{ id: "cp-s3-native-n4tv", title: "Research the picp Driver fact", status: "in_progress", labels: ["project:picp", "kind:research"] }] });
		// The native run's TodoWrite list for its Progress card: one item at 180 chars, step 2 of 3.
		const todos = [{ content: "Read the Driver fact's routing record", status: "completed", active_form: "Reading the routing record" },
			{ content: "Write the plan", status: "in_progress", active_form: `Writing the plan: ${"a-long-unbroken-progress-item-".repeat(6)}`.slice(0, 180) },
			{ content: "Report the plan", status: "pending", active_form: "Reporting the plan" }];
		put(join(LAYOUT.runs, "cp-s3-native-n4tv", "status.json"), { schema_version: 1, job_id: "cp-s3-native-n4tv", phase: "working", turns: 2, tool_calls: 3, todos,
			usage: { input: 0, output: 0, cache_read: 0, cache_write: 0, total_tokens: 0, cost_usd: 0 }, started_at: ago(30), last_activity_at: ago(1), event_count: 6, reported: false });
		const intent = (job_id: string, delivery: string, reason?: string) => ({ continuation_id: `${job_id}:quota:1`, job_id, generation: 1, state: "pending", delivery, capability_version: "mock-quota-reset/1",
			signal: { resetsAtUtc: ago(30), resetsAtEpochSeconds: Math.floor(Date.parse(ago(30)) / 1000) }, attempts: delivery === "waiting" ? 0 : 1, ...(reason ? { reason } : {}) });
		put(join(LAYOUT.state, "quota-continuation.json"), { schema_version: 1, eligibility: {}, policy: { home: { enabled: true, changed_at: ago(90), actor: "operator" }, jobs: {} },
			intents: [intent("cp-quota-due", "waiting"), intent("cp-quota-held", "ambiguous", "revive refused: cannot revive cp-quota-held (tool_child_alive)")] });
	}
	if (S7) {
		// Full match S7: a real picp clone the real viewer diffs (base, head, big); its fleet record names the PR.
		const repo = join(scratch, LAYOUT.projects, "picp"), git = (...a: string[]) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8" }).trim();
		const commit = (name: string, files: Record<string, string | Uint8Array>) => {
			for (const [file, body] of Object.entries(files)) { mkdirSync(join(repo, file, ".."), { recursive: true }); writeFileSync(join(repo, file), body); }
			git("add", "-A"); git("commit", "-m", name, "--quiet"); diffShas[name] = git("rev-parse", "HEAD");
		};
		mkdirSync(repo, { recursive: true }); git("init", "-b", "main", "--quiet");
		for (const [k, v] of [["user.name", "cp fixture"], ["user.email", "cp@fixture.invalid"], ["commit.gpgsign", "false"]]) git("config", k!, v!);
		const css = "viewer-app/components/workspace-log.css";
		commit("base", { [css]: ".workspace-log { display: flex; }\n.workspace-log-tab { color: var(--dim); }\n" });
		commit("head", { [css]: ".workspace-log { display: flex; }\n.workspace-log-tab { color: var(--muted); }\n.workspace-log-diff-add { color: var(--green); }\n",
			"viewer-app/components/escaped-fixture.ts": `export const html = "<img src=x onerror=alert(1)>";\nexport const long = "${"a-very-long-unbroken-token-".repeat(8)}";\n`,
			"docs/logo-fixture.png": Buffer.from([137, 80, 78, 71, 0, 0, 0, 13, 0, 255]) });
		commit("big", { "docs/big-fixture.txt": "one line of the oversized fixture file that the diff cuts short\n".repeat(6000) });
		mkdirSync(join(scratch, LAYOUT.fleetFile, ".."), { recursive: true });
		writeFileSync(join(scratch, LAYOUT.fleetFile), JSON.stringify({ jobs: [{ job_id: JOB, project: "picp", kind: "ship", delivery: "pr", phase: "held", branch: JOB,
			dispatched_at: GENERATED, receipts: [{ kind: "pr", status: "open", title: "Diff", url: "https://github.com/o/picp/pull/741" }] }] }));
		diffAt(diffShas.head!);
	}
	const app = await buildViewer({ stateDir: join(scratch, LAYOUT.state) });
	const empty = overview({ home: scratch, stateDir: join(scratch, LAYOUT.state) }, Date.parse(GENERATED));
	const routes: Record<string, unknown> = { "/api/sessions": sessions, "/api/overview": empty, "/api/operator/control": control, [`/api/job/${JOB}`]: job, [`/api/job/${JOB}/transcript`]: jobTranscript };
	if (AS) {
		// The design's sidebar figures (Claude ok, $11.04 today · 2 done, 4 running, badge 2); Fleet lists two jobs.
		const flight = (id: string, title: string, phase: string, elapsed_seconds: number) => ({ id, project: "picp", title, phase, model: null, script_path: null, elapsed_seconds,
			limit_seconds: null, head: null, ci: null, review: null, review_attempts: 0, routing: null, note: null });
		routes["/api/overview"] = { ...empty, awaiting: { ...empty.awaiting, count: 2 }, in_flight: [flight("cp-qualify-pi-161-70du", "Qualify pi 1.6.1", "working", 600),
			flight("cp-fleet-worker-role-with-a-long-identifier-ku4s", "Show worker role on fleet rows, a title long enough to ellipsize", "waiting", 840)] };
		const read = { availability: "ok", observed_at: GENERATED };
		routes["/api/workspace/status"] = { generated_at: GENERATED, day: { from: GENERATED, to: GENERATED, tz: "UTC" }, quota: { availability: "missing", observed_at: null, observation: null },
			spend: { ...read, usd: 11.04 }, working: { ...read, count: 4 }, done: { ...read, count: 2 }, claude: { state: "ok", label: "Claude ok", detail: "fixture" } };
	}
	if (args.stage === "pr5" || args.stage === "m3-composer") routes["/api/skills"] = { generated_at: GENERATED, skipped: [], omitted: 0, skills: [
		{ name: "cp-pr-review", description: "Review a pull request against its task file", source: "agent" }, { name: "cp-memory", description: "Capture and curate lessons", source: "home" }] };
	// M3 slice 2: the chat's Jobs drawer lists these; a long title and id wrap, the done job opens beside the chat.
	const row = (id: string, project: string, phase: string, title: string, over: object = {}) => ({ ...job.job, id, project, phase, title, finished_at: null, ...over });
	if (args.stage === "m3-jobs" || args.stage === "m3-composer" || args.stage === "m3-fidelity-surfaces" || args.stage === "m3-fidelity-composer") routes["/api/jobs"] = { generated_at: GENERATED, awaiting_count: 0, projects: [], warnings: [], jobs: [
		row("cp-m3-live-with-a-very-long-job-identifier", "picp", "working", "Repair the queue so a very long job title keeps wrapping inside its drawer row instead of clipping", { cost_usd: 1.42, model: "fixture-model" }),
		row("cp-m3-held", picpOnly ? "picp" : "demo-app", "held", "Settings copy pass", { cost_usd: 0.31 }),
		row("cp-m3-park", "picp", "awaiting_merge", "Parked with the team", { pr_url: "https://github.com/o/picp/pull/712", pr_status: "open" }),
		row(JOB, "picp", "done", "Sessions chat v2 PR 2", { finished_today: true, finished_at: GENERATED, cost_usd: 2.05, pr_url: "https://github.com/o/picp/pull/700", pr_status: "merged" }),
	] };
	if (PL) routes["/api/jobs"] = { generated_at: GENERATED, awaiting_count: 2, projects: [], warnings: [], jobs: PL_JOBS.map(([id, title, s]) => row(id, "picp", "working", title, { elapsed_seconds: s, limit_seconds: 7200 })) };
	// Full match S2: the chat's context joins /api/jobs by exact worker id; one recorded clock and a long title.
	if (args.stage === "full-match-transcript") routes["/api/jobs"] = { generated_at: GENERATED, awaiting_count: 0, projects: [], warnings: [], jobs: [
		row("cp-transcript-steps-t7ah", "picp", "working", "Restyle the transcript steps so a long job title keeps wrapping inside its context card", { elapsed_seconds: 540, limit_seconds: 7200, cost_usd: 1.42, model: "fixture-model" })] };
	// Full match S3: every real group (team and queued too), seven done today for Show more, unrecorded costs and times.
	if (args.stage === "full-match-jobs" || S5 || S6 || RC || AJ) {
		const done = (id: string, title: string, at: string, cost: number | null, over: object = {}) => row(id, "picp", "done", title, { finished_today: true, finished_at: at, cost_usd: cost, model: "fixture-model", ...over });
		routes["/api/jobs"] = { generated_at: GENERATED, awaiting_count: 0, projects: [], warnings: [], jobs: [
			row("cp-transcript-steps-t7ah", "picp", "working", "Restyle the Jobs drawer toolbar, columns and rows so a long job title keeps to one line", { elapsed_seconds: 540, limit_seconds: 7200, cost_usd: 1.54, model: "fixture-model" }),
			row("cp-held-review-k2pq", "picp", "held", "Settings copy pass", { elapsed_seconds: 3720, cost_usd: 0.31, model: "fixture-model" }),
			row("cp-parked-team-p4rk", "picp", "awaiting_merge", "Parked with the team", { pr_url: "https://github.com/o/picp/pull/712", pr_status: "open" }),
			row("cp-queued-next-q8en", "picp", "queued", "Queued behind the drawer slice"),
			done(JOB, "Sessions chat v2 PR 2", "2026-10-15T15:47:00Z", 2.05, { pr_url: "https://github.com/o/picp/pull/700", pr_status: "merged" }),
			done("cp-parent-perf-audit-68u3", "Audit cp-parent turn latency, responsiveness, and performance", "2026-10-15T12:25:00Z", 5.22),
			done("cp-tool-addition-400-research-with-a-very-long-identifier-tp0b", "Research the tool_addition 400 and draft an issue", "2026-10-15T12:11:00Z", 4.5),
			done("cp-reply-splits-cdc2", "Split operator replies into per-project sections for the chat filter", "2026-10-15T10:45:00Z", 2.49, { pr_url: "https://github.com/o/picp/pull/158", pr_status: "merged" }),
			done("cp-sweep-held-ci-hsze", "Sweep item 14 B1: bounded red-CI repair while the integration hold parks", "2026-10-15T10:26:00Z", 2.67, { pr_url: "https://github.com/o/picp/pull/157", pr_status: "merged" }),
			done("cp-viewer-fonts-f0nt", "Self-host the viewer fonts", "2026-10-15T09:58:00Z", null, { model: null }),
			row("cp-flaky-shard-fl4k", "picp", "failed", "Rerun the flaky shard", { finished_today: true, finished_at: "2026-10-15T09:40:00Z", cost_usd: 0.12 }),
		] };
	}
	if (AJ) {
		const wait = (reason: string, seconds: number) => ({ kind: "worker_slot", reason, queued_at: new Date(Date.parse(GENERATED) - seconds * 1000).toISOString(), queued_at_source: "dispatch_queue", waiting_seconds: seconds });
		const list = routes["/api/jobs"] as { awaiting_count: number; jobs: object[] };
		list.awaiting_count = 2;
		list.jobs = list.jobs.map(j => (j as { phase: string }).phase === "queued" ? { ...j, queue_wait: wait("Waiting for a worker slot", 480) } : j);
		list.jobs.push(row("cp-copier-envelope-question-with-a-long-identifier-q7zz", "snipeclub-auto-bot", "queued",
			"Why was the copier PoC phase B envelope rejected, and what would a mandate covering it need to say before it can dispatch?",
			{ queue_wait: wait("No mandate covers it, so it was never dispatched", 86_400) }));
		const ask = (id: string, question: string, jobs: string[]) => ({ ...asked(id, question), job_ids: jobs });
		routes["/api/overview"] = { ...empty, awaiting: { count: 2, items: [ask("ask-aj01", "Worker limit", []), ask("ask-aj02", "Stale job cp-qth9", ["cp-copier-envelope-question-with-a-long-identifier-q7zz"])] },
			mandates: { ...empty.mandates, items: [{ id: "md-aj", status: "active", projects: ["picp"], objective: "Jobs", expiry: "2099-01-01T00:00:00Z", pause_reason: null, ask_on: [],
				spend_cap: { usd: null, tokens: null }, job_cap: null, dispatch_parallelism: 4, spend: null }] } };
	}
	if (RC) {
		const question = "Why does the picp Reports page let a long card title run past its card on a wide desktop, and what should change so every title wraps inside its card, clamps to two lines with an ellipsis, keeps the full text in a tooltip and never covers the date, while the Jobs page rows stay exactly as they were?";
		const url = `https://github.com/o/picp/pull/700/files#diff-${"0123456789abcdef".repeat(4)}`;
		const titles = [question, url, "Reports cards", "Viewer fonts audit"];
		const at = (i: number) => `2026-11-0${4 - i}T0${i}:30:00Z`;
		routes["/api/reports"] = { generated_at: GENERATED, reports: titles.map((title, i) => ({ slug: `picp-board-${i}`, title, created_at: at(i), href: `/boards/picp-board-${i}/`,
			description: "Evidence-backed notes on the Reports cards: the measured title rects and the screenshots at three widths.", job_ids: [`cp-reports-card-titles-q${i}rd`], projects: ["picp"] })),
			job_reports: titles.slice(0, 3).map((title, i) => ({ job_id: `cp-report-${i}a7k`, title, modified_at: at(i), href: `#report/cp-report-${i}a7k`, projects: ["picp"] })) };
	}
	// Full match S4: the reply's job is a working implementer with a log, a report.md and a worktree root.
	if (args.stage === "full-match-log" || S5 || S7) {
		sessions.workers = [...sessions.workers, { id: JOB, kind: "worker", job_id: JOB, role: "implementer", model: "fixture-model", thinking: "high", phase: "waiting", run_phase: "working", live: true, last_activity: "2026-10-15T08:04:30Z" }];
		const read = (id: string, path: string, out: string) => tool(id, "2026-10-15T08:01:00Z", "read", `Arguments\n${JSON.stringify({ path })}\n\nResult\n${out}`);
		const bash = (id: string, command: string, out: string) => tool(id, "2026-10-15T08:02:00Z", "bash", `Arguments\n${JSON.stringify({ command })}\n\nResult\n${out}`);
		routes[`/api/job/${JOB}`] = { ...job, report_href: `#report/${JOB}`, files_href: `/#files?root=worktree%3A${JOB}&path=`, ask_reference: { kind: "job", project: "picp", job_id: JOB },
			evidence_lookup: { supported: true, why: "fixture" }, job: { ...job.job, phase: "working", model: "fixture-model", elapsed_seconds: 360, title: "Restyle the embedded job log so a long title keeps to one line in the pane header" } };
		routes[`/api/job/${JOB}/transcript`] = { truncated: false, warning: null, from: null, to: null, entries: [
			say("l1", "2026-10-15T08:00:00Z", "Parent", "Implement full match S4 from the task file."),
			read("l2", "viewer-app/components/WorkspaceSurfaces.tsx", "import type { ComponentChild } from \"preact\";\nimport { useEffect } from \"preact/hooks\";\n\nexport function JobPane() {\n return null;\n}"),
			bash("l3", "rg -n \"JobPane\" viewer-app", "viewer-app/components/WorkspaceSurfaces.tsx:31\nviewer-app/components/WorkspaceSurfaces.tsx:112"),
			say("l4", "2026-10-15T08:03:00Z", "Worker", "The pane reuses the job page's transcript read, so the Log adds no second loader."),
			tool("l5", "2026-10-15T08:03:30Z", "edit", `Arguments\n${JSON.stringify({ path: "viewer-app/components/workspace-log-with-a-very-long-file-name-that-wraps.css",
				oldText: ".workspace-log { display: flex; }\n.workspace-log-tab { color: var(--dim); }", newText: ".workspace-log { display: flex; }\n.workspace-log-bar { display: flex; }\n.workspace-log-tab { color: var(--muted); }\n.workspace-log-live { margin-left: auto; }" })}\n\nResult\nApplied 1 edit`),
			bash("l6", "npm run test:one -- tests/e2e/viewer-m3-jobs.test.ts", "ℹ tests 7\nℹ pass 7\nℹ fail 0"),
			say("l7", "2026-10-15T08:04:00Z", "Worker", "Tests pass. Opening the draft PR next.")] };
		routes[`/api/report/${JOB}`] = { generated_at: GENERATED, job_id: JOB, title: "Embedded job log", bytes: 160, truncated: false, modified_at: "2026-10-15T08:04:00Z",
			text: "# Embedded job log\n\nThe chat pane opens a job's **Log**, **Report** and **Files**.\n\n- Log: the worker's tool output in order\n- Ask: drafts a P1 reference in Chat" };
	}
	// Full match S5: the footer's projection, observed 12 minutes before the browser's real clock; stale is 3 days old.
	const observed = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString().replace(/\.\d{3}Z$/, "Z");
	const status = (minutes: number, opus: number | null) => ({ generated_at: GENERATED, day: { from: GENERATED, to: GENERATED, tz: "UTC" },
		quota: { availability: "ok", observation: { observed_at: observed(minutes), source_job_id: JOB, historical: true, providers: [
			{ provider: "anthropic", five_hour: opus, seven_day: 41, tight: false, free_slots: null }, { provider: "openai-codex", five_hour: 52, seven_day: 37, tight: false, free_slots: null }] } },
		spend: { availability: "ok", usd: 100.12 }, working: { availability: "ok", count: 1 }, done: { availability: "ok", count: 33 } });
	let stale = false, claude = false;
	// Native routing S3: the separate Claude item, its longest label, and a long per-window tooltip.
	const claudeItem = { state: "limited", label: "Claude limited (reset unknown)",
		detail: `seven_day_opus rejected (no reset); five_hour rejected until 2026-10-15T18:00:00Z; ${"seven_day_overage_included rejected (no reset); ".repeat(3)}` };
	// Every chat's context now reads /api/jobs; stages without their own list (or the real viewer's) get an empty one.
	if (!routes["/api/jobs"] && !["m3-transcript", "nav-simplify", "p3-quota", "m3-shell"].includes(args.stage)) routes["/api/jobs"] = { generated_at: GENERATED, awaiting_count: 0, projects: [], warnings: [], jobs: [] };
	// Native routing S3: Settings as the bridge's settings_get answers it for this scratch home
	// (the live session is the only fake).
	if (args.stage === "p3-quota") {
		routes["/api/settings"] = { generated_at: GENERATED, enabled: true, running: true, supported: true, writable: true, reason: null, snapshot: readSettings(scratch, {}), catalog: SETTING_FIELDS, audit: [] };
		routes["/api/settings/models"] = modelsBody([]);
	}
	// CLI switches: the shipped rubric with implementer-small on an openai model; a Claude CLI draft names a row to fix.
	// Settings models: the same page with a long parent model pi does not list, its list held until /fixture/models-land.
	if (args.stage === "settings-cli" || SM) {
		const routing = JSON.parse(readFileSync(new URL("../../defaults/routing.default.json", import.meta.url), "utf8")) as { rubric: Array<Record<string, unknown>> };
		for (const row of routing.rubric) if (row.id === "implementer-small") row.model = "openai/gpt-6.1-sol";
		// cp-nxpu: seven allowed models (the cap, one long) and one pinned to pi, so every chip carries its CLI select.
		if (SM) Object.assign(routing.rubric.find(row => row.id === "implementer-default")!, { fallbacks: [...MODEL_IDS.filter(id => id !== "anthropic/claude-opus-5-5"), LONG_MODEL, "openai/gpt-6.1-sol-mini"],
			drivers: { "openai/gpt-6.1-sol": "pi" } });
		mkdirSync(join(scratch, LAYOUT.data), { recursive: true });
		writeFileSync(join(scratch, LAYOUT.routingFile), JSON.stringify(routing));
		writeFileSync(join(scratch, LAYOUT.data, "parent.json"), JSON.stringify({ compact_at_tokens: 150000, model: SM ? LONG_MODEL : "anthropic/claude-opus-5-5", thinking: "minimal" }));
		// O3: an operator on an openai model, so an Operator CLI draft to the Claude CLI shows its inline error.
		if (!SM) writeFileSync(join(scratch, LAYOUT.data, "operator.json"), JSON.stringify({ model: "openai/gpt-6.1-sol" }));
		routes["/api/settings"] = { generated_at: GENERATED, enabled: true, running: true, supported: true, writable: true, reason: null, snapshot: readSettings(scratch, {}), catalog: SETTING_FIELDS,
			audit: [], drivers: DRIVER_CHOICES };
		if (!SM) routes["/api/settings/models"] = modelsBody(MODEL_IDS);
	}
	// M3 slice 4: the composer menu attaches the done job's own P1 reference, as its job page's Ask would.
	if (WK) routes[`/api/job/${WID}`] = workerJob(false);
	// cp-nxpu: the job page's chosen-as pill on a long failover model.
	if (SM) routes[`/api/job/${JOB}`] = { ...job, job: { ...job.job, model: LONG_MODEL, routing: "risk=low", routing_facts: { scope: null, risk: "low", provenance: { scope: null, risk: null }, rule: "implementer-default", reasons: [],
		model: LONG_MODEL, driver: "pi", chosen_as: "failover", chosen_reason: "availability" } } };
	if (args.stage === "m3-composer") routes[`/api/job/${JOB}`] = { ...job, ask_reference: { kind: "job", project: "picp", job_id: JOB }, evidence_lookup: { supported: true, why: "fixture" } };
	if (PS) sessions.projects = ["atlas", LONG_PROJECT, "picp"];
	const push = { generated_at: GENERATED, configured: true, origin: null, public_key: "BFixtureKey", devices: 2, last_sent_at: null, undelivered_24h: null as number | null, last_error: null as string | null };
	if (MORE) {
		routes["/api/overview"] = { ...empty, awaiting: { ...empty.awaiting, count: 2 }, navigation: { ...empty.navigation, project_count: 7, worktree_count: 4 },
			availability: { ...empty.availability, fleet: "ok" } };
		routes["/api/push"] = push;
	}
	server.on("request", (req, res) => {
		const path = new URL(req.url ?? "/", "http://fixture").pathname;
		const send = (status: number, type: string, data: string | Uint8Array) => { res.writeHead(status, { "content-type": type, "content-security-policy": APP_CSP, "cache-control": "no-store" }); res.end(data); };
		// Full match S6: this fixture's session is an older cp-bridge, so a command gets the restart-required refusal.
		const oldBridge = '{"error":"unsupported: this session\'s cp-bridge predates dashboard commands; restart the session (⋮ → Restart session) or send the text as a message"}';
		if (req.method !== "GET") { posts.push(`${req.method} ${path}`); return S6 && path === "/api/operator/message" ? send(409, "application/json", oldBridge) : send(405, "application/json", '{"error":"fixture is read-only"}'); }
		// PR 5: a message arrives while the reader is scrolled up — appended here, announced on the stream like the viewer's.
		if (path === "/fixture/new-message") {
			sessions.entries = [...sessions.entries, say("n1", "2026-10-15T08:07:00Z", "Assistant", "New while you were reading: PR #321 merged.")];
			for (const stream of streams) stream.write("event: refresh\ndata: sessions\n\n");
			return send(200, "application/json", "{}");
		}
		// Full match S4: the report.md stops reading after the job lists it (unavailable, never an empty page).
		if (path === "/fixture/report-gone") { delete routes[`/api/report/${JOB}`]; reportGone = true; return send(200, "application/json", "{}"); }
		if (reportGone && path === `/api/report/${JOB}`) return send(404, "application/json", '{"error":"no such report"}');
		// Full match S5: the footer's observation goes stale with no 5h window, announced on the stream like a real change.
		if (path === "/fixture/status-stale") {
			stale = true;
			for (const stream of streams) stream.write("event: refresh\ndata: overview\n\n");
			return send(200, "application/json", "{}");
		}
		if (path === "/fixture/status-claude") {
			claude = true;
			for (const stream of streams) stream.write("event: refresh\ndata: overview\n\n");
			return send(200, "application/json", "{}");
		}
		if ((S5 || S7 || S6) && path === "/api/workspace/status") {
			return send(200, "application/json", JSON.stringify({ ...(stale ? status(3 * 1440, null) : status(12, 58)), ...(claude ? { claude: claudeItem } : {}) }));
		}
		// Full match S7: the recorded head moves to the oversized commit or an absent object; /api/diff is the real viewer's.
		if (S7 && path.startsWith("/fixture/diff-")) {
			diffAt(path === "/fixture/diff-big" ? diffShas.big! : path === "/fixture/diff-gone" ? "f".repeat(40) : diffShas.head!);
			return send(200, "application/json", "{}");
		}
		if (S7 && path === "/api/diff") return dispatch(req, res, { home: scratch, stateDir: join(scratch, LAYOUT.state), host: "127.0.0.1", port: (server.address() as AddressInfo).port, app });
		if (path === "/") return send(200, "text/html; charset=utf-8", appPage(app));
		const asset = app.assets[path];
		if (asset) return send(200, asset.mime, asset.bytes);
		if (path === "/api/stream") {
			res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
			res.write(": open\n\n"); streams.add(res); req.on("close", () => streams.delete(res));
			return;
		}
		if (SM && path === "/fixture/models-land") { modelsLanded = true; return send(200, "application/json", "{}"); }
		if (SM && path === "/api/settings/models") return send(200, "application/json", JSON.stringify(modelsBody(modelsLanded ? MODEL_IDS : null)));
		if (CI && path === CI_SRC) return send(200, "image/png", ciPng());
		if (path in routes) return send(200, "application/json", JSON.stringify(routes[path]));
		// M3: every other screen reads the real viewer's APIs on this scratch home (empty state, same palette check).
		if ((args.stage === "m3-transcript" || args.stage === "nav-simplify" || args.stage === "p3-quota" || args.stage === "m3-shell" || args.stage === "settings-cli" || SM || AS) && path.startsWith("/api/") && !ABSENT.has(path)) {
			return dispatch(req, res, { home: scratch, stateDir: join(scratch, LAYOUT.state), host: "127.0.0.1", port: (server.address() as AddressInfo).port, app });
		}
		if (!ABSENT.has(path) && path !== "/favicon.ico" && !path.startsWith("/manifest") && !path.endsWith(".png")) unexpected.push(path);
		send(404, "application/json", '{"error":"not in fixture"}');
	});
	await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
	const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

	chrome = spawn(args.chrome!, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check",
		"--disable-background-networking", "--disable-sync", "--disable-breakpad", "--disable-extensions", "--hide-scrollbars", "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
	let stderr = "";
	chrome.stderr!.on("data", chunk => { stderr = (stderr + chunk).slice(-2000); });
	const exited = new Promise<never>((_, reject) => { chrome!.once("error", reject); chrome!.once("exit", (code, signal) =>
		reject(new Error(`Chrome exited (${code ?? signal}) before the capture finished; stderr tail:\n${stderr}`))); });
	exited.catch(() => {});
	const port = await deadline("Chrome startup", 20_000, Promise.race([exited, (async () => {
		for (;;) {
			try { return readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n"); } catch { await new Promise(r => setTimeout(r, 100)); }
		}
	})()]));
	const ws = new WebSocket(`ws://127.0.0.1:${port[0]}${port[1]}`);
	await deadline("CDP connect", 10_000, new Promise((done, fail) => { ws.onopen = done; ws.onerror = () => fail(new Error("CDP socket failed")); }));
	let next = 0;
	const waiting = new Map<number, { done: (v: any) => void; fail: (e: Error) => void }>();
	ws.onmessage = event => {
		const message = JSON.parse(String(event.data));
		const wait = waiting.get(message.id);
		if (!wait) return;
		waiting.delete(message.id);
		if (message.error) wait.fail(new Error(`CDP ${message.error.message}`)); else wait.done(message.result);
	};
	let session: string | undefined;
	const cdp = (method: string, params: object = {}): Promise<any> => deadline(method, 15_000, new Promise((done, fail) => {
		const id = ++next; waiting.set(id, { done, fail }); ws.send(JSON.stringify({ id, method, params, ...(session ? { sessionId: session } : {}) }));
	}));
	const version = await cdp("Browser.getVersion");
	const { targetId } = await cdp("Target.createTarget", { url: "about:blank" });
	session = (await cdp("Target.attachToTarget", { targetId, flatten: true })).sessionId;
	await cdp("Page.enable");
	await cdp("Emulation.setTimezoneOverride", { timezoneId: "UTC" });
	const evaluate = async (expression: string) => (await cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })).result.value;
	const until = async (what: string, expression: string) => {
		const stop = Date.now() + 15_000;
		while (!(await evaluate(expression))) { if (Date.now() > stop) throw new Error(`timed out waiting for ${what}`); await new Promise(r => setTimeout(r, 100)); }
	};
	const shots: object[] = [];
	mkdirSync(out, { recursive: true });
	/** `steps`: [script, ready expression] pairs run in order after load — real clicks on real handlers, each awaited. */
	type Step = [string | { cdp: string; params: object }, string];
	// The chat's Jobs drawer has no header button: Ctrl+J on the window is its entry point.
	const JOBS_CHORD = `window.dispatchEvent(new KeyboardEvent("keydown", { key: "j", ctrlKey: true, bubbles: true, cancelable: true }))`;
	const capture = async (name: string, hash: string, width: number, height: number, theme: "light" | "dark", ready: string, scroll?: "top" | "bottom", steps: Step[] = []) => {
		await cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 900 });
		await cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }] });
		await cdp("Page.navigate", { url: "about:blank" });
		await cdp("Page.navigate", { url: `${origin}/${hash}` });
		await until(name, `document.readyState === "complete" && !!document.querySelector(${JSON.stringify(ready)}) && document.fonts.status === "loaded"`);
		// Pending bubbles land after the first scroll-to-latest, so the fixture settles the scroller itself.
		if (scroll) await evaluate(`(() => { const t = document.querySelector(".session-transcript"); t.scrollTop = ${scroll === "top" ? 0 : "t.scrollHeight"}; })()`);
		for (const [run, done] of steps) {
			await new Promise(r => setTimeout(r, 150));
			await (typeof run === "string" ? evaluate(run) : cdp(run.cdp, run.params));
			await until(`${name}: ${done}`, done);
		}
		await new Promise(r => setTimeout(r, 300));
		const facts = await evaluate(`(() => { const shell = document.querySelector(".shell"); const css = shell && getComputedStyle(shell);
			return { overflow: document.documentElement.scrollWidth - innerWidth, shell: shell?.className ?? null, background: css?.getPropertyValue("--background").trim() ?? null,
				color_scheme: css?.colorScheme ?? null, days: [...document.querySelectorAll(".session-day")].map(d => d.textContent),
				pending: document.querySelectorAll(".session-pending").length, pills: [...document.querySelectorAll(".session-steps > .session-tools")].map(b => b.textContent),
				open_cards: document.querySelectorAll(".session-steps-open").length, job_tab: document.querySelector(".job-detail")?.dataset.tab ?? null,
				step_names: [...document.querySelectorAll(".session-steps-open .session-steps-rows .session-tool summary > code")].map(c => c.textContent + " " + c.clientWidth + "/" + c.scrollWidth + "px"),
				clipped: [...document.querySelectorAll(".session-steps-open .session-steps-rows .session-tool summary > code")].filter(c => c.scrollWidth > c.clientWidth).map(c => c.textContent),
				summary_x: [...document.querySelectorAll(".session-steps-open .session-steps-rows")].map(card => [...new Set([...card.querySelectorAll(".session-tool > summary > span")].map(s => Math.round(s.getBoundingClientRect().left)))]),
				heading: document.querySelector(".session-heading")?.innerText ?? null, composer: document.querySelector(".operator-composer textarea")?.placeholder ?? null,
				columns: [".shell-sidebar", ".session-sidebar", ".session-panel"].map(s => Math.round(document.querySelector(s)?.getBoundingClientRect().width ?? 0)),
				chats: [...document.querySelectorAll(".session-sidebar .shell-fleet-title")].map(e => e.textContent),
				page_scroll: document.documentElement.scrollHeight - innerHeight, scroll_top: Math.round(document.querySelector(".session-transcript")?.scrollTop ?? -1),
				jump: !!document.querySelector(".session-new"), overlap: Math.round((document.querySelector(".session-transcript")?.getBoundingClientRect().bottom ?? 0) - (document.querySelector(".operator-composer")?.getBoundingClientRect().top ?? Infinity)),
				small_targets: [...document.querySelectorAll(".session-bar-icon, .session-menu-sheet > summary, .session-menu-sheet .session-menu-row, .session-menu-head > button, .session-menu-sheet .operator-restart-button, .operator-composer-box button, .operator-composer-more > summary, .session-pending-actions button")]
					.filter(e => e.getClientRects().length && e.getBoundingClientRect().height < 44).map(e => e.className || e.textContent),
				small_fields: [...document.querySelectorAll("textarea, select, input")].filter(e => e.getClientRects().length && parseFloat(getComputedStyle(e).fontSize) < 16).map(e => e.getAttribute("aria-label")) }; })()`);
		// reports-cards leaves a sideways scroll to its test, which names it beside the card geometry.
		if (facts.overflow > 0 && !RC) throw new Error(`${name}: the page scrolls sideways by ${facts.overflow}px`);
		if (stage === "chips") {
			const chips = await evaluate(`[...document.querySelectorAll(".pr-chip")].map(c => { const body = c.closest(".session-body"); return { text: c.textContent, wide: !!body && c.getBoundingClientRect().width > body.getBoundingClientRect().width + 0.5 }; })`);
			if (chips.length !== 9) throw new Error(`${name}: ${chips.length} chips rendered, not 9`);
			const wide = chips.filter((c: { wide: boolean }) => c.wide).map((c: { text: string }) => c.text);
			if (wide.length) throw new Error(`${name}: chips wider than their bubble: ${wide.join(", ")}`);
		}
		if (stage === "notice") {
			const display = await evaluate(`[".session-bridge a.pr-chip", ".session-bubble a.pr-chip"].map(s => { const c = document.querySelector(s); return c ? getComputedStyle(c).display : "missing"; })`);
			if (display.join() !== "inline-flex,inline-flex") throw new Error(`${name}: notice and card chips display ${display.join(", ")}, not inline-flex`);
		}
		if (stage === "rollup") {
			const card = await evaluate(`(() => { const t = document.querySelector(".session-rollup-toggle"), m = document.querySelector(".session-rollup-meta"); return { cards: document.querySelectorAll(".session-rollup").length, toggle: t ? t.getBoundingClientRect().height : 0, chips: document.querySelectorAll(".session-rollup .pr-chip").length, meta: m ? m.getBoundingClientRect().height : 0, wraps: m ? m.scrollWidth > m.clientWidth : true }; })()`);
			if (card.cards !== 1 || card.chips < 1) throw new Error(`${name}: ${card.cards} rollups (${card.chips} chips), not one with its PR chip`);
			if (!name.includes("open") && card.chips !== 1) throw new Error(`${name}: the rollup shows its PR chip ${card.chips} times, not once`);
			if (card.meta > 48 || card.wraps) throw new Error(`${name}: the rollup meta line is ${card.meta}px tall or overflows, not one line`);
			if (width < 900 && card.toggle < 44) throw new Error(`${name}: the rollup toggle is ${card.toggle}px tall, under 44`);
		}
		if (stage === "working-line") {
			// Apple v2: the transcript's working block took the composer line's place.
			const w = await evaluate(`(() => ({ text: document.querySelector(".session-working-what")?.innerText ?? null, composer: !!document.querySelector(".operator-working"), header: [".session-heading", "header.session-bar"].map(s => document.querySelector(s)?.textContent ?? "").join(" ") }))()`);
			if (!w.text || !/Using cp_parent: send/.test(w.text)) throw new Error(`${name}: no working block naming the tool (${w.text})`);
			if (w.composer) throw new Error(`${name}: the composer still carries its own working line`);
			if (/cp_parent/.test(w.header)) throw new Error(`${name}: the header still names the tool`);
		}
		if (SM) {
			const m = await evaluate(`(() => { const row = [...document.querySelectorAll("li.settings-rule")].find(li => li.querySelector("code")?.textContent === "implementer-default");
				const pill = document.querySelector(".job-routing-chosen");
				return { chips: row ? row.querySelectorAll(".settings-chip").length : null, pin: row?.querySelector(".settings-chip-cli[aria-label^='CLI of openai/gpt-6.1-sol in']")?.value ?? null,
					small: row ? [...row.querySelectorAll(".settings-chip select, .settings-chip button")].filter(e => e.getClientRects().length && e.getBoundingClientRect().height < 44).map(e => e.getAttribute("aria-label")) : [],
					running: document.getAnimations().filter(a => a.playState === "running").map(a => a.animationName ?? a.constructor.name),
					pill: pill?.textContent ?? null, pill_wide: pill ? pill.getBoundingClientRect().right > (pill.parentElement?.getBoundingClientRect().right ?? Infinity) + 0.5 : false }; })()`);
			if (hash === "#settings" && (m.chips !== 7 || m.pin !== "pi")) throw new Error(`${name}: implementer-default shows ${m.chips} chips, pin ${m.pin}; want 7 and pi`);
			if (width < 900 && m.small.length) throw new Error(`${name}: targets under 44 px: ${m.small.join(", ")}`);
			if (name.includes("reduced") && m.running.length) throw new Error(`${name}: animations run under reduced motion: ${m.running.join(", ")}`);
			if (hash.startsWith("#job/") && (m.pill !== `Failover · availability · ${LONG_MODEL} on pi` || m.pill_wide)) throw new Error(`${name}: pill ${m.pill} (wider than its row: ${m.pill_wide})`);
			Object.assign(facts, { allowed: m });
		}
		if (facts.clipped.length) throw new Error(`${name}: step names clipped: ${facts.clipped.join(", ")}`);
		if (facts.summary_x.some((xs: number[]) => xs.length > 1)) throw new Error(`${name}: step summaries start at ${JSON.stringify(facts.summary_x)}, not one x per card`);
		if (stage === "pr5" && facts.page_scroll > 0) throw new Error(`${name}: the page scrolls by ${facts.page_scroll}px`);
		if (stage === "pr5" && facts.overlap > 0) throw new Error(`${name}: the transcript runs ${facts.overlap}px under the composer`);
		if (stage === "pr5" && width < 900 && facts.small_targets.length) throw new Error(`${name}: targets under 44 px: ${facts.small_targets.join(", ")}`);
		if (stage === "pr5" && width < 900 && facts.small_fields.length) throw new Error(`${name}: fields under 16 px: ${facts.small_fields.join(", ")}`);
		const png = (await cdp("Page.captureScreenshot", { format: "png" })).data as string;
		const file = join(out, `${name}.png`);
		writeFileSync(file, Buffer.from(png, "base64"));
		shots.push({ file, hash, width, height, theme, scroll: scroll ?? null, steps: steps.map(([run]) => typeof run === "string" ? run : `${run.cdp} ${JSON.stringify(run.params)}`), ...facts });
		await evaluate(SEED);
	};
	// cp-b60y D: these shots show steps pills and wake rows, so every capture starts with the Activity toggle on;
	// the menu stage starts it off, as design screens 03 and 20 show no pressed row.
	const SEED = AM || WAKE || FIND || CI ? "localStorage.clear()" : `localStorage.clear(); localStorage.setItem("cp-sessions-activity", "1")`;
	await cdp("Page.navigate", { url: `${origin}/favicon.ico` }); // any same-origin page; the app itself would fetch routes
	await until("storage seed", `document.readyState === "complete"`);
	await evaluate(SEED);
	const transcript = "#sessions?view=you&transcript=1";
	const loaded = ".session-entries .session-pending";
	const stage = args.stage!;
	const SC = stage === "settings-cli";
	for (const [device, width, height] of RC || SC || SM || AV || AC || DOCK || DM || AS || AW || WAKE || FIND || PL || MORE || AJ || WK || AM || SR || CI ? [] : [["desktop", 1440, 1000], ["phone", 390, 844]] as const) {
		for (const theme of ["dark", "light"] as const) {
			// Scroll only the transcript to the rollup: the card's head sits above the bottom-pinned view.
			const toRollup: Step = [`(() => { const t = document.querySelector(".session-transcript"); t.scrollTop += document.querySelector(".session-rollup").getBoundingClientRect().top - t.getBoundingClientRect().top - 48; })()`, "true"];
			await capture(`${stage}-${device}-${theme}-${width}x${height}`, transcript, width, height, theme, loaded, "bottom", stage === "rollup" ? [toRollup] : []);
			if (stage === "pr1") await capture(`pr1-${device}-${theme}-top-${width}x${height}`, transcript, width, height, theme, loaded, "top");
			if (stage === "chips") await capture(`chips-${device}-${theme}-first-${width}x${height}`, transcript, width, height, theme, loaded, "bottom",
				[[`(() => { const t = document.querySelector(".session-transcript"); t.scrollTop += document.querySelector(".pr-chip").closest(".session-entry, .session-bubble").getBoundingClientRect().top - t.getBoundingClientRect().top - 24; })()`, "true"]]);
			if (stage === "rollup") await capture(`rollup-open-${device}-${theme}-${width}x${height}`, transcript, width, height, theme, loaded, "bottom",
				[[`document.querySelector(".session-rollup-toggle").click()`, `document.querySelector(".session-rollup-toggle").getAttribute("aria-expanded") === "true"`], toRollup]);
		}
	}
	if (stage === "pr1") {
		await capture("pr1-jobs-light-control-1440x1000", "#jobs", 1440, 1000, "light", ".shell");
		const leak = shots.at(-1) as { background: string };
		if (leak.background !== WIN.light) throw new Error(`Jobs ignored the light scheme (${leak.background})`);
	} else if (stage !== "chips" && stage !== "rollup" && stage !== "working-line" && !RC && !SC && !SM && !AV && !AC && !DOCK && !DM && !AS && !AW && !WAKE && !FIND && !PL && !MORE && !AJ && !WK && !AM && !SR && !CI) {
		const wakeRun = ".session-steps:has(.session-bridge)";
		const notice = `document.querySelector("${wakeRun} .session-notice-line").click()`, pill = `document.querySelector("${wakeRun} > .session-tools").click()`;
		// Scroll only the transcript: scrollIntoView would also pan the phone's visual viewport.
		const centre = [`(() => { const t = document.querySelector(".session-transcript"); t.scrollTop += document.querySelector("${wakeRun}").getBoundingClientRect().top - t.getBoundingClientRect().top - 140; })()`, "true"] as [string, string];
		for (const theme of ["dark", "light"] as const) {
			await capture(`${stage}-steps-${theme}-1440x1100`, transcript, 1440, 1100, theme, loaded, "bottom", [[`${notice}; ${pill}`, `!!document.querySelector(".session-steps-open .session-notice-rest")`], centre]);
			if (stage === "pr2") await capture(`pr2-job-transcript-phone-${theme}-390x844`, transcript, 390, 844, theme, loaded, "bottom", [[pill, `!!document.querySelector(".session-steps-link")`],
				// The reply's link opens the pane on the job page's own Transcript tab.
				[`document.querySelector(".session-steps-link").click()`, `!!document.querySelector(".workspace-job .job-detail-embedded[data-tab=transcript] .job-transcript")`]]);
		}
		if (stage === "pr2") {
			await capture("pr2-notice-only-phone-dark-390x844", transcript, 390, 844, "dark", loaded, "bottom", [[notice, `!!document.querySelector(".session-steps .session-notice-rest") && !document.querySelector(".session-steps-open")`], centre]);
			await capture("pr2-tools-on-desktop-dark-1440x1000", transcript, 1440, 1000, "dark", loaded, "bottom", [[`document.querySelector(".session-tools-toggle").click()`, `!document.querySelector(".session-steps > .session-tools") && document.querySelectorAll(".session-steps-open").length === 3`]]);
			await capture("pr2-job-default-phone-dark-390x844", `#job/${JOB}`, 390, 844, "dark", ".job-detail[data-tab=details]");
		}
	}
	if (stage === "pr3") {
		const base = shots.find(s => (s as { file: string }).file.endsWith("pr3-desktop-dark-1440x1000.png")) as { columns: number[] };
		// Combine (m3-shell) replaced the 208 px rail + 281 px Chats with one column, 260 px in Apple v2; inspector starts
		// closed (Apple v2 X1), so the conversation takes the remaining 1180 px.
		if (base.columns.join() !== "0,260,1180") throw new Error(`pr3: rail, Chats and conversation are ${base.columns.join(" + ")} px, not 0 + 260 + 1180`);
		// Step names at phone width too: cp_integrate and fetch_content fit their column (the run fails on a clipped one).
		await capture("pr3-steps-phone-dark-390x844", transcript, 390, 844, "dark", loaded, "bottom", [[`document.querySelector(".session-steps:has(.session-bridge) > .session-tools").click()`, `!!document.querySelector(".session-steps-open")`],
			[`(() => { const t = document.querySelector(".session-transcript"); t.scrollTop += document.querySelector(".session-steps-open").getBoundingClientRect().top - t.getBoundingClientRect().top - 60; })()`, "true"]]);
		const chats = (name: string, theme: "dark" | "light", steps: [string, string][]) => capture(`pr3-${name}-desktop-${theme}-1440x1000`, transcript, 1440, 1000, theme, loaded, "bottom", steps);
		sessions.workers = [];
		await chats("fleet-empty", "light", []);
		sessions.workers = workers;
		if (posts.length) throw new Error(`pr3 sent ${posts.join(", ")}: the Chats list must request nothing`);
	}
	if (stage === "pr4") {
		// The ask is one bubble with no option chips under it: no chat button carries an option's label.
		const bubble = `!!document.querySelector(".session-ask-pointer") && ![...document.querySelectorAll(".session-panel button")].some(b => ${JSON.stringify(["Merge after CI", "Hold for review"])}.includes(b.textContent))`;
		const at = (selector: string): [string, string] =>
			[`(() => { const t = document.querySelector(".session-transcript"); t.scrollTop += document.querySelector("${selector}").getBoundingClientRect().top - t.getBoundingClientRect().top - 260; })()`, "true"];
		for (const theme of ["dark", "light"] as const) {
			await capture(`pr4-ask-desktop-${theme}-1440x1000`, transcript, 1440, 1000, theme, loaded, "bottom", [["true", bubble]]);
			await capture(`pr4-ask-phone-${theme}-390x844`, transcript, 390, 844, theme, loaded, "bottom", [["true", bubble]]);
		}
		// Step names at phone width: cp_integrate and fetch_content fit, every summary at one x (the run fails otherwise).
		await capture("pr4-steps-phone-dark-390x844", transcript, 390, 844, "dark", loaded, "bottom", [[`document.querySelector(".session-steps:has(.session-bridge) > .session-tools").click()`, `!!document.querySelector(".session-steps-open")`], at(".session-steps-open")]);
		// The ⊙ Session menu carries the transcript file picker and Tool calls above the shell's rows.
		await capture("pr4-header-menu-desktop-dark-1440x1000", transcript, 1440, 1000, "dark", loaded, "bottom", [[`document.querySelector(".page-header .session-menu > summary").click()`,
			`!!document.querySelector(".session-menu-pop[open] .session-file-picker") && !!document.querySelector(".session-menu-pop[open] .session-tools-toggle")`]]);
		sessions.operator_sessions = [{ id: "op-newer.jsonl", at: GENERATED }, { id: "op.jsonl", at: "2026-10-15T08:00:00Z" }];
		await capture("pr4-history-desktop-light-1440x1000", transcript, 1440, 1000, "light", loaded, "bottom", [["true", `/Historical transcript/.test(document.querySelector(".session-heading").innerText)`]]);
		sessions.operator_sessions = [{ id: "op.jsonl", at: GENERATED }];
		routes["/api/operator/control"] = { ...control, running: false, offline: true, busy: false, pending: false, token: null, inbox_token: "i".repeat(64) };
		await capture("pr4-offline-phone-dark-390x844", transcript, 390, 844, "dark", loaded, "bottom");
		routes["/api/operator/control"] = control;
	}
	if (stage === "pr5") {
		const phone = (name: string, steps: Step[], scroll: "top" | "bottom" = "bottom", height = 844) => capture(`pr5-${name}-phone-dark-390x${height}`, transcript, 390, height, "dark", loaded, scroll, steps);
		const more = `document.querySelector(".session-menu-sheet > summary").click()`, opened = `!!document.querySelector(".session-menu-sheet[open] .session-menu-panel")`;
		// Every action the phone moved out of the composer and heading: one ⊙ Session sheet (design screen 20).
		await phone("menu", [[more, opened]]);
		await capture("pr5-menu-phone-light-390x844", transcript, 390, 844, "light", loaded, "bottom", [[more, opened]]);
		// Escape closes the sheet and hands focus back to ⊙ (a document handler, not a reload).
		await phone("menu-escape", [[`(() => { const s = document.querySelector(".session-menu-sheet > summary"); s.focus(); s.click(); })()`, opened],
			[`document.querySelector(".session-menu-sheet").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`,
				`!document.querySelector(".session-menu-sheet[open]") && document.activeElement === document.querySelector(".session-menu-sheet > summary")`]]);
		await phone("pending-edit", [[`document.querySelector(".session-pending-edit").click()`, `!!document.querySelector(".session-pending-editor textarea")`],
			[`(() => { const t = document.querySelector(".session-transcript"); t.scrollTop = t.scrollHeight; })()`, "true"]]);
		await phone("skills", [[`(() => { const i = document.querySelector(".operator-composer textarea"); i.focus(); i.value = "Run @cp"; i.setSelectionRange(7, 7); i.dispatchEvent(new Event("input", { bubbles: true })); })()`,
			`document.querySelectorAll(".operator-composer-skills [role=option]").length === 2`]]);
		// The keyboard shortens the layout viewport; the composer stays on screen, then full height comes back unscrolled.
		const keyboard = { cdp: "Emulation.setDeviceMetricsOverride", params: { width: 390, height: 480, deviceScaleFactor: 1, mobile: true } };
		const focus: Step = [`document.querySelector(".operator-composer textarea").focus()`, `document.activeElement?.matches(".operator-composer textarea")`];
		await phone("keyboard", [focus, [keyboard, `innerHeight === 480 && document.querySelector(".operator-composer").getBoundingClientRect().bottom <= 480`]]);
		await phone("keyboard-restored", [focus, [keyboard, "innerHeight === 480"], [{ ...keyboard, params: { ...keyboard.params, height: 844 } },
			`innerHeight === 844 && document.querySelector(".operator-composer").getBoundingClientRect().bottom <= 844 && scrollY === 0`]]);
		// Scrolled up, a new message lands: the reader keeps their place and Jump to latest appears (no auto-scroll).
		const reader = `document.querySelector(".session-transcript").scrollTop`;
		await phone("new-message", [[`(() => { const t = document.querySelector(".session-transcript"); t.scrollTop = 400; window.cpReader = t.scrollTop; })()`, "!!document.querySelector('.session-new')"],
			[`fetch("/fixture/new-message")`, `/New while you were reading/.test(document.querySelector(".session-entries").textContent) && Math.abs(${reader} - window.cpReader) < 2 && !!document.querySelector(".session-new")`]], "top");
		sessions.entries = sessions.entries.filter(e => e.id !== "n1");
		await phone("jump-latest", [[`document.querySelector(".session-transcript").scrollTop = 400`, "!!document.querySelector('.session-new')"],
			[`document.querySelector(".session-new").click()`, `!document.querySelector(".session-new")`]], "top");
		if (posts.length) throw new Error(`pr5 sent ${posts.join(", ")}: menus, filters, edits and the keyboard must request nothing`);
	}
	if (stage === "m3-transcript") {
		// All six other screens on both devices and both scheme preferences: one dark palette, layouts unchanged.
		const screens = [["jobs", ".jobs-screen"], ["stats", ".stats"], ["settings", ".settings-screen"],
			["reports", ".jobs-screen"], ["files", ".files"], ["map", ".map-screen"]] as const;
		for (const [device, width, height] of [["desktop", 1440, 1000], ["phone", 390, 844]] as const) {
			for (const theme of ["dark", "light"] as const) for (const [id, root] of screens) await capture(`m3-${id}-${device}-${theme}-${width}x${height}`, `#${id}`, width, height, theme, `.shell-main > ${root}`);
		}
		const off = (shots as Array<{ file: string; theme: "dark" | "light"; background: string; color_scheme: string }>).filter(s => s.background !== WIN[s.theme] || s.color_scheme !== "light dark");
		if (off.length) throw new Error(`m3: not the scheme's palette: ${off.map(s => `${s.file} ${s.background} ${s.color_scheme}`).join(", ")}`);
	}
	if (stage === "m3-jobs") {
		// Real clicks and a CDP Ctrl+J (modifiers 2) on the chat; each capture fails on a target under 44 px or off screen.
		const listed = `document.querySelectorAll(".workspace-jobs[open] .workspace-jobs-row").length === 4`;
		const key: Step = [{ cdp: "Input.dispatchKeyEvent", params: { type: "rawKeyDown", key: "j", code: "KeyJ", windowsVirtualKeyCode: 74, modifiers: 2 } }, listed];
		const open: Step = [`(() => { document.querySelector(".operator-composer textarea").focus(); ${JOBS_CHORD}; })()`, listed];
		const pick: Step = [`[...document.querySelectorAll(".workspace-jobs-row")].find(b => b.textContent.includes("${JOB}")).click()`,
			`!document.querySelector(".workspace-jobs") && !!document.querySelector(".workspace-job .job-detail-embedded .job-badges")`];
		const escape: Step = [{ cdp: "Input.dispatchKeyEvent", params: { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 } },
			`!document.querySelector(".workspace-job") && document.activeElement === document.querySelector(".operator-composer textarea")`];
		// The last step waits until no surface target is under 44 px or off screen; a clipped one times the capture out.
		const fits: Step = ["true", `[...document.querySelectorAll(".workspace-close, .workspace-full, .workspace-jobs-row, .workspace-jobs .jobs-segments button, .workspace-jobs select")]
			.filter(e => e.getClientRects().length).every(e => { const r = e.getBoundingClientRect(); return (innerWidth >= 900 || r.height >= 44) && r.left >= -0.5 && r.right <= innerWidth + 0.5; })`];
		const shots3: [string, number, number, Step[]][] = [
			["drawer-desktop-dark-1440x1000", 1440, 1000, [key]], ["job-desktop-dark-1440x1000", 1440, 1000, [open, pick]],
			["escape-desktop-dark-1440x1000", 1440, 1000, [open, pick, escape]], ["job-desktop-dark-900x1000", 900, 1000, [open, pick]],
			["drawer-desktop-dark-900x1000", 900, 1000, [open]], ["drawer-phone-dark-899x1000", 899, 1000, [open]],
			["drawer-phone-dark-390x844", 390, 844, [open]], ["job-phone-dark-390x844", 390, 844, [open, pick]],
		];
		for (const [name, width, height, steps] of shots3) await capture(`m3-jobs-${name}`, transcript, width, height, "dark", loaded, "bottom", [...steps, fits]);
		if (posts.length) throw new Error(`m3-jobs sent ${posts.join(", ")}: the drawer and pane only read`);
	}
	if (stage === "m3-context") {
		// Real clicks open the context (inspector from 900 px, sheet below) and the phone's Conversations drawer.
		const context: Step = [`document.querySelector(".workspace-context-open[aria-expanded=false]")?.click()`, `!!document.querySelector(".workspace-context .workspace-context-job")`];
		const drawer: Step = [`document.querySelector(".workspace-sessions-open").click()`, `!!document.querySelector(".workspace-sessions[open] .session-choice")`];
		const fits: Step = ["true", `[...document.querySelectorAll(".workspace-close, .workspace-context-open, .workspace-sessions-open, .workspace-context button, .workspace-context a, .workspace-sessions .session-choice, .workspace-sessions .shell-fleet-row, .workspace-sessions .fleet-group-head")]
			.filter(e => e.getClientRects().length).every(e => { const r = e.getBoundingClientRect(); return r.left >= -0.5 && r.right <= innerWidth + 0.5; })`];
		const shots3: [string, number, number, Step[]][] = [
			["inspector-desktop-dark-1440x1000", 1440, 1000, [context]], ["inspector-desktop-dark-900x1000", 900, 1000, [context]],
			["sheet-phone-dark-899x1000", 899, 1000, [context]], ["sheet-phone-dark-390x844", 390, 844, [context]], ["conversations-phone-dark-390x844", 390, 844, [drawer]],
		];
		for (const [name, width, height, steps] of shots3) await capture(`m3-context-${name}`, transcript, width, height, "dark", loaded, "bottom", [...steps, fits]);
		if (posts.length) throw new Error(`m3-context sent ${posts.join(", ")}: the context and drawer only read`);
	}
	if (stage === "m3-composer") {
		// Real clicks and input: the `/` menu, the typed list, /status and a P1 reference. Six menu buttons: 3 commands (S6),
		// the 2 in-flight `/api/jobs` rows above (working, held) and JOB done today; cp-m3-park is With the team.
		const slash: Step = [`document.querySelector(".operator-composer-slash").click()`, `document.querySelectorAll("#operator-composer-command-menu button").length === 6`];
		const typed: Step = [`(() => { const i = document.querySelector(".operator-composer textarea"); i.focus(); i.value = "/"; i.dispatchEvent(new Event("input", { bubbles: true })); })()`,
			`document.querySelectorAll(".operator-composer-skills [role=option]").length === 3`];
		// S6: /status prepares a command for an explicit Submit instead of drafting text.
		const status: Step = [`[...document.querySelectorAll("#operator-composer-command-menu button")].find(b => b.textContent.startsWith("/status")).click()`,
			`document.querySelector(".operator-composer-command code")?.textContent === "/status"`];
		const refer: Step = [`[...document.querySelectorAll("#operator-composer-command-menu button")].find(b => b.textContent.startsWith("@${JOB}")).click()`, `!!document.querySelector(".evidence-chip")`];
		const fits: Step = ["true", `[...document.querySelectorAll(".operator-composer-slash, #operator-composer-command-menu button, .operator-composer-skills [role=option]")]
			.filter(e => e.getClientRects().length).every(e => { const r = e.getBoundingClientRect(); return (innerWidth >= 900 || r.height >= 44) && r.top >= 0 && r.left >= -0.5 && r.right <= innerWidth + 0.5; })`];
		const shots4: [string, number, number, Step[]][] = [
			["menu-desktop-dark-1440x1000", 1440, 1000, [slash]], ["typed-desktop-dark-1440x1000", 1440, 1000, [typed]],
			["status-desktop-dark-1440x1000", 1440, 1000, [slash, status]], ["reference-desktop-dark-1440x1000", 1440, 1000, [slash, refer]],
			["menu-desktop-dark-900x1000", 900, 1000, [slash]], ["menu-phone-dark-899x1000", 899, 1000, [slash]],
			["menu-phone-dark-390x844", 390, 844, [slash]], ["typed-phone-dark-390x844", 390, 844, [typed]], ["reference-phone-dark-390x844", 390, 844, [slash, refer]],
		];
		for (const [name, width, height, steps] of shots4) await capture(`m3-composer-${name}`, transcript, width, height, "dark", loaded, "bottom", [...steps, fits]);
		if (posts.length) throw new Error(`m3-composer sent ${posts.join(", ")}: commands and references never send`);
	}
	if (stage === "nav-simplify") {
		// The phone's Chat, Jobs, More; from 900 px the rail adds Reports and Schedules, which leave More (five rows, then three).
		const fits = (lit: string, rows: number, desk: string): Step => ["true", `(() => { const shown = [...document.querySelectorAll(".shell-sidebar-nav > a, .shell-tabs a")].filter(a => a.getClientRects().length);
			const label = a => a.querySelector(".shell-nav-label").textContent;
			return shown.map(label).join() === (innerWidth < 900 ? "Chat,Jobs,More" : "Operator,Jobs,Reports,Schedules,More")
				&& label(shown.find(a => a.getAttribute("aria-current") === "page")) === (innerWidth < 900 ? "${lit}" : "${lit}".replace("Chat", "Operator").replace(/^More$/, "${desk}"))
				&& [...document.querySelectorAll(".more-menu > a")].filter(a => a.getClientRects().length).length === (innerWidth < 900 ? ${rows} : ${Math.min(rows, 3)}); })()`];
		const shots5: [string, string, string, number, number, number][] = [
			["more-phone-dark-390x844", "#more", ".more-menu", 390, 844, 5], ["more-phone-dark-899x1000", "#more", ".more-menu", 899, 1000, 5],
			["more-desktop-dark-900x1000", "#more", ".more-menu", 900, 1000, 5], ["more-desktop-dark-1440x1000", "#more", ".more-menu", 1440, 1000, 5],
			["jobs-phone-dark-390x844", "#jobs", ".jobs-heading", 390, 844, 0], ["jobs-desktop-dark-1440x1000", "#jobs", ".jobs-heading", 1440, 1000, 0],
			["history-desktop-dark-1440x1000", "#jobs?view=history", ".jobs-history-link", 1440, 1000, 0], ["map-phone-dark-390x844", "#map", ".map-screen", 390, 844, 0],
			["reports-phone-dark-390x844", "#reports", ".jobs-screen", 390, 844, 0], ["reports-desktop-dark-1440x1000", "#reports", ".jobs-screen", 1440, 1000, 0],
			["chat-desktop-dark-1440x1000", transcript, loaded, 1440, 1000, 0],
		];
		for (const [name, hash, ready, width, height, rows] of shots5) {
			const lit = hash.startsWith("#sessions") ? "Chat" : hash.startsWith("#jobs") || hash === "#map" ? "Jobs" : "More";
			await capture(`nav-${name}`, hash, width, height, "dark", ready, hash === transcript ? "bottom" : undefined, [fits(lit, rows, hash === "#reports" ? "Reports" : "More")]);
		}
		if (posts.length) throw new Error(`nav-simplify sent ${posts.join(", ")}: navigation only reads`);
	}
	if (stage === "p3-quota") {
		// The Job page's Quota continuation fact centred on screen; each capture fails unless it reads its state and fits.
		const fact = (text: string): Step[] => [[`document.querySelector(".job-fact-quota").scrollIntoView({ block: "center" })`, "true"],
			["true", `(() => { const f = document.querySelector(".job-fact-quota"), r = f.getBoundingClientRect();
			return f.textContent.includes("unsupported in production") && f.textContent.includes(${JSON.stringify(text)}) && r.left >= -0.5 && r.right <= innerWidth + 0.5; })()`]];
		for (const [device, width, height] of [["phone", 390, 844], ["desktop", 1440, 1000]] as const) {
			await capture(`p3-quota-overdue-${device}-dark-${width}x${height}`, "#job/cp-quota-due", width, height, "dark", ".job-fact-quota", undefined, fact("waiting · overdue"));
			await capture(`p3-quota-held-${device}-dark-${width}x${height}`, "#job/cp-quota-held", width, height, "dark", ".job-fact-quota", undefined, fact("held for the operator"));
		}
		// Native routing S3: the Driver fact (a 200-char fallback reason at both widths, a native run on a phone)
		// and the Settings help.
		const fits = (selector: string, text: string): Step[] => [[`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({ block: "center" })`, "true"],
			["true", `(() => { const e = document.querySelector(${JSON.stringify(selector)}), r = e.getBoundingClientRect();
			return e.textContent.includes(${JSON.stringify(text)}) && r.left >= -0.5 && r.right <= innerWidth + 0.5 && document.documentElement.scrollWidth <= innerWidth; })()`],
			["document.activeElement?.blur()", "true"]];
		// The Claude run's task list (a 180-char current item at both widths); a pi job shows no card.
		for (const [name, width, height] of [["desktop-dark-1440x1000", 1440, 1000], ["phone-dark-390x844", 390, 844]] as const) {
			await capture(`native-progress-${name}`, "#job/cp-s3-native-n4tv", width, height, "dark", ".job-progress", undefined, fits(".job-progress", "Progress · step 2 of 3"));
		}
		await capture("native-progress-none-phone-dark-390x844", "#job/cp-s3-fallback-f4bk", 390, 844, "dark", ".job-facts", undefined, [["true", `!document.querySelector(".job-progress")`]]);
		const fallback = "pi (preferred claude: window seven_day_opus rejected";
		for (const [name, hash, width, height, ready, selector, text] of [
			["driver-fallback-desktop-dark-1440x1000", "#job/cp-s3-fallback-f4bk", 1440, 1000, ".job-fact-driver", ".job-fact-driver dd", fallback],
			["driver-fallback-phone-dark-390x844", "#job/cp-s3-fallback-f4bk", 390, 844, ".job-fact-driver", ".job-fact-driver dd", fallback],
			["driver-native-phone-dark-390x844", "#job/cp-s3-native-n4tv", 390, 844, ".job-fact-driver", ".job-fact-driver dd", "claude, effort high"],
			["settings-native-phone-dark-390x844", "#settings", 390, 844, ".settings-screen", ".settings-cli", "A rule pinned to a CLI never moves to another"],
		] as const) await capture(`native-routing-${name}`, hash, width, height, "dark", ready, undefined, fits(selector, text));
		if (posts.length) throw new Error(`p3-quota sent ${posts.join(", ")}: the Job page only reads`);
	}
	if (SC) {
		// Each capture drafts one CLI change through the real control and shows its section; nothing is saved.
		const draft = (select: string, section: string, ready: string): Step[] => [
			[`(() => { const s = document.querySelector(${JSON.stringify(select)}); s.value = "claude"; s.dispatchEvent(new Event("change", { bubbles: true })); })()`, ready],
			[`document.querySelector(${JSON.stringify(section)}).scrollIntoView({ block: "start" })`, "true"], ["document.activeElement?.blur()", "true"]];
		// Unchecking pi with no native CLI checked strands every Auto rule: the alert names them.
		const workers: Step[] = [[`(() => { document.querySelector('.settings-cli input[value="pi"]').click(); return true; })()`, `!!document.querySelector(".settings-cli-stranded")`],
			[`document.querySelector('.settings-section[aria-label="Model routing"]').scrollIntoView({ block: "start" })`, "true"], ["document.activeElement?.blur()", "true"]];
		const parent = draft("#setting-models-parent_driver", `.settings-section[aria-label="Parent and operator models"]`, `!!document.querySelector(".settings-section .settings-field .settings-warn[role=alert]")`);
		const operator = draft("#setting-models-operator_driver", ".settings-field:has(#setting-models-operator_driver)", `!!document.querySelector(".settings-field:has(#setting-models-operator) .settings-warn[role=alert]")`);
		for (const [device, width, height] of [["desktop", 1440, 1000], ["phone", 390, 844]] as const) {
			await capture(`settings-cli-workers-${device}-dark-${width}x${height}`, "#settings", width, height, "dark", ".settings-rule", undefined, workers);
			await capture(`settings-cli-parent-${device}-dark-${width}x${height}`, "#settings", width, height, "dark", ".settings-rule", undefined, parent);
			await capture(`settings-cli-operator-${device}-dark-${width}x${height}`, "#settings", width, height, "dark", ".settings-rule", undefined, operator);
		}
		if (posts.length) throw new Error(`settings-cli sent ${posts.join(", ")}: drafting a CLI writes nothing`);
	}
	if (SM) {
		// Loading: every other section is usable while the list is held; filled: the poll picks it up, no reload.
		const top: Step = [`document.querySelector('.settings-section[aria-label="Model routing"]').scrollIntoView({ block: "start" })`, "true"];
		const parent: Step = [`document.querySelector('.settings-section[aria-label="Parent and operator models"]').scrollIntoView({ block: "start" })`, "true"];
		const land: Step = [`fetch("/fixture/models-land").then(() => true)`, `document.querySelectorAll('.settings-models[data-models=ready]').length === 2 && !!document.querySelector(".settings-rule optgroup")`];
		for (const [device, width, height] of [["desktop", 1440, 1000], ["phone", 390, 844]] as const) {
			for (const [name, steps] of [["routing-loading", [top]], ["routing-filled", [land, top]], ["parent-loading", [parent]], ["parent-filled", [land, parent]]] as [string, Step[]][]) {
				modelsLanded = false;
				await capture(`settings-models-${name}-${device}-dark-${width}x${height}`, "#settings", width, height, "dark", ".settings-models[data-models=loading]", undefined, steps);
			}
			// cp-nxpu: the allowed models under reduced motion, then the job page's chosen-as pill.
			const reduce: Step = [{ cdp: "Emulation.setEmulatedMedia", params: { features: [{ name: "prefers-color-scheme", value: "dark" }, { name: "prefers-reduced-motion", value: "reduce" }] } }, "true"];
			const rule: Step = [`document.querySelector('.settings-chip-cli').scrollIntoView({ block: "center" })`, "true"];
			modelsLanded = false;
			await capture(`settings-models-allowed-reduced-${device}-dark-${width}x${height}`, "#settings", width, height, "dark", ".settings-models[data-models=loading]", undefined, [reduce, land, rule]);
			await capture(`settings-models-job-chosen-${device}-dark-${width}x${height}`, `#job/${JOB}`, width, height, "dark", ".job-routing-chosen");
		}
		if (posts.length) throw new Error(`settings-models sent ${posts.join(", ")}: loading the list writes nothing`);
	}
	if (stage === "m3-shell") {
		// Combine: [shell rail, chat column, conversation] widths; Context open at 1440 leaves 1440 - 260 - 340.
		const context: Step = [`document.querySelector(".workspace-context-open[aria-expanded=false]")?.click()`, `!!document.querySelector("aside.workspace-context .workspace-context-job")`];
		const family = `(() => { const s = document.querySelector(".stats select"); return !!s && getComputedStyle(s).fontFamily === getComputedStyle(document.body).fontFamily; })()`;
		const shots6: [string, string, string, number, number, Step[], string][] = [
			["desktop-dark-1440x1000", transcript, loaded, 1440, 1000, [context], "0,260,840"], ["900-dark-900x1000", transcript, loaded, 900, 1000, [], "0,260,640"],
			["899-dark-899x1000", transcript, loaded, 899, 1000, [], "0,0,899"], ["phone-dark-390x844", transcript, loaded, 390, 844, [], "0,0,390"],
			["more-dark-1440x1000", "#more", ".more-menu", 1440, 1000, [], "260,0,0"], ["stats-dark-1440x1000", "#stats", ".stats select", 1440, 1000, [["true", family]], "260,0,0"],
		];
		for (const [name, hash, ready, width, height, steps, want] of shots6) {
			await capture(`m3-shell-${name}`, hash, width, height, "dark", ready, hash === transcript ? "bottom" : undefined, steps);
			const got = (shots.at(-1) as { columns: number[] }).columns.join();
			if (got !== want) throw new Error(`m3-shell-${name}: rail, chat column and conversation are ${got} px, not ${want}`);
		}
		const lit = await evaluate(`[...document.querySelectorAll(".shell-sidebar-nav > a")].filter(a => a.getClientRects().length).map(a => a.querySelector(".shell-nav-label").textContent).join()`);
		if (lit !== "Operator,Jobs,Reports,Schedules,More") throw new Error(`m3-shell: Stats shows ${lit} as navigation, not Operator,Jobs,Reports,Schedules,More`);
		if (posts.length) throw new Error(`m3-shell sent ${posts.join(", ")}: layout and navigation only read`);
	}
	if (stage === "m3-fidelity-transcript") {
		// Computed styles on each capture: an unboxed reply, the neutral own bubble, an inline steps rail with 28 px rows,
		// and the pending sends and open ask still boxed apart. Negative control: a filled reply or rail fails here.
		const open: Step = [`document.querySelector(".session-steps:has(.session-bridge) > .session-tools").click()`, `!!document.querySelector(".session-steps-open .session-steps-rows")`];
		const centre: Step = [`(() => { const t = document.querySelector(".session-transcript"); t.scrollTop += document.querySelector(".session-steps-open").getBoundingClientRect().top - t.getBoundingClientRect().top - 120; })()`, "true"];
		const look = `(() => { const cs = s => { const e = document.querySelector(s); return e ? getComputedStyle(e) : null; };
			const reply = cs(".session-other > .session-body"), own = cs(".session-own:not(.session-pending) > .session-body"), p = cs(".session-other > .session-body p");
			const rail = cs(".session-steps-open > .session-steps-card"), row = document.querySelector(".session-steps-open .session-steps-rows .session-tool > summary");
			const box = s => { const c = cs(s); return c && [c.backgroundColor, c.borderTopStyle, c.borderTopWidth].join(" "); };
			return { reply: reply && [reply.backgroundColor, reply.borderRadius, reply.padding, reply.borderTopWidth].join(" "), own: own && [own.backgroundColor, own.color, own.borderRadius].join(" "),
				text: p && p.fontSize + "/" + p.lineHeight, rail: rail && [rail.backgroundColor, rail.borderRadius, rail.padding, rail.borderLeftStyle, rail.borderLeftWidth].join(" "),
				row: row && Math.round(row.getBoundingClientRect().height) + " " + getComputedStyle(row).fontSize + "/" + getComputedStyle(row).lineHeight,
				queued: box(".session-pending:not(.session-pending-failed) > .session-body"), failed: box(".session-pending-failed > .session-body"),
				ask: box(".session-ask-row > .session-body") }; })()`;
		const shotsB: [string, number, number, Step[]][] = [["desktop", 1440, 1000, []], ["phone", 390, 844, []], ["steps-desktop", 1440, 1000, [open, centre]], ["steps-phone", 390, 844, [open, centre]]];
		for (const [name, width, height, steps] of shotsB) {
			await capture(`m3-fidelity-transcript-${name}`, transcript, width, height, "dark", loaded, "bottom", steps);
			const got = await evaluate(look), want = { reply: "rgba(0, 0, 0, 0) 0px 0px 0px", own: "rgb(10, 132, 255) rgb(255, 255, 255) 19px", text: width < 900 ? "16px/22px" : "14px/21px",
				rail: steps.length ? "rgba(0, 0, 0, 0) 0px 2px 0px 2px 12px solid 2px" : null, row: steps.length ? "28 12.5px/18px" : null,
				queued: "rgb(40, 40, 43) dashed 1px", failed: "rgb(40, 40, 43) solid 1px", ask: "rgb(40, 40, 43) solid 1px" };
			const off = Object.entries(want).filter(([k, v]) => got[k] !== v).map(([k, v]) => `${k} ${JSON.stringify(got[k])} (want ${JSON.stringify(v)})`);
			if (off.length) throw new Error(`m3-fidelity-transcript-${name}: ${off.join("; ")}`);
		}
		if (posts.length) throw new Error(`m3-fidelity-transcript sent ${posts.join(", ")}: the transcript only reads`);
	}
	if (stage === "m3-fidelity-surfaces") {
		// A real reply-link click keeps Chat mounted and opens the embedded Transcript; then the surfaces' measured boxes.
		// Negative control: without the reply callback the click leaves for the job route and the log steps time out.
		const log: Step[] = [[`document.querySelector(".session-steps:has(.session-bridge) > .session-tools").click()`, `!!document.querySelector(".session-steps-link")`],
			[`document.querySelector(".session-steps-link").click()`, `!!document.querySelector(".sessions > .workspace-job .job-detail-embedded[data-tab=transcript] .job-transcript") && location.hash === ${JSON.stringify(transcript)}`]];
		const jobs: Step = [JOBS_CHORD, `document.querySelectorAll(".workspace-jobs[open] .workspace-jobs-row").length === 4`];
		const context: Step = [`document.querySelector(".workspace-context-open").click()`, `!!document.querySelector("dialog.workspace-context-sheet[open] .workspace-context-job")`];
		const drawer: Step = [`document.querySelector(".workspace-sessions-open").click()`, `!!document.querySelector(".workspace-sessions[open] .session-choice")`];
		const box = (selector: string) => `(() => { const e = document.querySelector(${JSON.stringify(selector)}), r = e.getBoundingClientRect();
			return [r.left, r.top, r.width, r.height].map(Math.round).join(" ") + " " + getComputedStyle(e).backgroundColor; })()`;
		const shotsC: [string, number, number, Step[], string, string][] = [
			// Full match S5: from 900 px the pane and drawer end above the 37 px status footer (`full-match-status`).
			["log-desktop", 1440, 1000, log, ".workspace-job", "919 0 521 963 rgb(28, 28, 30)"], ["log-phone", 390, 844, log, ".workspace-job", "0 0 390 844 rgb(28, 28, 30)"],
			["jobs-desktop", 1440, 1000, [jobs], ".workspace-jobs", "579 0 861 963 rgb(40, 40, 43)"], ["jobs-phone", 390, 844, [jobs], ".workspace-jobs", "0 96 390 748 rgb(35, 35, 37)"],
			["context-phone", 390, 844, [context], ".workspace-context-sheet", "0 96 390 748 rgb(35, 35, 37)"],
			["conversations-phone", 390, 844, [drawer], ".workspace-sessions", "0 0 317 844 rgb(35, 35, 37)"],
		];
		for (const [name, width, height, steps, selector, want] of shotsC) {
			await capture(`m3-fidelity-surfaces-${name}`, transcript, width, height, "dark", loaded, "bottom", steps);
			const got = await evaluate(box(selector));
			if (got !== want) throw new Error(`m3-fidelity-surfaces-${name}: ${selector} is ${got}, not ${want}`);
		}
		if (posts.length) throw new Error(`m3-fidelity-surfaces sent ${posts.join(", ")}: the log and surfaces only read`);
	}
	if (stage === "m3-fidelity-composer") {
		// Design frames 1/4/5/6/7/10: the box in the transcript column with `.cb` padding, a 20 px avatar and text 28 px in,
		// the raised padding-6 menu from the box's edge. Negative control: a surface/padding-4 menu fails.
		// S6: three commands, then the two in-flight jobs and the one done today.
		const slash: Step = [`document.querySelector(".operator-composer-slash").click()`, `document.querySelectorAll("#operator-composer-command-menu button").length === 6`];
		const reply: Step = [`(() => { const t = document.querySelector(".session-transcript"), m = [...document.querySelectorAll(".session-message.session-other")].at(-1);
			t.scrollTop += m.getBoundingClientRect().top - t.getBoundingClientRect().top - 120; })()`, "true"];
		const look = `(() => { const q = s => document.querySelector(s), r = s => q(s)?.getBoundingClientRect(), cs = s => q(s) && getComputedStyle(q(s)), n = Math.round;
			const box = r(".operator-composer-box"), list = r(".session-entries"), pad = cs(".session-entries"), avatar = r(".session-other > .session-who > .session-avatar");
			const left = list.left + parseFloat(pad.paddingLeft), right = list.right - parseFloat(pad.paddingRight), menu = r("#operator-composer-command-menu");
			return { composer: [n(box.left - left), n(right - box.right), n(box.width), cs(".operator-composer-box").padding].join(" "),
				avatar: avatar.width + "x" + avatar.height + " inset " + n(r(".session-other > .session-body").left - r(".session-message.session-other").left),
				menu: menu ? [n(menu.left - box.left), n(menu.width), cs("#operator-composer-command-menu").backgroundColor, cs("#operator-composer-command-menu").padding].join(" ") : null }; })()`;
		const shotsD: [string, number, number, Step[], object][] = [
			["desktop", 1440, 1000, [], { composer: "0 0 656 6px 7px 6px 10px", avatar: "22x22 inset 34" }],
			// Full match S1: the phone composer is frame 6's rounded box 4 px past the entries' sides (`full-match-shell`).
			["phone", 390, 844, [reply], { composer: "44 -4 322 0px 4px 0px 14px", avatar: "0x0 inset 0" }],
			// S6 (frame 10): the phone menu spans the 370 px box, 10 px from the screen edges.
			["menu-desktop", 1440, 1000, [slash], { menu: "0 534 rgb(49, 49, 53) 6px" }], ["menu-phone", 390, 844, [slash], { menu: "0 370 rgb(49, 49, 53) 6px" }],
		];
		for (const [name, width, height, steps, want] of shotsD) {
			await capture(`m3-fidelity-composer-${name}`, transcript, width, height, "dark", loaded, "bottom", steps);
			const got = await evaluate(look);
			const off = Object.entries(want).filter(([k, v]) => got[k] !== v).map(([k, v]) => `${k} ${JSON.stringify(got[k])} (want ${JSON.stringify(v)})`);
			if (off.length) throw new Error(`m3-fidelity-composer-${name}: ${off.join("; ")}`);
		}
		if (posts.length) throw new Error(`m3-fidelity-composer sent ${posts.join(", ")}: the menu only reads`);
	}
	if (stage === "full-match-shell") {
		// Full match S1 (frames 1/6/11) per capture. Negative controls: an open inspector fails `inspector` (X1); a 48 px
		// bar or 14 px sides fail `phone`, a one-row composer `field`, an idle worker counted as working `strip`.
		const look = `(() => { const q = s => document.querySelector(s), h = s => Math.round(q(s)?.getBoundingClientRect().height ?? 0), cs = s => q(s) && getComputedStyle(q(s)), r = s => q(s).getBoundingClientRect();
			const shown = s => [...document.querySelectorAll(s)].filter(e => e.getClientRects().length);
			return { inspector: !!q("aside.workspace-context"), sheet: !!q("dialog[open]"), heading: h(".session-heading"), bar: h(".session-bar"),
				rail: shown(".session-sidebar > .shell-sidebar-nav > a .shell-nav-label").map(a => a.textContent).join(), icons: shown(".session-sidebar .shell-icon-nav > a").length,
				search: shown(".session-sidebar > .shell-desktop-search").length, drawer: shown(".workspace-sessions[open] .shell-icon-nav > a").map(a => a.textContent).join(),
				sides: innerWidth < 900 ? cs(".operator-composer").paddingLeft + " " + cs(".session-entries").paddingLeft : null,
				field: innerWidth < 900 ? (() => { const t = r(".operator-composer textarea"), f = r(".operator-composer-footer"), b = q(".operator-composer-box"), p = cs(".operator-composer-box");
					const inner = b.clientWidth - parseFloat(p.paddingLeft) - parseFloat(p.paddingRight);
					return [p.borderTopLeftRadius, t.bottom <= f.top + 0.5 ? "field over footer" : "one row", t.width >= inner - 48 ? "full width" : "narrow"].join(" "); })() : null,
				strip: innerWidth < 900 ? shown(".session-strip-count, .session-strip-job").map(e => e.textContent).join(" ") : null,
				jobs: shown(".session-heading .workspace-jobs-open").length,
				drawer_width: Math.round(q(".workspace-sessions[open]")?.getBoundingClientRect().width ?? 0),
				small: shown(".workspace-context-open, .session-bar-icon, .workspace-sessions .shell-icon-nav > a, .workspace-sessions .shell-rail-search")
					.filter(e => { const r = e.getBoundingClientRect(); return (innerWidth < 900 && r.height < 44) || r.left < -0.5 || r.right > innerWidth + 0.5; }).map(e => e.className).join() }; })()`;
		const drawer: Step = [`document.querySelector(".workspace-sessions-open").click()`, `!!document.querySelector(".workspace-sessions[open] .shell-icon-nav")`];
		// The committed five are desktop, phone, 899, 900 and drawer; 1279 stays in the artifacts.
		const shotsS: [string, number, number, Step[], object][] = [
			["desktop", 1440, 1000, [], { inspector: false, sheet: false, heading: 48, rail: "Operator,Jobs,Reports,Schedules,More", icons: 0, search: 1, jobs: 0, small: "" }],
			["1279", 1279, 1000, [], { inspector: false, sheet: false, heading: 48, small: "" }],
			["900", 900, 1000, [], { inspector: false, sheet: false, heading: 48, small: "" }],
			["phone", 390, 844, [], { inspector: false, sheet: false, heading: 45, bar: 53, sides: "10px 14px", field: "20px one row full width",
				strip: "1 working · pr3", small: "" }],
			["899", 899, 1000, [], { inspector: false, sheet: false, heading: 45, bar: 53, small: "" }],
			["drawer", 390, 844, [drawer], { drawer: "Chat,Jobs,More", drawer_width: 317, small: "" }],
		];
		for (const [name, width, height, steps, want] of shotsS) {
			await capture(`full-match-shell-${name}`, transcript, width, height, "dark", loaded, "bottom", steps);
			const got = await evaluate(look);
			const off = Object.entries(want).filter(([k, v]) => got[k] !== v).map(([k, v]) => `${k} ${JSON.stringify(got[k])} (want ${JSON.stringify(v)})`);
			if (off.length) throw new Error(`full-match-shell-${name}: ${off.join("; ")}`);
		}
		if (posts.length) throw new Error(`full-match-shell sent ${posts.join(", ")}: the shell only reads`);
	}
	if (stage === "full-match-transcript") {
		// Full match S2 (frames 1/5/7/12, C1) per capture. Negative controls: a missing join fails `clock`, time-last rows
		// `time_first`, no disclosure `earlier`, a title-first card `head`, a folded dock context `context`,
		// no clock `strip`.
		const look = `(() => { const q = s => document.querySelector(s), all = s => [...document.querySelectorAll(s)].filter(e => e.getClientRects().length);
			const box = s => { const r = q(s)?.getBoundingClientRect(); return r ? [r.x, r.y, r.width, r.height].map(Math.round).join(" ") : null; };
			const over = e => { const range = document.createRange(); range.selectNodeContents(e); return range.getBoundingClientRect().width - e.getBoundingClientRect().width; };
			const row = q(".session-steps-open .session-steps-rows .session-tool > summary"), cell = (i) => row?.children[i]?.getBoundingClientRect().left ?? 0;
			const chip = q(".session-bubble a.pr-chip, .session-message a.pr-chip"), strip = q(".session-strip-job"), job = q(".workspace-context-job");
			return { options: all(".question-dock-option").length, clock: q(".workspace-context-job dd")?.textContent ?? null, job: q(".workspace-context-job code")?.textContent ?? null,
				modal: (m => m ? Math.round(m.width) + (Math.abs(m.left + m.width / 2 - innerWidth / 2) < 1 ? " centered" : " off-center") : null)(q("dialog.ask-other[open]")?.getBoundingClientRect()),
				head: job ? [...job.firstElementChild.children].map(c => c.className || c.tagName).join() + "|" + job.children[1].className : null,
				context: [...document.querySelectorAll(".question-dock-context li")].length + (q(".question-dock-context") ? " open" : " closed"),
				earlier: q(".session-steps-earlier")?.textContent ?? null, time_first: !!row && row.children[0].classList.contains("session-time") && cell(0) < cell(1),
				chip: chip ? [...chip.children].slice(1).map(c => c.textContent).join(" | ") : null,
				strip: innerWidth < 900 && strip ? q(".session-strip-count").textContent + " " + strip.textContent + (over(strip) > 0.01 ? " (clipped " + over(strip).toFixed(2) + "px)" : "") : null,
				measure: { ask: box(".question-dock-card"), option: box(".question-dock-option"), job: box(".workspace-context-job"), sheet: box("dialog.workspace-context[open]"),
					cols: row ? [...row.children].map(c => Math.round(c.getBoundingClientRect().left - row.getBoundingClientRect().left)).join(" ") : null, step: box(".session-steps-rows .session-tool > summary"),
					bridge: box(".session-bridge-line"), bridge_chip_border: q(".session-bridge-chip") ? getComputedStyle(q(".session-bridge-chip")).borderTopWidth : null, chip: box("a.pr-chip"), strip: box(".session-strip") },
				outside: all(".workspace-context button, .workspace-context a, .question-dock button, .session-steps-earlier, .session-steps-link, .pr-chip, .session-strip-job")
					.filter(e => { const r = e.getBoundingClientRect(); return r.left < -0.5 || r.right > innerWidth + 0.5; }).map(e => e.className).join() }; })()`;
		const context: Step = [`document.querySelector(".workspace-context-open[aria-expanded=false]")?.click()`, `!!document.querySelector(".workspace-context .workspace-context-job")`];
		const sheet: Step = [`document.querySelector(".question-dock-strip .question-dock-open").click()`, `!!document.querySelector("dialog.question-sheet[open] .question-dock-option")`];
		const joined: Step = ["true", `document.querySelector(".workspace-context-job dd")?.textContent === "9m / 2h 0m"`];
		const why = `[...document.querySelectorAll(".question-dock-card .question-dock-link")].find(b => b.textContent === "Show context")`;
		const toggled: Step[] = [[`${why}.click()`, `!!document.querySelector(".question-dock-context")`]];
		const steps: Step = [`document.querySelector('.session-steps > .session-tools[title="${JOB}"]').click()`, `!!document.querySelector(".session-steps-earlier")`];
		// Scroll only the transcript (scrollIntoView would pan the page and hide the header and strip).
		const into = (s: string, gap: number) => `(() => { const t = document.querySelector(".session-transcript"); t.scrollTop += document.querySelector(${JSON.stringify(s)}).getBoundingClientRect().top - t.getBoundingClientRect().top - ${gap}; })()`;
		const toEarlier: Step = [into(".session-steps-open", 12), "true"], toChip: Step = [into(".session-message a.pr-chip", 200), "true"];
		const head = "workspace-context-job-glyph,CODE,workspace-context-job-status|workspace-context-job-title";
		const card = { options: 3, clock: "9m / 2h 0m", job: "t7ah", head, context: "3 open", outside: "" }, phoneCard = { clock: "9m / 2h 0m", job: "t7ah", head, outside: "" }, disclosed = { earlier: "2 earlier ▸", time_first: true, outside: "" };
		// The dock's own answer: the centered modal over the dock or the phone's question sheet, a long reply typed in it.
		const reply = "Hold the merge until Friday. ".repeat(14);
		const open: Step = [`[...document.querySelectorAll(".question-dock-own")].find(b => b.getClientRects().length).click()`, `!!document.querySelector("dialog.ask-other[open] textarea")`];
		const typed: Step = [`(f => { f.value = ${JSON.stringify(reply)}; f.dispatchEvent(new Event("input", { bubbles: true })); })(document.querySelector("dialog.ask-other textarea"))`,
			`!document.querySelector("dialog.ask-other .ask-other-send").disabled`];
		// The committed five: desktop, steps, phone-ask, phone and pr-chip (dark, picp only).
		const shotsT: [string, number, number, Step[], object][] = [
			["desktop", 1440, 1000, [joined, ...toggled], card], ["steps", 1440, 1000, [steps, toEarlier], disclosed],
			["phone-ask", 390, 844, [context, joined], phoneCard], ["phone", 390, 844, [steps, toEarlier], { ...disclosed, strip: "1 working · t7ah · 9m" }],
			["pr-chip", 1440, 1000, [toChip], { chip: "#321 | ✓ Review | ○ CI | ○ Merge", outside: "" }],
			["other-answer", 1440, 1000, [joined, open, typed], { modal: "720 centered", outside: "" }],
			["phone-other-answer", 390, 844, [sheet, open, typed], { modal: "390 centered", outside: "" }],
		];
		for (const [name, width, height, run, want] of shotsT) {
			await capture(`full-match-transcript-${name}`, transcript, width, height, "dark", loaded, "bottom", run);
			const got = await evaluate(look);
			console.log(`measured ${name} ${JSON.stringify(got)}`);
			const off = Object.entries(want).filter(([k, v]) => got[k] !== v).map(([k, v]) => `${k} ${JSON.stringify(got[k])} (want ${JSON.stringify(v)})`);
			if (off.length) throw new Error(`full-match-transcript-${name}: ${off.join("; ")}`);
		}
		if (posts.length) throw new Error(`full-match-transcript sent ${posts.join(", ")}: the captures only read`);
	}
	if (stage === "full-match-jobs") {
		// Full match S3 (frames 3/9, C1). Negative controls: dropped team/queued groups fail `groups`, an ignored query
		// `rows`, Show more without focus `focus`, unknown CI painted passed `chip`, phone targets under 44 px `small`,
		// a neutral Working label `tones` (S6: Working is green like the design; Merged is blue, Done stays neutral).
		const look = `(() => { const q = s => document.querySelector(s), all = s => [...document.querySelectorAll(s)].filter(e => e.getClientRects().length);
			const box = s => { const r = q(s)?.getBoundingClientRect(); return r ? [r.x, r.y, r.width, r.height].map(Math.round).join(" ") : null; };
			const mid = e => Math.round(e.getBoundingClientRect().top + e.getBoundingClientRect().height / 2);
			const tops = all(".workspace-jobs-head > h2, .workspace-jobs-project > summary, .workspace-jobs .jobs-segments button, .workspace-jobs-head > .workspace-full, .workspace-jobs-head > .workspace-close").map(mid);
			const row = q(".workspace-jobs-row"), chip = q(".session-message a.pr-chip"), find = all(".workspace-jobs-find")[0], head = q(".workspace-jobs-head");
			const color = s => { const e = all(s)[0]; return e ? getComputedStyle(e).color : null; };
			return { drawer: box("dialog.workspace-jobs[open]"), one_row: innerWidth >= 900 ? Math.max(...tops) - Math.min(...tops) <= 2 : null,
				query_row: innerWidth >= 900 && find ? find.getBoundingClientRect().top > Math.max(...all(".workspace-jobs .jobs-segments button").map(b => b.getBoundingClientRect().bottom)) && find.getBoundingClientRect().width > head.getBoundingClientRect().width - 40 : null,
				pill: all(".workspace-jobs-project > summary").map(s => s.textContent).join(), pill_dot: color(".workspace-jobs-project-dot") === null ? null : getComputedStyle(q(".workspace-jobs-project-dot")).backgroundColor,
				select_shown: [...document.querySelectorAll(".workspace-jobs select")].filter(e => e.checkVisibility()).length, segs: all(".workspace-jobs .jobs-segments button").map(b => b.textContent).join(),
				statuses: all(".workspace-jobs-status").slice(0, 6).map(s => s.textContent).join(),
				tones: [color(".workspace-jobs-row[data-job=cp-transcript-steps-t7ah] .workspace-jobs-status"), color(".workspace-jobs-status-merged"), color(".workspace-jobs-row[data-job=cp-parent-perf-audit-68u3] .workspace-jobs-status")].join(" | "),
				cols: all(".workspace-jobs-cols span").map(s => s.textContent).join(), groups: all(".workspace-jobs-list h3").map(h => h.textContent).join(),
				rows: all(".workspace-jobs-row").length, more: q(".workspace-jobs-more")?.textContent ?? null, focus: document.activeElement?.dataset?.job ?? null,
				one_line: row ? Math.round(row.querySelector("b").getBoundingClientRect().height) <= 22 : null, meta: all(".workspace-jobs-meta")[0]?.textContent ?? null,
				meta_mono: row ? getComputedStyle(row.querySelector(".workspace-jobs-meta > code")).fontFamily.includes("Mono") : null,
				chip: chip ? [...chip.querySelectorAll(".pr-chip-slot")].map(s => s.textContent + "/" + s.getAttribute("title")).join(" | ") + (chip.querySelector(".pr-chip-ci-unknown .pr-chip-glyph")?.textContent === "○" ? "" : " (unknown CI not hollow)") : null,
				measure: { head: box(".workspace-jobs-head"), pill: box(".workspace-jobs-project > summary"), seg: box(".workspace-jobs .jobs-segments"), find: find ? box(".workspace-jobs-find") : null,
					full: box(".workspace-jobs-head > .workspace-full"), cols: box(".workspace-jobs-cols"), h3: box(".workspace-jobs-list h3"), row: box(".workspace-jobs-row"), more: box(".workspace-jobs-more"), chip: box(".session-message a.pr-chip") },
				small: innerWidth < 900 ? all(".workspace-close, .workspace-full, .workspace-jobs-search, .workspace-jobs-row, .workspace-jobs .jobs-segments button, .workspace-jobs-project > summary, .workspace-jobs-more, .workspace-jobs-find")
					.filter(e => e.getBoundingClientRect().height < 44).map(e => e.className || e.textContent).join() : "",
				outside: all(".workspace-jobs button, .workspace-jobs a, .workspace-jobs summary, .workspace-jobs input, .pr-chip").filter(e => { const r = e.getBoundingClientRect(); return r.left < -0.5 || r.right > innerWidth + 0.5; }).map(e => e.className || e.textContent).join() }; })()`;
		// Resting captures: the modal's initial focus ring on the pill is dropped before the shot.
		const open: Step = [`(() => { ${JOBS_CHORD}; setTimeout(() => document.activeElement?.blur(), 0); })()`,
			`!!document.querySelector(".workspace-jobs[open] .workspace-jobs-row") && document.activeElement === document.body`];
		const query: Step = [`(() => { const i = document.querySelector(".workspace-jobs-find input"); i.value = "toolbar"; i.dispatchEvent(new Event("input", { bubbles: true })); })()`,
			`document.querySelectorAll(".workspace-jobs-row").length === 1`];
		const more: Step = [`document.querySelector(".workspace-jobs-more").click()`, `document.activeElement?.dataset?.job === "cp-viewer-fonts-f0nt"`];
		const toFocus: Step = [`(() => { const l = document.querySelector(".workspace-jobs-list"); l.scrollTop += document.activeElement.getBoundingClientRect().top - l.getBoundingClientRect().top - 200; })()`, "true"];
		const toChip: Step = [`(() => { const t = document.querySelector(".session-transcript"); t.scrollTop += document.querySelector(".session-message a.pr-chip").getBoundingClientRect().top - t.getBoundingClientRect().top - 200; })()`, "true"];
		const groups = "In flight · 2,With the team · 1,Queued · 1,Done today · 7", cols = "Job,Title / context,Status,Done,Cost";
		const statuses = "Working,Held,With the team,Queued,Merged #700,Done", tones = "rgb(48, 209, 88) | rgb(10, 132, 255) | rgba(235, 235, 245, 0.66)";
		// The committed five: desktop, desktop-query, phone, phone-more and pr-chip (dark, picp only).
		const shotsJ: [string, number, number, Step[], object][] = [
			["desktop", 1440, 1000, [open], { drawer: "579 0 861 963", one_row: true, query_row: true, pill: "All projects▾", select_shown: 0, segs: "Today11,In flight2", statuses, tones, cols, groups, rows: 9, more: "Show 2 more", outside: "" }],
			["desktop-query", 1440, 1000, [open, query], { one_row: true, query_row: true, groups: "In flight · 1", rows: 1, outside: "" }],
			["phone", 390, 844, [open], { drawer: "0 96 390 748", cols: "", pill: "All projects▾", select_shown: 0, segs: "Today11,In flight2,All", statuses, tones, groups, rows: 9, more: "Show 2 more", one_line: true,
				meta: "t7ah · fixture-model · $1.54", meta_mono: true, small: "", outside: "" }],
			["phone-more", 390, 844, [open, more, toFocus], { rows: 11, more: null, focus: "cp-viewer-fonts-f0nt", small: "", outside: "" }],
			["pr-chip", 1440, 1000, [toChip], { chip: "✓ Review/review pass | ○ CI/CI unknown | ○ Merge/open", outside: "" }],
		];
		for (const [name, width, height, run, want] of shotsJ) {
			await capture(`full-match-jobs-${name}`, transcript, width, height, "dark", loaded, "bottom", run);
			const got = await evaluate(look);
			console.log(`measured ${name} ${JSON.stringify(got)}`);
			const off = Object.entries(want).filter(([k, v]) => got[k] !== v).map(([k, v]) => `${k} ${JSON.stringify(got[k])} (want ${JSON.stringify(v)})`);
			if (off.length) throw new Error(`full-match-jobs-${name}: ${off.join("; ")}`);
		}
		if (posts.length) throw new Error(`full-match-jobs sent ${posts.join(", ")}: the drawer only reads`);
	}
	if (stage === "full-match-log") {
		// Full match S4 (frames 2/8), reached by a real click on the reply's job link, landing on the job's Transcript tab.
		// Negative controls: a link that follows the route fails `pane`, no Diff tab `tabs`, a coloured phase `tones`,
		// an empty report `report`.
		const look = `(() => { const q = s => document.querySelector(s), all = s => [...document.querySelectorAll(s)].filter(e => e.getClientRects().length);
			const box = s => { const r = q(s)?.getBoundingClientRect(); return r ? [r.x, r.y, r.width, r.height].map(Math.round).join(" ") : null; };
			const color = s => q(s) ? getComputedStyle(q(s)).color : null, seen = s => all(s).map(e => e.innerText.replace(/\\s+/g, " ").trim());
			return { pane: box("section.workspace-job"), chat: !!q(".sessions .session-transcript"), tabs: seen(".workspace-log-tab").join(), live: seen(".workspace-log-live").join(),
				name: seen(".workspace-job-name > *").join(" | "), phase: seen(".workspace-job-phase").join(), more: all(".workspace-job-more > summary").length, full: seen(".workspace-job-bar > .workspace-full").join(),
				who: all(".workspace-log-who p").map(p => p.textContent).join(" | "), transcript: !!q(".workspace-job .job-detail-embedded[data-tab=transcript] .job-transcript"), tones: color(".workspace-job-phase"),
				ask: seen(".workspace-log-readonly").join() || (all(".workspace-log-entry input")[0]?.placeholder ?? null), chip: !!q(".evidence-chip"), draft: q(".operator-composer textarea")?.value ?? null,
				report: q(".workspace-log-report h1, .workspace-log-report h2")?.textContent ?? q(".workspace-job [role=status]")?.textContent ?? null, ring: !!document.activeElement?.matches(":focus-visible"),
				measure: { head: box(".session-heading"), bar: box(".workspace-job-bar"), tabrow: box(".workspace-log-bar"), tab: box(".workspace-log-tab"), line: box(".workspace-job-head"), who: box(".workspace-log-who"),
					transcript: box(".workspace-job .job-transcript"), foot: box(".workspace-log-ask"), entry: box(innerWidth < 900 ? ".workspace-log-entry" : ".workspace-log-readonly"), close: box(".workspace-close"), full: box(".workspace-full") },
				small: innerWidth < 900 ? all(".workspace-job-bar button, .workspace-job-more > summary, .workspace-log-tab, .workspace-log-send").filter(e => e.getBoundingClientRect().height < 44).map(e => e.className || e.textContent).join() : "",
				outside: all(".workspace-job button, .workspace-job a, .workspace-job code, .workspace-job .job-transcript > *").filter(e => { const r = e.getBoundingClientRect(); return r.left < -0.5 || r.right > innerWidth + 0.5; }).map(e => e.className || e.textContent).join() }; })()`;
		const steps: Step = [`document.querySelector('.session-steps > .session-tools[title="${JOB}"]').click()`, `!!document.querySelector(".session-steps-link")`];
		const reply: Step = [`document.querySelector(".session-steps-link").click()`, `!!document.querySelector(".workspace-job .job-detail-embedded[data-tab=transcript] .job-transcript")`];
		// Captures are the resting state: the pane's opening focus on × / back is moved off, so no ring shows.
		const rest: Step = ["document.activeElement?.blur()", "true"];
		const report: Step = [`document.querySelector('.workspace-log-tab[data-view="report"]').click()`, `!!document.querySelector(".workspace-log-report, .workspace-log-empty")`];
		const typed = "Why did the tab row move?";
		const type: Step = [`(() => { const i = document.querySelector(".workspace-log-entry input"); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(i, ${JSON.stringify(typed)}); i.dispatchEvent(new Event("input", { bubbles: true })); })()`,
			`document.querySelector(".workspace-log-send").getAttribute("href").includes("draft=")`];
		const ask: Step = [`document.querySelector(".workspace-log-send").click()`, `!!document.querySelector(".evidence-chip")`];
		const gone: Step = [`fetch("/fixture/report-gone")`, "true"];
		const tones = "rgba(235, 235, 245, 0.66)", who = "implementer · fixture-model · high | picp worktree", phone = "Report,Files,Diff,Details";
		const desk = "report.md,Files,Diff,Details";
		const logged = { chat: true, phase: "Working", transcript: true, tones, ring: false, small: "", outside: "" };
		const readonly = `Read-only. Steer this job from the chat with @${JOB}`;
		// The committed five: desktop, desktop-report, phone, phone-ask and unavailable (dark, picp only).
		const shotsL: [string, number, number, Step[], object][] = [
			["desktop", 1440, 1000, [steps, reply, rest], { ...logged, pane: "919 0 521 963", tabs: desk, live: "", more: 0, full: "Full page", who: "", ask: null }],
			["desktop-report", 1440, 1000, [steps, reply, report, rest], { tabs: desk, who, ask: readonly, report: "Embedded job log", ring: false, outside: "" }],
			["phone", 390, 844, [steps, reply, rest], { ...logged, pane: "0 0 390 844", tabs: phone, live: "live · 6m", more: 1, full: "", who: "", ask: null }],
			["phone-ask", 390, 844, [steps, reply, report, rest, type, ask], { pane: null, chip: true, draft: typed, outside: "" }],
			["unavailable", 1440, 1000, [gone, steps, reply, report, rest], { tabs: desk, report: "Report unavailable · report.md could not be read", ask: readonly, ring: false, outside: "" }],
		];
		for (const [name, width, height, run, want] of shotsL) {
			await capture(`full-match-log-${name}`, transcript, width, height, "dark", loaded, "bottom", run);
			const got = await evaluate(look);
			console.log(`measured ${name} ${JSON.stringify(got)}`);
			const off = Object.entries(want).filter(([k, v]) => got[k] !== v).map(([k, v]) => `${k} ${JSON.stringify(got[k])} (want ${JSON.stringify(v)})`);
			if (off.length) throw new Error(`full-match-log-${name}: ${off.join("; ")}`);
		}
		if (posts.length) throw new Error(`full-match-log sent ${posts.join(", ")}: the log and its Ask only read`);
	}
	if (stage === "full-match-status") {
		// Full match S5, Apple v2 `.sfoot`: the foot ends the sidebar. Negative controls: the old 37 px row fails `footer`,
		// a zero bar for an unrecorded 5h `bars`, a daemon claim `text`, a phone footer `phone`.
		const look = `(() => { const q = s => document.querySelector(s), all = s => [...document.querySelectorAll(s)].filter(e => e.getClientRects().length);
			const box = s => { const r = q(s)?.getBoundingClientRect(); return r ? [r.x, r.y, r.width, r.height].map(Math.round).join(" ") : null; };
			const css = (s, p) => q(s) ? getComputedStyle(q(s))[p] : null;
			return { footer: box(".workspace-status"), drawer: box("dialog.workspace-jobs[open]"), pane: box("section.workspace-job"), context: box("aside.workspace-context"),
				text: q(".workspace-status")?.innerText.replace(/\\s+/g, " ").trim() ?? null, bars: all(".workspace-status progress").map(p => p.value + "/" + Math.round(p.getBoundingClientRect().width)).join(),
				phone: innerWidth < 900 ? !!q(".workspace-status") || performance.getEntriesByType("resource").some(e => e.name.includes("/api/workspace/status")) : null,
				measure: { padding: css(".workspace-status", "padding"), border: css(".workspace-status", "borderTopColor"), background: css(".workspace-status", "backgroundColor"), color: css(".workspace-status", "color"),
					font: css(".workspace-status", "fontSize"), segments: all(".workspace-status > *").map(e => Math.round(e.getBoundingClientRect().x) + ":" + e.innerText.replace(/\\s+/g, " ").trim()).join(" | "),
					track: css(".workspace-status progress", "backgroundColor"), dot: css(".workspace-status-dot", "backgroundColor") },
				overflow: document.documentElement.scrollWidth > innerWidth || (q(".workspace-status")?.scrollHeight ?? 0) > (q(".workspace-status")?.clientHeight ?? 0),
				ring: !!document.activeElement?.matches(":focus-visible") }; })()`;
		const rest: Step = ["document.activeElement?.blur()", "true"];
		const footer: Step = ["true", `!!document.querySelector(".workspace-status progress") || innerWidth < 900`];
		const open: Step = [`(() => { ${JOBS_CHORD}; setTimeout(() => document.activeElement?.blur(), 0); })()`,
			`!!document.querySelector(".workspace-jobs[open] .workspace-jobs-row") && document.activeElement === document.body`];
		const steps: Step = [`document.querySelector('.session-steps > .session-tools[title="${JOB}"]').click()`, `!!document.querySelector(".session-steps-link")`];
		const reply: Step = [`document.querySelector(".session-steps-link").click()`, `!!document.querySelector(".workspace-job .job-detail-embedded[data-tab=transcript] .job-transcript")`];
		const stale: Step = [`fetch("/fixture/status-stale")`, `/observed 3d ago/.test(document.querySelector(".workspace-status").innerText)`];
		const live = "viewer connected $100.12 today · 33 done";
		const text = `${live} anthropic 58% 5h · 41% wk openai-codex 52% 5h · 37% wk observed 12m ago`;
		const claudeText = `Claude limited (reset unknown) · ${live} anthropic — 5h · 41% wk openai-codex 52% 5h · 37% wk observed 3d ago`;
		const withClaude: Step = [`fetch("/fixture/status-claude")`, `/Claude limited/.test(document.querySelector(".workspace-status").innerText)`];
		// The committed four: desktop (frame 1, context open), desktop-log (frame 2), stale, and footer (cropped).
		const shotsS: [string, number, number, Step[], object][] = [
			["desktop", 1440, 1000, [footer, rest], { footer: "10 894 227 94", context: "1100 0 340 1000", text, bars: "58/40,52/40", ring: false, overflow: false }],
			["desktop-log", 1440, 1000, [footer, steps, reply, rest], { footer: "10 894 227 94", pane: "919 0 521 1000", text, ring: false }],
			["desktop-jobs", 1440, 1000, [footer, open], { footer: "10 894 227 94", drawer: "579 0 861 1000", text }],
			["context-1100", 1100, 800, [footer, rest], { footer: "10 694 227 94", context: "760 0 340 800", text, overflow: false }],
			["narrow-900", 900, 800, [footer, rest], { footer: "10 694 227 94", overflow: false }],
			["stale", 1440, 1000, [footer, stale, rest], { footer: "10 894 227 94", bars: "52/40", ring: false,
				text: `${live} anthropic — 5h · 41% wk openai-codex 52% 5h · 37% wk observed 3d ago` }],
			["phone", 390, 844, [footer], { footer: null, phone: false, overflow: false }],
			// Last, after stale (which stays on): the Claude item leads the foot and fits from 900 px.
			["claude", 1440, 1000, [footer, withClaude, rest], { footer: "10 894 227 94", text: claudeText, bars: "52/40", overflow: false }],
			["claude-900", 900, 800, [footer, withClaude, rest], { footer: "10 694 227 94", overflow: false }],
		];
		for (const [name, width, height, run, want] of shotsS) {
			await capture(`full-match-status-${name}`, transcript, width, height, "dark", loaded, "bottom", run);
			const got = await evaluate(look);
			console.log(`measured ${name} ${JSON.stringify(got)}`);
			const off = Object.entries(want).filter(([k, v]) => got[k] !== v).map(([k, v]) => `${k} ${JSON.stringify(got[k])} (want ${JSON.stringify(v)})`);
			if (off.length) throw new Error(`full-match-status-${name}: ${off.join("; ")}`);
			if (name === "desktop") {
				const crop = await cdp("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 884, width: 260, height: 116, scale: 1 } });
				writeFileSync(join(out, "full-match-status-footer.png"), Buffer.from(crop.data as string, "base64"));
			}
		}
		if (posts.length) throw new Error(`full-match-status sent ${posts.join(", ")}: the footer only reads`);
	}
	if (stage === "full-match-diff") {
		// Full match S7 (frames 2/8) on the real viewer's /api/diff of a scratch picp clone. Negative controls: coral removal
		// fails `tones`, an unlabelled cut `cut`, a request path or revision let through `refused`, HTML rendered `escaped`.
		const look = `(async () => { const q = s => document.querySelector(s), all = s => [...document.querySelectorAll(s)].filter(e => e.getClientRects().length);
			const box = s => { const r = q(s)?.getBoundingClientRect(); return r ? [r.x, r.y, r.width, r.height].map(Math.round).join(" ") : null; };
			const css = (s, p) => q(s) ? getComputedStyle(q(s))[p] : null, seen = s => all(s).map(e => e.innerText.replace(/\\s+/g, " ").trim());
			const gone = seen(".workspace-log-diff-view > .workspace-log-empty").join();
			return { tabs: seen(".workspace-log-tab").join(), shas: seen(".workspace-log-shas > div").join(" | "), meta: seen(".workspace-log-diff-view .workspace-log-meta").join(),
				binary: seen(".workspace-log-diff-note").join(), escaped: all(".workspace-job img").length === 0 && seen(".workspace-log-diff-add").some(t => t.includes("<img src=x")),
				cut: seen(".workspace-log-diff-truncated").join() || null, unavailable: gone ? gone.replace(/shas: .+ · Files/, "shas: <git error> · Files") : null,
				edit: seen(".workspace-log-edit .workspace-log-diff-line").join(" | ") || null, ring: !!document.activeElement?.matches(":focus-visible"),
				tones: [css(".workspace-log-diff-add", "color"), css(".workspace-log-diff-add", "backgroundColor"), css(".workspace-log-diff-del", "color"), css(".workspace-log-diff-del", "backgroundColor"),
					css(".workspace-log-diff-hunk", "color")].join(" | "),
				measure: { tab: box('.workspace-log-tab[data-view="diff"]'), shas: box(".workspace-log-shas"), line: css(".workspace-log-diff-line", "lineHeight"), font: css(".workspace-log-diff-line", "fontSize"),
					cut: box(".workspace-log-diff-truncated"), gone: box(".workspace-log-diff-view > .workspace-log-empty"), edit: box(".workspace-log-edit") },
				small: innerWidth < 900 ? all(".workspace-log-tab, .workspace-close, .workspace-log-diff-view a").filter(e => e.getBoundingClientRect().height < 44 && !e.closest("p")).map(e => e.className).join() : "",
				outside: document.documentElement.scrollWidth > innerWidth || all(".workspace-job button, .workspace-job a, .workspace-job code, .workspace-log-diff-line, .workspace-log-diff-view p")
					.some(e => { const r = e.getBoundingClientRect(); return r.left < -0.5 || r.right > innerWidth + 0.5; }) }; })()`;
		const at = (state: string): Step => [`fetch("/fixture/diff-${state}")`, "true"];
		const steps: Step = [`document.querySelector('.session-steps > .session-tools[title="${JOB}"]').click()`, `!!document.querySelector(".session-steps-link")`];
		const reply: Step = [`document.querySelector(".session-steps-link").click()`, `!!document.querySelector(".workspace-job .job-detail-embedded[data-tab=transcript] .job-transcript")`];
		const diff: Step = [`document.querySelector('.workspace-log-tab[data-view="diff"]').click()`, `!!document.querySelector(".workspace-log-diff-view > .workspace-log-diff, .workspace-log-diff-view > [role=status]:not(:empty)") && !/^Loading/.test(document.querySelector(".workspace-log-diff-view, .workspace-job [role=status]")?.innerText ?? "Loading")`];
		const rest: Step = ["document.activeElement?.blur()", "true"];
		const update: Step = [`(() => { document.querySelectorAll(".workspace-job .job-transcript .tool-run-solid > button").forEach(b => b.click()); setTimeout(() => document.querySelector(".workspace-log-edit")?.scrollIntoView({ block: "center" }), 0); })()`,
			`!!document.querySelector(".workspace-log-edit")`];
		const shas = `base ${diffShas.base} · envelope | head ${diffShas.head} · envelope`, tones = "rgb(48, 209, 88) | rgba(48, 209, 88, 0.14) | rgba(235, 235, 245, 0.58) | rgb(49, 49, 53) | rgb(10, 132, 255)";
		const meta = `Recorded base...head of ${JOB} in the picp clone; not the live worktree or PR`;
		// The page's six sockets are held by its streams, so the refusals are probed from here, on the same server.
		const probes = ["&path=../../etc/passwd", "&rev=HEAD~1", "&id=cp-other"].map(x => `/api/diff?id=${JOB}${x}`).concat(["../x", "HEAD"].map(id => `/api/diff?id=${id}`));
		const refused = (await Promise.all(probes.map(async u => (await fetch(`${origin}${u}`)).status))).join();
		console.log(`measured refused ${refused}`);
		if (refused !== "400,400,400,404,404") throw new Error(`full-match-diff: refused ${refused} (want 400,400,400,404,404)`);
		const shown = { shas, meta, binary: "docs/logo-fixture.png · binary, not shown", escaped: true, cut: null, unavailable: null, tones, ring: false, small: "", outside: false };
		const forge = " · Files on the forge";
		// The committed six: desktop-diff, desktop-log-update, phone-diff, unavailable, truncated, phone-unavailable.
		const shotsD: [string, number, number, Step[], object][] = [
			["desktop-diff", 1440, 1000, [at("head"), steps, reply, diff, rest], { ...shown, tabs: "report.md,Files,Diff,Details" }],
			["desktop-log-update", 1440, 1000, [at("head"), steps, reply, rest, update], { ring: false, outside: false,
				edit: "- .workspace-log-tab { color: var(--dim); } | + .workspace-log-bar { display: flex; } | + .workspace-log-tab { color: var(--muted); } | + .workspace-log-live { margin-left: auto; }" }],
			["phone-diff", 390, 844, [at("head"), steps, reply, diff, rest], { ...shown, tabs: "Report,Files,Diff,Details" }],
			["unavailable", 1440, 1000, [at("gone"), steps, reply, diff, rest], { ring: false, outside: false, cut: null,
				shas: `base ${diffShas.base} · envelope | head ${"f".repeat(40)} · envelope`, unavailable: `Diff unavailable · git could not read the recorded shas: <git error>${forge}` }],
			["truncated", 1440, 1000, [at("big"), steps, reply, diff, rest], { ring: false, outside: false, unavailable: null,
				shas: `base ${diffShas.base} · envelope | head ${diffShas.big} · envelope`, cut: `Truncated · only the first part of the diff is shown${forge}` }],
			["phone-unavailable", 390, 844, [at("gone"), steps, reply, diff, rest], { ring: false, small: "", outside: false,
				unavailable: `Diff unavailable · git could not read the recorded shas: <git error>${forge}` }],
		];
		for (const [name, width, height, run, want] of shotsD) {
			await capture(`full-match-diff-${name}`, transcript, width, height, "dark", loaded, "bottom", run);
			const got = await evaluate(look);
			console.log(`measured ${name} ${JSON.stringify(got)}`);
			const off = Object.entries(want).filter(([k, v]) => got[k] !== v).map(([k, v]) => `${k} ${JSON.stringify(got[k])} (want ${JSON.stringify(v)})`);
			if (off.length) throw new Error(`full-match-diff-${name}: ${off.join("; ")}`);
		}
		if (posts.length) throw new Error(`full-match-diff sent ${posts.join(", ")}: the diff only reads`);
	}
	if (stage === "full-match-commands") {
		// Full match S6 (frames 4/10). Negative controls: a surface/padding-4 menu fails `menu`, 44 px desktop rows `rows`,
		// a `#` chip `chips`, a pick that sends `posts`, a draft dropped after the refusal `draft`, a neutral `working`,
		// bare ids or a 0m `jobs`, a second outline on the focused field `ring`.
		const look = `(() => { const q = s => document.querySelector(s), all = s => [...document.querySelectorAll(s)].filter(e => e.getClientRects().length);
			const box = s => { const r = q(s)?.getBoundingClientRect(); return r ? [r.x, r.y, r.width, r.height].map(Math.round).join(" ") : null; };
			const cs = s => q(s) && getComputedStyle(q(s)), menu = cs("#operator-composer-command-menu"), h3 = cs("#operator-composer-command-menu h3"), send = q(".operator-composer-send");
			return { menu: menu ? [menu.backgroundColor, menu.padding, menu.borderRadius].join(" ") : null, head: h3 ? [h3.fontSize, h3.color, h3.textTransform].join(" ") : null,
				heads: all("#operator-composer-command-menu h3").map(h => h.textContent).join(), commands: all("#operator-composer-command-menu code").map(c => c.textContent).filter(c => c.startsWith("/")).join(),
				rows: [...new Set(all("#operator-composer-command-menu button").map(b => Math.round(b.getBoundingClientRect().height)))].join(),
				inset: (b => b ? Math.round(b.querySelector("code").getBoundingClientRect().left - b.getBoundingClientRect().left) : null)(q("#operator-composer-command-menu button")),
				chips: all(".operator-composer-at, .operator-composer-slash").map(c => c.innerText.replace(/\\s+/g, " ").trim() + " " + Math.round(c.getBoundingClientRect().height)).join(),
				prepared: q(".operator-composer-command code")?.textContent ?? null, state: q(".operator-composer-command > span")?.textContent ?? null,
				error: q(".operator-composer-command [role=alert]")?.textContent ?? null, send: send ? send.getAttribute("aria-label") + (send.disabled ? " disabled" : "") : null,
				draft: q(".operator-composer textarea")?.value.length ?? null, working: cs(".workspace-jobs-status-working")?.color ?? null,
				jobs: all("#operator-composer-command-menu li button").filter(b => b.querySelector("code").textContent.startsWith("@")).slice(0, 3).map(b => b.querySelector("code").textContent + " " + b.querySelector("small").textContent).join(),
				ring: (t => { if (!t) return null; const p = document.createElement("i"); p.style.color = "var(--focus)"; document.body.append(p); const focus = getComputedStyle(p).color; p.remove();
					return [document.activeElement === t, getComputedStyle(t).outlineStyle, getComputedStyle(q(".operator-composer-box")).boxShadow.includes(focus)].join(" "); })(q(".operator-composer textarea")),
				measure: { menu: box("#operator-composer-command-menu"), h3: box("#operator-composer-command-menu h3"), row: box("#operator-composer-command-menu button"),
					at: box(".operator-composer-at"), slash: box(".operator-composer-slash"), command: box(".operator-composer-command"), send: box(".operator-composer-send") },
				small: innerWidth < 900 ? all(".operator-composer-at, .operator-composer-slash, #operator-composer-command-menu button, .operator-composer-command-remove, .operator-composer-send")
					.filter(e => e.getBoundingClientRect().height < 44).map(e => e.className || e.textContent).join() : "",
				outside: document.documentElement.scrollWidth > innerWidth || all(".operator-composer button, .operator-composer-command, #operator-composer-command-menu, .workspace-jobs button")
					.some(e => { const r = e.getBoundingClientRect(); return r.left < -0.5 || r.right > innerWidth + 0.5; }) }; })()`;
		const long = "Before you answer, check the held PR for the drawer slice and whether a very long draft keeps wrapping inside the box";
		const draft: Step = [`(() => { const t = document.querySelector(".operator-composer textarea"); t.value = ${JSON.stringify(long)}; t.dispatchEvent(new Event("input", { bubbles: true })); })()`,
			`document.querySelector(".operator-composer textarea").value.length === ${long.length}`];
		const slash: Step = [`document.querySelector(".operator-composer-slash").click()`, `document.querySelectorAll("#operator-composer-command-menu code").length > 0`];
		const pick = (name: string): Step => [`[...document.querySelectorAll("#operator-composer-command-menu button")].find(b => b.textContent.startsWith("/${name}")).click()`,
			`!!document.querySelector(".operator-composer-command code")`];
		const job: Step = [`document.querySelector("#operator-composer-command-menu button").click()`, `/^\\/stop cp-/.test(document.querySelector(".operator-composer-command code")?.textContent ?? "")`];
		const submit: Step = [`document.querySelector(".operator-composer-send").click()`, `!!document.querySelector(".operator-composer-command [role=alert]")`];
		const rest: Step = [`document.activeElement?.blur()`, `document.activeElement === document.body`];
		const focus: Step = [`document.querySelector(".operator-composer textarea").focus()`, `document.activeElement === document.querySelector(".operator-composer textarea")`];
		const open: Step = [`(() => { ${JOBS_CHORD}; setTimeout(() => document.activeElement?.blur(), 0); })()`,
			`!!document.querySelector(".workspace-jobs[open] .workspace-jobs-row") && document.activeElement === document.body`];
		const commands = "/status,/jobs,/stop", green = "rgb(48, 209, 88)", live = "@cp-transcript-steps-t7ah Working · 9m,@cp-held-review-k2pq Held · 1h 2m";
		const rowsD = `${live},@cp-sessions-v2-m4xq Done 15:47`;
		const menuD = { menu: "rgb(49, 49, 53) 6px 12px", head: "11px rgba(235, 235, 245, 0.58) uppercase", commands, rows: "36", inset: 10, chips: "@ job 28,/ command 28", outside: false };
		const refused = "unsupported: this session's cp-bridge predates dashboard commands; restart the session (⋮ → Restart session) or send the text as a message";
		// Committed: desktop-menu, phone-menu, stop-target, refused, focused-composer, jobs-desktop; prepared-phone measures.
		const shotsC: [string, number, number, Step[], object][] = [
			["desktop-menu", 1440, 1000, [draft, slash], { ...menuD, heads: "Commands,Jobs", jobs: rowsD, draft: long.length }],
			["phone-menu", 390, 844, [draft, slash], { ...menuD, rows: "52", inset: 12, chips: "@ 44,/ 44", heads: "Commands,Jobs", jobs: rowsD, draft: long.length, small: "" }],
			["stop-target", 1440, 1000, [draft, slash, pick("stop")], { heads: "Stop which job?", jobs: live, prepared: "/stop", state: "Pick the job to stop with @ job", send: "Submit /stop disabled", outside: false }],
			["prepared-phone", 390, 844, [draft, slash, pick("stop"), job, rest], { heads: "", prepared: "/stop cp-transcript-steps-t7ah", state: "Submit sends it to the operator once",
				send: "Submit /stop", draft: long.length, small: "", ring: "false none false", outside: false }],
			["refused", 1440, 1000, [draft, slash, pick("status"), submit, rest], { prepared: "/status", error: refused, send: "Submit /status", draft: long.length, ring: "false none false", outside: false }],
			["focused-composer", 1440, 1000, [focus], { ring: "true none true", outside: false }],
			["jobs-desktop", 1440, 1000, [open], { working: green, outside: false }],
		];
		for (const [name, width, height, run, want] of shotsC) {
			await capture(`full-match-commands-${name}`, transcript, width, height, "dark", loaded, "bottom", run);
			const got = await evaluate(look);
			console.log(`measured ${name} ${JSON.stringify(got)}`);
			const off = Object.entries(want).filter(([k, v]) => got[k] !== v).map(([k, v]) => `${k} ${JSON.stringify(got[k])} (want ${JSON.stringify(v)})`);
			if (off.length) throw new Error(`full-match-commands-${name}: ${off.join("; ")}`);
		}
		if (posts.join() !== "POST /api/operator/message") throw new Error(`full-match-commands sent ${posts.join(", ") || "nothing"}: only the one explicit Submit sends`);
	}
	if (PS) {
		// Negative controls: a wrapping row fails `rows`, an unclipped long name `long`, a header dropdown `filter`, a picp
		// selection keeping untagged entries `shown`, any thread chrome `thread`; a name widening the page throws.
		const selected = `${transcript}&project=picp`, ready = ".project-row[aria-current=page]";
		const look = `(() => { const shown = s => [...document.querySelectorAll(s)].filter(e => e.getClientRects().length);
			const rows = shown(".project-row"), long = rows.find(r => r.title === ${JSON.stringify(LONG_PROJECT)})?.querySelector(".project-row-name");
			return { rows: rows.map(r => Math.round(r.getBoundingClientRect().height)).join(), current: shown(".project-row[aria-current=page]").map(r => r.textContent).join(),
				long: long ? long.scrollWidth > long.clientWidth : null, filter: document.querySelectorAll('select[aria-label="Filter by project"], .session-filter-menu').length,
				shown: ["Long words must wrap", "Morning. Where is"].map(t => document.querySelector(".session-entries").innerText.includes(t)).join(),
				thread: document.querySelectorAll("[class*=thread-], .operator-composer-hash").length }; })()`;
		// Resting: the drawer's dialog focuses its first control, so blur it (no focus ring in the shot).
		const drawer: Step = [`document.querySelector(".workspace-sessions-open").click()`, `(document.activeElement.blur(), !!document.querySelector(".workspace-sessions[open] .project-row"))`];
		const shotsP: Array<[string, string, number, Step[], Record<string, unknown>]> = [
			["desktop", selected, 1440, [], { rows: "36,36,36,36", current: "#picp", long: true, filter: 0, shown: "true,false", thread: 0 }],
			["all-desktop", transcript, 1440, [], { current: "#All projects", filter: 0, shown: "true,true", thread: 0 }],
			["phone", selected, 390, [], { rows: "", filter: 0, shown: "true,false", thread: 0 }],
			["drawer", selected, 390, [drawer], { rows: "36,36,36,36", current: "#picp", long: true, thread: 0 }],
		];
		for (const [name, hash, width, steps, want] of shotsP) {
			await capture(`project-sidebar-${name}`, hash, width, width < 900 ? 844 : 1000, "dark", ready, "bottom", steps);
			const got = await evaluate(look);
			console.log(`measured ${name} ${JSON.stringify(got)}`);
			Object.assign(shots.at(-1)!, got);
			const off = Object.entries(want).filter(([k, v]) => got[k] !== v).map(([k, v]) => `${k} ${JSON.stringify(got[k])} (want ${JSON.stringify(v)})`);
			if (off.length) throw new Error(`project-sidebar-${name}: ${off.join("; ")}`);
		}
		if (posts.length) throw new Error(`project-sidebar sent ${posts.join(", ")}: picking a project never sends`);
	}
	if (RC) {
		// Structural selectors, so the same measure reads the cards before and after their own classes.
		const cards = `[...document.querySelectorAll(".reports-grid > article")].map(card => {
			const title = card.querySelector(":scope > :first-child > a"), date = card.querySelector(":scope > :first-child > :last-child");
			const c = card.getBoundingClientRect(), t = title.getBoundingClientRect(), d = date.getBoundingClientRect(), lh = parseFloat(getComputedStyle(title).lineHeight);
			return { text: title.textContent.slice(0, 32), inside: t.left >= c.left - 1 && t.right <= c.right + 1 && t.top >= c.top - 1 && t.bottom <= c.bottom + 1,
				overflow: Math.round(Math.max(c.left - t.left, t.right - c.right, 0)), lines: Math.round(t.height / lh), two_lines: t.height <= 2 * lh + 1,
				apart: t.right <= d.left || d.right <= t.left || t.bottom <= d.top || d.bottom <= t.top, named: title.getAttribute("title") === title.textContent }; })`;
		// The page title against its one-line text width (canvas, so the DOM is never touched) and the intro under it.
		const heading = `(() => { const h = document.querySelector(".jobs-heading h1"), p = document.querySelector(".jobs-heading > p"), cs = getComputedStyle(h);
			const ctx = document.createElement("canvas").getContext("2d"); ctx.font = cs.font; const r = h.getBoundingClientRect(), lh = parseFloat(cs.lineHeight);
			return { height: Math.round(r.height), line_height: Math.round(lh), lines: Math.round(r.height / lh), one_line: r.height <= 1.5 * lh,
				fits: r.width >= ctx.measureText(h.textContent).width - 0.5, under: p.getBoundingClientRect().top >= r.bottom }; })()`;
		for (const [name, width, height] of [["desktop", 1440, 1000], ["narrow", 1000, 800], ["phone", 390, 844]] as const) {
			await capture(`reports-cards-${name}`, "#reports", width, height, "dark", ".reports-grid > article");
			Object.assign(shots.at(-1)!, { cards: await evaluate(cards), heading: await evaluate(heading) });
		}
		await capture("reports-cards-jobs-desktop", "#jobs", 1440, 1000, "dark", ".jobs-li");
		Object.assign(shots.at(-1)!, { jobs: await evaluate(`["Running", "Done today"].map(g => Math.round(document.querySelector(\`section[aria-label="\${g}"] .jobs-li\`).getBoundingClientRect().height))`) });
	}
	if (AC) {
		// Design screens 01, 02 and 13 at their artboard sizes: computed sizes, labels and the ring's SVG arc.
		const look = `(() => { const q = s => document.querySelector(s), cs = s => q(s) && getComputedStyle(q(s)), r = s => q(s)?.getBoundingClientRect(), n = Math.round, all = s => [...document.querySelectorAll(s)];
			const own = cs(".session-own:not(.session-answer) > .session-body"), p = cs(".session-own:not(.session-answer) > .session-body p"), col = cs(".session-entries"), av = cs(".session-other > .session-who > .session-avatar");
			const tag = cs(".session-segment > .session-project");
			return { own: [own.borderRadius, own.padding, own.maxWidth, p.fontSize + "/" + p.lineHeight].join(" "), column: col.maxWidth + " " + col.paddingLeft,
				avatar: n(r(".session-other > .session-who > .session-avatar").width) + " " + av.display, inset: n(r(".session-other > .session-body").left - r(".session-message.session-other").left),
				stamp: cs(".session-day > time").fontSize + " " + cs(".session-day > time").fontWeight + " " + cs(".session-day > time").backgroundColor, tag: n(r(".session-segment > .session-project").height) + " " + tag.borderRadius,
				steps: n(r(".session-steps-face").height), source: all(".session-own:not(.session-answer) .session-source").map(e => e.textContent), codes: all(".session-bubble .session-send").length,
				// One line per answer row: answers clicked together share the first one's "Answered 08:12".
				answered: all(".session-answers, .session-entries > .session-answer").map(g => [g.querySelector(".session-source").textContent, g.querySelector(".session-time").textContent,
					...[...g.querySelectorAll(".session-body")].map(b => b.textContent)].join(" ")),
				asks: all(".session-ask-row").map(a => [...a.querySelector(".session-oneline").childNodes].filter(c => !c.matches?.(".session-ask-project")).map(c => c.textContent).join("")
					+ " | " + a.querySelector(".session-ask").textContent),
				projects: all(".session-ask-project").filter(e => e.getClientRects().length).map(e => e.textContent),
				heads: all(".session-say.session-other:not(.session-grouped)").length,
				pill_lines: all(".session-answer > .session-body p").map(e => n(e.getBoundingClientRect().height / parseFloat(getComputedStyle(e).lineHeight))),
				corners: all(".session-ask-row > .session-body").map(b => getComputedStyle(b).borderRadius), waiting: cs(".session-ask-pointer")?.color ?? null,
				clear: q(".session-clear")?.textContent ?? null, state: q(".session-heading-state")?.textContent ?? null, ring: q(".session-ctx-ring")?.textContent ?? null,
				arc: q(".session-ctx-arc")?.getAttribute("stroke-dasharray") ?? null, bar: n(r(".session-heading").height), bar_shown: !!q(".session-ctx-ring")?.getClientRects().length,
				top: innerWidth < 900 ? ${TOPBAR} : null, composer: [n(r(".operator-composer-box").width) + "x" + n(r(".operator-composer-box").height), cs(".operator-composer-box").borderRadius,
					cs(".operator-composer-box").backgroundColor, q(".operator-composer-plus").getClientRects().length ? n(r(".operator-composer-plus").height) + " +" : "no +",
					all(".operator-composer-box button").filter(b => b.getClientRects().length).map(b => n(b.getBoundingClientRect().height)).join()].join(" | ") }; })()`;
		// Design 07 `.cbx` (one 46 px pill, no toolbar row) and 13 `.pcmp` (a 40 px + circle, then a 40 px pill).
		const pill = { desktop: "656x46 | 23px | ", phone: "322x40 | 20px | rgba(0, 0, 0, 0) | 44 + | 44" };
		const openSteps: Step = [`document.querySelector(".session-steps > .session-tools").click()`, `!!document.querySelector(".session-steps-open")`];
		for (const [name, width, height, open, theme] of [["answered-desktop", 1440, 900, false, "dark"], ["answered-desktop", 1440, 900, false, "light"], ["answered-phone", 390, 844, false, "dark"],
			["open-desktop", 1440, 900, true, "dark"], ["open-phone", 390, 844, true, "dark"]] as const) {
			appleChat(open);
			await capture(`apple-v2-chat-${name}-${theme}-${width}x${height}`, transcript, width, height, theme, open ? ".session-ask-row" : ".session-clear", "bottom", open && width > 900 ? [openSteps] : []);
			const got = await evaluate(look);
			Object.assign(shots.at(-1)!, { chat: got });
			if (!open && !got.composer.startsWith(pill[width > 900 ? "desktop" : "phone"])) throw new Error(`apple-v2-chat-${name}-${theme}: composer ${got.composer}`);
		}
		if (posts.length) throw new Error(`apple-v2-chat sent ${posts.join(", ")}: the chat only reads`);
	}
	if (AM) {
		// Design screens 03/10 (1440×900) and 20/21 (390×844); a long transcript file id holds the layout at both widths.
		const sha = "4be1c0de9f2a7b3c1d5e6f708192a3b4c5d6e7f8", old = "1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d";
		const proc = (role: string, state: string, commit: string, fix: string | null = null) => ({ role, state, commit, started_at: "2026-10-15T06:00:00Z", pid_alive: true, why: `${role} ${state}`, fix });
		const version = (stale: boolean) => ({ generated_at: GENERATED, deployed: { sha, at: "2026-10-15T05:00:00Z" }, bundle: { script: stale ? "/assets/viewer/app-newer.js" : app.script },
			upstream: { state: "current", behind: 0, ahead: 0, reason: null, checked_at: GENERATED, updater: { enabled: true, phase: "idle", result: "ok", since: null, last_run_at: "2026-10-15T15:00:00Z", detail: null, fetch_failures: 0, progress: null, progress_short: null } },
			processes: [proc("viewer", "current", sha), proc("host", "current", sha), proc("parent", "current", sha),
				proc("operator", stale ? "stale" : "current", stale ? old : sha, stale ? "Restart session in this menu, or `cp_operator restart` in its terminal" : null)],
			overall: stale ? { level: "warn", label: "Restart needed", headline: "Restart needed" } : { level: "ok", label: "Current", headline: "Current" } });
		sessions.operator_sessions = [{ id: `op-${"a-long-operator-session-file-name-".repeat(3)}2026-10-15.jsonl`, at: GENERATED }, { id: "op.jsonl", at: "2026-10-15T08:00:00Z" }];
		sessions.operator_session = sessions.operator_sessions[0]!.id;
		const look = `(() => { const q = s => document.querySelector(s), r = s => q(s)?.getBoundingClientRect(), n = Math.round, all = s => [...document.querySelectorAll(s)].filter(e => e.getClientRects().length);
			const panel = all(".session-menu[open] > .session-menu-panel")[0], box = panel?.getBoundingClientRect(), vp = all(".session-menu-versions")[0]?.getBoundingClientRect();
			return { panel: box && [n(box.width), n(box.left), n(box.right), n(box.top)], versions: vp ? [n(vp.width), n(vp.left), n(vp.right)] : null,
				rows: all(".session-menu[open] .session-menu-row, .session-menu[open] .operator-restart-button:not(.session-versions *)").map(e => (e.querySelector("span")?.textContent ?? e.textContent) + " " + n(e.getBoundingClientRect().height)),
				card: all(".session-versions-act .operator-restart-button").map(e => e.textContent),
				right: all(".session-menu[open] .session-menu-r").map(e => e.textContent), dot: all(".session-menu-dot").length,
				acts: all(".session-versions-act > b").map(e => e.textContent), list: all(".session-versions-list > div").map(e => e.textContent),
				outside: all(".session-menu[open] *").filter(e => { const b = e.getBoundingClientRect(); return b.width && (b.left < -0.5 || b.right > innerWidth + 0.5); }).length,
				title: q(".session-menu-head > b")?.textContent ?? null, back: all(".session-menu[open] .session-menu-back").length,
				// The stale Operator card: its height, and the armed button inside it (ellipsised) with Cancel on its row.
				card_h: n(all(".session-versions-act:has(.operator-restart)")[0]?.getBoundingClientRect().height ?? 0), armed: (() => {
					const c = q(".session-versions-act:has(.operator-restart)")?.getBoundingClientRect(), b = q(".session-versions-act .operator-restart-confirm"), x = q(".session-versions-act .operator-restart-cancel");
					if (!c || !b || !x) return null; const boxRect = b.getBoundingClientRect(), closeRect = x.getBoundingClientRect();
					return { inside: boxRect.left >= c.left - 0.5 && Math.max(boxRect.right, closeRect.right) <= c.right + 0.5 && closeRect.bottom <= c.bottom + 0.5,
						row: Math.abs(boxRect.top + boxRect.bottom - closeRect.top - closeRect.bottom) < 4, ellipsis: b.scrollWidth > b.clientWidth && getComputedStyle(b).textOverflow === "ellipsis" }; })() }; })()`;
		const pop = `document.querySelector(".page-header .session-menu > summary").click()`, popped = `!!document.querySelector(".session-menu-pop[open] .session-menu-restart")`;
		const sheet = `document.querySelector(".session-menu-sheet > summary").click()`, sheeted = `!!document.querySelector(".session-menu-sheet[open] .session-menu-restart")`;
		const versions = `[...document.querySelectorAll(".session-menu[open] .session-menu-row")].find(b => b.textContent.startsWith("Versions")).click()`;
		const arm: Step = [`document.querySelector(".session-versions-act .operator-restart-button").click()`, `!!document.querySelector(".session-versions-act .operator-restart-confirm")`];
		const shots6: [string, boolean, number, number, "dark" | "light", Step[]][] = [
			["menu-desktop-dark", false, 1440, 900, "dark", [[pop, popped]]], ["menu-desktop-light", false, 1440, 900, "light", [[pop, popped]]],
			["versions-desktop-dark", true, 1440, 900, "dark", [[pop, popped], [versions, `!!document.querySelector(".session-menu-versions .session-versions-act")`]]],
			["armed-desktop-dark", true, 1440, 900, "dark", [[pop, popped], [versions, `!!document.querySelector(".session-menu-versions .session-versions-act")`], arm]],
			["sheet-phone-dark", false, 390, 844, "dark", [[sheet, sheeted]]], ["sheet-phone-light", true, 390, 844, "light", [[sheet, sheeted]]],
			["versions-phone-dark", true, 390, 844, "dark", [[sheet, sheeted], [versions, `!!document.querySelector(".session-menu-sheet .session-versions-act")`]]],
			["armed-phone-dark", true, 390, 844, "dark", [[sheet, sheeted], [versions, `!!document.querySelector(".session-menu-sheet .session-versions-act")`], arm]],
		];
		for (const [name, stale, width, height, theme, steps] of shots6) {
			routes["/api/version"] = version(stale);
			await capture(`apple-v2-menu-${name}-${width}x${height}`, transcript, width, height, theme, ".session-menu > summary", "bottom", steps);
			Object.assign(shots.at(-1)!, { menu: await evaluate(look) });
		}
		if (posts.length) throw new Error(`apple-v2-menu sent ${posts.join(", ")}: opening the menu and Versions only reads`);
	}
	if (AW) {
		// Design screens 11 (steps closed), 12 (live steps open) and 22 (phone): computed sizes, labels, spinners.
		const look = `(() => { const q = s => document.querySelector(s), cs = s => q(s) && getComputedStyle(q(s)), r = s => q(s)?.getBoundingClientRect(), n = Math.round, all = s => [...document.querySelectorAll(s)];
			const b = q(".session-working"), av = q(".session-working > .session-avatar");
			return { role: b?.getAttribute("role") ?? null, who: q(".session-working-who")?.textContent ?? null, label: q(".session-working-label")?.textContent ?? null,
				clock: q(".session-working-clock")?.textContent ?? null, what: q(".session-working-what")?.textContent ?? null, steps: q(".session-working-steps")?.textContent ?? null,
				avatar: av?.getClientRects().length ? n(av.getBoundingClientRect().width) : 0, line: n(r(".session-working-line").height) + " " + cs(".session-working-line").fontSize,
				spin: q(".session-working-line > .session-spin").offsetWidth, sub: cs(".session-working-sub").fontSize, toggle: n(r(".session-working-steps").height),
				composer_line: !!q(".operator-working"), last: b === all(".session-entries > *").filter(e => !e.matches(".session-pending, .session-day")).at(-1),
				rail: all(".session-working-rail > div").map(d => [...d.children].map(c => c.textContent).join(" | ")), rail_cols: cs(".session-working-rail > div")?.gridTemplateColumns ?? null,
				current: !!q(".session-working-current .session-spin-sm"), rail_rule: cs(".session-working-rail")?.borderLeftWidth ?? null,
				state: innerWidth < 900 ? q(".session-bar-sub")?.textContent ?? null : q(".session-heading-state > span:not(.session-dot)")?.textContent ?? null,
				nav: all(".shell-nav-operator .shell-nav-working").find(e => e.getClientRects().length)?.textContent ?? null, sub_rows: n(r(".session-working-sub").height / parseFloat(cs(".session-working-sub").lineHeight)) }; })()`;
		const openSteps: Step = [`document.querySelector(".session-working-steps").click()`, `!!document.querySelector(".session-working-rail")`];
		for (const [name, width, height, open] of [["desktop", 1440, 900, false], ["steps-desktop", 1440, 900, true], ["phone", 390, 844, false], ["steps-phone", 390, 844, true]] as const) {
			await capture(`apple-v2-working-${name}-dark-${width}x${height}`, transcript, width, height, "dark", ".session-working", "bottom", open ? [openSteps] : []);
			Object.assign(shots.at(-1)!, { working: await evaluate(look) });
		}
		if (posts.length) throw new Error(`apple-v2-working sent ${posts.join(", ")}: the block only reads`);
	}
	if (WAKE) {
		// Opacity sampled three times, 300 ms apart: a running pulse varies, a reduced-motion dot holds.
		const look = `(async () => { const q = s => document.querySelector(s), dot = [...document.querySelectorAll(".session-dot-woken")].find(e => e.getClientRects().length);
			const opacity = []; for (let i = 0; i < 3; i++) { if (i) await new Promise(r => setTimeout(r, 300)); opacity.push(getComputedStyle(dot).opacity); } const reply = q(".session-live-reply");
			return { animation: getComputedStyle(dot).animationName, opacity, dot: Math.round(dot.getBoundingClientRect().width),
				state: innerWidth < 900 ? q(".session-bar-state")?.textContent ?? null : q(".session-heading-state > span:not(.session-dot)")?.textContent ?? null,
				label: !!q(".session-working-label"), steps: !!q(".session-working-steps"), relay: document.body.innerText.includes("RELAY BODY"),
				reply: reply?.textContent ?? null, reply_inside: !!reply && reply.getBoundingClientRect().right <= innerWidth,
				hint: (h => h?.getClientRects().length ? h.textContent + " " + Math.round(h.getBoundingClientRect().height) + "px" : null)(q(".session-wake-hint")),
				nav: [...document.querySelectorAll(".shell-nav-operator small")].find(e => e.getClientRects().length)?.textContent ?? null }; })()`;
		const reduce: Step = [{ cdp: "Emulation.setEmulatedMedia", params: { features: [{ name: "prefers-color-scheme", value: "dark" }, { name: "prefers-reduced-motion", value: "reduce" }] } }, "true"];
		for (const [name, width, height, reduced] of [["desktop", 1440, 900, false], ["phone", 390, 844, false], ["reduced-desktop", 1440, 900, true], ["reduced-phone", 390, 844, true]] as const) {
			await capture(`apple-v2-wake-${name}-dark-${width}x${height}`, transcript, width, height, "dark", ".session-dot-woken", "bottom", reduced ? [reduce] : []);
			Object.assign(shots.at(-1)!, { wake: await evaluate(look) });
		}
		if (posts.length) throw new Error(`apple-v2-wake sent ${posts.join(", ")}: the chat only reads`);
	}
	if (FIND) {
		// Ctrl+F opens the bar, the folded reply opens on its hit; Esc must restore the scroll and the fold.
		const box = `(document.querySelector(".session-transcript") ?? document.scrollingElement)`;
		const open: Step = [`window.__top = ${box}.scrollTop; window.__runs = []; const into = Element.prototype.scrollIntoView;
			Element.prototype.scrollIntoView = function (o) { window.__runs.push(o?.behavior ?? null); return into.call(this, o); };
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true, cancelable: true }))`, `!!document.querySelector(".find-bar input")`];
		const type: Step = [`(i => { i.value = "timeout-we-agreed"; i.dispatchEvent(new Event("input", { bubbles: true })); })(document.querySelector(".find-bar input"))`,
			`document.querySelector(".find-status").textContent.includes(" of ")`];
		// Settled when the hit holds still between two polls: ends on the scroll, not on a clock, whichever box scrolls.
		const settle: Step = [`window.__y = null`, `(h => { if (!h) return false; const y = Math.round(h.getBoundingClientRect().top), same = y === window.__y; window.__y = y; return same; })(document.querySelector("[data-find-hit]"))`];
		const look = `(() => { const q = s => document.querySelector(s), r = e => e.getBoundingClientRect(), bar = q(".find-bar"), hit = q("[data-find-hit]");
			return { status: q(".find-status").textContent, bar_inside: r(bar).left >= 0 && r(bar).right <= innerWidth && r(bar).top >= 0 && bar.scrollWidth <= bar.clientWidth,
				targets: [...bar.querySelectorAll("button, .find-field")].map(e => Math.round(Math.min(r(e).width, r(e).height))),
				hit: !!hit && r(hit).top < innerHeight && r(hit).bottom > 0, folds: hit ? [...hit.querySelectorAll("details")].map(d => d.open) : [],
				hit_inside: !!hit && hit.scrollWidth <= hit.clientWidth + 1, focus: document.activeElement === bar.querySelector("input"), runs: window.__runs }; })()`;
		const close = `(async () => { document.querySelector(".find-bar input").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
			await new Promise(r => setTimeout(r, 300)); return { bar: !!document.querySelector(".find-bar"), hit: !!document.querySelector("[data-find-hit]"),
				restored: Math.abs(${box}.scrollTop - window.__top) <= 1, folds_closed: [...document.querySelectorAll(".session-transcript details, .job-transcript details")].every(d => !d.open) }; })()`;
		const reduce: Step = [{ cdp: "Emulation.setEmulatedMedia", params: { features: [{ name: "prefers-color-scheme", value: "dark" }, { name: "prefers-reduced-motion", value: "reduce" }] } }, "true"];
		const chat = [transcript, ".session-transcript [data-find-id]", "bottom"] as const, jobView = [`#job/${JOB}?tab=transcript`, ".jt-find", undefined] as const;
		for (const [name, [hash, ready, scroll], width, height, reduced] of [["chat-desktop", chat, 1440, 900, false], ["chat-phone", chat, 390, 844, false],
			["chat-reduced-phone", chat, 390, 844, true], ["job-desktop", jobView, 1440, 900, false], ["job-phone", jobView, 390, 844, false]] as const) {
			await capture(`apple-v2-find-${name}-dark-${width}x${height}`, hash, width, height, "dark", ready, scroll, [...(reduced ? [reduce] : []), open, type, settle]);
			Object.assign(shots.at(-1)!, { find: await evaluate(look), closed: await evaluate(close) });
		}
		if (posts.length) throw new Error(`apple-v2-find sent ${posts.join(", ")}: find only reads`);
	}
	if (SR) {
		const look = `(() => { const rows = [...document.querySelectorAll(".session-event")], line = getComputedStyle(rows[0].querySelector(".session-event-line"));
			return { rows: rows.map(r => r.querySelector(".session-event-line").textContent), font: line.fontSize + " " + line.color + " " + line.textAlign,
				inside: rows.every(r => r.scrollWidth <= r.clientWidth + 1), open: document.querySelector(".session-event-rest")?.textContent.length ?? 0 }; })()`;
		const open: Step = [`document.querySelector("button.session-event-line").click()`, `!!document.querySelector(".session-event-rest")`];
		for (const [device, width, height] of [["desktop", 1440, 900], ["phone", 390, 844]] as const) for (const theme of ["dark", "light"] as const) for (const opened of [false, true]) {
			await capture(`apple-v2-system-rows-${device}-${theme}${opened ? "-open" : ""}-${width}x${height}`, transcript, width, height, theme, ".session-event", "bottom", opened ? [open] : []);
			Object.assign(shots.at(-1)!, { system: await evaluate(look) });
		}
	}
	if (CI) {
		const look = `[...document.querySelectorAll(".session-generated")].map(f => { const img = f.querySelector("img"), box = (img ?? f.querySelector(".session-image-expired")).getBoundingClientRect();
			return { alt: img?.alt ?? null, natural: img?.naturalWidth ?? 0, lazy: img?.loading ?? null, href: f.querySelector("a")?.getAttribute("href") ?? null,
				width: Math.round(box.width), inside: f.getBoundingClientRect().right <= document.querySelector(".session-transcript").getBoundingClientRect().right + 1,
				missing: f.querySelector(".session-image-expired")?.textContent ?? null, caption: f.querySelector("figcaption").textContent,
				animated: img ? getComputedStyle(img).animationName + " " + getComputedStyle(img).transitionDuration : null }; })`;
		const settled = `document.querySelectorAll(".session-generated").length === 2 && !!document.querySelector(".session-generated .session-image-expired") && document.querySelector(".session-generated img")?.complete`;
		for (const [device, width, height] of [["desktop", 1440, 900], ["phone", 390, 844]] as const) for (const theme of ["dark", "light"] as const) {
			await capture(`codex-image-${device}-${theme}-${width}x${height}`, transcript, width, height, theme, ".session-generated", "bottom", [["true", settled]]);
			Object.assign(shots.at(-1)!, { images: await evaluate(look) });
		}
		if (posts.length) throw new Error(`codex-image sent ${posts.join(", ")}: the chat only reads`);
	}
	if (AV) {
		const look = `(() => { const own = document.querySelector(".session-own > .session-body"), body = getComputedStyle(document.body);
			return { body: body.backgroundColor, text: body.color, font: body.fontFamily, scheme: getComputedStyle(document.documentElement).colorScheme,
				own: own && getComputedStyle(own).backgroundColor, own_text: own && getComputedStyle(own).color }; })()`;
		for (const [device, width, height] of [["desktop", 1440, 900], ["phone", 390, 844]] as const) for (const theme of ["dark", "light"] as const) {
			await capture(`apple-v2-tokens-${device}-${theme}-${width}x${height}`, transcript, width, height, theme, ".session-own > .session-body", "bottom");
			Object.assign(shots.at(-1)!, { tokens: await evaluate(look) });
		}
	}
	if (AS) {
		const look = `(() => { const bar = document.querySelector(".shell-sidebar, .session-sidebar"), box = s => { const e = bar?.querySelector(s); return e ? Math.round(e.getBoundingClientRect().height) : null; };
			const tabs = document.querySelector(".shell-tabs"), shown = tabs && getComputedStyle(tabs).display !== "none";
			return { sidebar: bar ? Math.round(bar.getBoundingClientRect().width) : 0, brand: !!bar?.querySelector(".shell-brand"), search: box(".shell-desktop-search"),
				nav: bar ? [...bar.querySelectorAll(".shell-sidebar-nav > a:not(.shell-nav-operator)")].map(a => Math.round(a.getBoundingClientRect().height)) : [],
				labels: bar ? [...bar.querySelectorAll(".shell-sidebar-nav .shell-nav-label")].map(e => e.textContent) : [], badge: box(".shell-nav-operator .shell-count"),
				badge_bg: bar?.querySelector(".shell-nav-operator .shell-count") ? getComputedStyle(bar.querySelector(".shell-nav-operator .shell-count")).backgroundColor : null,
				running: bar?.querySelector('.shell-sidebar-nav a[href="#jobs"] .shell-nav-count')?.textContent ?? null, group: box(".shell-group, h2"),
				foot: bar ? [...bar.querySelectorAll(".workspace-status > *")].map(e => e.textContent) : [],
				foot_font: bar?.querySelector(".workspace-status") ? getComputedStyle(bar.querySelector(".workspace-status")).fontSize : null,
				fleet: [...document.querySelectorAll(".shell-fleet-row")].map(a => a.querySelector(".shell-fleet-title").textContent),
				tabs: shown ? [...tabs.querySelectorAll("a")].map(a => [a.querySelector(".shell-nav-label").textContent, !!a.querySelector(".shell-count")]) : null }; })()`;
		const fleet: Step = [`document.querySelector(".shell-group[aria-expanded=false]").click()`, `document.querySelectorAll(".shell-fleet-row").length === 2`];
		for (const [name, hash, width, height, ready, steps] of [["chat-desktop", transcript, 1440, 900, ".session-sidebar .workspace-status", []],
			["jobs-desktop", "#jobs", 1440, 900, ".shell-sidebar .workspace-status", [fleet]], ["more-desktop", "#more", 1440, 900, ".shell-sidebar .workspace-status", []],
			["jobs-phone", "#jobs", 390, 844, ".shell-tabs a", []], ["more-phone", "#more", 390, 844, ".shell-tabs .shell-count", []]] as const) {
			await capture(`apple-v2-shell-${name}-${width}x${height}`, hash, width, height, "dark", ready, undefined, [...steps]);
			Object.assign(shots.at(-1)!, { shell: await evaluate(look) });
		}
	}
	if (DOCK) {
		// Design `.dock`/`.oc`/`.btn`/`.dmin`, the sheet's measured boxes and the `--grp` fill
		// (picp-new-design-2026-12-11.html).
		// Negative controls: the old Context card fails `card`, a phone dock card `strip`, another fill `fill`,
		// a clamp-less long question `clamped`, a stray button `outside`.
		const look = `(() => { const q = s => [...document.querySelectorAll(s)].find(e => e.getClientRects().length) ?? null, cs = s => q(s) && getComputedStyle(q(s));
			const h = s => q(s) ? Math.round(q(s).getBoundingClientRect().height) : null, c = cs(".question-dock-card"), o = cs(".question-dock-option"), t = cs(".question-dock-question");
			const clamp = q(".question-dock-clamped"), sheet = q("dialog.question-sheet[open]");
			return { fill: (c ?? cs(".question-dock-strip"))?.backgroundColor ?? null, card: c && [c.borderRadius, c.padding].join(" "), option: o && [o.borderRadius, o.padding].join(" "), question: t && t.fontSize + "/" + t.lineHeight + " " + t.fontWeight,
				send: h(".question-dock-send") + " " + cs(".question-dock-send")?.borderRadius, strip: q(".question-dock-strip") ? h(".question-dock-strip") + " " + cs(".question-dock-strip").borderRadius : null,
				clamped: clamp ? clamp.scrollHeight > clamp.clientHeight + 1 : null, context: document.querySelectorAll(".question-dock-context li").length,
				sheet: sheet ? [Math.round(sheet.getBoundingClientRect().top), h(".question-sheet-head"), h(".question-sheet-send") + " " + cs(".question-sheet-send").borderRadius,
					h("dialog.question-sheet .question-dock-own") + " " + cs("dialog.question-sheet .question-dock-own")?.borderRadius].join(" | ") : null,
				outside: [...document.querySelectorAll(".question-dock button, .question-sheet button, dialog.ask-other button")].filter(e => e.getClientRects().length)
					.filter(e => { const r = e.getBoundingClientRect(); return r.left < -0.5 || r.right > innerWidth + 0.5; }).map(e => e.className || e.textContent).join(),
				title: q(".question-dock-question")?.textContent ?? null, description: !!q(".question-dock-description"), stacked: !!q(".question-dock-stacked"),
				more: [...document.querySelectorAll(".question-dock-option-more")].filter(e => e.getClientRects().length).map(e => e.textContent).join(),
				foot: q(".question-sheet-foot") ? (q(".question-sheet-foot-pinned") ? "pinned " : "inline ") + h(".question-sheet-send") + (q(".question-sheet-next") ? " next " + h(".question-sheet-next") : "") : null,
				ring: [...document.querySelectorAll(":focus-visible")].filter(e => getComputedStyle(e).outlineStyle !== "none").map(e => e.className || e.tagName).join() }; })()`;
		const ready = ".question-dock-strip";
		const link = (text: string) => `[...document.querySelectorAll(".question-dock-link")].find(b => b.getClientRects().length && b.textContent === ${JSON.stringify(text)}).click()`;
		const next: Step = [link("Next question"), `document.querySelector(".question-dock-card .question-dock-count").textContent === "Question 2 of 2"`];
		const why: Step = [link("Show context"), `!!document.querySelector(".question-dock-context li")`];
		const more: Step = [link("Show more"), `!!document.querySelector(".question-dock-stacked")`];
		const sheet: Step = [`document.querySelector(".question-dock-strip .question-dock-open").click()`, `!!document.querySelector("dialog.question-sheet[open] .question-dock-option")`];
		const sheetNext: Step = [`[...document.querySelectorAll(".question-sheet-head button")].find(b => b.textContent === "Next").click()`, `!!document.querySelector("dialog.question-sheet .question-dock-clamped")`];
		const own: Step = [`document.querySelector("dialog.question-sheet .question-dock-own").click()`, `!!document.querySelector("dialog.ask-other[open] textarea")`];
		const typed: Step = [`(f => { f.value = ${JSON.stringify("Skip the row, but only after the billing owner confirms it is safe. ".repeat(8))}; f.dispatchEvent(new Event("input", { bubbles: true })); })(document.querySelector("dialog.ask-other textarea"))`,
			`!document.querySelector("dialog.ask-other .ask-other-send").disabled`];
		const min: Step = [`document.querySelector("[aria-label='Minimize questions']").click()`, `!!document.querySelector(".question-dock-min")`];
		const DARK = "rgb(40, 40, 43)", LIGHT = "rgb(245, 245, 247)";
		const desk = { fill: DARK, card: "18px 18px 22px 22px 6px", option: "12px 10px 12px", question: "15px/21px 600", send: "28 8px", strip: null, outside: "", ring: "" };
		const shotsQ: [string, number, number, "dark" | "light", Step[], object][] = [
			["00-desktop-dark", 1440, 900, "dark", [], { ...desk, clamped: null, context: 0 }], ["00-desktop-light", 1440, 900, "light", [], { ...desk, fill: LIGHT, clamped: null }],
			["08-long-desktop-dark", 1440, 900, "dark", [next], { ...desk, option: "12px 10px 12px 30px", clamped: true, description: true, more: "More,More" }], ["09-context-desktop-dark", 1440, 900, "dark", [next, more, why], { ...desk, context: 2, stacked: true, more: "" }],
			// Minimized from 900 px the strip shares the composer's one card (apple-v2-dock-min), so it paints nothing itself.
			["min-desktop-dark", 1440, 900, "dark", [min], { fill: "rgba(0, 0, 0, 0)", card: null, strip: "40 0px", outside: "" }],
			["14-phone-dark", 390, 844, "dark", [], { fill: DARK, card: null, strip: "40 18px", outside: "" }], ["14-phone-light", 390, 844, "light", [], { fill: LIGHT, card: null, strip: "40 18px", outside: "" }],
			["19-sheet-phone-dark", 390, 844, "dark", [sheet], { sheet: "58 | 52 | 50 14px | 48 12px", option: "12px 12px 14px", foot: "inline 50 next 18", outside: "", ring: "" }],
			["19-sheet-phone-light", 390, 844, "light", [sheet], { sheet: "58 | 52 | 50 14px | 48 12px", outside: "" }],
			["19-sheet-long-phone-dark", 390, 844, "dark", [sheet, sheetNext], { clamped: true, more: "More,More", foot: "pinned 50", outside: "", ring: "" }],
			["other-phone-dark", 390, 844, "dark", [sheet, own, typed], { outside: "" }],
		];
		for (const [name, width, height, theme, steps, want] of shotsQ) {
			await capture(`apple-v2-dock-${name}-${width}x${height}`, transcript, width, height, theme, ready, "bottom", steps);
			const got = await evaluate(look);
			Object.assign(shots.at(-1)!, { dock: got });
			const off = Object.entries(want).filter(([k, v]) => got[k] !== v).map(([k, v]) => `${k} ${JSON.stringify(got[k])} (want ${JSON.stringify(v)})`);
			if (off.length) throw new Error(`apple-v2-dock-${name}: ${off.join("; ")}`);
		}
		if (posts.length) throw new Error(`apple-v2-dock sent ${posts.join(", ")}: paging, context, the sheet and a typed draft only read`);
	}
	if (DM) {
		// Screen 02's `.dock`/`.dmin`/`.btn.p`/`.tbb`/`.dock .cbx`/`.cbtn`/`.send`, measured as the design renders them.
		const look = `(() => { const q = s => document.querySelector(s), cs = (s, p) => q(s) && getComputedStyle(q(s), p), n = Math.round;
			const box = s => { const r = q(s)?.getBoundingClientRect(); return r ? [r.width, r.height].map(n).join("x") : null; };
			const f = cs(".session-dock", "::before"), dock = q(".session-dock")?.getBoundingClientRect(), b = cs(".question-dock-strip .question-dock-count");
			const pick = (s, ...p) => { const c = cs(s); return c ? p.map(k => c[k]).join(" ") : null; };
			return { frame: f ? [f.borderRadius, f.backgroundColor, f.boxShadow].join(" | ") : null, width: dock ? n(dock.width - parseFloat(cs(".session-dock").paddingLeft) * 2) : null,
				strip: box(".question-dock-strip") + " " + pick(".question-dock-strip", "padding", "columnGap", "backgroundColor", "fontSize"),
				count: b && [b.fontWeight, b.color, b.columnGap, b.outlineStyle, b.boxShadow, b.backgroundColor].join(" "),
				icon: box(".question-dock-strip .question-dock-count svg") + " " + pick(".question-dock-strip .question-dock-count svg", "outlineStyle", "boxShadow", "backgroundColor", "borderStyle"),
				stroke: pick(".question-dock-strip .question-dock-count svg", "strokeWidth") + " " + pick(".question-dock-expand svg", "strokeWidth"),
				answer: n(q(".question-dock-open").getBoundingClientRect().height) + " " + pick(".question-dock-open", "borderRadius", "backgroundColor"),
				expand: box(".question-dock-expand") + " " + pick(".question-dock-expand", "borderRadius", "color"),
				cbx: box(".operator-composer-box") + " " + pick(".operator-composer-box", "flexDirection", "padding", "borderRadius", "backgroundColor", "borderColor", "boxShadow"),
				attach: box(".operator-composer-attach") + " " + pick(".operator-composer-attach", "color"),
				field: pick(".operator-composer textarea", "fontSize", "lineHeight") + " " + box(".operator-composer textarea"), send: box(".operator-composer-send") + " " + pick(".operator-composer-send", "backgroundColor", "color", "opacity"),
				gap: n(q(".operator-composer-box").getBoundingClientRect().top - q(".question-dock-strip").getBoundingClientRect().bottom) }; })()`;
		const shut: Step = [`document.querySelector("[aria-label='Close context']")?.click()`, `!document.querySelector("aside.workspace-context")`];
		const min: Step = [`document.querySelector("[aria-label='Minimize questions']").click()`, `!!document.querySelector(".question-dock-min")`];
		// Prefixes of the measured values; negative controls: the old separate strip card fails `strip`/`gap`, the two-row
		// composer `cbx`, the 30 px pill `answer`.
		const both = { width: 644, strip: "644x40 4px 6px 4px 14px 10px rgba(0, 0, 0, 0) 13px", stroke: "2px 2px", gap: 6, attach: "28x28" };
		const want = { dark: { ...both, frame: "18px 18px 22px 22px | rgb(40, 40, 43) | rgba(255, 255, 255, 0.08) 0px 0px 0px 1px inset", answer: "28 8px rgb(10, 132, 255)",
			expand: "28x28 8px rgba(235, 235, 245, 0.66)", cbx: "644x44 row 6px 7px 6px 10px 16px rgb(49, 49, 53)", field: "14px 18px",
			send: "32x32 rgba(255, 255, 255, 0.11) rgba(235, 235, 245, 0.58) 1" },
			light: { ...both, frame: "18px 18px 22px 22px | rgb(245, 245, 247)", answer: "28 8px", cbx: "644x44 row 6px 7px 6px 10px 16px rgb(255, 255, 255)" } };
		for (const theme of ["dark", "light"] as const) {
			await capture(`apple-v2-dock-min-${theme}-1440x900`, transcript, 1440, 900, theme, ".question-dock", "bottom", [shut, min]);
			const got = await evaluate(look);
			Object.assign(shots.at(-1)!, { dock: got });
			const off = Object.entries(want[theme]).filter(([k, v]) => !String(got[k]).startsWith(String(v))).map(([k, v]) => `${k} ${JSON.stringify(got[k])} (want ${JSON.stringify(v)}…)`);
			if (off.length) throw new Error(`apple-v2-dock-min-${theme}: ${off.join("; ")}`);
		}
		// The "?" ring: a mouse click paints no ring; Enter on a focused collapse button hands a ring to its twin only.
		await capture("apple-v2-dock-min-focus-1440x900", transcript, 1440, 900, "dark", ".question-dock", "bottom", [shut]);
		const ring = `[...document.querySelectorAll(":focus-visible")].filter(e => getComputedStyle(e).outlineStyle !== "none").map(e => e.getAttribute("aria-label") || e.className).join()`;
		const press = async (event: object) => { for (const type of ["keyDown", "keyUp"]) await cdp("Input.dispatchKeyEvent", { ...event, type }); };
		const center = await evaluate(`(r => [r.x + r.width / 2, r.y + r.height / 2])(document.querySelector("[aria-label='Minimize questions']").getBoundingClientRect())`);
		for (const type of ["mousePressed", "mouseReleased"]) await cdp("Input.dispatchMouseEvent", { type, x: center[0], y: center[1], button: "left", clickCount: 1 });
		await until("the minimized dock", `!!document.querySelector(".question-dock-min")`);
		const clicked = await evaluate(ring);
		await evaluate(`document.querySelector(".question-dock-expand").focus()`);
		await press({ key: "Enter", code: "Enter", text: "\r", windowsVirtualKeyCode: 13 });
		await until("focus on Minimize", `document.activeElement?.getAttribute("aria-label") === "Minimize questions"`);
		const keyed = await evaluate(ring);
		if (clicked !== "" || keyed !== "Minimize questions") throw new Error(`apple-v2-dock-min-focus: mouse ring ${JSON.stringify(clicked)}, keyboard ring ${JSON.stringify(keyed)}`);
		if (posts.length) throw new Error(`apple-v2-dock-min sent ${posts.join(", ")}: collapsing only reads`);
	}
	if (WK) {
		// Design `.insp`/`.ab`/`.plan`/`.kv`/`.brief`/`.rob`/`.pabout`/`.sheet`; negative controls: a closed inspector
		// fails `aside`, an unclamped brief `clamped`, a box past its column `inside`.
		const look = `(() => { const q = s => [...document.querySelectorAll(s)].find(e => e.getClientRects().length) ?? null, cs = s => q(s) && getComputedStyle(q(s));
			const h = s => q(s) ? Math.round(q(s).getBoundingClientRect().height) : null, txt = s => q(s)?.textContent ?? null, box = q("aside.about-job, dialog.about-job-sheet[open]");
			const brief = q(".session-brief"), b = cs(".session-brief"), title = cs(".about-job-title"), sheet = q("dialog.about-job-sheet[open]"), right = box && box.getBoundingClientRect().right;
			return { aside: q("aside.about-job") ? Math.round(q("aside.about-job").getBoundingClientRect().width) : null, head: h(".about-job-head"), toggle: q(".session-about-open")?.getAttribute("aria-expanded") ?? null,
				pill: q(".about-job-pill") ? txt(".about-job-pill") + " " + h(".about-job-pill") + " " + cs(".about-job-pill").color : null, title: title && title.fontSize + "/" + title.lineHeight + " " + title.fontWeight,
				progress: txt(".about-job-group > h3"), now: txt(".about-job-plan > li[aria-current=step]"),
				facts: box ? [...box.querySelectorAll(".about-job-facts > div")].map(d => d.querySelector("dt").textContent + "=" + d.querySelector("dd").textContent).join(" | ") : null,
				brief: b && [b.borderRadius, b.padding].join(" "), clamped: brief ? brief.querySelector(".session-brief-body").scrollHeight > brief.querySelector(".session-brief-body").clientHeight + 1 : null,
				more: txt(".session-brief-more"), avatar: /linear-gradient/.test(cs(".session-heading > .session-avatar-worker, .session-other .session-avatar-worker")?.backgroundImage ?? ""),
				heading: q(".session-heading-id") ? txt(".session-heading-id strong") + " | " + txt(".session-heading-state > span:nth-child(2)") : txt(".session-bar-id strong") + " | " + txt(".session-bar-sub > span:nth-child(2)"),
				watch: h(".session-watch > a, .session-watch > span") + " " + cs(".session-watch > a, .session-watch > span")?.borderRadius + (q(".session-watch > p") ? " bar " + h(".session-watch") : ""),
				card: q(".about-card") ? txt(".about-card-now") : null, sheet: sheet ? Math.round(sheet.getBoundingClientRect().top) + " | " + h("dialog.about-job-sheet .about-job-head") : null,
				inside: box ? [...box.querySelectorAll("*")].filter(e => e.getClientRects().length && e.getBoundingClientRect().right > right + 0.5).map(e => e.className || e.tagName).join() : "",
				badge: !!q(".session-heading .driver-badge"), plan_code: box ? box.querySelectorAll(".about-job-plan code").length : null,
				pills: [...document.querySelectorAll(".session-steps-face")].map(e => e.textContent).join(" | "),
				top: innerWidth < 900 ? ${TOPBAR} : null }; })()`;
		const hash = `#sessions?view=workers&id=${WID}`, ready = ".session-brief .session-brief-k";
		const facts = `Project=picp | Role=Implementer | Model=Opus 5.5 · high | Time=14 of 180 min | Context=18% of 1M | Pull request=None yet | Job ID=${WID}`;
		const GREEN = { dark: "rgb(48, 209, 88)", light: "rgb(26, 127, 55)" }, heading = "Show worker role on fleet rows | Running · 14 min · picp";
		const desk = (theme: "dark" | "light") => ({ aside: 320, head: 54, toggle: "true", pill: `Running · 14 min 22 ${GREEN[theme]}`, title: "16px/21px 600", progress: "Progress · step 4 of 5",
			now: "Update the grids and column testsChecking which tests pin the column lists", facts, brief: "14px 14px 16px", clamped: true, more: "Show the full brief", avatar: true, heading, watch: "30 15px bar 46", card: null, sheet: null, inside: "",
			badge: false, plan_code: 1, pills: "1 step · src/contracts/runs.ts:340 | 1 step · tests/viewer-serving-retained.test.ts:437" });
		// Screen 16's `.nav`: ‹ and ⓘ only, the centred title over `● Running · 14 min · picp` (no context, ⊙ or live dot).
		const phone = { aside: null, toggle: null, card: "Step 4 of 5 · Checking which tests pin the column lists", heading, watch: "44 22px", sheet: null, clamped: true, avatar: false, inside: "",
			top: "Back to Sessions, About this job | Running · 14 min · picp | 0 | no strip" };
		const close: Step = [`document.querySelector(".session-about-open").click()`, `!document.querySelector("aside.about-job")`];
		const open: Step = [`document.querySelector(".session-brief-more").click()`, `document.querySelector(".session-brief-more").textContent === "Show less"`];
		const info: Step = [`document.querySelector(".session-about-info").click()`, `!!document.querySelector("dialog.about-job-sheet[open] .about-job-facts")`];
		const card: Step = [`document.querySelector(".about-card").click()`, `!!document.querySelector("dialog.about-job-sheet[open] .about-job-facts")`];
		const sheet = { sheet: "64 | 52", head: 52, facts, pill: `Running · 14 min 22 ${GREEN.dark}`, inside: "" };
		const shotsW: [string, number, number, "dark" | "light", Step[], boolean, object][] = [
			["04-desktop-dark", 1440, 900, "dark", [], false, desk("dark")], ["04-desktop-light", 1440, 900, "light", [], false, desk("light")],
			["04-closed-desktop-dark", 1440, 900, "dark", [close], false, { aside: null, toggle: "false", heading, watch: "30 15px bar 46" }],
			["04-brief-open-desktop-dark", 1440, 900, "dark", [open], false, { clamped: false, more: "Show less", aside: 320 }],
			["16-phone-dark", 390, 844, "dark", [], false, phone], ["16-phone-light", 390, 844, "light", [], false, phone],
			["16-sheet-phone-dark", 390, 844, "dark", [info], false, sheet], ["16-sheet-card-phone-light", 390, 844, "light", [card], false, { ...sheet, pill: `Running · 14 min 22 ${GREEN.light}` }],
			["long-desktop-dark", 1440, 900, "dark", [], true, { aside: 320, inside: "" }], ["long-phone-dark", 390, 844, "dark", [], true, { aside: null, inside: "" }],
			["long-sheet-phone-dark", 390, 844, "dark", [info], true, { sheet: "64 | 52", inside: "" }],
		];
		for (const [name, width, height, theme, steps, long, want] of shotsW) {
			routes[`/api/job/${WID}`] = workerJob(long);
			await capture(`apple-v2-worker-${name}-${width}x${height}`, hash, width, height, theme, ready, "top", [...(width > 900 ? [["true", "!!document.querySelector('aside.about-job .about-job-facts')"] as Step] : [["true", "!!document.querySelector('.about-card-text')"] as Step]), ...steps]);
			const got = await evaluate(look);
			Object.assign(shots.at(-1)!, { worker: got });
			const off = Object.entries(want).filter(([k, v]) => got[k] !== v).map(([k, v]) => `${k} ${JSON.stringify(got[k])} (want ${JSON.stringify(v)})`);
			if (off.length) throw new Error(`apple-v2-worker-${name}: ${off.join("; ")}`);
		}
		if (posts.length) throw new Error(`apple-v2-worker sent ${posts.join(", ")}: About, the brief and the sheet only read`);
	}
	if (AJ) {
		// Design `.ig`/`.lst`/`.li`/`.callout`/`.seg`/`.fld` (picp-new-design-2026-12-11.html screens 05, 17).
		// Negative controls: the old column table fails `row` and `groups`, a capped phone column `column`, a clipped `wide`.
		const look = `(() => { const q = s => document.querySelector(s), cs = s => getComputedStyle(q(s)), r = s => q(s).getBoundingClientRect(), n = Math.round, all = s => [...document.querySelectorAll(s)];
			return { groups: all(".jobs-ig-head").map(h => h.firstChild.textContent + " " + h.lastChild.textContent).join(" | "), rows: all(".jobs-li").length, row: cs(".jobs-li").minHeight,
				list: cs(".jobs-lst").borderRadius, head: [cs(".jobs-ig-head").fontSize, cs(".jobs-ig-head").fontWeight, cs(".jobs-ig-head").textTransform].join(" "),
				callout: q(".jobs-callout") ? cs(".jobs-callout").borderRadius + " " + q(".jobs-callout b").textContent : null, seg: n(r(".jobs-views > a").height),
				search: n(r(".jobs-search").height), column: n(r(".jobs-ig").width), chevron: !!q(".jobs-li-cv").getClientRects().length, title: cs(".jobs-v2 h1").fontSize,
				ask: q(".jobs-li-ask .jobs-li-tr")?.innerText ?? null, wide: all(".jobs-li, .jobs-callout").filter(e => e.scrollWidth > e.clientWidth + 1).length,
				summary: q(".jobs-summary").textContent, bar: n(r(".jobs-heading").height),
				one_row: [".jobs-heading h1", ".jobs-summary", ".jobs-views", ".jobs-search", ".jobs-history-link"].every(s => r(s).top >= r(".jobs-heading").top && r(s).bottom <= r(".jobs-heading").bottom),
				chrome: [".shell-header", ".page-header-end", ".shell-more"].filter(s => q(s)?.getClientRects().length).join() || "none", filter: n(r(".jobs-filter").width) + "x" + n(r(".jobs-filter").height),
				centred: innerWidth < 900 ? null : n((r(".jobs-views").left + r(".jobs-views").right) / 2 - (Math.max(r(".jobs-heading h1").right, r(".jobs-summary").right) + r(".jobs-filter").left) / 2),
				title_x: n(r(".jobs-heading h1").left), hairline: n(r(".jobs-heading").left),
				nav: innerWidth < 900 ? [".jobs-find", ".jobs-filter", ".jobs-history-link"].map(s => n(r(s).top + r(s).height / 2) === n(r(".jobs-find").top + r(".jobs-find").height / 2) && r(s).bottom <= r(".jobs-heading h1").top + 7).join() : null }; })()`;
		const groups = "Running 1 of 4 slots | Held waiting on CI or review, normal for hours | With the team waiting on a human merge | Queued 2 | Done today $16.93 | Failed today 1";
		const base = { groups, rows: 12, list: "12px", callout: "14px 2 questions need your answer", wide: 0, summary: "2 running · 2 queued · 6 done today" };
		// Screen 05's `.tb`: one 54 px full-bleed row (title at 280, hairline from the 260 px sidebar), segments centred
		// between title and the 32×30 funnel, a 716 px `.pw` column, no status or ⋮. Negative control: the 780 px column,
		// the `updated` status and ⋮, or the `All ▾` select fail `column`, `chrome`, `filter` and `centred`.
		const desk = { ...base, row: "54px", head: "12px 600 none", seg: 24, search: 28, column: 716, chevron: true, ask: "Needs answer\nOct 14", bar: 54, one_row: true,
			chrome: "none", filter: "32x30", centred: 0, title_x: 280, hairline: 260 };
		// Screen 17: no shell bar; Search, Filter and History on the 32 px nav row above the title; the field stays folded.
		const phone = { ...base, row: "60px", head: "13px 400 uppercase", seg: 28, search: 0, column: 358, chevron: false, title: "32px", ask: "Needs answer",
			chrome: "none", filter: "44x44", nav: "true,true,true" };
		const search: Step = [`(f => { f.value = "fonts"; f.dispatchEvent(new Event("input", { bubbles: true })); })(document.querySelector(".jobs-search input"))`, `document.querySelectorAll(".jobs-li").length === 1`];
		const find: Step = [`document.querySelector(".jobs-find").click()`, `document.activeElement === document.querySelector(".jobs-search input")`];
		for (const [name, width, height, theme, steps, want] of [["05-desktop-dark", 1440, 900, "dark", [], desk], ["05-desktop-light", 1440, 900, "light", [], desk],
			["17-phone-dark", 390, 844, "dark", [], phone], ["17-phone-light", 390, 844, "light", [], phone],
			["search-desktop-dark", 1440, 900, "dark", [search], { rows: 1, wide: 0 }], ["search-phone-dark", 390, 844, "dark", [find, search], { rows: 1, wide: 0, search: 36 }]] as [string, number, number, "dark" | "light", Step[], Record<string, unknown>][]) {
			await capture(`apple-v2-jobs-${name}-${width}x${height}`, "#jobs", width, height, theme, ".jobs-callout", undefined, steps);
			const got = await evaluate(look);
			Object.assign(shots.at(-1)!, { jobs: got });
			const off = Object.entries(want).filter(([k, v]) => got[k] !== v).map(([k, v]) => `${k} ${JSON.stringify(got[k])} (want ${JSON.stringify(v)})`);
			if (off.length) throw new Error(`apple-v2-jobs-${name}: ${off.join("; ")}`);
		}
		if (posts.length) throw new Error(`apple-v2-jobs sent ${posts.join(", ")}: the list only reads`);
	}
	if (PL) {
		// Design screen 15 at 390×844, dark and light; the chat's back, a project pick and the
		// Operator card are real taps.
		const look = `(() => { const q = s => document.querySelector(s), cs = s => q(s) && getComputedStyle(q(s)), r = s => q(s)?.getBoundingClientRect(), n = Math.round, all = s => [...document.querySelectorAll(s)];
			const seen = s => !!q(s)?.getClientRects().length, list = seen(".sessions-list"), h1 = cs(".sessions-list-head > h1"), h2 = cs(".sessions-list-section > h2"), g = cs(".sessions-list-group");
			const fleet = all(".sessions-list-section:last-child .sessions-list-row");
			return { list, panel: seen(".session-panel"), tabs: seen(".shell-tabs"), hash: location.hash, draft: q(".operator-composer textarea")?.value ?? null,
				page: list ? cs(".sessions-list").backgroundColor : null, title: list ? [h1.fontSize, h1.lineHeight, h1.fontWeight].join(" ") : null,
				section: list ? [h2.fontSize, h2.fontWeight, h2.textTransform].join(" ") : null, group: list ? g.borderRadius + " " + g.backgroundColor : null,
				op: list ? [n(r(".sessions-list-op").height), n(r(".sessions-list-op > .session-avatar").width), q(".sessions-list-op .sessions-list-id").innerText.replace(/\\n/g, " | "),
					q(".sessions-list-op .workspace-badge")?.textContent ?? "-", n(r(".sessions-list-op .workspace-badge")?.height ?? 0)].join(" / ") : null,
				sections: all(".sessions-list-section > h2").map(h => h.innerText.replace(/\\n/g, " ")),
				projects: all(".sessions-list-project").map(a => a.textContent + (a.getAttribute("aria-current") === "true" && a.querySelector(".sessions-list-check svg") ? " ✓" : "") + " " + n(a.getBoundingClientRect().height)),
				fleet: fleet.map(a => [...a.querySelectorAll("b, .sessions-list-sub, .sessions-list-tail")].map(e => e.textContent).join(" | ")),
				rows: fleet.map(a => n(a.getBoundingClientRect().height)), marks: fleet.map(a => n(a.querySelector(".session-dot").getBoundingClientRect().width)),
				clamped: fleet.map(a => { const b = a.querySelector("b"); return b.scrollHeight > b.clientHeight + 1; }),
				inside: fleet.every(a => a.querySelector(".sessions-list-tail").getBoundingClientRect().right <= a.getBoundingClientRect().right + 0.5) }; })()`;
		const list = "#sessions?list=1", ready = ".sessions-list-row";
		const draft: Step = [`(f => { f.value = "KEEP-DRAFT"; f.dispatchEvent(new Event("input", { bubbles: true })); })(document.querySelector(".operator-composer textarea"))`, `document.querySelector(".operator-composer textarea").value === "KEEP-DRAFT"`];
		const back: Step = [`document.querySelector(".session-bar-icon[aria-label='Back to Sessions']").click()`, `!!document.querySelector(".sessions-list")?.getClientRects().length`];
		const pick: Step = [`[...document.querySelectorAll(".sessions-list-project")].find(a => a.textContent.includes("picp")).click()`, `location.hash.includes("project=picp")`];
		const open: Step = [`document.querySelector(".sessions-list-op").click()`, `!!document.querySelector(".session-panel")?.getClientRects().length`];
		const shotsL: [string, string, number, number, "dark" | "light", string, Step[]][] = [
			["15-phone-dark", list, 390, 844, "dark", ready, []], ["15-phone-light", list, 390, 844, "light", ready, []],
			["back-phone-dark", transcript, 390, 844, "dark", ".operator-composer textarea", [draft, back]],
			["pick-phone-dark", list, 390, 844, "dark", ready, [pick]], ["open-phone-dark", list, 390, 844, "dark", ready, [pick, open]],
			["desktop-dark", list, 1440, 900, "dark", ".session-sidebar .shell-fleet-row", []],
		];
		for (const [name, hash, width, height, theme, ready, steps] of shotsL) {
			await capture(`apple-v2-phone-list-${name}-${width}x${height}`, hash, width, height, theme, ready, undefined, steps);
			Object.assign(shots.at(-1)!, { list: await evaluate(look) });
		}
		if (posts.length) throw new Error(`apple-v2-phone-list sent ${posts.join(", ")}: the list only reads`);
	}
	if (MORE) {
		// The browser's push service is the one fake: this browser already holds a subscription, so the switch reads On.
		await cdp("Page.addScriptToEvaluateOnNewDocument", { source: `(() => { const sub = { endpoint: "https://push.invalid/fixture", toJSON: () => ({}), unsubscribe: async () => true };
			const reg = { pushManager: { getSubscription: async () => sub, subscribe: async () => sub } };
			if (navigator.serviceWorker) Object.defineProperty(navigator.serviceWorker, "getRegistration", { value: async () => reg }); })()` });
		const look = `(() => { const all = s => [...document.querySelectorAll(s)].filter(e => e.getClientRects().length), q = s => all(s)[0] ?? null, cs = s => q(s) && getComputedStyle(q(s));
			const n = Math.round, box = s => q(s) && n(q(s).getBoundingClientRect().width) + "x" + n(q(s).getBoundingClientRect().height), b = cs(".more-menu b"), h = cs(".more-head"), t = cs(".more h1");
			const tile = e => { const c = getComputedStyle(e); return n(e.getBoundingClientRect().width) + " " + c.borderRadius + " " + c.backgroundColor; };
			return { rows: all(".more-menu > a").map(a => a.getAttribute("href")), list: n(q(".more-menu").getBoundingClientRect().width), row: n(q(".more-menu > a").getBoundingClientRect().height),
				tiles: all(".more-tile").map(tile), chevrons: all(".more-menu > a > svg").length, rule: n(parseFloat(getComputedStyle(q(".more-menu > a + a"), "::before").left)),
				label: b.fontSize + " " + b.fontWeight, head: h.fontSize + " " + h.fontWeight + " " + h.textTransform, title: t.fontSize + "/" + t.lineHeight + " " + t.fontWeight,
				files: q(".more-menu > a[href='#files'] .more-trail").textContent, count: q(".more-count")?.textContent ?? null, count_fill: cs(".more-count")?.backgroundColor ?? null,
				toggle: box(".more-switch") + " " + cs(".more-switch").backgroundColor + " " + q(".more-switch").getAttribute("aria-checked"), send: q(".more-send").textContent + " " + cs(".more-send").color,
				meta: q(".more-push .more-meta").textContent, foot: q(".more-foot").textContent, canvas: getComputedStyle(document.querySelector(".shell")).backgroundColor,
				chrome: [".shell-header", ".page-header-end", ".shell-more"].filter(s => q(s)).join() || "none", title_x: n(q(".more h1").getBoundingClientRect().left),
				title_y: n(q(".more h1").getBoundingClientRect().top), hairline: innerWidth < 900 ? null : n(q(".more .page-header").getBoundingClientRect().left) }; })()`;
		const shotsM: [string, number, number, "dark" | "light"][] = [["06-desktop-dark", 1440, 900, "dark"], ["06-desktop-light", 1440, 900, "light"], ["18-phone-dark", 390, 844, "dark"],
			["18-phone-light", 390, 844, "light"], ["long-phone-dark", 390, 844, "dark"], ["long-desktop-dark", 1440, 900, "dark"]];
		for (const [name, width, height, theme] of shotsM) {
			// Long text: a failed-push error at its real length must wrap inside the row at both widths.
			Object.assign(push, name.startsWith("long") ? { undelivered_24h: 12, last_error: `abcd1234 rejected: HTTP 403 ${"a-long-unbroken-push-service-reason-".repeat(4)}` } : { undelivered_24h: null, last_error: null });
			await capture(`apple-v2-more-${name}-${width}x${height}`, "#more", width, height, theme, ".more-switch[aria-checked=true]");
			Object.assign(shots.at(-1)!, { more: await evaluate(look) });
		}
		if (posts.length) throw new Error(`apple-v2-more sent ${posts.join(", ")}: More only reads`);
	}
	if (unexpected.length) throw new Error(`unexpected routes: ${[...new Set(unexpected)].join(", ")}`);
	writeFileSync(join(out, "manifest.json"), `${JSON.stringify({ stage: args.stage, chrome: version.product, posts, shots }, null, 2)}\n`);
	await cdp("Browser.close").catch(() => {});
	ws.close();
	console.log(`${shots.length} screenshots in ${out} (${version.product})`);
} finally {
	for (const stream of streams) stream.end();
	server.close();
	if (chrome && chrome.exitCode === null) chrome.kill();
	await new Promise(r => setTimeout(r, 300));
	rmSync(profile, { recursive: true, force: true });
	rmSync(scratch, { recursive: true, force: true });
}
