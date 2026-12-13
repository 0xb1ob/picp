/**
 * Behavior 19 (P19b): shell search, the Sessions transcript's rollups, chips, links and empty states, and the Files
 * screen, as `bin/cp-view` serves them on a scratch home: real HTTP and the served app in its linkedom tab (DOM, text
 * and served CSS only, no layout or pixels).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { LAYOUT } from "../../src/contracts.ts";
import { operatorSessionsFile } from "../../src/viewer/operator-sessions.ts";
import { type Context, type Json, jsonl, viewer, write } from "../harness/conversations.ts";
import { activityOn, browserShims, operatorSession, type Tab, until } from "../harness/dashboard.ts";

const ledgerFile = (stateDir: string) => join(dirname(stateDir), "jobs.json");
const say = (timestamp: string, m: unknown) => JSON.stringify({ type: "message", timestamp, message: m });
const bridgeNote = (timestamp: string, content: string) => JSON.stringify({ type: "custom_message", timestamp, customType: "cp-bridge", display: true, content });
/** Records `file` as the operator session's pi transcript, as cp-bridge does. */
const record = (stateDir: string, at: string, file: string) => write(operatorSessionsFile(join(stateDir, "sessions")), jsonl([{ at, session_file: file }]));
/** Lets the tab's queued renders (preact's microtask debounce) run. */
const settle = () => new Promise<void>((done) => setImmediate(done));

// ---- search --------------------------------------------------------------------------------------------------------

test("P19-search: the shell's search lists pages, in-flight and landed jobs from /api/overview, filters, and moves by keyboard", { timeout: 120_000 }, async (t) => {
	const merged = new Date().toISOString();
	const d = await viewer(t, { seed: (stateDir) => {
		write(join(stateDir, "fleet.json"), { jobs: [{ job_id: "cp-search", project: "demo", phase: "held" }, { job_id: "cp-wait", project: "demo", phase: "waiting" }, { job_id: "cp-landed", project: "demo", phase: "done", closed_at: merged }] });
		const job = (id: string, title: string, status: string) => ({ id, title, status, labels: ["project:demo", "kind:ship"] });
		write(ledgerFile(stateDir), { jobs: [job("cp-search", "Repair <script>queue</script>", "in_progress"), job("cp-wait", "Parked work", "in_progress"), job("cp-landed", "Landed work", "closed")] });
		write(join(stateDir, "runs/cp-landed/merge.json"), { job_id: "cp-landed", pr_url: "https://github.com/acme/repo/pull/80", merge_commit_sha: "a".repeat(40), merged_at: merged });
	} });
	// Reports hosts the shell: Jobs reads /api/overview itself (Apple v2 slots and asks), which would blur the count.
	const tab = await d.open("#reports", /^\/api\/overview$/);
	const focused = browserShims(t, tab);
	const overview = () => tab.requests.filter((r) => r.path === "/api/overview").length;
	const results = () => tab.$$("dialog a");
	const query = async (value: string) => { tab.type(tab.$("dialog input")!, value); await settle(); };
	const hrefs = () => results().map((a) => a.getAttribute("href"));
	let trigger = await tab.find(".shell-search");
	assert.equal(tab.$("dialog") === null, true, "closed search does not render");
	tab.click(trigger);
	await tab.find("dialog[open]");
	assert.ok(focused() === tab.$("dialog input"), "header search opens a modal dialog with its input focused");
	assert.match(tab.$("dialog")!.textContent!, /Loading/);
	tab.go("#schedules");
	await until(() => tab.$("dialog"), (open) => open === null, "leaving the page to unmount the held search");
	const stale = await tab.find(".shell-search");
	tab.go("#reports");
	trigger = (await until(() => tab.$(".shell-search"), (el) => !!el && el !== stale, "the Reports shell to mount again"))!;
	tab.click(trigger);
	await tab.find("dialog[open]");
	tab.click(tab.$('dialog button[aria-label="Close search"]')!);
	await until(() => tab.$("dialog"), (open) => open === null, "the held search to close");
	tab.click(tab.$(".shell-desktop-search")!);
	(await tab.find("dialog[open]")).dispatchEvent(new tab.window.Event("cancel", { cancelable: true }));
	await until(() => tab.$("dialog"), (open) => open === null, "the held search to cancel");
	tab.click(trigger);
	await tab.find("dialog[open]");
	tab.release();
	await settle();
	assert.deepEqual([/Loading/.test(tab.$("dialog")!.textContent!), hrefs().filter((h) => h?.startsWith("#job/"))], [true, []], "the new search shows only its own Loading: no closed dialog's late jobs fill it");
	assert.doesNotMatch(tab.$("dialog")!.textContent!, /unavailable/, "nor can a closed dialog's aborted read");
	await tab.waitText(/Recently landed/);
	assert.equal(overview(), 1, "close, cancel and unmount abort their held reads: only the open dialog's read is sent");
	assert.equal(results().length, 13, "audit P4 #28: 10 pages, two in-flight jobs and one landed");
	assert.deepEqual(tab.$$("dialog h2").map((h) => h.textContent), ["Go to", "In flight", "Recently landed"]);
	assert.deepEqual(tab.$$(".search-shortcuts .search-items a").map((a) => a.getAttribute("href")), ["#jobs", "#board", "#map", "#sessions", "#stats", "#reports", "#schedules", "#files", "#settings", "#more"], "design shortcut order retains every destination, including More");
	assert.deepEqual([tab.$("dialog input")!.getAttribute("placeholder"), tab.$("dialog input")!.getAttribute("aria-label")], ["Job ID, title or page", "Search job IDs, titles and pages"]);
	for (const [id, phase] of [["cp-search", "held"], ["cp-wait", "waiting"], ["cp-landed", "done"]]) {
		const hit = results().find((a) => a.getAttribute("href") === `#job/${id}`)!;
		assert.deepEqual([!!hit.querySelector(`.job-dot-${phase}[aria-hidden="true"]`), hit.querySelector("svg") === null], [true, true], `${id} uses its phase dot, never a navigation icon`);
	}
	assert.ok(tab.$(".search-shortcuts a svg"), "page shortcuts retain their navigation icons");
	const meta = (id: string) => results().find((a) => a.getAttribute("href") === `#job/${id}`)!.textContent!;
	assert.deepEqual([meta("cp-search"), meta("cp-wait"), meta("cp-landed")].map((text) => /cp-\w+ · .*/.exec(text)?.[0]), ["cp-search · held", "cp-wait · no run status", "cp-landed · #80 merged"]);
	assert.deepEqual([tab.$(".search-hint")!.getAttribute("aria-hidden"), tab.$(".search-hint")!.textContent], ["true", "↑ ↓ move · ↵ open · esc close"]);
	assert.ok(meta("cp-search").includes("Repair <script>queue</script>") && !tab.$("dialog script"), "job titles render as text");

	await query("  QUEUE  ");
	assert.deepEqual(hrefs(), ["#job/cp-search"]);
	await query("CP-LANDED");
	assert.deepEqual(hrefs(), ["#job/cp-landed"]);
	for (const unsupported of ["md-live", "#80", "awaiting", "decided", "overview", "decisions"]) { await query(unsupported); assert.equal(results().length, 0, `no hit for ${unsupported}`); }
	for (const page of ["files", "schedules", "sessions"]) { await query(page); assert.deepEqual(hrefs(), [`#${page}`]); }
	await query("no match");
	assert.match(tab.$("dialog")!.textContent!, /No results/);
	await query("");
	tab.key(tab.$("dialog input")!, "ArrowDown");
	assert.ok(focused() === results()[0], "ArrowDown focuses the first result");
	tab.key(focused()!, "ArrowDown");
	assert.ok(focused() === results()[1], "ArrowDown moves to the second result");
	tab.key(focused()!, "ArrowUp");
	assert.ok(focused() === results()[0], "arrows move through the results");
	tab.click(tab.$('dialog button[aria-label="Close search"]')!);
	await until(() => tab.$("dialog"), (dialog) => dialog === null, "the dialog to close");
	assert.ok(focused() === trigger, "closing returns focus to its opener");

	const desktop = tab.$(".shell-desktop-search")!;
	tab.click(desktop);
	const dialog = await tab.find("dialog[open]");
	dialog.dispatchEvent(new tab.window.Event("cancel", { cancelable: true }));
	await until(() => tab.$("dialog"), (open) => open === null, "Escape's cancel to close");
	assert.ok(focused() === desktop, "the desktop trigger gets its own focus back");
	for (const modifier of ["ctrlKey", "metaKey"]) {
		const shortcut = new tab.window.Event("keydown", { bubbles: true, cancelable: true });
		Object.assign(shortcut, { key: "k", [modifier]: true });
		tab.window.dispatchEvent(shortcut);
		await tab.find("dialog[open]");
		await tab.waitText(/Recently landed/);
		await query("jobs");
		let followed: string | null = null;
		const first = tab.$("dialog a")!;
		first.addEventListener("click", () => { followed = first.getAttribute("href"); });
		tab.key(tab.$("dialog input")!, "Enter");
		await until(() => tab.$("dialog"), (open) => open === null, `${modifier}+K's Enter to open the first hit`);
		assert.equal(followed, "#jobs", `${modifier}+K, then Enter clicks the first hit and closes`);
	}

	write(join(d.stateDir, "fleet.json"), "{broken");
	tab.click(trigger);
	await tab.waitText(/In-flight jobs unavailable/);
	assert.equal(results().length, 10, "navigation remains usable when the fleet is unreadable");
	for (const screen of ["#board", "#map", "#schedules", "#files", "#job/cp-search"]) {
		tab.go(screen);
		assert.ok(await tab.find(".shell-search"), `search remains available on ${screen}`);
	}
});

