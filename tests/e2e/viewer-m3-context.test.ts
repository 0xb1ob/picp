/**
 * M3 slice 3 (cp-zm9f): the operator chat's context (desktop inspector, phone sheet) and the phone's Conversations
 * drawer, through `bin/cp-view` on a scratch home and the served app in its linkedom tab (DOM, classes, keyboard events
 * and served CSS; no layout — the browser fixture's `m3-context` screenshots are the layout evidence).
 */
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { LAYOUT } from "../../src/contracts.ts";
import { OperatorAsks } from "../../src/operator-asks.ts";
import { operatorSessionsFile } from "../../src/viewer/operator-sessions.ts";
import type { Context } from "../harness/conversations.ts";
import { browserShims, dashboard, openTab, operatorSession, type Tab, until } from "../harness/dashboard.ts";

process.env.TZ = "UTC";
const NOON = Date.parse(`${new Date().toISOString().slice(0, 10)}T12:00:00Z`);
const iso = (minutes: number) => new Date(NOON - minutes * 60_000).toISOString();
const CHAT = "#sessions?view=you&transcript=1";
const QUESTION = "Merge PR 315 now, or hold it for another review?";

const CONTEXT = "CI is green on PR 315's head.\nOne review attempt is recorded.";
/**
 * A chat carding one open ask (with recorded context), and two live workers in two projects: cp-live-t7ah with a
 * ledger title, a wall-clock limit and a recorded cost; cp-other with none of them, nor a dispatch time.
 */
function seed(stateDir: string, home: string, context: string | null = CONTEXT) {
	const put = (file: string, value: unknown) => {
		mkdirSync(dirname(join(home, file)), { recursive: true });
		writeFileSync(join(home, file), JSON.stringify(value));
	};
	mkdirSync(join(stateDir, "operator"), { recursive: true });
	const { id } = new OperatorAsks(join(stateDir, "operator", "asks.jsonl")).open({ project: "picp", question: QUESTION, recommendation: "Merge now", ...(context ? { context } : {}),
		options: [{ label: "Merge now", consequence: "Lands on green CI" }, { label: "Hold", consequence: "Waits for a review" }] });
	const chat = join(home, "pi-sessions", "chat.jsonl");
	const say = (message: unknown) => JSON.stringify({ type: "message", timestamp: iso(10), message });
	mkdirSync(dirname(chat), { recursive: true });
	writeFileSync(chat, `${[say({ role: "assistant", content: [{ type: "toolCall", id: "call-ask", name: "cp_parent", arguments: { action: "ask" } }] }),
		say({ role: "toolResult", toolCallId: "call-ask", toolName: "cp_parent", content: [{ type: "text", text: JSON.stringify({ id }) }] }),
		say({ role: "assistant", content: [{ type: "text", text: "REPLY-CARD" }] })].join("\n")}\n`);
	mkdirSync(join(stateDir, "sessions"), { recursive: true });
	mkdirSync(join(dirname(stateDir), "data"), { recursive: true });
	writeFileSync(join(dirname(stateDir), "data", "projects.json"), JSON.stringify({ projects: [{ name: "picp" }, { name: "atlas" }] }));
	writeFileSync(operatorSessionsFile(join(stateDir, "sessions")), `${JSON.stringify({ at: iso(20), session_file: chat })}\n`);
	put(LAYOUT.fleetFile, { jobs: [
		{ job_id: "cp-live-t7ah", project: "picp", kind: "ship", phase: "held", dispatched_at: iso(60), bounds: { wall_clock_seconds: 7200 } },
		{ job_id: "cp-other", project: "atlas", kind: "ship", phase: "held" },
	] });
	put(".pi-command-post/jobs.json", { jobs: [{ id: "cp-live-t7ah", title: "Ship the transcript slice", status: "in_progress", labels: ["project:picp", "kind:ship"] }] });
	put(join(LAYOUT.runs, "cp-live-t7ah/status.json"), { phase: "working", model: "fixture-model", usage: { cost_usd: 1.25 } });
	put(join(LAYOUT.runs, "cp-other/status.json"), { phase: "idle" });
}
const start = async (t: Context, context: string | null = CONTEXT) => {
	const d = await dashboard(t, { at: new Date(NOON).toISOString(), seed: (stateDir: string, home: string) => seed(stateDir, home, context) });
	await operatorSession(t, d.stateDir);
	return d;
};
const escape = (tab: Tab) => tab.key(tab.document.body as unknown as Element, "Escape").defaultPrevented;
const texts = (tab: Tab, selector: string) => tab.$$(selector).map((el) => el.textContent);
/** The inspector opens only from its toggle (Apple v2 X1: none is open by default). */
async function openContext(tab: Tab) {
	tab.click(await tab.find(".session-filter > .workspace-context-open[aria-expanded=false]"));
	return tab.find(".sessions > aside.workspace-context");
}
/** M1: the selection lives in the hash; the sidebar's registered-project row marks it current. */
async function pick(tab: Tab, project: string) {
	tab.go(`${CHAT}&project=${project}`);
	await until(() => tab.$('.session-sidebar .project-row[aria-current="page"]')?.textContent, (name) => name === `#${project}`, `the ${project} selection`);
}

