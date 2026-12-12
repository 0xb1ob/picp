/**
 * M3 slice 4 (cp-zm9f): the operator composer's `/` commands and job references, and the context panel across 900 px,
 * through `bin/cp-view` on a scratch home and the served app in its linkedom tab (DOM, classes, keyboard events and
 * served CSS; no layout — the browser fixture's `m3-composer` screenshots are the layout evidence).
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { LAYOUT } from "../../src/contracts.ts";
import { OperatorAsks } from "../../src/operator-asks.ts";
import { operatorSessionsFile } from "../../src/viewer/operator-sessions.ts";
import { type Context, viewer } from "../harness/conversations.ts";
import { browserShims, dashboard, openTab, operatorSession, type Tab, until } from "../harness/dashboard.ts";
import { syntheticPng } from "../harness/images.ts";

process.env.TZ = "UTC";
const NOON = Date.parse(`${new Date().toISOString().slice(0, 10)}T12:00:00Z`);
const iso = (minutes: number) => new Date(NOON - minutes * 60_000).toISOString();
const CHAT = "#sessions?view=you&transcript=1";
const STATUS = "What is running and what needs me";

/** A chat with one open ask, two ledger jobs in two projects, a fleet-only job (no ledger project) and one skill. */
function seed(stateDir: string, home: string) {
	const put = (file: string, value: unknown) => {
		mkdirSync(dirname(join(home, file)), { recursive: true });
		writeFileSync(join(home, file), typeof value === "string" ? value : JSON.stringify(value));
	};
	put("pi-sessions/chat.jsonl", `${JSON.stringify({ type: "message", timestamp: iso(10), message: { role: "assistant", content: [{ type: "text", text: "REPLY-CARD" }] } })}\n`);
	mkdirSync(join(stateDir, "sessions"), { recursive: true });
	writeFileSync(operatorSessionsFile(join(stateDir, "sessions")), `${JSON.stringify({ at: iso(20), session_file: join(home, "pi-sessions", "chat.jsonl") })}\n`);
	mkdirSync(join(stateDir, "operator"), { recursive: true });
	new OperatorAsks(join(stateDir, "operator", "asks.jsonl")).open({ project: "picp", question: "Merge PR 315 now?", recommendation: "Merge now",
		options: [{ label: "Merge now", consequence: "Lands on green CI" }, { label: "Hold", consequence: "Waits for a review" }] });
	const job = (id: string, project: string) => ({ id, title: `Title ${id}`, status: "in_progress", labels: [`project:${project}`, "kind:ship"], blocked_by: [] });
	put(".pi-command-post/jobs.json", { jobs: [job("cp-live", "picp"), job("cp-other", "atlas")] });
	put(LAYOUT.fleetFile, { jobs: ["cp-live:picp", "cp-other:atlas", "cp-orphan:picp"].map((pair) => {
		const [job_id, project] = pair.split(":");
		return { job_id, project, kind: "ship", phase: "held", ...(job_id === "cp-orphan" ? {} : { dispatched_at: iso(60) }) };
	}) });
	put("skills/teach/SKILL.md", "---\ndescription: Explain step by step\n---\n\n# Body\n");
	mkdirSync(join(dirname(stateDir), "data"), { recursive: true });
	writeFileSync(join(dirname(stateDir), "data", "projects.json"), JSON.stringify({ projects: [{ name: "picp" }, { name: "atlas" }] }));
}
const start = async (t: Context, online = true) => {
	const d = await dashboard(t, { at: new Date(NOON).toISOString(), seed });
	if (online) await operatorSession(t, d.stateDir);
	return d;
};
/** Renders and their effects (after paint: the tab's 16 ms frame) have run. */
const settle = () => new Promise((done) => setTimeout(done, 50));
const field = (tab: Tab) => tab.$(".operator-composer textarea") as unknown as HTMLTextAreaElement;
const options = (tab: Tab) => tab.$$('[role="listbox"] [role="option"]').map((o) => o.textContent);
const sends = (tab: Tab) => tab.started.filter((r) => r === "POST /api/operator/message").length;
/** Matching node count: assertions compare numbers, as inspecting a failed linkedom node walks the whole DOM. */
const n = (tab: Tab, selector: string) => tab.$$(selector).length;
/** Types into the composer with the caret at the end, as a browser reports `selectionStart`. */
async function type(tab: Tab, value: string) {
	Object.defineProperty(field(tab), "selectionStart", { configurable: true, writable: true, value: value.length });
	tab.type(field(tab) as unknown as Element, value);
	await settle();
}
/** A keydown on the composer field with the browser's IME flag. */
async function press(tab: Tab, key: string, isComposing = false) {
	const event = new tab.window.Event("keydown", { bubbles: true, cancelable: true });
	Object.defineProperties(event, { key: { value: key }, isComposing: { value: isComposing }, keyCode: { value: isComposing ? 229 : 0 } });
	(field(tab) as unknown as Element).dispatchEvent(event);
	await settle();
	return event.defaultPrevented;
}
const escapeBody = (tab: Tab) => tab.key(tab.document.body as unknown as Element, "Escape").defaultPrevented;