// ---- Sessions: relay rollups and PR chips --------------------------------------------------------------------------

const local = (day: number, hour: number) => new Date(2026, 9, day, hour).toISOString();
const AT = local(15, 9);
const PR = "https://github.com/o/picp/pull/355", PR2 = "https://github.com/o/picp/pull/356";
const wake = (job: string | null, text: string, at = AT) => bridgeNote(at, `[cp-bridge wake${job ? ` job=${job}` : ""}]\n${text}`);
const relay = (text: string, at = AT) => say(at, { role: "assistant", content: [{ type: "text", text }] });
const operator = (text: string, at = AT) => say(at, { role: "user", content: [{ type: "text", text }] });
const bash = (id: string) => [
	say(AT, { role: "assistant", content: [{ type: "toolCall", id, name: "bash", arguments: { command: "ls" } }] }),
	say(AT, { role: "toolResult", toolCallId: id, toolName: "bash", content: [{ type: "text", text: "ok" }] }),
];

/** A viewer whose recorded operator transcript is `lines`; cp-a (project picp) holds PR receipts #355 and #356. */
async function transcript(t: Context, lines: string[], seed?: (stateDir: string) => void) {
	return viewer(t, { seed: (stateDir, home) => {
		write(join(stateDir, "fleet.json"), { jobs: [{ job_id: "cp-a", project: "picp", phase: "held", receipts: [{ kind: "pr", url: PR }, { kind: "pr", url: PR2 }] }] });
		const file = join(home, "pi-sessions", "session.jsonl");
		write(file, `${lines.join("\n")}\n`);
		record(stateDir, AT, file);
		seed?.(stateDir);
	} });
}
const FULL = "#sessions?view=you&transcript=1";
/** The minified stylesheet the served page links. */
const servedCss = async (d: { get(path: string): Promise<{ text: string }> }) => (await d.get(String(/<link rel="stylesheet" href="([^"]+)"/.exec((await d.get("/")).text)?.[1]))).text;

test("P19-rollup-fold: relay turns about one PR or job fold; another subject, an operator message, a day or no subject never do", { timeout: 120_000 }, async (t) => {
	const d = await transcript(t, [
		wake("cp-b", "A woke 1"), ...bash("call-a"), relay("A relay 1"), wake("cp-b", "A woke 2"), relay("A relay 2"),
		operator("break one"),
		wake("cp-b", "C1 woke"), relay("C relay 1"), wake("cp-c", "C2 woke"), relay("C relay 2"), wake("cp-b", "C3 woke"), relay("C relay 3"),
		wake("cp-d", "D woke 1"), relay("D relay 1"), operator("ok"), wake("cp-d", "D woke 2"), relay("D relay 2"),
		wake(null, "H woke 1"), relay("H relay 1"), wake(null, "H woke 2"), relay("H relay 2"),
		operator("break two"),
		wake("cp-a", "I woke 1"), relay(`I relay 1: ${PR} and ${PR2}`), wake("cp-a", "I woke 2"), relay(`I relay 2: ${PR2}, ${PR}`),
		operator("break three"),
		wake("cp-e", "E woke 1", local(15, 23)), relay("E relay 1", local(15, 23)), wake("cp-e", "E woke 2", local(16, 1)), relay("E relay 2", local(16, 1)),
		wake("cp-f", "F woke"), relay("F single turn", local(16, 2)),
		wake("cp-g", "G woke 1", local(16, 22)), relay("G relay 1", local(16, 22)), wake("cp-g", "G woke 2", local(16, 23)), relay("G relay 2", local(17, 0)),
	]);
	const tab = await d.open(FULL, undefined, activityOn());
	await tab.waitText(/G relay 2/);
	const cards = tab.$$(".session-rollup").map((card) => card.textContent ?? "");
	assert.equal(cards.length, 2, "only the cp-b pair and the cp-a pair fold");
	assert.ok(cards[0]!.includes("A relay 2") && !cards[0]!.includes("A relay 1"), "(a) a wake with steps heads its turn: the latest relay shows");
	assert.match(tab.$$(".session-rollup-meta")[0]!.textContent ?? "", /cp-b·1 earlier/, "(a) the turn with steps is the one earlier");
	assert.ok(cards[1]!.includes("I relay 2") && !cards[1]!.includes("I relay 1"), "(i) two PRs named: the job key folds");
	const folded = cards.join("\n");
	for (const alone of ["C relay", "D relay", "H relay", "E relay", "F single turn"]) assert.ok(!folded.includes(alone) && tab.text().includes(alone), `(c, d, h, e, f) ${alone} stays its own row`);
	assert.ok(!folded.includes("G relay") && tab.text().includes("G relay 1"), "(e) a day starting at the later turn's relay, not its wake, folds nothing");
});

const turns = [wake("cp-a", "first woke"), relay(`first update on ${PR}`), wake("cp-a", "second woke"), relay(`second update on ${PR}`), wake(null, "HELD PR LANDED"), relay(`latest update: ${PR} merged`)];

test("P19-rollup-card: one card shows the latest relay and its chip under one meta line; a toggle opens the rest; Tools on folds nothing", { timeout: 120_000 }, async (t) => {
	const d = await transcript(t, turns);
	const tab = await d.open(FULL, undefined, activityOn());
	const card = await tab.find(".session-rollup");
	assert.equal(tab.$$(".session-rollup").length, 1, "(j) one card");
	assert.match(card.textContent!, /latest update/);
	assert.doesNotMatch(card.textContent!, /first update|second update|HELD PR LANDED/, "earlier turns and the latest notice are hidden");
	assert.equal(card.querySelector(".session-rollup-head") === null, true, "(b) the latest relay chips #355, so the card has no header chip");
	assert.deepEqual([card.querySelectorAll("a.pr-chip").length, !!card.querySelector(".session-bubble a.pr-chip")], [1, true], "(b) the inline chip shows once");
	const meta = card.querySelectorAll(".session-rollup-meta");
	const time = new Intl.DateTimeFormat("en", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(AT));
	assert.deepEqual([meta.length, meta[0]!.textContent], [1, `${time}·cp-a·2 earlier · 1 notice ▸`], "(a) time · job · earlier · notice");
	assert.match(meta[0]!.querySelector("a.session-rollup-job")?.getAttribute("href") ?? "", /cp-a/, "the job links its transcript");
	assert.equal(card.querySelectorAll(".session-bridge").length, 0, "(a) no notice row of its own");
	const toggle = meta[0]!.querySelector("button.session-rollup-toggle")!;
	assert.equal(toggle.getAttribute("aria-expanded"), "false");
	tab.click(toggle);
	await until(() => tab.$("button.session-rollup-toggle")?.getAttribute("aria-expanded"), (open) => open === "true", "the toggle to open");
	const text = tab.$(".session-rollup")!.textContent!;
	const at = (word: string) => text.indexOf(word);
	assert.ok(at("first update") >= 0 && at("first update") < at("second update") && at("second update") < at("HELD PR LANDED") && at("HELD PR LANDED") < at("latest update"), "(e) one tap opens earlier turns and the latest notice above the latest relay, in order");

	tab.storage.set("cp-sessions-tool-calls", "1");
	const tools = await tab.reopen();
	await tools.waitText(/first update/);
	assert.equal(tools.$$(".session-rollup").length, 0, "(k) Tools on forms no rollup");
});

test("P19-rollup-steps: a rollup's wake notice shows once, inside its steps pill; the meta line sits above the latest relay", { timeout: 120_000 }, async (t) => {
	// Operator report: "bridge woke <job> · owner observed" showed as its own row under the steps pill, and again when
	// the pill opened; the "1 earlier" line sat above the pill, away from the relay. Base fails the collapsed count.
	const d = await transcript(t, [wake("cp-a", "EARLY woke"), relay("early update"), wake("cp-a", "LATEST woke"), ...bash("call-l"), relay("latest relay")]);
	const tab = await d.open(FULL, undefined, activityOn());
	const card = await tab.find(".session-rollup");
	const count = () => (tab.$(".session-rollup")!.textContent!.match(/LATEST woke/g) ?? []).length;
	assert.equal(count(), 0, "collapsed pill: no notice row of its own");
	const meta = card.querySelector(".session-rollup-meta")!;
	assert.deepEqual([meta.previousElementSibling?.matches(".session-steps"), meta.nextElementSibling?.textContent?.includes("latest relay")], [true, true], "meta: below the pill, right above the latest relay");
	tab.click(tab.$(".session-rollup .session-steps > .session-tools")!);
	await until(() => tab.$(".session-rollup .session-steps")?.className ?? "", (c) => c.includes("session-steps-open"), "the pill to open");
	assert.equal(count(), 1, "open pill: the notice once, inside the card");
	assert.equal(tab.$$(".session-rollup .session-steps-card .session-bridge").length, 1);
	tab.click(tab.$("button.session-rollup-toggle")!);
	await until(() => tab.$(".session-rollup")!.textContent!, (text) => text.includes("early update"), "the earlier turn");
	assert.equal(count(), 1, "earlier turns open: still once");
	const text = tab.$(".session-rollup")!.textContent!;
	assert.ok(text.indexOf("early update") < text.indexOf("LATEST woke") && text.indexOf("LATEST woke") < text.indexOf("latest relay"), "in order");
});

test("P19-rollup-chips: the header chip stays when the latest relay names no PR; a notice chips a PR like the turn card", { timeout: 120_000 }, async (t) => {
	const head = "e".repeat(40);
	const quiet = await transcript(t, [wake("cp-a", "first woke"), relay("first update"), wake("cp-a", "second woke"), relay("second update")]);
	const tab = await quiet.open(FULL, undefined, activityOn());
	assert.match((await tab.find(".session-rollup .session-rollup-head a.pr-chip")).textContent ?? "", /#355/, "(b) the header chip when the body has none");
	assert.equal(tab.$$(".session-rollup a.pr-chip").length, 1);
	const lone = await transcript(t, [wake("cp-a", "first woke"), relay("first update")]);
	const single = await lone.open(FULL);
	await single.waitText(/first update/);
	assert.equal(single.$$(".session-rollup, .session-rollup-meta").length, 0, "(c) a lone turn: no card, no meta line");

	// Operator report: a notice's chip read "#381draftCI greenreview pass" as bare underlined text with a stray bar,
	// because the chip's pill rule was scoped to Markdown bubbles only.
	const chipped = await transcript(t, [wake("cp-a", `CI GREEN — cp-a: review attempt 2 started on ${PR}`), relay(`turn card: ${PR}`)], (stateDir) => {
		write(join(stateDir, "runs/cp-a/envelope.json"), { envelope: { head_sha: head } });
		write(join(stateDir, "ci-watch.json"), { jobs: [{ job_id: "cp-a", head_sha: head, last_ci: "green" }] });
		write(join(stateDir, "runs/cp-a/review-1.json"), { verdict: "pass", head_sha: head, diff_stat: { truncated: false } });
	});
	const chips = await chipped.open(FULL, undefined, activityOn());
	const notice = await chips.find(".session-bridge a.pr-chip"), card = await chips.find(".session-bubble a.pr-chip");
	const parts = (a: Element) => [...a.children].map((c) => [c.className, c.textContent]);
	// Full match S3 C1: slot text "review pass"/"CI green"/"draft" became glyph + name; the state is the slot's title.
	assert.deepEqual(parts(notice), [["pr-chip-dot", ""], ["pr-chip-num", "#355"], ["pr-chip-slot pr-chip-review pr-chip-review-pass", "✓ Review"], ["pr-chip-slot pr-chip-ci pr-chip-ci-green", "✓ CI"],
		["pr-chip-slot pr-chip-state", "○ Draft"]], "(a) the notice's chip: Review → CI → Merge slots (full match S2)");
	assert.deepEqual([...notice.querySelectorAll(".pr-chip-slot")].map((s) => s.getAttribute("title")), ["review pass", "CI green", "draft"], "(a) each slot names its state");
	assert.deepEqual([notice.className, parts(notice)], [card.className, parts(card)], "(a) the turn card's chip, class for class");
	assert.equal(notice.textContent, "#355 ✓ Review ✓ CI ○ Draft", "(b) separated, never #355review");
	const rule = /(?:^|\})([^{}]*a\.pr-chip)\{display:inline-flex[;}]/.exec(await servedCss(chipped))?.[1];
	assert.ok(rule && notice.matches(rule) && card.matches(rule), `(a) the served pill rule reaches the notice row: ${rule}`);
});

// ---- Sessions and Files: empty, awaiting, failed and confined states --------------------------------------------

test("P19-sessions-render: the operator helper, project and bridge chips, the ⊙ file picker and worker run phases", { timeout: 120_000 }, async (t) => {
	const stamped = "2026-09-27T08:24:05Z";
	const d = await viewer(t, { seed: (stateDir, home) => {
		const job = (job_id: string, phase: string) => ({ job_id, project: "picp", phase });
		write(join(stateDir, "fleet.json"), { jobs: [job("cp-run", "waiting"), job("cp-idle", "held"), job("cp-gone", "failed"), job("cp-new", "waiting")] });
		for (const [id, phase] of [["cp-run", "working"], ["cp-idle", "idle"], ["cp-gone", "exited"]] as const) write(join(stateDir, "runs", id, "status.json"), { phase, model: "m" });
		write(join(stateDir, "runs/cp-new/status.json"), { model: "m" });
		write(join(home, LAYOUT.projects, "picp", "README.md"), "x\n");
	} });
	const empty = await d.open("#sessions?view=you&transcript=0");
	const text = await empty.waitText(/Trace a decision/);
	assert.match(text, /No recorded entries/);
	assert.match(text, /Operator ↔ you/);
	for (const view of ["view=parent", "view=workers&id=cp-run"]) {
		const other = await d.open(`#sessions?${view}`);
		await other.find(".session-entries, .session-empty");
		assert.doesNotMatch(other.text(), /Trace a decision|entry for entry/, `no operator helper on ${view}`);
	}

	const css = await servedCss(d), desktop = css.search(/\.session-heading\{[^}]*min-height:54px;[^}]*padding:0 54px 0 20px/);
	assert.ok(desktop > 0 && css.slice(css.lastIndexOf("@media", desktop)).startsWith("@media(min-width:900px)"), "the heading's 54px ⊙ clearance is desktop only");
	assert.match(css.slice(0, desktop), /\.session-heading\{display:none;padding:0 16px 12px[;}]/, "audit P2 #15: the phone heading keeps its own 16px padding");
	assert.match(css, /\.sessions \.page-header-end>\.shell-live\{display:none\}/, "Apple v2 X3: no live dot beside ⊙, so 54px clears only the ⊙");
	assert.doesNotMatch(css, /\.session-heading\{[^}]*136px/, "the corner clock is gone, so the heading no longer dodges it");
	assert.doesNotMatch(css, /\.session-tools-toggle[^{]*\{[^}]*display:none/, "the tool-call toggle is never display:none, including at 1440");
	// s03: the ⊙ and its popover end 12 px from the column edge; an open About or workspace pane adds its width + 4.
	assert.deepEqual([/\.sessions>\.page-header>\.page-header-end\{[^}]*right:12px/, /about-job\)>\.page-header>\.page-header-end\{right:332px\}/,
		/workspace-job\)>\.page-header>\.page-header-end\{right:533px\}/, /workspace-context\)>\.page-header>\.page-header-end\{right:352px\}/]
		.map((rule) => rule.test(css)), [true, true, true, true], "the header end's 12 px anchor and the +4 px pane offsets");

	const file = join(d.home, "pi-sessions", "newest.jsonl");
	write(file, `${[say(stamped, { role: "assistant", content: [{ type: "text", text: "[picp] landed" }] }), bridgeNote(stamped, "[cp-bridge wake job=cp-x receipt=owner_observed]\nMobile chat landed.\nSecond line."),
		say(stamped, { role: "assistant", content: [], errorMessage: "Delivery failed" }), say("", { role: "assistant", content: [{ type: "text", text: "untimed reply" }] }),
		say(stamped, { role: "assistant", content: [{ type: "text", text: "Status first.\n\n[picp] merged cp-a\n\n[atlas] queued the next step" }] }),
		say(stamped, { role: "assistant", content: [{ type: "text", text: "cp-run is waiting on CI" }] })].join("\n")}\n`);
	write(join(d.home, LAYOUT.projects, "atlas", "README.md"), "x\n");
	record(d.stateDir, stamped, file);
	const bytes = readFileSync(file);
	const full = await d.open("#sessions?view=you&transcript=1", undefined, activityOn());
	assert.equal((await full.find(".session-project")).textContent, "picp", "a [project] prefix becomes the project chip");
	assert.ok(full.$$(".session-message").some((m) => m.textContent?.includes("landed") && !m.textContent.includes("[picp]")), "and leaves the text");
	// Issue 589: a reply naming two projects renders one section each, the preamble unchipped; ids alone chip a reply.
	const split = full.$$(".session-message").find((m) => m.querySelector(".session-segment"))!;
	assert.deepEqual([...split.querySelectorAll(".session-segment")].map((s) => [s.querySelector(".session-project")?.textContent ?? null, s.textContent?.includes("[")]),
		[[null, false], ["picp", false], ["atlas", false]], "one section per [project] header, the header out of the text");
	const says = ((await d.get("/api/sessions?view=you&transcript=1")).body as Json).entries.filter((e: Json) => e.kind === "say");
	assert.equal(says.find((e: Json) => e.text === "cp-run is waiting on CI")?.project, "picp", "a fleet job id chips an untagged reply");
	full.click(split.querySelector("button.session-original")!);
	await until(() => split.querySelector(".session-segment"), (s) => s === null, "Show original to render the reply unsplit");
	assert.match(split.textContent ?? "", /\[picp\] merged cp-a[\s\S]*\[atlas\] queued/, "the original keeps its headers");
	assert.ok(readFileSync(file).equals(bytes), "splitting never rewrites the pi session file");
	assert.equal(full.$(".session-bridge-chip")?.textContent, "bridge");
	assert.deepEqual([full.$(".session-bridge-what")?.textContent, full.$(".session-bridge-what a")?.getAttribute("href"), full.$(".session-bridge-receipt")?.textContent], ["woke cp-x", "#job/cp-x", "· owner observed"]);
	assert.ok(full.$$(".session-message").some((m) => m.textContent?.includes("Delivery failed")), "a failed entry renders its error");
	assert.match(full.text(), /untimed reply/, "an untimestamped transcript entry still renders");
	const line = full.$("button.session-notice-line")!;
	assert.deepEqual([line.getAttribute("aria-expanded"), line.getAttribute("aria-label")], ["false", "Show notice"]);
	assert.doesNotMatch(full.text(), /Second line/, "a collapsed notice shows its first line only");
	assert.equal(full.$(".sessions > .page-header > h1")?.textContent, "Chats", "the desktop title row stays inside the direct-child screen");
	// Apple v2: on desktop the sidebar's Operator nav row (not a second chats row) is the lit Operator chat.
	assert.equal(full.$('.shell-nav-operator[aria-current="page"] .shell-nav-label')?.textContent, "Operator");
	assert.equal(full.$(".page-header-end .session-menu-pop .session-file-picker > span")?.textContent, "Transcript", "amendment 2: the file picker sits in the ⊙ Session menu");
	assert.equal(full.$('.session-heading select[aria-label="Operator session file"]') === null, true, "the heading keeps only the filter pill");
	assert.doesNotMatch(full.$(".session-heading")?.textContent ?? "", /entry for entry|Full transcript/);

	const fleet = await d.open("#sessions?view=workers&id=cp-run");
	await fleet.waitText(/Fleet2 running/);
	assert.ok(fleet.$(".session-dot-working") && fleet.$(".session-dot-held") && !fleet.$(".session-dot-waiting"), "audit P2 #14: held-idle is live; a running worker shows its run phase");
	// Apple v2 X2: no Fleet row carries a meta line, on the rail or in the drawer (cp-fleet-drawer-phone-82z4); the
	//   phone context sheet's In flight list names each live worker's model and observed run phase.
	const sheet = await d.open("#sessions?view=you&transcript=1");
	browserShims(t, sheet);
	sheet.click(await sheet.find(".workspace-context-open"));
	await sheet.find("dialog.workspace-context-sheet[open] .workspace-context-job");
	const runs = Object.fromEntries(sheet.$$(".workspace-context-job").map((li) => [li.querySelector("code")?.getAttribute("title"),
		`${[...li.querySelectorAll("dt")].find((dt) => dt.textContent === "Model")?.nextElementSibling?.textContent} · ${li.querySelector(".workspace-context-job-status")?.textContent}`]));
	assert.equal(runs["cp-run"], "m · working", "S8: the short model with the observed run phase");
	assert.doesNotMatch(sheet.text(), /waiting · m|m · waiting/);
	assert.deepEqual(Object.fromEntries(Object.entries(runs).map(([id, text]) => [id, String(text).split(" · ").at(-1)])), { "cp-run": "working", "cp-idle": "idle" }, "the live workers' run phases");
	// cp-new has no run phase, so it is not live: its drawer row is a grey dot and never reads its fleet `waiting`.
	const drawer = await d.open("#sessions?view=you&transcript=1");
	browserShims(t, drawer);
	drawer.click(await drawer.find(".session-bar .workspace-sessions-open"));
	const unknown = await drawer.find('dialog.workspace-sessions[open] .shell-fleet-row[title="cp-new"]');
	assert.deepEqual([unknown.querySelector(".session-dot")?.className, /waiting/.test(unknown.textContent ?? "")], ["session-dot session-dot-unknown", false],
		"an unknown run phase never reads 'waiting'");
});

