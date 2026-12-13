/**
 * Find in transcript (chat-compare board item 01) through `bin/cp-view` on a scratch home and the served app in its
 * linkedom tab: the operator chat and a job's Transcript tab. Linkedom has no layout, so the scroll box's size and
 * overflow are stubbed on the transcript element; matching, folds, keys and scope are the app's own.
 */
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { LAYOUT } from "../../src/contracts.ts";
import { operatorSessionsFile } from "../../src/viewer/operator-sessions.ts";
import { jsonl, write } from "../harness/conversations.ts";
import { activityOn, browserShims, dashboard, openTab, type Tab, until } from "../harness/dashboard.ts";

process.env.TZ = "UTC";
const DAY = new Date().toISOString().slice(0, 10);
const at = (hm: string) => `${DAY}T${hm}:00.000Z`;
const say = (hm: string, role: string, text: string) => ({ type: "message", timestamp: at(hm), message: { role, content: [{ type: "text", text }] } });
const CHAT = "#sessions?view=you&transcript=1";

/** A Ctrl/⌘ chord on the window, as Shell listens; true when the page claimed it. */
function chord(tab: Tab, key: string) {
	const event = new tab.window.Event("keydown", { bubbles: true, cancelable: true });
	Object.assign(event, { key, ctrlKey: true });
	tab.window.dispatchEvent(event);
	return event.defaultPrevented;
}
function press(tab: Tab, el: Element, key: string, shiftKey = false) {
	const event = new tab.window.Event("keydown", { bubbles: true, cancelable: true });
	Object.defineProperties(event, { key: { value: key }, shiftKey: { value: shiftKey }, isComposing: { value: false } });
	el.dispatchEvent(event);
}
const status = (tab: Tab) => tab.$(".find-status")?.textContent ?? null;
const input = (tab: Tab) => tab.$(".find-bar input")!;
const settle = () => new Promise((done) => setTimeout(done, 50));
/** Types `term` into the open find bar and waits for its status. */
async function search(tab: Tab, term: string, expect: RegExp) {
	tab.type(input(tab), term);
	return until(() => status(tab), (s) => expect.test(s ?? ""), `${expect} after typing ${term}`);
}
/** Gives `el` a scroll box (linkedom has no layout) and records every scrollIntoView with its options. */
function layout(tab: Tab, el: Element, reduced = false) {
	Object.defineProperties(el, { scrollHeight: { value: 5000 }, clientHeight: { value: 800 } });
	(el as unknown as { scrollTop: number }).scrollTop = 0;
	tab.globals.getComputedStyle = (node: Element) => ({ overflowY: node === el ? "auto" : "visible" });
	tab.globals.matchMedia = (query: string) => ({ matches: reduced && /prefers-reduced-motion/.test(query), addEventListener() {}, removeEventListener() {} });
	const scrolled: [string | null, string][] = [];
	tab.window.HTMLElement.prototype.scrollIntoView = function (this: Element, options: { behavior: string }) { scrolled.push([this.getAttribute("data-find-id"), options?.behavior]); };
	return scrolled;
}

function seedChat(stateDir: string, home: string) {
	const file = join(home, "pi-sessions", "chat.jsonl");
	write(file, jsonl([
		say("14:00", "user", "[picp] Set the TIMEOUT to 30 minutes"),
		say("14:01", "assistant", "Agreed.\nDetails:\nThe TIMEOUT stays at 30 minutes for every job."),
		{ type: "custom_message", timestamp: at("14:02"), customType: "cp-bridge", display: true, content: "[cp-bridge wake job=cp-xrhq receipt=owner_observed]\nWAKE-ONLY TIMEOUT relay\nsecond line" },
		say("14:03", "user", "[atlas] atlas TIMEOUT is separate"),
		say("14:04", "assistant", "TIMEOUT recorded."),
	]));
	write(operatorSessionsFile(join(stateDir, "sessions")), jsonl([{ at: at("13:00"), session_file: file }]));
	write(join(stateDir, "fleet.json"), { jobs: [{ job_id: "cp-xrhq", project: "picp", phase: "held" }] });
	write(join(dirname(stateDir), "data", "projects.json"), { projects: [{ name: "picp" }, { name: "atlas" }] });
	for (const name of ["picp", "atlas"]) mkdirSync(join(dirname(stateDir), "projects", name), { recursive: true });
}