// Scenario: the desktop inspector carries the selection's live workers; the open ask sits in the question dock
//   Given a chat with one open ask and two live workers   When the operator chat opens from 900 px
//   Then the inspector shows in-flight jobs and no ask (Apple v2 dock); a job and Escape keep the chat
test("M3-context-inspector: Context opens the desktop inspector with the selection's live workers, the ask in the dock; a job and Escape keep the chat", { timeout: 180_000 }, async (t) => {
	const d = await start(t);
	const tab = await openTab(t, d.port, CHAT, new Map(), undefined, {}, true);
	const focused = browserShims(t, tab);
	await tab.waitText(/REPLY-CARD/);
	const field = await tab.find(".operator-composer textarea") as unknown as HTMLElement & { value: string };
	tab.type(field as unknown as Element, "KEEP-DRAFT");
	const toggle = await tab.find(".session-filter > .workspace-context-open", (b) => b.getAttribute("aria-label") === "Context");
	// Apple v2 (X1): the chat opens with no inspector from 900 px; only its toggle opens it. Negative control: the
	// old open-by-default inspector fails the first check.
	assert.deepEqual([toggle.getAttribute("aria-expanded"), !!tab.$(".workspace-context"), toggle.querySelector("svg") !== null], ["false", false, true], "closed by default, an icon toggle");
	const panel = await openContext(tab);
	assert.deepEqual([toggle.getAttribute("aria-expanded"), !!tab.$(".session-pinned-open")], ["true", false], "the toggle opens it");
	// Apple v2 (screen 00): the ask count moved from the Context toggle to the dock; the inspector has no ask card.
	assert.deepEqual([!!toggle.querySelector(".workspace-badge"), !!tab.$(".workspace-context [role=radio]"), texts(tab, ".question-dock-card .question-dock-count")],
		[false, false, ["Question 1 of 1"]], "no ask badge or options in Context; the dock counts the ask");
	assert.equal(tab.$("dialog.workspace-context"), null, "desktop: a panel beside the chat, not a modal");
	assert.deepEqual(texts(tab, "aside.workspace-context h3"), ["In flight · 2"]);
	await tab.find(".workspace-context-job-title", (b) => b.textContent === "Ship the transcript slice");
	// The worker list's own order: cp-other (no dispatch time) first.
	const [other, live] = tab.$$(".workspace-context-job");
	assert.deepEqual([other, live].map((c) => [c!.querySelector("code")!.textContent, c!.querySelector("code")!.getAttribute("title")]), [["other", "cp-other"], ["t7ah", "cp-live-t7ah"]],
		"a compact suffix, the full id in its title");
	// Frame 1 order: glyph, short id, status on the right, then the title. Negative control: the old title-first head.
	assert.deepEqual([...live!.children].slice(0, 2).map((c) => c.className).concat([...live!.firstElementChild!.children].map((c) => c.className || c.tagName)),
		["workspace-context-job-head", "workspace-context-job-title", "workspace-context-job-glyph", "CODE", "workspace-context-job-status"], "head row, then the title");
	// Joined to /api/jobs by exact id. Negative control: a missing elapsed substituted with 0 reads "0m / …".
	const facts = (card: Element) => [...card.querySelectorAll("dt")].map((dt) => `${dt.textContent}=${dt.nextElementSibling!.textContent}`);
	assert.deepEqual([live!.querySelector(".workspace-context-job-title")!.textContent, facts(live!).slice(0, 1), !!live!.querySelector("progress")],
		["Ship the transcript slice", ["Wall clock=1h 0m / 2h 0m"], true], "title and wall clock with its bar");
	assert.match(live!.textContent!, /Cost\$1\.25/, "a recorded cost");
	assert.deepEqual([other!.querySelector(".workspace-context-job-title")!.textContent, facts(other!).filter((f) => /^(Wall clock|Cost)=/.test(f)), !!other!.querySelector("progress")],
		["Title not recorded", ["Wall clock=not recorded", "Cost=not recorded"], false], "a missing fact reads as not recorded, never zero");
	assert.equal(other!.querySelector("a")!.getAttribute("href"), "#sessions?view=workers&id=cp-other", "the worker's existing session link");
	assert.match(panel.textContent!, /not recorded per conversation/, "no invented chat associations or totals");
	assert.doesNotMatch(tab.text(), /Started from chat|Today on/, "no thread joins to show");

	await pick(tab, "atlas");
	assert.deepEqual([texts(tab, "aside.workspace-context h3"), tab.$(".workspace-context-head > span")!.textContent], [["In flight · 1"], "atlas"], "M1 narrows in-flight");

	tab.click(tab.$$(".workspace-context-links > button").find((b) => b.textContent === "Open job")!);
	await tab.find(".sessions > section.workspace-job[aria-label='Job cp-other']");
	assert.equal(tab.$("aside.workspace-context"), null, "the job takes the inspector's column");
	assert.equal(escape(tab), true);
	await tab.find(".sessions > aside.workspace-context");
	assert.ok(focused() === toggle, "closing the job returns to the inspector and its toggle");
	assert.equal(escape(tab), true);
	await until(() => tab.$(".workspace-context"), (el) => el === null, "Escape to close the inspector");
	assert.deepEqual([focused() === toggle, field.value, tab.window.location.hash, escape(tab)], [true, "KEEP-DRAFT", `${CHAT}&project=atlas`, false], "focus, draft and filter kept");
	// Closed stays closed across a selection change, a new session file and leaving the chat: nothing reopens it.
	await pick(tab, "picp");
	assert.equal(tab.$(".workspace-context"), null, "a closed inspector stays closed in the chat");
	const next = join(d.home, "pi-sessions", "next.jsonl");
	writeFileSync(next, `${JSON.stringify({ type: "message", timestamp: iso(1), message: { role: "assistant", content: [{ type: "text", text: "NEXT-FILE" }] } })}\n`);
	appendFileSync(operatorSessionsFile(join(d.stateDir, "sessions")), `${JSON.stringify({ at: iso(1), session_file: next })}\n`);
	tab.refresh();
	// With an ask open the Operator row reads the count, not the newest message: wait on the picker naming the new file.
	await tab.waitText(/11:59 · current/);
	await new Promise((done) => setTimeout(done, 50));
	// Booleans, not Elements: a failing deepEqual on a linkedom node inspects the whole DOM and runs out of memory.
	assert.deepEqual([!!tab.$(".workspace-context"), toggle.getAttribute("aria-expanded")], [false, "false"], "a new session file keeps it closed");
	tab.go("#jobs");
	await until(() => tab.$(".workspace-context-open"), (el) => el === null, "leaving the chat");
	tab.go(`${CHAT}&project=atlas`);
	await tab.find(".workspace-context-open[aria-expanded=false]");
	assert.equal(tab.$(".workspace-context"), null, "back in the chat: still closed");
	await openContext(tab);
	tab.click((await tab.find(".workspace-context-jobs")));
	await tab.find("dialog.workspace-jobs[open]");
	assert.ok(tab.$("aside.workspace-context"), "All jobs opens the Jobs drawer over the inspector");
	// The design's ask fill is the question dock's own role (card and minimized strip), painted on nothing else.
	const css = (await d.get(String(/<link rel="stylesheet" href="([^"]+)"/.exec((await d.get("/")).text)?.[1]))).text;
	const askFill = [...css.matchAll(/(?<=^|[{}])([^{}@]+)\{([^{}]*)\}/g)].filter((m) => /var\(--ask-card\)/.test(m[2]!)).map((m) => m[1]!);
	assert.deepEqual([askFill, tab.$$(".question-dock-card").length], [[".question-dock-card,.question-dock-strip"], 1], "one open ask: one ask-filled dock");
	// Negative control: with no open ask left, nothing amber remains (no badge, no dock).
	const asks = new OperatorAsks(join(d.stateDir, "operator", "asks.jsonl"));
	for (const ask of asks.open()) asks.withdraw(ask.id, "fixture");
	tab.refresh();
	await until(() => tab.$(".question-dock"), (el) => el === null, "the dock to leave with the last ask");
	assert.deepEqual([!!tab.$(".workspace-badge"), texts(tab, "aside.workspace-context h3")], [false, ["In flight · 1"]], "no open ask: no badge, no dock");
	assert.equal(askFill.flatMap((selector) => selector.split(",")).flatMap((selector) => tab.$$(selector)).length, 0, "the inspector stays open and nothing wears the ask fill");
});

const answers = (tab: Tab) => tab.requests.filter((r) => r.method === "POST" && r.path === "/api/operator/message" && /"kind":"answer"/.test(r.body ?? ""));
const radio = (tab: Tab, label: string, scope = ".question-dock-card") => tab.find(`${scope} .question-dock-option`, (o) => o.querySelector("b")!.firstChild!.textContent === label);
/** The dock waits on the session's control state; options are held until it is ready. */
const ready = (tab: Tab) => tab.find(".question-dock-card .question-dock-option", (o) => !o.hasAttribute("disabled"));
const checked = (tab: Tab, scope = ".question-dock-card") => tab.$$(`${scope} .question-dock-option[aria-checked=true] b`).map((b) => b.firstChild!.textContent);

// Scenario: the dock pages through the open asks and stays on its question when a new one arrives
//   Given one open ask   Then the dock reads "Question 1 of 1" with no pager and the strip "1 question"
//   When a second ask opens   Then "Question 1 of 2" on the same question (negative control: jumping to the new ask)
//   When Next is clicked   Then the second ask with its own suggested pick; Answer sends its label
test("M3-dock-pager: the dock counts and pages the open asks, keeps its question when one arrives, and answers the shown one", { timeout: 180_000 }, async (t) => {
	const d = await start(t);
	const tab = await openTab(t, d.port, CHAT, new Map(), undefined, {}, true);
	browserShims(t, tab);
	const state = () => [texts(tab, ".question-dock-card .question-dock-count")[0], tab.$(".question-dock-question")?.textContent, texts(tab, ".question-dock-strip .question-dock-count")[0],
		!!tab.$("[aria-label='Next question']")];
	assert.deepEqual(await until(state, (s) => s[0] !== undefined, "the dock"), ["Question 1 of 1", QUESTION, "1 question", false], "one ask: no pager");
	new OperatorAsks(join(d.stateDir, "operator", "asks.jsonl")).open({ project: "picp", question: "Second?", recommendation: "Yes",
		options: [{ label: "No", consequence: "Stops" }, { label: "Yes", consequence: "Goes ahead" }] });
	tab.refresh();
	assert.deepEqual(await until(state, (s) => s[0] === "Question 1 of 2", "the second ask's count"), ["Question 1 of 2", QUESTION, "2 questions", true], "a new ask only moves the count");
	tab.click(tab.$$(".question-dock-actions .question-dock-link").find((b) => b.textContent === "Next question")!);
	await until(() => tab.$(".question-dock-question")?.textContent, (q) => q === "Second?", "the second question");
	assert.deepEqual([checked(tab), tab.$(".question-dock-send")!.textContent, !!tab.$("[aria-label='Previous question']:not([disabled])")], [["Yes"], "Answer “Yes”", true], "its own suggested pick");
	const min = () => tab.$(".question-dock")!.classList.contains("question-dock-min");
	tab.click(tab.$("[aria-label='Minimize questions']")!);
	await until(min, (m) => m, "minimized to the strip");
	tab.click(tab.$(".question-dock-strip .question-dock-open")!);
	await until(min, (m) => !m, "the strip's Answer expands it from 900 px");
	await ready(tab);
	tab.click(tab.$(".question-dock-send")!);
	await until(() => answers(tab).length, (n) => n > 0, "the answer request");
	assert.deepEqual(answers(tab).map((r) => JSON.parse(r.body!).label), ["Yes"], "the shown ask's picked option answers");
});

// Scenario: a minimized dock stays minimized across reloads until a new ask arrives (dc-20261212034651-a904e4d7)
//   Given one open ask, minimized   When the page reloads   Then still minimized (the defect: every reload expanded it)
//   When a second ask opens and the page reloads   Then expanded
//   When minimized again, the second ask withdrawn and the page reloaded   Then still minimized
test("M3-dock-min-persist: the minimized dock survives a reload; only a new ask's id expands it, a removed ask never does", { timeout: 180_000 }, async (t) => {
	const d = await start(t);
	let tab = await openTab(t, d.port, CHAT, new Map(), undefined, {}, true);
	const state = () => [texts(tab, ".question-dock-strip .question-dock-count")[0], tab.$(".question-dock")?.classList.contains("question-dock-min")];
	assert.deepEqual(await until(state, (s) => s[0] !== undefined, "the dock"), ["1 question", false], "a fresh dock opens expanded");
	tab.click(tab.$("[aria-label='Minimize questions']")!);
	await until(state, (s) => s[1] === true, "minimized");
	tab = await tab.reopen();
	assert.deepEqual(await until(state, (s) => s[0] !== undefined, "the reloaded dock"), ["1 question", true], "a reload keeps it minimized");
	const asks = new OperatorAsks(join(d.stateDir, "operator", "asks.jsonl"));
	const { id } = asks.open({ project: "picp", question: "Second?", recommendation: "Yes", options: [{ label: "No", consequence: "Stops" }, { label: "Yes", consequence: "Goes ahead" }] });
	tab = await tab.reopen();
	assert.deepEqual(await until(state, (s) => s[0] !== undefined, "the dock with a new ask"), ["2 questions", false], "a new ask's id expands it");
	tab.click(tab.$("[aria-label='Minimize questions']")!);
	await until(state, (s) => s[1] === true, "minimized with both asks");
	asks.withdraw(id, "no longer needed");
	tab = await tab.reopen();
	assert.deepEqual(await until(state, (s) => s[0] !== undefined, "the dock after the removal"), ["1 question", true], "a removed ask never expands it");
});

// Scenario: a chat with no recorded session id minimizes its dock for this view only (cp-v4-findings-yshm)
//   Given an open ask and no operator session file   When the dock is minimized   Then no `cp-dock-min:` key is stored
//   Negative control: keying on the missing id writes `cp-dock-min:undefined`, shared by every id-less chat.
test("M3-dock-min-idless: an id-less chat's minimized dock writes no storage key", { timeout: 180_000 }, async (t) => {
	const d = await dashboard(t, { at: new Date(NOON).toISOString(), seed: (stateDir: string, home: string) => {
		seed(stateDir, home);
		writeFileSync(operatorSessionsFile(join(stateDir, "sessions")), "");
	} });
	const tab = await openTab(t, d.port, CHAT, new Map(), undefined, {}, true);
	const min = () => tab.$(".question-dock")?.classList.contains("question-dock-min");
	await until(() => tab.$("[aria-label='Minimize questions']"), (b) => !!b, "the dock");
	tab.click(tab.$("[aria-label='Minimize questions']")!);
	await until(min, (m) => m === true, "minimized");
	assert.deepEqual([...tab.storage.keys()].filter((k) => k.startsWith("cp-dock-min:")), [], "no per-session key without a session id");
});

// Scenario: the dock's title is the sentence that asks; the rest is the muted description (cp-v4-findings-yshm)
//   Given asks with two questions, none, and a lowercase abbreviation   When each is paged to
//   Then the first "?" sentence titles a multi-question ask, the first sentence titles a "?"-less one, and "e.g."
//   before a lowercase word never splits the title
test("M3-dock-split: title and description split on the asking sentence", { timeout: 180_000 }, async (t) => {
	const d = await start(t);
	const asks = new OperatorAsks(join(d.stateDir, "operator", "asks.jsonl"));
	const options = [{ label: "Yes", consequence: "Goes ahead" }, { label: "No", consequence: "Stops" }];
	for (const question of ["Merge now? Or hold it? CI is green.", "Pick the release branch. CI is green on both.", "Ship the fix e.g. today? The review is done."]) {
		asks.open({ project: "picp", question, recommendation: "Yes", options });
	}
	const tab = await openTab(t, d.port, CHAT, new Map(), undefined, {}, true);
	const shown = () => [tab.$(".question-dock-question")?.textContent, tab.$(".question-dock-card .question-dock-description")?.textContent ?? null];
	assert.deepEqual(await until(shown, (s) => s[0] === QUESTION, "the first ask"), [QUESTION, null], "one sentence: a title, no description");
	const seen = [];
	for (let i = 0; i < 3; i++) {
		const before = shown()[0];
		tab.click(tab.$("[aria-label='Next question']")!);
		seen.push(await until(shown, (s) => s[0] !== before, "the next ask"));
	}
	assert.deepEqual(seen, [["Merge now?", "Or hold it? CI is green."], ["Pick the release branch.", "CI is green on both."],
		["Ship the fix e.g. today?", "The review is done."]], "multi-?, no-? and abbreviation splits");
});

// Scenario: collapsing the dock never strands focus on the strip's "?" count (the blue square around it)
//   Given a focused Minimize   When it is clicked   Then focus moves to the strip's expand twin, and back again
//   Given an unfocused Minimize (a mouse click)   When it is clicked   Then focus stays where it was
//   Given a phone   When the strip's Answer opens the sheet   Then the sheet itself holds focus, not its Close button
test("M3-dock-focus: collapse and expand hand focus to their twin; the phone sheet focuses itself", { timeout: 180_000 }, async (t) => {
	const d = await start(t);
	const tab = await openTab(t, d.port, CHAT, new Map(), undefined, {}, true);
	const focused = browserShims(t, tab);
	const min = () => tab.$(".question-dock")?.classList.contains("question-dock-min");
	await until(() => tab.$("[aria-label='Minimize questions']"), (b) => !!b, "the dock");
	(tab.$("[aria-label='Minimize questions']") as unknown as HTMLElement).focus();
	tab.click(tab.$("[aria-label='Minimize questions']")!);
	await until(() => focused(), (f) => f === tab.$(".question-dock-expand"), "focus on the expand button");
	tab.click(tab.$(".question-dock-expand")!);
	await until(() => focused(), (f) => f === tab.$("[aria-label='Minimize questions']"), "focus back on Minimize");
	tab.document.body.focus();
	tab.click(tab.$("[aria-label='Minimize questions']")!);
	await until(min, (m) => m === true, "minimized by a mouse click");
	assert.equal(focused(), tab.document.body, "a mouse click moves no focus");
	const phone = await openTab(t, d.port, CHAT);
	const phoneFocused = browserShims(t, phone);
	await until(() => phone.$(".question-dock-strip .question-dock-open"), (b) => !!b, "the phone strip");
	phone.click(phone.$(".question-dock-strip .question-dock-open")!);
	await until(() => phone.$("dialog.question-sheet[open]"), (s) => !!s, "the sheet");
	assert.equal(phoneFocused(), phone.$("dialog.question-sheet"), "the sheet holds focus, so Close shows no ring");
});

// Scenario: the dock sends one answer, never two; number keys pick only inside the dock; Enter answers its own option
//   Given an open ask in the dock   When "2" is pressed on an option   Then Hold is picked
//   And a "1" typed in the composer picks nothing; "1" in the dock picks Merge now again
//   When Enter is pressed on Hold, then Answer is clicked, before a re-render   Then one answer posts, labelled Hold
test("M3-dock-answer: number keys pick inside the dock only; Enter on an option answers that option once, never the earlier pick", { timeout: 180_000 }, async (t) => {
	const d = await start(t);
	const tab = await openTab(t, d.port, CHAT, new Map(), undefined, {}, true);
	browserShims(t, tab);
	await ready(tab);
	const merge = await radio(tab, "Merge now");
	assert.deepEqual(checked(tab), ["Merge now"], "the suggested option starts picked");
	tab.key(merge, "2");
	await until(() => checked(tab), (c) => c[0] === "Hold", "the 2 key");
	// Negative control: a dock listener on the window would pick Merge now from the composer's keystroke.
	tab.key(await tab.find(".operator-composer textarea"), "1");
	await new Promise((done) => setTimeout(done, 50));
	assert.deepEqual([checked(tab), tab.$(".question-dock-send")!.textContent], [["Hold"], "Answer “Hold”"], "the composer's keys never pick");
	tab.key(merge, "1");
	await until(() => checked(tab), (c) => c[0] === "Merge now", "the 1 key in the dock");
	// Enter on Hold, then Answer (still "Merge now"), both before a re-render; linkedom fires a disabled button's
	// listener too. Negative controls: Enter sending the earlier pick posts Merge now; no in-flight guard posts two.
	const send = tab.$(".question-dock-send")!;
	assert.equal(tab.key(await radio(tab, "Hold"), "Enter").defaultPrevented, true, "Enter on an option is the dock's");
	tab.click(send);
	await until(() => answers(tab).length, (n) => n > 0, "the answer request");
	await new Promise((done) => setTimeout(done, 200));
	const held = [...tab.$$(".question-dock-card .question-dock-option"), send].every((b) => b.hasAttribute("disabled"));
	assert.deepEqual([answers(tab).map((r) => JSON.parse(r.body!).label), held], [["Hold"], true], "one answer, the focused option's own; every option held");
	assert.match(tab.$(".question-dock-card [role=status]")?.textContent ?? "", /the options close when the session records/, "the dock says it is on its way");
});

// Scenario: the question dock is the one place in the chat to answer an open ask (Apple v2 reverses "no inline panel")
//   Given an open ask carded in the operator chat   When the chat opens on a phone and from 900 px
//   Then the transcript keeps one "Waiting for you" line and no option chips; the Context card has no options
//   When the dock shows its context and Hold is answered   Then the session receives "<ask-id>: Hold"
test("M3-dock-sole-answer: the dock is the sole answer surface; the transcript has no option chips and the Context card no options", { timeout: 180_000 }, async (t) => {
	const d = await dashboard(t, { at: new Date(NOON).toISOString(), seed: (stateDir: string, home: string) => seed(stateDir, home) });
	const session = await operatorSession(t, d.stateDir);
	const [ask] = new OperatorAsks(join(d.stateDir, "operator", "asks.jsonl")).open();
	// Chips were buttons labelled with the ask's options under its bubble; negative control: restoring them fails here.
	const transcript = (tab: Tab) => [tab.$$(".session-transcript .session-pinned, .session-transcript .decision-card").length,
		tab.$$(".session-transcript button").filter((b) => ["Merge now", "Hold"].includes(b.textContent!)).length, texts(tab, ".session-transcript .session-ask-pointer"),
		tab.$$(".workspace-context [role=radio]").length];
	const phone = await openTab(t, d.port, CHAT);
	await phone.waitText(/REPLY-CARD/);
	assert.deepEqual(transcript(phone), [0, 0, ["Waiting for you"], 0], "phone: one waiting line, no chips");
	assert.deepEqual(texts(phone, ".question-dock-strip .question-dock-count, .question-dock-strip .question-dock-strip-text"), ["1 question", QUESTION], "phone: the dock strip");
	phone.close();
	const tab = await openTab(t, d.port, CHAT, new Map(), undefined, {}, true);
	browserShims(t, tab);
	await tab.waitText(/REPLY-CARD/);
	await openContext(tab);
	assert.deepEqual(transcript(tab), [0, 0, ["Waiting for you"], 0], "desktop: one waiting line, no chips, no options in Context");
	const card = tab.$(".question-dock-card")!;
	assert.deepEqual([card.querySelector(".question-dock-question")!.textContent, /^picp · \d\d:\d\d$/.test(card.querySelector(".question-dock-meta")!.textContent!),
		tab.$$(".question-dock-card .question-dock-option").map((o) => [o.querySelector("b")!.textContent, o.querySelector(".question-dock-option-text")!.lastChild!.textContent, o.querySelector("kbd")!.textContent]),
		!!tab.$(".question-dock-context")], [QUESTION, true, [["Merge nowSuggested", "Lands on green CI", "1"], ["Hold", "Waits for a review", "2"]], false],
		"the question, its project and time, numbered options with the suggested one; context folded");
	tab.click(tab.$$(".question-dock-card .question-dock-link").find((b) => b.textContent === "Show context")!);
	assert.deepEqual(await until(() => texts(tab, ".question-dock-context li"), (l) => l.length > 0, "the context"), CONTEXT.split("\n"), "Show context: one bullet a line");
	await ready(tab);
	tab.click(await radio(tab, "Hold"));
	tab.click(await tab.find(".question-dock-send", (b) => b.textContent === "Answer “Hold”"));
	const [text] = (await until(() => session.injected, (rows) => rows.length > 0, "the injected answer")).at(-1)!;
	assert.match(text, new RegExp(`^${ask!.id}: Hold\\n\\n\\[cp-dashboard dc-.* — from the dashboard; ask=${ask!.id}\\]$`), "the same ask-id: label dashboard message");
});

const ctrlEnter = (tab: Tab, el: Element) => {
	const event = new (tab.globals.Event as typeof Event)("keydown", { bubbles: true, cancelable: true });
	Object.defineProperties(event, { key: { value: "Enter" }, ctrlKey: { value: true } });
	el.dispatchEvent(event);
};
const replies = (tab: Tab) => tab.requests.filter((r) => r.method === "POST" && r.path === "/api/operator/message" && /"kind":"message"/.test(r.body ?? ""));
const held = (tab: Tab) => tab.$$(".question-dock-option, .question-dock-own").every((b) => b.hasAttribute("disabled"));

// Scenario: the dock's "Or type your own answer" sends a typed reply tied to its ask, from a centered modal
//   Given an open ask in the dock   When "Or type your own answer" opens the modal and only blanks are typed
//   Then Send is refused; Escape with text asks first and a declined confirm keeps the modal and the inspector
//   When Ctrl+Enter sends a two-line reply   Then one message posts "<ask-id>: <text>", the modal closes, dock locks
test("M3-dock-other: own answer opens a modal; blanks never send, Escape confirms, Ctrl+Enter sends the reply and locks the dock", { timeout: 180_000 }, async (t) => {
	const d = await dashboard(t, { at: new Date(NOON).toISOString(), seed: (stateDir: string, home: string) => seed(stateDir, home) });
	const session = await operatorSession(t, d.stateDir);
	const [ask] = new OperatorAsks(join(d.stateDir, "operator", "asks.jsonl")).open();
	const tab = await openTab(t, d.port, CHAT, new Map(), undefined, {}, true);
	const focused = browserShims(t, tab);
	await openContext(tab);
	tab.click(await tab.find(".question-dock-card .question-dock-own", (b) => !b.hasAttribute("disabled")));
	const modal = await tab.find("dialog.ask-other[open]");
	const field = modal.querySelector("textarea")!, send = () => modal.querySelector(".ask-other-send")!;
	assert.deepEqual([modal.querySelector("h2")!.textContent, focused() === field, tab.$$(".question-dock-option").length], [QUESTION, true, 2],
		"the ask's question heads a modal, its textarea focused; the options are unchanged");
	// Negative control: a dock key listener that ignored the modal would pick Hold from this keystroke.
	tab.key(field, "2");
	assert.deepEqual(checked(tab), ["Merge now"], "typing in the modal never picks");
	tab.type(field, "  \n ");
	await new Promise((done) => setTimeout(done, 50));
	ctrlEnter(tab, field);
	tab.click(send());
	await new Promise((done) => setTimeout(done, 200));
	assert.deepEqual([send().hasAttribute("disabled"), replies(tab).length], [true, 0], "a blank reply cannot be sent");
	tab.type(field, "Hold until Friday\nthen merge");
	await until(() => send().hasAttribute("disabled"), (off) => !off, "Send enabled by the text");
	tab.decline();
	assert.equal(tab.key(field, "Escape").defaultPrevented, true);
	// Negative control: an Escape that reached the chat's own handler would close the inspector behind the modal.
	assert.deepEqual([tab.confirms, !!tab.$("dialog.ask-other[open]"), !!tab.$("aside.workspace-context")], [["Discard this answer?"], true, true],
		"Escape with text asks first; declined, the modal and the inspector stay");
	ctrlEnter(tab, field);
	await until(() => replies(tab).length, (n) => n > 0, "the reply request");
	await until(() => tab.$("dialog.ask-other"), (el) => el === null, "the modal to close on send");
	assert.deepEqual(replies(tab).map((r) => JSON.parse(r.body!).text), [`${ask!.id}: Hold until Friday\nthen merge`], "one reply, tied to its ask");
	await new Promise((done) => setTimeout(done, 200));
	assert.equal(held(tab), true, "the options and the own answer lock as an Answer click does");
	const [text] = (await until(() => session.injected, (rows) => rows.length > 0, "the injected reply")).at(-1)!;
	assert.match(text, new RegExp(`^${ask!.id}: Hold until Friday\\nthen merge\\n\\n\\[cp-dashboard dc-.* — from the dashboard\\]$`));
});

// Scenario: on a phone the dock's strip opens the question sheet; a failed reply re-enables it and keeps the text
//   Given a phone and a session whose handoff fails   When the strip's Answer opens the sheet, the modal over it
//   Then the textarea has focus and an empty Escape closes only the modal, focus back on its button
//   When a reply is sent and fails   Then the sheet shows the failure, re-enables, and the modal reopens with the text
//   When Escape closes the sheet   Then focus is back on the strip's Answer
test("M3-dock-sheet-failed: the phone strip opens the question sheet; the modal stacks over it; a failed reply re-enables and keeps its text", { timeout: 180_000 }, async (t) => {
	const d = await dashboard(t, { at: new Date(NOON).toISOString(), seed: (stateDir: string, home: string) => seed(stateDir, home) });
	await operatorSession(t, d.stateDir, () => true, { inject: () => { throw new Error("FIXTURE-HANDOFF-DOWN"); } });
	const tab = await openTab(t, d.port, CHAT);
	const focused = browserShims(t, tab);
	const open = await tab.find(".question-dock-strip .question-dock-open") as unknown as HTMLElement;
	open.focus();
	tab.click(open);
	assert.equal(tab.key(await tab.find("dialog.question-sheet[open]"), "Escape").defaultPrevented, true);
	await until(() => tab.$("dialog.question-sheet"), (el) => el === null, "Escape to close the sheet");
	assert.ok(focused() === open, "focus returns to the strip's Answer");
	tab.click(open);
	const sheet = await tab.find("dialog.question-sheet[open]");
	assert.deepEqual([sheet.getAttribute("aria-label"), sheet.querySelector("h2")!.textContent, sheet.querySelector(".question-sheet-send")!.textContent, !!sheet.querySelector(".question-sheet-next")],
		["Question 1 of 1", QUESTION, "Answer “Merge now”", false], "the sheet: its count, the question, the picked answer, no up next");
	const other = sheet.querySelector(".question-dock-own") as unknown as HTMLElement;
	other.focus();
	tab.click(other);
	const modal = await tab.find("dialog.question-sheet[open] dialog.ask-other[open]");
	assert.ok(focused() === modal.querySelector("textarea"), "the modal over the sheet takes focus");
	tab.key(modal.querySelector("textarea")!, "Escape");
	await until(() => tab.$("dialog.ask-other"), (el) => el === null, "an empty Escape to close the modal");
	assert.deepEqual([!!tab.$("dialog.question-sheet[open]"), focused() === other, tab.confirms], [true, true, []], "only the modal closed; nothing to confirm");
	tab.click(other);
	tab.type((await tab.find("dialog.ask-other[open] textarea")), "KEEP-THIS-REPLY");
	tab.click(await tab.find("dialog.ask-other .ask-other-send", (b) => !b.hasAttribute("disabled")));
	await until(() => tab.$("dialog.question-sheet [role=alert]")?.textContent ?? "", (s) => /FIXTURE-HANDOFF-DOWN/.test(s), "the failure line");
	await until(() => held(tab), (h) => !h, "the sheet to re-enable");
	assert.equal(replies(tab).length, 1);
	tab.click(tab.$("dialog.question-sheet .question-dock-own")!);
	const reopened = await tab.find("dialog.ask-other[open] textarea") as unknown as { value: string };
	assert.equal(reopened.value, "KEEP-THIS-REPLY", "the typed text survives the failure");
});

test("M3-dock-history: a context-less ask reads not recorded; on an older session file its options refuse", { timeout: 180_000 }, async (t) => {
	const d = await start(t, null);
	const tab = await openTab(t, d.port, CHAT, new Map(), undefined, {}, true);
	browserShims(t, tab);
	await tab.find(".question-dock-option", (o) => !o.hasAttribute("disabled"));
	assert.deepEqual([tab.$(".question-dock-card .question-dock-why")?.textContent, texts(tab, ".question-dock-card .question-dock-link"), !!tab.$(".question-dock-history")],
		["Context not recorded", [], false], "no recorded context: said so, no disclosure; the current file answers");
	const next = join(d.home, "pi-sessions", "next.jsonl");
	writeFileSync(next, `${JSON.stringify({ type: "message", timestamp: iso(1), message: { role: "assistant", content: [{ type: "text", text: "NEXT-FILE" }] } })}\n`);
	appendFileSync(operatorSessionsFile(join(d.stateDir, "sessions")), `${JSON.stringify({ at: iso(1), session_file: next })}\n`);
	tab.go(`${CHAT}&session=chat.jsonl`);
	await tab.waitText(/Historical transcript/);
	await tab.find(".question-dock-history");
	// An older file never answers the live ask. Negative control: dropping `!current` picks Hold and posts it.
	tab.click(await radio(tab, "Hold"));
	tab.click(tab.$(".question-dock-send")!);
	await new Promise((done) => setTimeout(done, 200));
	assert.deepEqual([held(tab), checked(tab), tab.$(".question-dock-history")?.textContent, answers(tab).length],
		[true, ["Merge now"], "Open now; answer from the latest transcript, not this older file.", 0], "history: the options refuse, no answer sent");
});

test("M3-context-phone: the context sheet and the Conversations drawer are modal, close on Escape back to their button, keep the selection and drop on leaving", { timeout: 180_000 }, async (t) => {
	const d = await start(t);
	const tab = await openTab(t, d.port, CHAT);
	const focused = browserShims(t, tab);
	await tab.waitText(/REPLY-CARD/);
	tab.type(await tab.find(".operator-composer textarea"), "KEEP-DRAFT");
	const button = await tab.find(".workspace-context-open");
	assert.deepEqual([button.getAttribute("aria-expanded"), !!tab.$(".workspace-context")], ["false", false], "899 px and below: no sheet pops on load");
	// Full match S1 strip: cp-other is live (held, idle) but not working, so only cp-live-t7ah counts.
	// Negative control: counting every live worker again reads "2 working" here.
	// S2 (C1): its compact id and recorded elapsed (frame 6); control: dropping the /api/jobs join leaves "· t7ah".
	assert.deepEqual(await until(() => texts(tab, ".session-strip-count, .session-strip-job"), (s) => s[1] !== "· t7ah", "the elapsed join"),
		["1 working", "· t7ah · 1h 0m"], "an idle worker is not called working");
	tab.click(button);
	await tab.find("dialog.workspace-context-sheet[open]");
	assert.deepEqual([tab.$("aside.workspace-context"), texts(tab, "dialog.workspace-context h3")], [null, ["In flight · 2"]], "phone: the same content in a sheet");
	assert.equal(escape(tab), true);
	await until(() => tab.$("dialog.workspace-context"), (el) => el === null, "Escape to close the sheet");
	assert.ok(focused() === button);
	tab.click(button);
	tab.click(await tab.find("dialog.workspace-context .workspace-context-jobs"));
	await tab.find("dialog.workspace-jobs[open]");
	assert.equal(tab.$("dialog.workspace-context"), null, "All jobs replaces the sheet");
	assert.equal(escape(tab), true);
	await until(() => tab.$("dialog.workspace-jobs"), (el) => el === null, "Escape to close the drawer");
	assert.ok(focused() === button, "focus returns to the sheet's opener");

	await pick(tab, "atlas");
	const conversations = await tab.find(".session-bar .workspace-sessions-open");
	tab.click(conversations);
	await tab.find("dialog.workspace-sessions[open]");
	assert.deepEqual([...texts(tab, ".workspace-sessions .session-choice strong"), ...tab.$$(".workspace-sessions .shell-fleet-row").map((a) => a.getAttribute("title"))],
		["Operator", "CP parent", "cp-live-t7ah", "cp-other"], "current session, then the Fleet by group");
	assert.deepEqual([!!tab.$(".workspace-sessions-head h2"), !!tab.$(".workspace-sessions-head .shell-rail-search"), tab.$$('.workspace-sessions nav[aria-label="Drawer primary"] a').map((a) => a.getAttribute("href"))],
		[false, true, ["#sessions", "#jobs", "#more"]], "Full match S1: the rail's chrome replaces the Conversations title row");
	assert.deepEqual(texts(tab, ".workspace-sessions-list h2"), ["Fleet2 running"]);
	assert.equal(tab.$('.workspace-sessions .session-choice[aria-current="page"]')!.getAttribute("href"), "#sessions?view=you&project=atlas", "the current session keeps the selection");
	// The drawer carries the sidebar's project rows, atlas current; negative control: the retired thread rail.
	assert.deepEqual([texts(tab, ".workspace-sessions .project-row"), tab.$('.workspace-sessions .project-row[aria-current="page"]')?.textContent, /New thread/.test(tab.$("dialog.workspace-sessions")!.textContent!)],
		[["#All projects", "#atlas"], "#atlas", false], "the drawer carries the project rows: no session project, the selection kept");
	assert.equal(escape(tab), true);
	await until(() => tab.$("dialog.workspace-sessions"), (el) => el === null, "Escape to close Conversations");
	// The v2 bar is ‹ and ⊙ only (X6): Conversations is a ⊙ sheet row, so focus returns to ⊙.
	assert.ok(focused() === tab.$(".session-bar details.session-menu-sheet > summary"));
	// The ⊙ sheet's Context row opens the context sheet; Escape hands focus back to ⊙ (control: no fromSheet fails).
	const contextRow = await tab.find(".session-bar .workspace-context-row");
	(contextRow as HTMLElement).focus(); // a real tap focuses the row first
	tab.click(contextRow);
	await tab.find("dialog.workspace-context-sheet[open]");
	assert.equal(contextRow.getAttribute("aria-expanded"), "true", "the row reports its open sheet");
	assert.equal(escape(tab), true);
	await until(() => tab.$("dialog.workspace-context"), (el) => el === null, "Escape to close the row's sheet");
	assert.ok(focused() === tab.$(".session-bar details.session-menu-sheet > summary"), "focus returns to ⊙");
	tab.click(conversations);
	const worker = await tab.find('.workspace-sessions .shell-fleet-row[title="cp-live-t7ah"]');
	tab.click(worker);
	await until(() => tab.$("dialog.workspace-sessions"), (el) => el === null, "a followed link closes the drawer");

	tab.click(button);
	await tab.find("dialog.workspace-context[open]");
	// The operator starts a new session file while the sheet is open: the refreshed chat drops it (same mount, no route).
	const next = join(d.home, "pi-sessions", "next.jsonl");
	writeFileSync(next, "");
	appendFileSync(operatorSessionsFile(join(d.stateDir, "sessions")), `${JSON.stringify({ at: iso(1), session_file: next })}\n`);
	tab.refresh();
	await until(() => tab.$("dialog"), (el) => el === null, "a new session file to drop the sheet");
	tab.click(button);
	await tab.find("dialog.workspace-context[open]");
	tab.go(worker.getAttribute("href")!);
	await until(() => tab.$(".workspace-context-open"), (el) => el === null, "the worker's session");
	assert.deepEqual([tab.$("dialog"), tab.$(".workspace-sessions-open")], [null, null], "no chat surface outside the operator chat");
	tab.go(`${CHAT}&project=atlas`);
	await tab.find(".workspace-context-open");
	await until(() => (tab.$(".operator-composer textarea") as unknown as { value: string } | null)?.value, (v) => v === "KEEP-DRAFT", "the draft restored");
	assert.equal(tab.$("dialog"), null, "back in the chat no surface is left from before");
	assert.equal((tab.$(".operator-composer textarea") as unknown as { value: string }).value, "KEEP-DRAFT", "the draft survives");
	// Apple v2 screen 15: the bar's back opens the Sessions list over this chat (view and selection kept); the drawer
	// stays. Negative control: a back without `view`, or `list` in the screen's key, remounts (a new panel node).
	const back = tab.$(".session-bar .session-bar-icon[aria-label='Back to Sessions']")!, panel = tab.$(".session-panel");
	assert.equal(back.getAttribute("href"), `${CHAT}&project=atlas&list=1`);
	tab.go(back.getAttribute("href")!);
	await tab.find(".sessions-listing .sessions-list-op");
	assert.deepEqual([texts(tab, ".sessions-list-project"), texts(tab, ".sessions-list-project[aria-current]"), tab.$(".sessions-list-op")!.getAttribute("href"),
		tab.$(".session-panel") === panel, (tab.$(".operator-composer textarea") as unknown as { value: string }).value],
	[["#All projects", "#atlas"], ["#atlas"], `${CHAT}&project=atlas`, true, "KEEP-DRAFT"], "the list's rows, the pick and Operator's href; the chat kept its mount");
	// The round trip: Operator on the list returns to the same mounted chat.
	tab.go(tab.$(".sessions-list-op")!.getAttribute("href")!);
	await until(() => tab.$(".sessions-listing"), (el) => el === null, "the list to close");
	assert.equal(tab.$(".session-panel"), panel, "list → Operator keeps the chat's mount");
	// The list's Fleet is in-flight only: a failed, exited worker the API still serves gets no row.
	// Negative control: the unfiltered `data.workers` adds its row and reads "3 running".
	const fleet = join(d.home, LAYOUT.fleetFile), jobs = JSON.parse(readFileSync(fleet, "utf8")).jobs;
	writeFileSync(fleet, JSON.stringify({ jobs: [...jobs, { job_id: "cp-exited-q9zz", project: "atlas", kind: "ship", phase: "failed" }] }));
	mkdirSync(join(d.home, LAYOUT.runs, "cp-exited-q9zz"), { recursive: true });
	writeFileSync(join(d.home, LAYOUT.runs, "cp-exited-q9zz/status.json"), JSON.stringify({ phase: "exited" }));
	assert.ok(((await d.get("/api/sessions?view=you")).body as { workers: { id: string }[] }).workers.some((w) => w.id === "cp-exited-q9zz"), "served");
	tab.refresh();
	tab.go(`${CHAT}&project=atlas&list=1`);
	await until(() => tab.$$(".sessions-listing .sessions-list-section:last-child h2").map((h) => h.textContent), (h) => h[0] === "Fleet2 running", "the list's Fleet");
	assert.deepEqual(texts(tab, ".sessions-list-section:last-child .sessions-list-row code"), ["cp-other", "cp-live-t7ah"], "no row for cp-exited-q9zz");
	// Regression (#980): from a composer link the back kept draft, ref and append, so the list → chat trip refilled the
	// composer. Negative control: without withList's delete the href carries `draft=ONCE`.
	tab.go(`${CHAT}&project=atlas&draft=ONCE&ref=%7B%7D&append=1`);
	await until(() => tab.$(".sessions-listing"), (el) => el === null, "the chat from the composer link");
	assert.equal(tab.$(".session-bar .session-bar-icon[aria-label='Back to Sessions']")?.getAttribute("href"), `${CHAT}&project=atlas&list=1`,
		"the back drops the one-shot draft, ref and append");
});

test("M3-context-css: phone sheet and 317 px drawer; inspector over the chat from 900 px, a 340 px column from 1280 px", { timeout: 120_000 }, async (t) => {
	const d = await start(t);
	const css = (await d.get(String(/<link rel="stylesheet" href="([^"]+)"/.exec((await d.get("/")).text)?.[1]))).text;
	const rule = (sheet: string, selector: string) => [...sheet.matchAll(/(?<=^|[{}])([^{}@]+)\{([^{}]*)\}/g)].filter((m) => m[1] === selector).map((m) => m[2]).join(";");
	const split = css.indexOf("@media(min-width:900px){.workspace-jobs{inset"), wide = css.indexOf("@media(min-width:1280px){.sessions:has(>.workspace-job)");
	assert.ok(split > 0 && wide > split, "the 900 px switch, then 1280 px");
	const [phone, desktop, beside] = [css.slice(0, split), css.slice(split, wide), css.slice(wide)];
	assert.match(rule(phone, ".workspace-context"), /display:none/, "phone: no inspector");
	assert.match(rule(phone, ".workspace-context-sheet"), /border-radius:18px 18px 0 0/, "phone: a bottom sheet with the design's 18 px radius");
	assert.match(rule(phone, ".workspace-sessions"), /width:min\(317px,calc\(100% - 44px\)\)/, "phone: the design's 317 px left drawer");
	const row = css.indexOf(".session-choice{display:grid"), depth = (at: number) => css.slice(0, at).split("{").length - css.slice(0, at).split("}").length;
	assert.deepEqual([row > 0, depth(row)], [true, 0], "chat rows styled outside the desktop sidebar's media query");
	assert.match(rule(desktop, "aside.workspace-context"), /position:absolute;.*width:min\(340px,100%\)/, "under 1280 px the inspector covers the chat's edge");
	assert.match(rule(beside, ".sessions:has(>aside.workspace-context)"), /grid-template-columns:var\(--sidebar-width,260px\) minmax\(0,1fr\) 340px/, "from 1280 px a 340 px column");
});