test("P19-render-states: an awaiting ask's markup is text, its untimestamped trace hidden; Files' empty, escaped, oversized and binary states", { timeout: 120_000 }, async (t) => {
	const decided = { kind: "policy", status: "answered", answer: "approve", answered_by: "operator-delegated", answered_at: "2026-09-26T10:05:00Z" };
	const d = await viewer(t, { seed: (stateDir) => {
		write(join(stateDir, "escalations.json"), { items: [{ id: "es-abcd", question: "Recorded question", created_at: "2026-09-26T09:59:00Z", ...decided }] });
		const ask = (id: string, question: string) => ({ type: "open", id, project: "demo", question, created_at: "2026-09-26T10:00:00Z", recommendation: "Keep", options: [{ label: "Keep", consequence: "Paused" }] });
		write(join(stateDir, "operator/asks.jsonl"), jsonl([ask("ask-ab", "<script>question</script>"), ask("ask-cd", "Second question")]));
	} });
	const asks = await d.open("#sessions?view=you&transcript=0");
	const text = await asks.waitText(/parent asked/);
	assert.match(text, /awaiting you/);
	assert.ok(text.includes("<script>question</script>") && !asks.$(".sessions script, .sessions [style], .sessions [onclick]"), "a question's markup is text");
	assert.equal(text.match(/parent asked/g)?.length, 1, "the decision's timestamped trace step shows");
	write(join(d.stateDir, "escalations.json"), { items: [{ id: "es-abcd", question: "Recorded question", created_at: "2026-09-26T09:59:00Z", ...decided }, { id: "es-cdef", question: "Untimed question", ...decided }] });
	const untimed = await (await d.open("#sessions?view=you&transcript=0")).waitText(/escalations unavailable/);
	assert.doesNotMatch(untimed, /Untimed question|parent asked/, "an escalation without created_at is refused, so no untimestamped trace step renders");

	const files = await d.open("#files");
	await files.waitText(/No projects/);
	assert.match(files.text(), /Live worktrees · 0/);
	assert.match(files.text(), /No live worktrees/);
	const repo = join(d.home, LAYOUT.projects, "demo");
	write(join(repo, "unsafe.html"), "<script>unsafe</script>");
	write(join(repo, "big.txt"), "x".repeat(600_000));
	write(join(repo, "bin.dat"), Buffer.from([1, 0, 2]));
	const file = async (path: string) => { const tab = await d.open(`#files?root=project%3Ademo&path=${path}`); await tab.find(".file-text, section[aria-labelledby=file-listing] .files-empty"); return tab; };
	const unsafe = await file("unsafe.html");
	assert.equal(unsafe.$(".file-text")?.textContent, "<script>unsafe</script>", "file text renders as text");
	assert.equal(unsafe.$("main script, .file-text script") === null, true);
	assert.ok(unsafe.$('a[href^="#files?root=project%3Ademo"]'), "the listing heading links back to its root");
	assert.equal(unsafe.$('a[href*="/api/git"], a[href*="/classic"], .file-git') === null, true, "no raw-JSON git link and no classic view");
	assert.match((await file("big.txt")).text(), /File exceeds the 512 KiB cap/);
	assert.match((await file("bin.dat")).text(), /Binary file · 3 bytes/);
});