// Scenario: find a message in the operator chat
//   Given a chat whose reply folds TIMEOUT under Details and a wake-up behind Show wake-ups (off)
//   When Ctrl+F, TIMEOUT, Enter, Shift+Enter and Esc   Then "n of 4 · loaded entries", the fold opens for its match
//   only, the hidden wake is never a match but is named, Esc restores folds and scroll, reduced motion never animates
test("find-in-transcript chat: loaded entries only, folded matches open, wake-ups and other projects are never searched", { timeout: 180_000 }, async (t) => {
	const d = await dashboard(t, { seed: seedChat });
	const tab = await openTab(t, d.port, CHAT, new Map(), undefined, {}, true);
	browserShims(t, tab);
	await tab.waitText(/TIMEOUT recorded/);
	assert.equal(tab.$$(".session-bridge").length, 0, "the wake row is hidden behind Show wake-ups");
	const scroller = tab.$(".session-transcript")!, scrolled = layout(tab, scroller);
	(scroller as unknown as { scrollTop: number }).scrollTop = 1234;
	assert.ok(tab.$(".session-find-open"), "the Session menu offers Find in transcript");
	assert.equal(chord(tab, "f"), true, "Ctrl+F opens find on a transcript");
	await tab.find(".find-bar");
	assert.equal(status(tab), "Find in loaded entries · 1 hidden wake-up not searched");
	await search(tab, "timeout", /^1 of 4 /);
	assert.equal(status(tab), "1 of 4 · loaded entries · 1 hidden wake-up not searched", "case-insensitive; the hidden wake is said, not matched");
	const details = () => tab.$(".md-details") as unknown as { open: boolean };
	assert.notEqual(details().open, true, "the Details fold starts closed");
	press(tab, input(tab), "Enter");
	await until(() => status(tab), (s) => /^2 of 4/.test(s ?? ""), "Enter: next");
	await until(() => details().open, Boolean, "the folded match opens");
	const hit = tab.$("[data-find-hit]")!;
	assert.ok(hit.querySelector(".md-details"), "the current match is the folded reply");
	press(tab, input(tab), "Enter"); press(tab, input(tab), "Enter"); press(tab, input(tab), "Enter");
	await until(() => status(tab), (s) => /^1 of 4/.test(s ?? ""), "Enter wraps past the last");
	press(tab, input(tab), "Enter", true);
	await until(() => status(tab), (s) => /^4 of 4/.test(s ?? ""), "Shift+Enter: previous, wrapping");
	await settle();
	assert.ok(scrolled.length > 0 && scrolled.every(([, behavior]) => behavior === "smooth"), "animated scroll by default");
	assert.ok(scrolled.every(([id]) => id !== null), "every scroll lands on an entry");
	assert.equal(tab.$$(".session-bridge").length, 0, "navigation never exposed the hidden wake row");
	(scroller as unknown as { scrollTop: number }).scrollTop = 40;
	press(tab, input(tab), "Escape");
	await until(() => tab.$(".find-bar"), (bar) => bar === null, "Esc closes");
	await settle();
	assert.deepEqual([details().open, tab.$("[data-find-hit]"), (scroller as unknown as { scrollTop: number }).scrollTop], [false, null, 1234], "folds, highlight and scroll restored");

	// Show wake-ups on: the wake is searched, and its folded notice opens on its match. Reduced motion: no animation.
	const awake = await openTab(t, d.port, CHAT, activityOn(), undefined, {}, true);
	browserShims(t, awake);
	await awake.waitText(/TIMEOUT recorded/);
	const reduced = layout(awake, awake.$(".session-transcript")!, true);
	assert.equal(chord(awake, "f"), true);
	await awake.find(".find-bar");
	await search(awake, "WAKE-ONLY", /^1 of 1 · loaded entries$/);
	await awake.find(".session-bridge .session-notice-rest", (rest) => /WAKE-ONLY TIMEOUT relay/.test(rest.textContent ?? ""));
	await settle();
	assert.ok(reduced.length > 0 && reduced.every(([, behavior]) => behavior === "auto"), "prefers-reduced-motion: no animated scroll");

	// A project selection: atlas's message is never searched; the search dialog hands its query over.
	const picp = await openTab(t, d.port, `${CHAT}&project=picp`, new Map(), undefined, {}, true);
	browserShims(t, picp);
	await picp.waitText(/Set the TIMEOUT/);
	picp.click(picp.$(".shell-desktop-search, .shell-search")!);
	picp.type(await picp.find("dialog input"), "TIMEOUT");
	picp.click(await picp.find("dialog .search-find"));
	await until(() => status(picp), (s) => /^1 of 2 · loaded entries$/.test(s ?? ""), "the dialog's query: picp's ask and its reply, never atlas's");
	assert.equal((input(picp) as unknown as { value: string }).value, "TIMEOUT");
	assert.equal(picp.$("dialog"), null, "the search dialog closed");
	await search(picp, "atlas", /^No matches · loaded entries$/);
	assert.doesNotMatch(picp.$(".session-transcript")!.textContent ?? "", /atlas TIMEOUT/, "the other project stays hidden");
	// The bar is open on "atlas": a second hand-off from the dialog replaces its term instead of refocusing the old one.
	picp.click(picp.$(".shell-desktop-search, .shell-search")!);
	picp.type(await picp.find("dialog input"), "Set the");
	picp.click(await picp.find("dialog .search-find"));
	await until(() => status(picp), (s) => /^1 of 1 · loaded entries$/.test(s ?? ""), "the open bar adopts the dialog's new query");
	assert.deepEqual([(input(picp) as unknown as { value: string }).value, picp.$$(".find-bar").length], ["Set the", 1], "one bar, on the new term");
});