test("M3-composer-typed: a `/` draft offers /status, /jobs and /stop; Enter/Tab pick them without sending, Escape and IME never send, @ skills stay", { timeout: 180_000 }, async (t) => {
	const d = await start(t);
	const tab = await openTab(t, d.port, CHAT, new Map(), undefined, {}, true);
	const focused = browserShims(t, tab);
	await tab.waitText(/REPLY-CARD/);
	await tab.find(".operator-composer textarea");
	await type(tab, "/");
	assert.deepEqual([tab.$('[role="listbox"]')!.getAttribute("aria-label"), options(tab)], ["Commands", [`/status${STATUS}`, "/jobsOpen the jobs drawer", "/stopAsk the operator to stop a job"]]);
	assert.doesNotMatch(tab.text(), /\/thread/, "the retired /thread command is gone");

	await type(tab, "/j");
	assert.deepEqual(options(tab), ["/jobsOpen the jobs drawer"]);
	assert.equal(await press(tab, "Enter"), true);
	await tab.find("dialog.workspace-jobs[open]");
	assert.deepEqual([field(tab).value, sends(tab)], ["", 0], "/jobs is navigation: the slash leaves the draft, nothing is sent");
	assert.equal(escapeBody(tab), true);
	await until(() => n(tab, "dialog.workspace-jobs"), (c) => c === 0, "Escape to close the drawer");
	assert.ok(focused() === field(tab), "focus returns to the composer");

	await type(tab, "/st");
	assert.equal(await press(tab, "Tab"), true);
	// Full match S6: /status prepares a command beside the draft (it wrote an editable question before); Submit sends.
	assert.deepEqual([field(tab).value, n(tab, '[role="listbox"]'), tab.$(".operator-composer-command code")?.textContent, sends(tab)], ["", 0, "/status", 0], "/status prepared, unsent");
	await type(tab, "On picp only.");
	assert.deepEqual([field(tab).value, n(tab, ".operator-composer-command")], ["On picp only.", 1], "the draft stays editable beside it");
	tab.click(tab.$(".operator-composer-command-remove")!);
	await until(() => n(tab, ".operator-composer-command"), (c) => c === 0, "Remove drops the command");

	await type(tab, "/s");
	assert.equal(await press(tab, "Escape"), true);
	assert.deepEqual([n(tab, '[role="listbox"]'), field(tab).value, sends(tab)], [0, "/s", 0], "Escape closes the list and sends nothing");
	await type(tab, "/j");
	assert.equal(await press(tab, "Enter", true), false, "an IME Enter is the composition's");
	assert.deepEqual([n(tab, "dialog.workspace-jobs"), field(tab).value, sends(tab)], [0, "/j", 0]);
	await type(tab, "please @te");
	await until(() => options(tab), (o) => o.length === 1, "the @te list");
	assert.deepEqual([tab.$('[role="listbox"]')!.getAttribute("aria-label"), options(tab)], ["Installed skills", ["@teachExplain step by step"]], "skills keep the @ list");
	await type(tab, "1/jobs");
	assert.equal(n(tab, '[role="listbox"]'), 0, "only a whole `/word` draft is a command");
	// With the inspector open, Escape with nothing else open is the chat's; an IME one is not (X1: opened by its toggle).
	tab.click(await tab.find(".workspace-context-open[aria-expanded=false]"));
	await tab.find("aside.workspace-context");
	assert.deepEqual([await press(tab, "Escape", true), !!tab.$("aside.workspace-context")], [false, true], "an IME Escape keeps the inspector");
	const footer = [...tab.document.querySelectorAll(".operator-composer-attach, .operator-composer-at, .operator-composer-slash")] as unknown as Element[];
	assert.deepEqual(footer.map((el) => el.textContent), ["", "@ job", "/ command"], "the paperclip first, then frame 4's `@ job` and `/ command`");
	assert.doesNotMatch(tab.$(".operator-composer-footer")!.textContent!, /#|thread/i, "no retired # thread chip");
});

test("M3-composer-menu: the `/ command` and `@ job` chips prepare commands and attach a selection's job as the P1 reference; Escape and removal keep the draft", { timeout: 180_000 }, async (t) => {
	const d = await start(t, false);
	const storage = new Map<string, string>();
	const tab = await openTab(t, d.port, CHAT, storage);
	const focused = browserShims(t, tab);
	await tab.waitText(/REPLY-CARD/);
	await tab.find(".operator-composer textarea");
	await type(tab, "KEEP-DRAFT");
	const slash = await tab.find(".operator-composer-footer > .operator-composer-commands > .operator-composer-slash");
	tab.click(slash);
	const menu = await tab.find("#operator-composer-command-menu");
	await tab.find("#operator-composer-command-menu button code", (c) => c.textContent === "@cp-orphan");
	assert.deepEqual([slash.getAttribute("aria-expanded"), [...menu.querySelectorAll("h3")].map((h) => h.textContent), [...menu.querySelectorAll("button code")].map((c) => c.textContent)],
		["true", ["Commands", "Jobs"], ["/status", "/jobs", "/stop", "@cp-live", "@cp-other", "@cp-orphan"]], "offline: commands, then the in-flight jobs");
	// Frames 4/10: status and recorded elapsed; cp-orphan records no dispatch, so its time is left out, never 0m.
	assert.deepEqual([...menu.querySelectorAll("button small")].slice(3).map((s) => s.textContent), ["Held · 1h 0m", "Held · 1h 0m", "Held"], "job row details");
	assert.doesNotMatch(menu.textContent!, /\/thread/);
	tab.click([...menu.querySelectorAll("button")].find((b) => b.textContent!.startsWith("@cp-orphan"))!);
	await tab.find("#operator-composer-command-menu p[role=status]", (p) => /cp-orphan has no recorded project to reference/.test(p.textContent!));
	assert.equal(n(tab, ".evidence-chip"), 0, "no reference is invented without the ledger's project");
	assert.equal(tab.key(slash, "Escape").defaultPrevented, true);
	await until(() => n(tab, "#operator-composer-command-menu"), (c) => c === 0, "Escape to close the menu");
	assert.deepEqual([focused() === slash, field(tab).value, sends(tab)], [true, "KEEP-DRAFT", 0], "Escape keeps the draft and sends nothing");

	tab.click(slash);
	tab.click(await tab.find("#operator-composer-command-menu button", (b) => b.textContent!.startsWith("/status")));
	// Full match S6: a picked /status is a prepared command; offline it says why Submit cannot send it.
	const prepared = await tab.find(".operator-composer-command > span");
	assert.deepEqual([prepared.textContent, tab.$(".operator-composer-send")!.hasAttribute("disabled"), field(tab).value],
		["Commands need a running operator session", true, "KEEP-DRAFT"], "/status beside the kept text, unsendable offline");
	assert.deepEqual([n(tab, "#operator-composer-command-menu"), focused() === field(tab), sends(tab)], [0, true, 0]);

	tab.go(`${CHAT}&project=atlas`);
	await tab.find('.session-sidebar .project-row[aria-current="page"]', (a) => a.textContent === "#atlas");
	tab.click(slash);
	await tab.find("#operator-composer-command-menu button code", (c) => c.textContent === "@cp-other");
	assert.deepEqual(tab.$$("#operator-composer-command-menu button code").map((c) => c.textContent), ["/status", "/jobs", "/stop", "@cp-other"], "M1 narrows the jobs");
	tab.click(tab.$(".operator-composer-at")!);
	await until(() => tab.$$("#operator-composer-command-menu h3").map((h) => h.textContent).join(), (h) => h === "Jobs", "`@ job`: the jobs only");
	tab.click(tab.$$("#operator-composer-command-menu button").find((b) => b.textContent!.startsWith("@cp-other"))!);
	const chip = await tab.find(".evidence-chip summary");
	assert.match(chip.textContent!, /cp-other/);
	assert.deepEqual(JSON.parse([...storage].find(([k]) => k.startsWith("cp-composer-ref:"))![1]), { kind: "job", project: "atlas", job_id: "cp-other" }, "the job page's own reference");
	assert.deepEqual([n(tab, "#operator-composer-command-menu"), field(tab).value, sends(tab)], [0, "KEEP-DRAFT", 0], "attached, unsent, text kept");
	tab.click(tab.$(".evidence-chip-remove")!);
	await until(() => n(tab, ".evidence-chip"), (c) => c === 0, "Remove drops the reference");
	assert.equal(field(tab).value, "KEEP-DRAFT", "and keeps the text");

	tab.click(slash);
	tab.click(await tab.find("#operator-composer-command-menu button", (b) => b.textContent!.startsWith("/jobs")));
	await tab.find("dialog.workspace-jobs[open]");
	assert.equal(n(tab, "#operator-composer-command-menu"), 0, "/jobs opens the same drawer as Cmd+J");

	const css = (await d.get(String(/<link rel="stylesheet" href="([^"]+)"/.exec((await d.get("/")).text)?.[1]))).text;
	const rule = (selector: string) => [...css.matchAll(/(?<=^|[{}])([^{}@]+)\{([^{}]*)\}/g)].filter((m) => m[1] === selector).map((m) => m[2]).join(";");
	// Full match S6 (frame 10): 52 px phone rows with the description under the command; frame 4's 36 px rows from 900 px.
	assert.match(rule(".operator-composer-command-menu button"), /flex-direction:column;.*min-height:52px/, "phone rows, description below");
	assert.match(rule(".operator-composer-command-menu button,.operator-composer-skills>li"), /flex-direction:row;align-items:center;justify-content:flex-start;gap:10px;min-height:36px/, "desktop rows");
	assert.match(rule(".operator-composer-at,.operator-composer-slash"), /width:44px;height:44px/, "44 px phone targets");
	// M3 fidelity D (design frames 1, 4, 10): the composer and `/` menu in the transcript's column, on the raised surface.
	// Negative control: restoring the surface/padding 4 menu fails the first assertion.
	const raised = rule(".operator-composer-command-menu");
	assert.match(raised, /max-height:45dvh;.*padding:6px;background:var\(--raised\);border:1px solid var\(--border\);border-radius:12px;/, "raised, padding 6");
	// Full match S6 (frame 10): 10 px phone sides, a 370 px menu at 390 (was 14 px, 362); desktop keeps the box's edge.
	assert.match(raised, /^position:absolute;left:10px;right:10px;/, "phone: 10 px from each side");
	assert.match(rule(".operator-composer-command-menu,.operator-composer-skills"), /^left:max\(32px,calc\(\(100% - 656px\) ?\/ ?2\)\);right:auto;width:min\(534px,calc\(100% - 64px\)\)$/,
		"desktop: the box's left edge, at most 534 px, typed lists included");
	// Full match S1 (design frame 6): the phone composer's sides are 10 px, inside the transcript's 14 px.
	assert.match(rule(".operator-composer"), /padding-left:10px;padding-right:10px;padding:12px max\(32px,calc\(\(100% - 656px\) ?\/ ?2\)\) 16px$/,
		"10 px phone sides; from 900 px the 720 px column's 32 px sides (Apple v2 `.col`)");
	// X12 (design 07 `.cbx`): from 900 px one 46 px pill of +, the field, the hints and send; no toolbar row.
	assert.match(rule(".operator-composer-box"), /align-items:center;gap:6px;min-height:46px;padding:6px 7px 6px 10px;background:var\(--surface\);border:0;border-radius:23px;/,
		"desktop: the design's one-row pill");
	// One focus ring (dc-20261104054137-77cdca05): the box's --focus inset, never the global outline on its field too.
	assert.deepEqual([rule(".operator-composer-box textarea:focus-visible"), rule(".operator-composer-box:focus-within")],
		["outline:none", "box-shadow:inset 0 0 0 1px var(--focus);box-shadow:inset 0 0 0 1px var(--focus)"], "the focused field draws no outline; the box's inset is --focus");
	// X12 (design 13 `.pcmp`): below 900 px a 40 px + circle, then a 40 px pill; the + shows attach, @ job and / command.
	// Negative control: restoring the stacked phone card (column box, footer row) fails these.
	assert.match(rule(".operator-composer-box"), /;flex:1;align-items:center;gap:0;min-height:40px;padding:0 4px 0 14px;.*border-radius:20px;/, "phone: the pill");
	assert.match(rule(".operator-composer-plus"), /display:flex;.*width:44px;height:44px;margin:-2px;padding:0;background:var\(--fill2\) padding-box;.*border:2px solid transparent;/, "phone: the 40 px + circle in a 44 px target");
	assert.match(rule(".operator-composer-row:not(.operator-composer-tools-open) :is(.operator-composer-attach,.operator-composer-commands)"), /^display:none$/,
		"phone: the tools wait behind the +");
	assert.doesNotMatch(css, /\.operator-composer-footer\{display:flex/, "the footer is never its own row");
	assert.doesNotMatch(css, /\.operator-composer-field\{order:/, "the field is never reordered into the buttons' row");
});

test("M3-composer-hints: the `@ job` and `/ command` hints show only while the field is empty; typed text hides them from 900 px", { timeout: 180_000 }, async (t) => {
	const d = await start(t);
	const tab = await openTab(t, d.port, CHAT, new Map(), undefined, {}, true);
	browserShims(t, tab);
	await tab.waitText(/REPLY-CARD/);
	await tab.find(".operator-composer textarea");
	// dc-20261212080744: the hints sat beside typed text and cut it off; they are the placeholder's tail now.
	assert.equal(n(tab, ".operator-composer-box.operator-composer-typed"), 0, "empty: the hints show");
	await type(tab, "a long message");
	assert.equal(n(tab, ".operator-composer-box.operator-composer-typed"), 1, "typed: the hints hide");
	await type(tab, "");
	assert.equal(n(tab, ".operator-composer-box.operator-composer-typed"), 0, "cleared: the hints return");
	await type(tab, "/");
	assert.deepEqual(options(tab).length, 3, "a typed `/` still opens the commands");
	const css = (await d.get(String(/<link rel="stylesheet" href="([^"]+)"/.exec((await d.get("/")).text)?.[1]))).text;
	const rule = (selector: string) => [...css.matchAll(/(?<=^|[{}])([^{}@]+)\{([^{}]*)\}/g)].filter((m) => m[1] === selector).map((m) => m[2]).join(";");
	assert.equal(rule(".operator-composer-typed :is(.operator-composer-at,.operator-composer-slash)"), "display:none", "typed text hides the hints");
	assert.equal(rule(".operator-composer-box.operator-composer-typed .operator-composer-field"), "flex:1", "the field takes the width");
});

test("M3-composer-attachments: an attached image and the draft survive a prepared /status and a job reference; a closed menu's late lookup attaches nothing", { timeout: 180_000 }, async (t) => {
	const d = await viewer(t, { at: new Date(NOON).toISOString(), seed });
	await operatorSession(t, d.stateDir, () => true, { prepareImage: async (bytes, mimeType) => ({ data: Buffer.from(bytes).toString("base64"), mimeType }) });
	const tab = await openTab(t, d.port, CHAT, new Map(), /^\/api\/job\//);
	browserShims(t, tab);
	await tab.waitText(/REPLY-CARD/);
	await tab.find(".operator-composer-attach", (b) => !b.hasAttribute("disabled"));
	await type(tab, "KEEP");
	const input = tab.$("input[type=file]")!;
	Object.defineProperty(input, "files", { configurable: true, value: [new File([Uint8Array.from(syntheticPng())], "a.png", { type: "image/png" })] });
	input.dispatchEvent(new tab.window.Event("change", { bubbles: true }));
	const thumbs = () => tab.$$(".operator-composer-thumb").map((el) => el.getAttribute("src"));
	const [image] = await until(thumbs, (s) => s.length === 1, "the uploaded thumbnail");
	const slash = tab.$(".operator-composer-slash")!;
	const job = (id: string) => tab.find("#operator-composer-command-menu button", (b) => b.textContent!.startsWith(`@${id}`));

	tab.click(slash);
	tab.click(await tab.find("#operator-composer-command-menu button", (b) => b.textContent!.startsWith("/status")));
	await tab.find(".operator-composer-command code", (c) => c.textContent === "/status");
	assert.deepEqual([field(tab).value, thumbs(), sends(tab)], ["KEEP", [image], 0], "/status keeps the text and the attachment and sends nothing");

	// A double tap starts one lookup; Escape closes the menu before it answers, so the late answer attaches no chip.
	tab.click(slash);
	tab.click(await job("cp-live"));
	tab.click(await job("cp-live"));
	await settle();
	assert.equal(tab.started.filter((r) => r === "GET /api/job/cp-live").length, 1, "a double tap reads the job once");
	tab.key(slash, "Escape");
	await until(() => n(tab, "#operator-composer-command-menu"), (c) => c === 0, "Escape before the lookup answers", 5_000);
	tab.release();
	await until(() => tab.requests.some((r) => r.path === "/api/job/cp-live" && r.read), (read) => read, "the late lookup", 5_000);
	await settle();
	assert.equal(n(tab, ".evidence-chip"), 0, "a closed menu's late lookup attaches nothing");

	tab.click(slash);
	tab.click(await job("cp-live"));
	await tab.find(".evidence-chip summary", (s) => /cp-live/.test(s.textContent!));
	assert.deepEqual([tab.$$(".evidence-chip").length, thumbs(), field(tab).value, sends(tab)], [1, [image], "KEEP", 0],
		"one chip; the attachment and draft survive the reference, unsent");
});

test("M3-composer-viewport: crossing 900 px with the context open closes it, so nothing hidden stays expanded or owns Escape", { timeout: 180_000 }, async (t) => {
	const d = await start(t);
	const tab = await openTab(t, d.port, CHAT, new Map(), undefined, {}, true);
	const focused = browserShims(t, tab);
	let wide = true;
	const listeners = new Set<() => void>();
	tab.globals.matchMedia = (query: string) => ({ get matches() { return wide && /min-width/.test(query); },
		addEventListener: (_: string, fn: () => void) => listeners.add(fn), removeEventListener: (_: string, fn: () => void) => listeners.delete(fn) });
	const cross = async (next: boolean) => { wide = next; for (const fn of [...listeners]) fn(); await settle(); };
	await tab.waitText(/REPLY-CARD/);
	await tab.find(".operator-composer textarea");
	await settle();
	const toggle = await tab.find(".workspace-context-open");
	// Apple v2 X1: no inspector is open by default; the toggle opens it from 900 px.
	assert.equal(n(tab, ".workspace-context"), 0, "closed by default");
	tab.click(toggle);
	await tab.find(".sessions > aside.workspace-context");
	assert.equal(listeners.size, 2, "the open context and the status footer watch 900 px; the operator chat has no About");
	await cross(false);
	await until(() => n(tab, ".workspace-context"), (c) => c === 0, "crossing 900 px closes the inspector");
	assert.deepEqual([toggle.getAttribute("aria-expanded"), escapeBody(tab)], ["false", false], "not expanded, and Escape is not eaten");

	tab.click(toggle);
	await tab.find("dialog.workspace-context-sheet[open]");
	await cross(true);
	await until(() => n(tab, ".workspace-context"), (c) => c === 0, "crossing back closes the sheet");
	assert.deepEqual([toggle.getAttribute("aria-expanded"), focused() === toggle, escapeBody(tab)], ["false", true, false], "focus back on Context");
	// Full match S5: the status footer watches the 900 px boundary while the chat is mounted; a leaked panel watch is 2.
	assert.equal(listeners.size, 1, "a closed panel stops listening; only the status footer's 900 px watch remains");
});