// ---- copy reply ----------------------------------------------------------------------------------------------------

test("P19-copy-reply: a job's awaiting ask copies its exact reply, falls back to manual selection, and disables while copying", { timeout: 120_000 }, async (t) => {
	const d = await viewer(t, { seed: (stateDir) => {
		write(join(stateDir, "fleet.json"), { jobs: [{ job_id: "cp-copy", project: "demo", phase: "held" }] });
		write(ledgerFile(stateDir), { jobs: [{ id: "cp-copy", title: "Copy work", status: "in_progress", labels: ["project:demo", "kind:ship"] }] });
		write(join(stateDir, "operator/asks.jsonl"), jsonl([{ type: "open", id: "ask-aa", project: "demo", question: "Raise cap?", created_at: new Date().toISOString(), recommendation: "Keep", options: [{ label: "Keep", consequence: "Paused" }], job_ids: ["cp-copy"] }]));
	} });
	const tab = await d.open("#job/cp-copy");
	const button = () => tab.$('button[aria-label="Copy reply for the operator chat"]')!;
	const status = () => tab.$(".overview-copy-status")!.textContent;
	const navigator = tab.navigator;
	await tab.find('button[aria-label="Copy reply for the operator chat"]');
	assert.equal(tab.$(".overview-reply code")?.textContent, "ask-aa: Keep");

	const copied: string[] = [];
	navigator.clipboard = { writeText: async (text: string) => void copied.push(text) };
	const clicked = Date.now();
	tab.click(button());
	await tab.waitText(/Copied/);
	assert.deepEqual(copied, ["ask-aa: Keep"], "success writes the exact reply");
	await until(() => button().textContent, (label) => label === "Copy", "the feedback timer to reset");
	const held = Date.now() - clicked; // a lower bound on the feedback, not a wait: a slow runner only lengthens it
	assert.ok(held >= 1_500, "the feedback holds while its 1600 ms timer runs");

	const focused = browserShims(t, tab);
	for (const clipboard of [{ writeText: async () => { throw new Error("denied"); } }, undefined]) {
		let selected: unknown = null;
		const range = { selectNodeContents: (node: unknown) => { selected = node; } };
		Object.assign(tab.document, { createRange: () => range });
		Object.assign(tab.window, { getSelection: () => ({ removeAllRanges() {}, addRange(value: unknown) { assert.equal(value, range); } }) });
		navigator.clipboard = clipboard;
		tab.click(button());
		await until(status, (text) => /Clipboard unavailable/.test(text ?? ""), "the manual-copy fallback");
		const code = tab.$(".overview-reply code");
		assert.deepEqual([code !== null && selected === code, code !== null && focused() === code], [true, true], `${clipboard ? "a denial" : "no clipboard API (plain HTTP)"} selects and focuses the reply`);
		assert.doesNotMatch(button().textContent!, /Copied/, "never claims success");
	}

	let resolve!: () => void;
	navigator.clipboard = { writeText: () => new Promise<void>((done) => { resolve = done; }) };
	tab.click(button());
	await settle();
	assert.equal(button().hasAttribute("disabled"), true, "copying disables the button");
	resolve();
});