// Scenario: an empty chat has nothing to find
//   Given an operator session with no entries yet   When Ctrl+F
//   Then no find bar opens and the chord stays the browser's; the menu offers no Find
test("find-in-transcript empty chat: Ctrl+F is left to the browser", { timeout: 120_000 }, async (t) => {
	const d = await dashboard(t, { seed: (stateDir, home) => {
		const file = join(home, "pi-sessions", "empty.jsonl");
		write(file, jsonl([{ type: "session", version: 3, id: "empty", timestamp: at("13:00"), cwd: home }]));
		write(operatorSessionsFile(join(stateDir, "sessions")), jsonl([{ at: at("13:00"), session_file: file }]));
	} });
	const tab = await openTab(t, d.port, CHAT, new Map(), undefined, {}, true);
	browserShims(t, tab);
	await tab.find(".session-transcript");
	assert.deepEqual([chord(tab, "f"), tab.$(".find-bar"), tab.$(".session-find-open")], [false, null, null], "nothing to find: no bar, no menu row");
});

// Scenario: find in a job's Transcript tab, never a refused one
//   Given a job transcript whose shell output folds past its head, a review and a trailing note
//   When Find, then matches   Then the tool run, its full output, the review and the trailing fold open; Esc folds back
//   And a refused transcript read offers no Find and leaves Ctrl+F to the browser
test("find-in-transcript job: folded tool output, reviews and trailing events open on their match; a refused read has no find", { timeout: 180_000 }, async (t) => {
	const call = (id: string, name: string, args: object) => ({ type: "toolCall", id, name, arguments: args });
	const result = (id: string, name: string, text: string) => ({ type: "message", timestamp: at("12:01"), message: { role: "toolResult", toolCallId: id, toolName: name, content: [{ type: "text", text }] } });
	const bridge = (hm: string, content: string) => ({ type: "custom_message", customType: "cp-bridge", timestamp: at(hm), content });
	const d = await dashboard(t, { seed: (_stateDir, home) => {
		const file = join(home, LAYOUT.state, "sessions/cp-t.jsonl");
		write(file, jsonl([say("12:00", "user", "The brief"),
			{ type: "message", timestamp: at("12:01"), message: { role: "assistant", content: [call("t1", "bash", { command: "npm test" })] } },
			result("t1", "bash", "one\ntwo\nthree\nfour\nDEEP-OUTPUT five"),
			say("12:05", "assistant", "Done."),
			bridge("12:09", "[cp-bridge review-verdict]\nVerdict: pass REVIEW-WORD"),
			bridge("12:10", "TRAILING-WORD notice")]));
		write(join(home, LAYOUT.runs, "cp-t", "status.json"), { session_file: file, model: "anthropic/m" });
		write(join(home, ".pi-command-post/jobs.json"), { jobs: [{ id: "cp-t", title: "cp-t", status: "closed", labels: ["project:demo", "kind:ship"] }] });
		write(join(home, LAYOUT.fleetFile), { jobs: [{ job_id: "cp-t", project: "demo", kind: "ship", phase: "done", dispatched_at: at("11:59"), closed_at: at("12:30") }] });
	} });
	const tab = await d.open("#job/cp-t?tab=transcript");
	browserShims(t, tab);
	const run = () => tab.$(".tool-run-solid button")!;
	await tab.find(".jt-find");
	layout(tab, tab.$(".job-transcript")!);
	tab.click(tab.$(".jt-find")!);
	await tab.find(".find-bar");
	await search(tab, "deep-output", /^1 of 1 · loaded entries$/);
	await until(() => run().getAttribute("aria-expanded"), (v) => v === "true", "the tool run opens on its match");
	await tab.find(".jt-full", (pre) => /DEEP-OUTPUT five/.test(pre.textContent ?? ""));
	await search(tab, "REVIEW-WORD", /^1 of 1/);
	await until(() => (tab.$("details.jt-review") as unknown as { open: boolean }).open, Boolean, "the review fold opens");
	assert.equal(run().getAttribute("aria-expanded"), "false", "the earlier match's run folds back");
	await search(tab, "TRAILING-WORD", /^1 of 1/);
	await until(() => (tab.$("details.jt-trailing") as unknown as { open: boolean }).open, Boolean, "the trailing events open");
	await search(tab, "nowhere", /^No matches · loaded entries$/);
	press(tab, input(tab), "Escape");
	await until(() => tab.$(".find-bar"), (bar) => bar === null, "Esc closes");
	await settle();
	assert.deepEqual(["details.jt-review", "details.jt-trailing"].map((s) => (tab.$(s) as unknown as { open: boolean }).open), [false, false], "opened folds close again");

	const refused = await d.open("#jobs");
	const real = refused.globals.fetch as typeof fetch;
	refused.globals.fetch = (url: string, init?: RequestInit) => /\/transcript$/.test(String(url)) ? Promise.resolve(new Response("{}", { status: 403 })) : real(url, init);
	refused.go("#job/cp-t?tab=transcript");
	await refused.waitText(/Transcript unavailable/);
	assert.deepEqual([refused.$(".jt-find"), chord(refused, "f")], [null, false], "no Find control and Ctrl+F stays the browser's");
});
