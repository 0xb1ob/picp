/**
 * M3 slice 1 (cp-zm9f): one dark palette and the compact chat transcript, through `bin/cp-view` on a scratch home and
 * the served app in its linkedom tab (DOM, classes and served CSS; no layout — the browser fixture's screenshots are
 * the layout evidence).
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { operatorSessionsFile } from "../../src/viewer/operator-sessions.ts";
import { jsonl, viewer, write } from "../harness/conversations.ts";
import { activityOn, openTab, until } from "../harness/dashboard.ts";

/** The minified stylesheet the served page links. */
const servedCss = async (d: { get(path: string): Promise<{ text: string }> }) => (await d.get(String(/<link rel="stylesheet" href="([^"]+)"/.exec((await d.get("/")).text)?.[1]))).text;
/** Every declaration the served CSS gives `selector` in `sheet`, in order. */
const rules = (sheet: string, selector: string) => [...sheet.matchAll(/(?<=^|[{}])([^{}@]+)\{([^{}]*)\}/g)].filter((m) => m[1] === selector).map((m) => m[2]).join(";");
/** Apple minimal v2 (picp-new-design-2026-12-11.html): the design's dark tokens and the roles tokens.css aliases to them. */
const DESIGN = { win: "#1c1c1e", side: "#232325", grp: "#28282b", grp2: "#313135", l1: "#f5f5f7", l2: "#ebebf5a8", l3: "#ebebf594", sep: "#ffffff14",
	acc: "#0a84ff", grn: "#30d158", page: "var(--win)", background: "var(--win)", nav: "var(--side)", surface: "var(--grp)", raised: "var(--grp2)",
	border: "var(--sep)", divider: "var(--sep)", text: "var(--l1)", muted: "var(--l2)", dim: "var(--l3)", green: "var(--grn)", coral: "#ff453a",
	amber: "#ff9f0a", blue: "var(--acc)", focus: "var(--acc)" };
/** The light overrides (the design's `.light`): the window turns white and the accent darkens. */
const LIGHT = { win: "#ffffff", side: "#f5f5f7", l1: "#1d1d1f", acc: "#0068d9", amber: "#a85600", coral: "#d70015" };
/** Each screen: its root class, the item it lights (desktop sidebar, phone tab bar) and its desktop section order. */
const SCREENS: Array<[string, string, string, string, string[]]> = [
	// Apple v2 X1/X2: no inspector opens by default and the rail's groups are buttons, so Chat has no section heading.
	["#sessions", "sessions", "Operator", "Chat", []],
	["#overview", "overview", "Overview", "More", ["In flight · 0", "Lined up · -", "Landed today · 0 merged"]],
	["#decisions", "decisions", "Decisions", "More", ["Awaiting you · Nothing needs you", "Worth a look", "What comes to you"]],
	["#jobs", "jobs-screen", "Jobs", "Jobs", ["Running", "Done today"]],
	["#stats", "stats", "More", "More", ["Jobs finished", "Spend", "Tokens", "Merge rate", "Median wall clock", "Decisions", "Jobs finishedper hour",
		"Median time per phasefinished jobs", "Tokens by modelper hour, millions", "Spend by model", "Parentresponsiveness and waste · all projects",
		"Mandatesspend and tokens against each grant, in this range"]],
	["#settings", "settings-screen", "More", "More", ["Devices", "Notifications"]],
	["#reports", "jobs-screen", "More", "More", ["Published · 0", "Job reports · 0", "Handoffs"]],
	["#files", "files", "More", "More", ["Projects", "Live worktrees · 0"]],
	["#map", "map-screen", "Jobs", "Jobs", ["Select a job or mandate"]],
];

test("M3-transcript-theme: one token set on Sessions and all eight other screens, dark with a light-scheme block; layouts and section order kept", { timeout: 180_000 }, async (t) => {
	const d = await viewer(t);
	const css = await servedCss(d);
	const root = rules(css, ":root");
	assert.match(root, /color-scheme:light dark/, "the canvas and native controls follow the device's scheme");
	for (const [name, hex] of Object.entries(DESIGN)) assert.ok(root.includes(`--${name}: ${hex};`), `design token --${name}: ${hex}`);
	assert.equal(css.match(/prefers-color-scheme/g)?.length, 1, "one light-scheme block");
	const light = rules(css.slice(css.indexOf("@media(prefers-color-scheme:light)")), ":root");
	for (const [name, hex] of Object.entries(LIGHT)) assert.ok(light.includes(`--${name}: ${hex};`), `light token --${name}: ${hex}`);
	assert.doesNotMatch(css, /\brgba?\(/, "translucent tokens are 8-digit hex, never rgba");
	const others = [...css.matchAll(/(?<=^|[{}])([^{}@]+)\{([^{}]*)\}/g)].filter((m) => m[1] !== ":root");
	assert.deepEqual(others.filter((m) => /(?:^|;)--(?:page|background|nav|surface|raised|border|divider|text|muted|dim|green):/.test(m[2]!)).map((m) => m[1]), [],
		"no screen redefines a palette role");
	assert.deepEqual(others.filter((m) => /#[\da-f]{3,8}\b/i.test(m[2]!)).map((m) => m[1]), [], "no colour literal outside the tokens");
	assert.doesNotMatch(css, /font-family:(?!var\(--font-(?:sans|mono)\)|inherit)/, "every family is a system font token");
	for (const wide of [false, true]) for (const [hash, screen, desktop, phone, sections] of SCREENS) {
		const tab = await openTab(t, d.port, hash, activityOn(), undefined, {}, wide);
		const main = await tab.find(`.shell-main > .${screen}`);
		if (sections.length) await tab.find("h2", (h) => h.textContent === sections[0]);
		assert.equal(tab.$(".shell")!.getAttribute("class"), hash === "#sessions" ? "shell shell-sessions" : "shell", `${hash}: no theme variant on the shell`);
		// Count screen roots only: Shell's transient .page-header-fallback sibling is chrome, not a second screen.
		assert.equal(tab.$$(".shell-main > :not(.page-header-fallback)").length, 1, `${hash}: one screen root`);
		assert.deepEqual(tab.$$(`${wide ? ".shell-sidebar-nav > a" : ".shell-tabs a"}[aria-current=page] .shell-nav-label`).map((a) => a.textContent), [wide ? desktop : phone], `${hash}: nav owner`);
		if (wide) assert.deepEqual(tab.$$("h2").map((h) => h.textContent), sections, `${hash}: section order`);
		// The composer's auto-height is set through CSSOM (OperatorComposer), not markup; nothing else carries a style.
		assert.deepEqual(tab.$$("[style]").filter((el) => !el.matches(".operator-composer textarea")).map((el) => el.tagName), [], `${hash}: no inline style`);
		tab.close();
	}
});

const at = (hm: string) => `2026-11-01T${hm}:00Z`;
const line = (hm: string, message: unknown) => ({ type: "message", timestamp: at(hm), message });
const call = (id: string, name: string, result: string) => [
	line("14:00", { role: "assistant", content: [{ type: "toolCall", id, name, arguments: { id } }] }),
	line("14:00", { role: "toolResult", toolCallId: id, toolName: name, content: [{ type: "text", text: result }] }),
];

test("M3-transcript-chat: the operator chat keeps its steps pill and cards in a 720 px column (32 px sides, 14 px on a phone); Reports keeps its boards; nothing to acknowledge", { timeout: 180_000 }, async (t) => {
	const d = await viewer(t, { seed: (stateDir, home) => {
		const file = join(home, "pi-sessions", "chat.jsonl");
		write(file, jsonl([
			line("14:00", { role: "user", content: [{ type: "text", text: "OWN-MESSAGE" }] }),
			...call("t1", "read", "Read 42 lines"), ...call("t2", "bash", "Ran npm test"),
			line("14:01", { role: "assistant", content: [{ type: "text", text: "REPLY-CARD" }] }),
		]));
		write(operatorSessionsFile(join(stateDir, "sessions")), jsonl([{ at: at("13:00"), session_file: file }]));
	} });
	const css = await servedCss(d);
	const wide = css.indexOf(".session-entries{max-width:720px"), split = css.lastIndexOf("@media(min-width:900px)", wide);
	assert.ok(split > 0 && wide > split, "the 720 px column is desktop only");
	assert.match(rules(css.slice(0, split), ".session-entries"), /^padding:0 14px$/, "phone: 14 px sides");
	assert.match(rules(css.slice(split), ".session-entries"), /^max-width:720px;margin:0 auto;padding:0 32px$/, "desktop: 720 px, 32 px sides (Apple v2 `.col`)");
	assert.match(rules(css, ".session-steps-open>.session-steps-card"), /max-width:640px/, "an open steps card stays compact");
	for (const desktop of [false, true]) {
		const tab = await openTab(t, d.port, "#sessions?view=you&transcript=1", activityOn(), undefined, {}, desktop);
		await tab.waitText(/REPLY-CARD/);
		assert.deepEqual(tab.$$(".session-steps > .session-tools").map((pill) => pill.textContent), ["≡ 2 steps · Read 42 lines ▸"], "the run is one steps pill");
		assert.deepEqual([tab.$$(".session-own").length > 0, tab.$$(".session-other").length > 0], [true, true], "own pill and the session's card");
		assert.doesNotMatch(tab.text(), /acknowledg/i, "M2: no acknowledgement in chat");
		tab.close();
	}
	const answers = await openTab(t, d.port, "#answers", activityOn(), undefined, {}, true);
	await answers.find("h2", (h) => h.textContent === "Published · 0");
	assert.deepEqual(answers.$$(".shell-sidebar-nav > a[aria-current=page] .shell-nav-label").map((a) => a.textContent), ["More"], "#answers opens Reports, under More");
	assert.doesNotMatch(answers.text(), /acknowledg/i);
});

test("M3-fidelity-transcript: replies are unboxed text, own bubbles the accent, an open run an inline rail; pending sends, asks and relays stay boxed", { timeout: 180_000 }, async (t) => {
	const d = await viewer(t, { seed: (stateDir, home) => {
		const file = join(home, "pi-sessions", "chat.jsonl");
		write(file, jsonl([
			line("14:00", { role: "user", content: [{ type: "text", text: "OWN-MESSAGE" }] }),
			...call("t1", "read", "Read 42 lines"), ...call("t2", "bash", "Ran npm test"),
			line("14:01", { role: "assistant", content: [{ type: "text", text: "REPLY-CARD" }] }),
		]));
		write(operatorSessionsFile(join(stateDir, "sessions")), jsonl([{ at: at("13:00"), session_file: file }]));
	} });
	const css = await servedCss(d);
	// Negative control: restoring the raised reply card or the filled steps card (design frames 1, 5, 6, 12) fails here.
	assert.match(rules(css, ":root"), /--session-you: var\(--acc\);--session-you-text: #ffffff;/, "Apple v2: the own bubble is the accent with white text");
	assert.equal(rules(css, ".session-other>.session-body"), "padding:0;background:transparent;border:0;border-radius:0;max-width:670px", "a reply is unboxed text");
	assert.match(rules(css, ".session-own>.session-body"), /background:var\(--session-you\);color:var\(--session-you-text\);border:0;border-radius:19px;/, "Apple v2 `.me .bb`: a 19 px pill");
	assert.equal(rules(css, ".session-grouped.session-other>.session-body"), "", "a grouped reply has no card radius either");
	assert.match(rules(css, ".session-body p"), /^font-size:15px;line-height:23px/, "phone reply text 15/23");
	assert.equal(rules(css, ".session-own .session-body p,.session-own .md ul,.session-own .md ol"), "line-height:21px", "only the own bubble tightens to 21 px");
	assert.match(rules(css, ".session-steps-open>.session-steps-card"), /padding:2px 0 2px 12px;background:transparent;border:0;border-left:2px solid var\(--border\);border-radius:0$/, "the open run is a rail");
	assert.match(rules(css, ".session-steps-rows .session-tool summary"), /min-height:28px;padding:2px 0;font-size:12\.5px;line-height:18px$/, "28 px step rows");
	assert.match(rules(css, ".session-pending>.session-body"), /background:var\(--surface\);border:1px dashed var\(--muted\)/, "a queued send keeps its dashed box");
	assert.match(rules(css, ".session-pending-failed>.session-body"), /border-style:solid/, "a failed send keeps its solid box");
	assert.match(rules(css, ".session-notice"), /background:var\(--surface\);border:1px solid var\(--border\);border-radius:14px/, "an ask keeps its card");
	assert.match(rules(css, ".session-rollup"), /border:1px solid var\(--border\);border-radius:12px/, "a relay rollup keeps its card");
	// Apple v2 `.op`: no reply avatar on a phone (screen 13); from 900 px a 22 px `.av` with the 34 px inset.
	// Negative control: restoring the 20 px avatar or the 28 px inset fails here.
	assert.match(rules(css, ".session-other>.session-who>.session-avatar"), /^position:absolute;left:0;top:0;display:none;/,
		"phone: replies run full width without an avatar");
	const wide = css.slice(css.lastIndexOf("@media(min-width:900px)", css.indexOf(".session-entries{max-width:720px")));
	assert.equal(rules(wide, ".session-other>.session-who>.session-avatar"), "display:flex;width:22px;height:22px;font-size:9.5px;font-weight:700", "desktop: a 22 px reply avatar");
	assert.deepEqual([".session-message.session-other", ".session-steps", ".session-rollup-head,.session-rollup-meta"].map((s) => rules(wide, s)),
		["padding-left:34px", "padding-left:34px", "padding-left:34px"], "desktop: reply text, runs and rollups 34 px in");
	for (const desktop of [false, true]) {
		const tab = await openTab(t, d.port, "#sessions?view=you&transcript=1", activityOn(), undefined, {}, desktop);
		await tab.waitText(/REPLY-CARD/);
		tab.click(tab.$(".session-steps > .session-tools")!);
		await tab.find(".session-steps-open > .session-steps-card > .session-steps-rows");
		assert.equal(tab.$$(".session-steps-open .session-steps-rows .session-tool").length, 2, "both steps sit in the rail");
		assert.ok(tab.$(".session-other .session-avatar") && tab.$(".session-own > .session-body"), "the reply keeps its avatar header; the own bubble its body");
		tab.close();
	}
});

const JOB = "cp-s2-close-ie8w", PR = "https://github.com/o/picp/pull/316";
test("full-match-transcript: time-first step rows behind \"N earlier\", a compact job suffix, and a PR chip whose unknown slots stay unknown", { timeout: 180_000 }, async (t) => {
	const d = await viewer(t, { seed: (stateDir, home) => {
		const file = join(home, "pi-sessions", "chat.jsonl");
		const step = (id: string, hm: string) => [line(hm, { role: "assistant", content: [{ type: "toolCall", id, name: "bash", arguments: { id } }] }),
			line(hm, { role: "toolResult", toolCallId: id, toolName: "bash", content: [{ type: "text", text: `ran ${id}` }] })];
		write(file, jsonl([
			{ type: "custom_message", timestamp: at("14:20"), customType: "cp-bridge", display: true, content: `[cp-bridge wake job=${JOB}]\nCI green` },
			...["s1", "s2", "s3", "s4", "s5"].flatMap((id, i) => step(id, `14:2${i + 1}`)),
			line("14:30", { role: "assistant", content: [{ type: "text", text: `REPLY-CARD on ${PR}` }] }),
		]));
		write(operatorSessionsFile(join(stateDir, "sessions")), jsonl([{ at: at("13:00"), session_file: file }]));
		write(join(stateDir, "fleet.json"), { jobs: [{ job_id: JOB, project: "picp", phase: "held", receipts: [{ kind: "pr", url: PR }] }] });
	} });
	const css = await servedCss(d);
	// Negative control: restoring the old progress ordering (time last, `order:1`) fails these two.
	assert.match(rules(css, ".session-steps-rows"), /grid-template-columns:16px auto fit-content\(14ch\) minmax\(0,1fr\)/, "time, tool, summary");
	assert.doesNotMatch(rules(css, ".session-steps-rows .session-tool summary>.session-time"), /order:/, "the time stays first in DOM and grid order");
	const tab = await openTab(t, d.port, "#sessions?view=you&transcript=1", activityOn(), undefined, {}, true);
	await tab.waitText(/REPLY-CARD/);
	const pill = tab.$(".session-steps > .session-tools")!;
	assert.deepEqual([pill.textContent, pill.getAttribute("title")], ["≡ 6 steps · ie8w ▸", JOB], "a compact suffix; the full id in the title");
	tab.click(pill);
	const earlier = await tab.find(".session-steps-earlier");
	const rows = () => tab.$$(".session-steps-rows .session-tool > summary").map((s) => [...s.children].map((c) => c.textContent).join("|"));
	assert.deepEqual([earlier.textContent, rows()], ["2 earlier ▸", ["14:23|bash|ran s3", "14:24|bash|ran s4", "14:25|bash|ran s5"]], "the last three, time first");
	assert.equal(tab.$(".session-steps-link")?.getAttribute("title"), JOB, "the job link keeps the full id");
	tab.click(earlier);
	await until(() => rows().length, (n) => n === 5, "the earlier rows");
	assert.deepEqual([rows()[0], tab.$(".session-steps-earlier")?.getAttribute("aria-expanded")], ["14:21|bash|ran s1", "true"], "earlier events are recoverable");
	// No stale-chip success: nothing recorded for review or CI reads as unknown, never as green or pass.
	const chip = await tab.find("a.pr-chip");
	// Full match S3 C1: "review unknown" / "CI unknown" (S2's slot text) became glyph + name, the state in its title.
	assert.deepEqual([...chip.children].slice(1).map((c) => c.textContent), ["#316", "○ Review", "○ CI", chip.querySelector(".pr-chip-state")!.textContent],
		"Review → CI → Merge slots");
	assert.deepEqual([chip.querySelector(".pr-chip-review-pass, .pr-chip-ci-green") === null, /latest recorded: review unknown, CI unknown/.test(chip.getAttribute("title")!)], [true, true],
		"no success painted; the title says it is the latest record");
	const ci = chip.querySelector(".pr-chip-ci")!;
	assert.deepEqual([ci.querySelector(".pr-chip-glyph")!.textContent, ci.getAttribute("title"), ci.className], ["○", "CI unknown", "pr-chip-slot pr-chip-ci pr-chip-ci-unknown"],
		"C1: an unknown CI slot is the neutral hollow glyph, named in its title, never ✓");
});

/** Every page: [hash, the screen's marker, the desktop sidebar item it lights, the phone tab it lights]. */
const TRAVERSE: Array<[string, string, string, string]> = [
	["#sessions", ".shell-main > .sessions", "Operator", "Chat"], ["#jobs", '.shell-main > .jobs-screen nav[aria-label="Jobs view"]', "Jobs", "Jobs"],
	["#jobs?view=history", '.jobs-history-link[href="#jobs"]', "Jobs", "Jobs"], ["#board", ".shell-main > .board-screen", "Jobs", "Jobs"],
	["#map", ".shell-main > .map-screen", "Jobs", "Jobs"], ["#more", ".shell-main > .more", "More", "More"], ["#overview", ".shell-main > .overview", "Overview", "More"],
	["#decisions", ".shell-main > .decisions", "Decisions", "More"], ["#stats", ".shell-main > .stats", "More", "More"],
	["#reports", 'section[aria-label="Published reports"]', "More", "More"], ["#schedules", ".shell-main > .schedule-screen", "More", "More"],
	["#files", ".shell-main > .files", "More", "More"], ["#settings", ".shell-main > .settings-screen", "More", "More"],
];
/** Apple v2: the desktop sidebar's Operator, Overview, Decisions, Jobs, More; the phone tabs keep Chat, Jobs, More. */
const NAVS: Record<string, string[][]> = {
	"Desktop primary": [["#sessions", "Operator"], ["#overview", "Overview"], ["#decisions", "Decisions"], ["#jobs", "Jobs"], ["#more", "More"]],
	Primary: [["#sessions", "Chat"], ["#jobs", "Jobs"], ["#more", "More"]],
};

test("M3-nav: the desktop sidebar adds Overview and Decisions; the phone keeps Chat, Jobs and More; every view keeps its URL", { timeout: 180_000 }, async (t) => {
	const d = await viewer(t, { seed: (stateDir, home) => {
		write(join(home, ".pi-command-post", "jobs.json"), { jobs: [{ id: "cp-nav", title: "NAV-JOB", status: "closed", labels: ["project:picp", "kind:ship"], blocked_by: [] }] });
		write(join(stateDir, "artifacts", "cp-nav", "report.md"), "# NAV-REPORT\n");
	} });
	const css = await servedCss(d);
	// 899/900: one rule swaps the tab bar for the sidebar; no More row is width-specific any more.
	assert.match(css, /@media\(min-width:900px\)\{[^@]*\.shell-header,\.shell-tabs\{display:none\}/, "the 900 px switch");
	assert.doesNotMatch(css, /more-phone/, "More lists the same rows below and from 900 px");
	const lit = (tab: Awaited<ReturnType<typeof openTab>>) => ["Desktop primary", "Primary"].map((nav) =>
		tab.$$(`nav[aria-label="${nav}"] a[aria-current=page] .shell-nav-label`).map((a) => a.textContent).join());
	for (const wide of [false, true]) {
		const tab = await openTab(t, d.port, "#sessions", activityOn(), undefined, {}, wide);
		await tab.find(TRAVERSE[0]![1]);
		// Negative control: Overview or Decisions in the phone tab bar, or the old three-item desktop nav, fails here.
		for (const [nav, want] of Object.entries(NAVS)) {
			assert.deepEqual(tab.$$(`nav[aria-label="${nav}"] a`).map((a) => [a.getAttribute("href"), a.querySelector(".shell-nav-label")?.textContent]), want, `${nav}: primary nav`);
		}
		for (const [hash, marker, desktop, phone] of TRAVERSE) {
			tab.go(hash);
			await tab.find(marker);
			assert.deepEqual(lit(tab), [desktop, phone], `${hash} lights ${desktop} / ${phone} (wide: ${wide})`);
		}
		tab.go("#more");
		await tab.find(".more-menu");
		assert.deepEqual(tab.$$(".more-menu > a").map((a) => [a.getAttribute("href"), a.getAttribute("class") || null]),
			["#overview", "#decisions", "#stats", "#reports", "#schedules", "#files", "#settings"].map((href) => [href, null]), "More: seven rows on both widths (desktop CSS hides Overview and Decisions, apple-v2-more)");
		const proto = tab.window.HTMLElement.prototype as { showModal?: () => void; close?: () => void };
		proto.showModal ??= function (this: Element) { this.setAttribute("open", ""); };
		proto.close ??= function (this: Element) { this.removeAttribute("open"); };
		tab.click(tab.$(".shell-search")!);
		await tab.find("dialog .search-shortcuts a");
		const go = tab.$$(".search-shortcuts a").map((a) => [a.getAttribute("href"), a.querySelector(".search-label > span")?.textContent]);
		assert.deepEqual(go.find(([href]) => href === "#sessions"), ["#sessions", "Chat"], "search labels Sessions Chat");
		assert.deepEqual(go.map(([href]) => href).toSorted(), TRAVERSE.map(([hash]) => hash).filter((h) => !h.includes("?")).toSorted(), "every search page is traversed");
		tab.close();
		for (const [hash, marker, owner] of [["#job/cp-nav", ".job-detail", "Jobs"], ["#report/cp-nav", ".report-page", "More"]] as const) {
			const fresh = await openTab(t, d.port, hash, activityOn(), undefined, {}, wide);
			await fresh.find(marker);
			assert.deepEqual(lit(fresh), [owner, owner], `fresh ${hash} lights ${owner}`);
			fresh.close();
		}
	}
});

test("M3-shell: desktop Chat is one 260 px column of the shared sidebar (search, Operator row and nav), chats and the status foot; every rail is 260 px; selects use the system sans", { timeout: 180_000 }, async (t) => {
	const d = await viewer(t);
	const css = await servedCss(d);
	// Apple v2 `.sb`: negative control — the old 261 px Chat column or 208 px rail fails here.
	const wide = css.indexOf(".sessions{position:relative;display:grid"), split = css.lastIndexOf("@media(min-width:900px)", wide);
	assert.ok(split > 0 && wide > split, "the combined column is desktop only");
	assert.match(rules(css.slice(split), ".sessions"), /grid-template-columns:var\(--sidebar-width,260px\) minmax\(0,1fr\);grid-template-rows:minmax\(0,1fr\)/, "one 260 px column");
	assert.match(rules(css.slice(split), ".session-sidebar"), /grid-row:1 \/ -1;.*padding:12px 10px;.*background:var\(--nav\)/, "full height on the rail's surface");
	assert.match(rules(css, ".shell .sessions>.page-header>h1"), /clip-path:inset\(50%\)/, "no title row of its own; the <h1> stays");
	assert.match(rules(css, ".shell-sidebar"), /width:var\(--sidebar-width,260px\)/, "every screen's rail is the same 260 px column");
	assert.doesNotMatch(css, /--sidebar-width,(?!260px)/, "no other default width");
	assert.doesNotMatch(css, /281px/, "no second Chats column anywhere, open surfaces included");
	assert.equal(rules(css, "select"), "font-family:var(--font-sans)", "Stats selects: the family only, sizes untouched");
	const tab = await openTab(t, d.port, "#sessions", activityOn(), undefined, {}, true);
	await tab.find(".shell-main > .sessions");
	assert.equal(await until(() => tab.$(".shell-sidebar"), (rail) => rail === null, "the rail claim"), null, "Chat drops the shell's rail");
	const column = tab.$(".session-sidebar")!;
	// Apple v2 `.sb`: Search ⌘K, the nav (Operator row first), projects, Fleet, then the status foot; no brand.
	// Negative control: the old brand row, icon-only rail or a second Operator row in the chats fails here.
	// Apple v2 X2: the groups are the other pages' `.shell-groups` (Projects, Fleet); negative control: the old Chats list.
	assert.deepEqual([...column.children].map((el) => el.getAttribute("class") ?? el.tagName), ["shell-desktop-search", "shell-sidebar-nav", "shell-groups", "workspace-status"],
		"search, nav, the rail's groups and the foot in one column");
	assert.deepEqual([...column.querySelectorAll(".shell-groups > .shell-group")].map((s) => s.firstChild?.nextSibling?.textContent), ["Projects", "Fleet"],
		"the Projects and Fleet headers below the nav");
	assert.equal(column.querySelectorAll(".session-choice").length, 0, "the nav draws the one Operator row; no Chats rows");
	assert.ok(column.querySelector('.shell-groups [aria-label="Projects"]'), "project filters below the nav");
	assert.deepEqual(column.querySelectorAll(".shell-brand, .shell-icon-nav, .shell-rail-head, .shell-rail-search").length, 0, "no brand, no bottom-left icon buttons");
	const search = column.querySelector(".shell-desktop-search")!;
	assert.deepEqual([search.textContent, column.querySelectorAll('nav[aria-label="Desktop primary"]').length, tab.$$('.session-sidebar nav[aria-label="Desktop primary"] a').map((a) => [a.getAttribute("href"), a.querySelector(".shell-nav-label")?.textContent])],
		["Search⌘K", 1, NAVS["Desktop primary"]], "one labelled nav block, as on other pages");
	const proto = tab.window.HTMLElement.prototype as { showModal?: () => void; close?: () => void };
	proto.showModal ??= function (this: Element) { this.setAttribute("open", ""); };
	proto.close ??= function (this: Element) { this.removeAttribute("open"); };
	tab.click(search);
	await tab.find("dialog[open] .search-shortcuts a");
	assert.equal(tab.$(".sessions > .page-header > h1")?.textContent, "Chats");
	// Each nav link's own href opens its screen and lights itself; Chat brings the unified column back.
	const label = (a: Element | null) => a?.querySelector(".shell-nav-label")?.textContent;
	for (const [name, marker] of [["Jobs", ".shell-main > .jobs-screen"], ["More", ".shell-main > .more"], ["Overview", ".shell-main > .overview"], ["Operator", ".shell-main > .sessions"]] as const) {
		const link = tab.$$('nav[aria-label="Desktop primary"] a').find((a) => label(a) === name)!;
		tab.go(link.getAttribute("href")!);
		await tab.find(marker);
		assert.equal(await until(() => label(tab.$('nav[aria-label="Desktop primary"] a[aria-current=page]')), (lit) => lit === name, `${name} lit`), name);
	}
	assert.ok(await until(() => tab.$(".session-sidebar > .shell-sidebar-nav"), (nav) => nav !== null, "the column back"), "Chat keeps the shared nav block");
	tab.go("#stats");
	await tab.find(".shell-main > .stats");
	assert.ok(await until(() => tab.$(".shell-sidebar .shell-sidebar-nav"), (nav) => nav !== null, "the rail back"), "leaving Chat restores the shell's rail");
	assert.ok(tab.$$(".stats select").length > 0, "Stats keeps its selects");
	tab.close();
});