// ---- skills and links in the operator transcript ------------------------------------------------------------------

test("P19-skills: a dashboard message's [cp-skill] lines become chips and leave its text; any other message keeps them", { timeout: 120_000 }, async (t) => {
	const at = "2026-09-27T08:20:00Z";
	const user = (text: string) => say(at, { role: "user", content: [{ type: "text", text }] });
	const d = await viewer(t, { seed: (stateDir, home) => {
		const file = join(home, "pi-sessions", "session.jsonl");
		write(file, `${[
			user("dispatch with @tdd-x and @lint-y\n\n[cp-skill tdd-x /skills/tdd-x]\n[cp-skill lint-y /skills/lint-y]\n\n[cp-dashboard dc-20260927082500-0123abcd — from the dashboard]"),
			user("plain dashboard words\n\n[cp-dashboard dc-20260927082600-4567cdef — from the dashboard]"),
			user("from the CLI\n\n[cp-skill tdd-x /skills/tdd-x]"),
		].join("\n")}\n`);
		record(stateDir, at, file);
	} });
	const [skilled, plain, cli] = ((await d.get("/api/sessions?view=you&transcript=1")).body as Json).entries as [Json, Json, Json];
	assert.deepEqual([skilled.tag, skilled.text, skilled.skills], ["dashboard", "dispatch with @tdd-x and @lint-y", ["tdd-x", "lint-y"]]);
	assert.deepEqual([plain.text, plain.skills], ["plain dashboard words", undefined], "no lines, no skills key");
	assert.equal(cli.skills, undefined);
	assert.match(cli.text, /\[cp-skill tdd-x \/skills\/tdd-x\]/, "only dashboard-tagged messages get chips");
});

test("P19-links: transcript URLs, .pi-command-post paths and #N refs render as links only where the server resolved them", { timeout: 120_000 }, async (t) => {
	const at = "2026-09-27T08:20:00Z", pr = "https://github.com/o/r/pull/355";
	let artifact = "";
	const d = await viewer(t, { seed: (stateDir, home) => {
		write(join(dirname(stateDir), "data", "projects.json"), { projects: [{ name: "picp", clone_url: "https://github.com/o/r.git" }] });
		write(join(stateDir, "fleet.json"), { jobs: [{ job_id: "cp-a", project: "picp", phase: "held", receipts: [{ kind: "pr", url: pr }] }] });
		write(artifact = join(stateDir, "runs/cp-a/artifact.md"), "# report\n");
		const file = join(home, "pi-sessions", "session.jsonl"), gone = join(dirname(stateDir), "gone.md");
		write(file, `${[
			relay(`Done: http://x.io/pr/7. a https://x.io/b, c; https://x.io/d: (see https://x.io/p) https://en.wikipedia.org/wiki/Foo_(bar). [the PR](https://github.com/o/r/pull/9) landed`, at),
			relay("unsafe: javascript:alert(1) [x](javascript:alert(1)) data:text/html,hi [y](data:text/html,hi) ftp://x.io/a https:// <b>x</b> src/viewer/a.ts /etc/passwd", at),
			relay(`wrote \`${artifact}\`. and ${gone}`, at),
			wake("cp-a", "PR #355 (and #12), not #0, x#9, https://x.io/a#3, &#39; or ##7\nsecond line", at),
			relay("see #355", at),
			bridgeNote(at, "PR https://github.com/o/r/pull/9 landed\nsecond line"),
		].join("\n")}\n`);
		record(stateDir, at, file);
	} });
	const tab = await d.open("#sessions?view=you&transcript=1", undefined, activityOn());
	await tab.waitText(/see #355/);
	const anchors = (text: RegExp) => tab.$$(".session-message").find((m) => text.test(m.textContent ?? ""))!.querySelectorAll("a");
	const links = (text: RegExp) => [...anchors(text)].map((a) => [a.textContent, a.getAttribute("href")]);
	assert.deepEqual(links(/Done:/), [["http://x.io/pr/7", "http://x.io/pr/7"], ["https://x.io/b", "https://x.io/b"], ["https://x.io/d", "https://x.io/d"], ["https://x.io/p", "https://x.io/p"],
		["https://en.wikipedia.org/wiki/Foo_(bar)", "https://en.wikipedia.org/wiki/Foo_(bar)"], ["the PR", "https://github.com/o/r/pull/9"]], "trailing punctuation and wrapping parens stay outside; a balanced paren and a markdown label stay in");
	assert.ok([...anchors(/Done:/)].every((a) => a.getAttribute("target") === "_blank" && a.getAttribute("rel") === "noopener noreferrer"), "external links open apart");
	assert.match(tab.text(), /http:\/\/x\.io\/pr\/7\. a /);
	assert.deepEqual(links(/unsafe:/), [], "unsafe schemes, a bare scheme and paths outside .pi-command-post stay plain text");
	assert.ok(tab.text().includes("<b>x</b>") && !tab.$(".session-message b"), "markup stays text");
	const local = links(/wrote/);
	assert.equal(local.length, 1, "an unresolved path stays text");
	assert.equal(local[0]![0], artifact);
	assert.match(String(local[0]![1]), /^#/, "a resolved path goes to the viewer");
	assert.equal(anchors(/wrote/)[0]!.parentElement?.tagName, "CODE", "a code span keeps its link inside");
	tab.click(tab.$("button.session-notice-line")!);
	await tab.find(".session-bridge p a");
	// Full match S3 C1: "#355 review unknown CI unknown draft" became hollow slots; slot titles name the unknowns.
	assert.deepEqual(links(/#12/).filter(([text]) => text?.startsWith("#")), [["#355 ○ Review ○ CI ○ Draft", pr], ["#12", "https://github.com/o/r/issues/12"]], "#N refs resolve through the job's repo (#355 as its PR chip, unknown slots hollow); anchors, entities and ## never do");
	assert.deepEqual(tab.$$(".session-bridge a.pr-chip .pr-chip-slot").map((s) => s.getAttribute("title")).slice(0, 2), ["review unknown", "CI unknown"], "unknown slots named in their titles");
	const plain = () => tab.$$(".session-bridge").find((n) => /landed/.test(n.textContent ?? ""))!;
	assert.equal(plain().querySelector("a[target=_blank]") === null, true, "collapsed, a plain notice's first line is the button's label");
	tab.click(plain().querySelector("button.session-notice-line")!);
	await until(() => plain().querySelector("p a"), Boolean, "the opened notice's link");
	assert.deepEqual([plain().querySelector("p a")!.getAttribute("href"), plain().querySelector("p a")!.getAttribute("rel")], ["https://github.com/o/r/pull/9", "noopener noreferrer"], "open, its first line is text, so its URL is a link");
	const toggle = plain().querySelector(".session-notice-line")!;
	assert.deepEqual([toggle.tagName, toggle.getAttribute("aria-expanded"), toggle.textContent], ["BUTTON", "true", "1 more line"], "the toggle stays a button, showing only its count");
	assert.deepEqual(links(/see #355$/), [], "no resolved repo, no #N link");
});

test("P19-route: #sessions opens the Full transcript; transcript=0 is Decisions; a refused default falls back silently; a draft stays in the hash", { timeout: 120_000 }, async (t) => {
	const d = await viewer(t);
	const requested = async (v: { open(hash: string): Promise<Tab> }, hash: string, count = 1) => {
		const tab = await v.open(hash);
		await until(() => tab.requests.filter((r) => r.path.startsWith("/api/sessions")).length, (n) => n >= count, `${hash}'s data requests`);
		await settle();
		return { tab, paths: tab.requests.filter((r) => r.path.startsWith("/api/sessions")).map((r) => r.path) };
	};
	for (const hash of ["#sessions", "#sessions?view=you", "#sessions?view=you&transcript=1"]) assert.deepEqual((await requested(d, hash)).paths, ["/api/sessions?view=you&transcript=1"], `${hash} asks for the Full transcript`);
	assert.deepEqual((await requested(d, "#sessions?view=you&transcript=0")).paths, ["/api/sessions?view=you&transcript=0"], "an explicit transcript=0 asks for Decisions");
	assert.deepEqual((await requested(d, "#sessions?view=parent")).paths, ["/api/sessions?view=parent"], "other tiers are untouched");
	const draft = await requested(d, `#sessions?${new URLSearchParams({ view: "you", transcript: "1", draft: "a b?c" })}`);
	assert.deepEqual(draft.paths, ["/api/sessions?view=you&transcript=1"], "cp-hhuf P6: the composer's draft never reaches the API");

	const plain = await viewer(t, { requireTailnet: false });
	const fallback = await requested(plain, "#sessions", 2);
	assert.deepEqual(fallback.paths, ["/api/sessions?view=you&transcript=1", "/api/sessions?view=you&transcript=0"], "one refused default, then Decisions");
	assert.deepEqual(fallback.tab.requests.filter((r) => r.path.startsWith("/api/sessions")).map((r) => r.status), [403, 200]);
	assert.doesNotMatch(fallback.tab.text(), /Refresh failed/, "the fallback is silent");
	assert.equal(fallback.tab.$$('a[href*="transcript="], .session-views').length, 0, "audit P4 #27: no Decisions | Full transcript toggle");
});

// ---- Sessions: project filter on reply sections (M1 PR1) -----------------------------------------------------------

const MANY = Array.from({ length: 30 }, (_, i) => `p${String(i).padStart(2, "0")}`);
const SPLIT = "Status first.\n\n[picp] merged cp-a\n\n[atlas] queued the next step";
/** An assistant text block with its own `message.timestamp`, so a reply-splits record can key it. */
const keyed = (ts: number, text: string) => JSON.stringify({ type: "message", timestamp: AT, message: { role: "assistant", timestamp: ts, content: [{ type: "text", text }] } });
const ROWS = ".session-sidebar .project-row";
/** The sidebar row the selection marks current (none for Untagged or an unknown name). */
const chosen = (tab: Tab) => tab.$(`${ROWS}[aria-current="page"]`)?.textContent?.replace(/^#/, "");
/** The transcript's text alone: the sidebar's Operator preview reads the full data by design. */
const shown = (tab: Tab) => tab.$(".session-entries")?.textContent ?? "";
/** Clicks the sidebar row named `name` as a browser would, lets the route see the hash it wrote, then settles. */
async function choose(tab: Tab, name: string) {
	tab.click(await tab.find(ROWS, (a) => a.textContent === `#${name}`));
	tab.go(tab.window.location.hash);
	await settle();
}
const bubble = (tab: Tab, text: string) => tab.$$(".session-bubble").find((b) => b.textContent?.includes(text));
const sections = (b: Element | undefined) => [...(b?.querySelectorAll(".session-segment") ?? [])].map((s) => s.querySelector(".session-project")?.textContent ?? null);

/** Recorded headers, an id-inferred reply, a split, sidecar overrides (atlas; a stale tag to general) and 30 names. */
async function tagged(t: Context) {
	return viewer(t, { seed: (stateDir, home) => {
		for (const name of ["picp", "atlas", ...MANY]) write(join(home, LAYOUT.projects, name, "README.md"), "x\n");
		// The sidebar's rows are the registry; "solo" has no loaded entries.
		write(join(dirname(stateDir), "data", "projects.json"), { projects: ["picp", "atlas", "solo", ...MANY].map((name) => ({ name })) });
		write(join(stateDir, "fleet.json"), { jobs: [{ job_id: "cp-a", project: "picp", phase: "held" }] });
		const file = join(home, "pi-sessions", "session.jsonl"), gone = join(home, "pi-sessions", "gone.jsonl");
		write(file, `${[operator("[picp] please merge cp-a"), relay(SPLIT), relay("cp-a is waiting on CI"), operator("hello there"), relay("general chatter"),
			keyed(1001, "sidecar target words"), keyed(1002, "[picp] stale tag words"), relay(`[${MANY.join(", ")}] fleet-wide note`)].join("\n")}\n`);
		write(operatorSessionsFile(join(stateDir, "sessions")), jsonl([{ at: local(14, 9), session_file: gone }, { at: AT, session_file: file }]));
		write(join(stateDir, "operator/reply-splits.jsonl"), jsonl([
			{ type: "split", session_file: file, ts: 1001, block: 0, segments: [{ text: "sidecar target words", projects: ["atlas"], source: "header" }] },
			{ type: "split", session_file: file, ts: 1002, block: 0, segments: [{ text: "stale tag words", projects: [], source: "general" }] },
		]));
	} });
}

test("M1-sections: a project shows only its sections, the original toggle the untouched reply; All, Untagged and unknown", { timeout: 120_000 }, async (t) => {
	const d = await tagged(t);
	const entries = ((await d.get("/api/sessions?view=you&transcript=1")).body as Json).entries as Json[];
	const projects = (text: string) => entries.find((e) => e.text.includes(text))?.projects;
	assert.deepEqual([projects("please merge"), projects("Status first"), projects("waiting on CI"), projects("general chatter")], [["picp"], ["picp", "atlas"], ["picp"], undefined], "header, sections, id inference, general");
	assert.deepEqual([projects("sidecar target"), projects("stale tag"), entries.find((e) => e.text.includes("stale tag"))?.project], [["atlas"], undefined, null], "a sidecar record replaces identities; a general override drops the stale tag");
	assert.equal(entries.find((e) => e.text === SPLIT)?.text, SPLIT, "the API keeps the unsplit original");

	const tab = await d.open(`${FULL}&project=picp`);
	await tab.waitText(/please merge/);
	const reads = () => tab.requests.filter((r) => r.path.startsWith("/api/sessions")).map((r) => r.path);
	assert.deepEqual(reads(), ["/api/sessions?view=you&transcript=1"], "the selection never reaches the API");
	assert.equal(chosen(tab), "picp");
	assert.deepEqual(sections(bubble(tab, "merged cp-a")), ["picp"], "only the picp section of the two-project reply");
	assert.ok(!shown(tab).includes("Status first") && !shown(tab).includes("queued the next step"), "the preamble and atlas section are hidden");
	for (const hidden of ["general chatter", "sidecar target", "stale tag", "fleet-wide"]) assert.ok(!shown(tab).includes(hidden), `${hidden} is not picp`);
	assert.ok(shown(tab).includes("waiting on CI"), "an id-inferred reply matches");
	tab.click(bubble(tab, "merged cp-a")!.querySelector("button.session-original")!);
	await until(() => bubble(tab, "merged cp-a"), (b) => !!b && sections(b).length === 0, "Show original");
	assert.match(bubble(tab, "merged cp-a")!.textContent!, /Status first\.[\s\S]*\[picp\] merged cp-a[\s\S]*\[atlas\] queued/, "the original is the full reply");
	tab.click(bubble(tab, "merged cp-a")!.querySelector("button.session-original")!);
	await until(() => sections(bubble(tab, "merged cp-a")), (s) => s.length === 1, "Split by project");
	assert.deepEqual(sections(bubble(tab, "merged cp-a")), ["picp"], "toggling back restores the selection");

	await choose(tab, "atlas");
	assert.equal(tab.window.location.hash, "#sessions?view=you&transcript=1&project=atlas", "the hash keeps every other parameter");
	await tab.waitText(/sidecar target/);
	assert.deepEqual(sections(bubble(tab, "queued the next step")), ["atlas"]);
	assert.ok(!shown(tab).includes("please merge") && !shown(tab).includes("waiting on CI"));
	// Untagged has no row; its deep link keeps filtering, with no row current.
	tab.go(`${FULL}&untagged=1`);
	await settle();
	assert.equal(chosen(tab), undefined);
	await tab.waitText(/general chatter/);
	assert.deepEqual(sections(bubble(tab, "Status first")), [null], "Untagged keeps a mixed reply's preamble only");
	assert.ok(shown(tab).includes("stale tag words") && !shown(tab).includes("please merge") && !shown(tab).includes("fleet-wide"), "untagged entries only");
	await choose(tab, "All projects");
	assert.equal(tab.window.location.hash, "#sessions?view=you&transcript=1", "All clears both parameters");
	await tab.waitText(/fleet-wide note/);
	assert.deepEqual(sections(bubble(tab, "merged cp-a")), [null, "picp", "atlas"], "All renders as before");
	assert.deepEqual(reads(), ["/api/sessions?view=you&transcript=1"], "a selection change re-reads nothing and keeps the screen mounted");

	const rows = tab.$$(ROWS).map((a) => a.textContent);
	assert.deepEqual(rows, ["#All projects", ...["atlas", ...MANY, "picp"].map((n) => `#${n}`)], "All, then the session's registered names sorted, none truncated; solo has none");
	assert.equal(tab.$('select[aria-label="Filter by project"]'), null, "one filter control: no header dropdown");
	await choose(tab, "p17");
	await until(() => tab.$$(".session-bubble").length, (n) => n === 1, "a large tag set matches any one of its names");
	tab.go(`${FULL}&project=solo`);
	await until(() => shown(tab), (text) => /No loaded entries for solo/.test(text), "a registered project with no messages");
	assert.equal(chosen(tab), "solo", "the selection keeps a row outside the session");

	const renamed = await d.open(`${FULL}&project=old-name`);
	await renamed.waitText(/No loaded entries for old-name/);
	assert.deepEqual([chosen(renamed), renamed.$$(".session-bubble").length], ["old-name", 0], "an unknown or renamed name stays in the hash and its row, explicitly empty");
	const reloaded = await tab.reopen(`${FULL}&project=atlas`);
	await reloaded.waitText(/sidecar target/);
	assert.equal(chosen(reloaded), "atlas", "reload keeps the selection");
	reloaded.go(`${FULL}&untagged=1`);
	await reloaded.waitText(/general chatter/);
	reloaded.go(`${FULL}&project=atlas`);
	await until(() => shown(reloaded), (text) => text.includes("sidecar target") && !text.includes("general chatter"), "Back to the earlier selection");

	const picker = await reloaded.find('select[aria-label="Operator session file"]');
	for (const option of picker.querySelectorAll("option")) option.toggleAttribute("selected", option.getAttribute("value") === "gone.jsonl");
	picker.dispatchEvent(new reloaded.window.Event("change", { bubbles: true }));
	assert.equal(reloaded.window.location.hash, "#sessions?view=you&transcript=1&project=atlas&session=gone.jsonl", "the file picker keeps the selection");
	reloaded.go(reloaded.window.location.hash);
	await reloaded.waitText(/Operator transcript missing/);
	assert.match(shown(reloaded), /No recorded entries/);
	assert.doesNotMatch(shown(reloaded), /No loaded entries for/, "no records is not no matches");
});

// Scenario: a project selection narrows only the transcript
//   Given an atlas ask and a P1 job reference   When the operator picks picp
//   Then the reference, the open-ask count and a pending send keep the full data
test("M1-sections-composer: a selection keeps the P1 reference, pending sends and the open-ask count on the full data", { timeout: 120_000 }, async (t) => {
	const d = await tagged(t);
	write(join(d.stateDir, "operator/asks.jsonl"), jsonl([{ type: "open", id: "ask-aaaa", project: "atlas", question: "Merge atlas?", created_at: local(15, 8), recommendation: "Merge", options: [{ label: "Merge", consequence: "Lands" }] }]));
	const session = await operatorSession(t, d.stateDir);
	const reference = { kind: "job", project: "picp", job_id: "cp-a" };
	const tab = await d.open(`${FULL}&${new URLSearchParams({ ref: JSON.stringify(reference) })}`);
	await tab.find(".evidence-chip");
	await choose(tab, "picp");
	assert.equal(new URLSearchParams(tab.window.location.hash.split("?")[1]).get("ref"), JSON.stringify(reference), "the selection never clobbers the reference link");
	await until(() => shown(tab), (text) => !text.includes("general chatter"), "the picp selection");
	assert.equal(tab.$(".evidence-chip summary")?.textContent, "job cp-a (picp)", "the chip is unchanged");
	assert.deepEqual([tab.$(".session-strip .workspace-badge-ask")?.textContent, tab.$$(".session-pinned, .decision-card").length], ["1", 0], "an atlas ask still counts under picp; no inline decisions panel");
	tab.type(tab.$("textarea")!, "What is left on cp-a?");
	tab.click(await tab.find(".operator-composer-send", (b) => !b.hasAttribute("disabled")));
	const [message] = (await until(() => session.injected, (rows) => rows.length === 1, "the one send"))[0]!;
	assert.deepEqual(JSON.parse(/Resolve read-only with cp_parent jobs (\{.*\})/.exec(message)![1]!), { mode: "show", job_id: "cp-a", evidence: reference }, "the exact reference identity");
	await tab.find(".session-pending");
	assert.ok(!shown(tab).includes("general chatter"), "the pending send shows beside the filtered transcript");
});
