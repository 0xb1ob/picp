/**
 * Apple v2 Session menu in real headless Chrome: `tests/fixtures/sessions-chat-v2-browser.ts --stage apple-v2-menu`
 * clicks the Chat screen's ⊙ and Versions, and reads design screens 03 and 10 (1440×900), 20 and 21 (390×844).
 */
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { controlRecordFile } from "../../src/viewer/control-files.ts";
import { dashboard, openTab, operatorSession } from "../harness/dashboard.ts";
import { REPO_ROOT } from "../harness/index.ts";

const CHROME = "/usr/bin/google-chrome";
type Armed = { inside: boolean; row: boolean; ellipsis: boolean };
type Menu = { panel: number[]; versions: number[] | null; rows: string[]; right: string[]; dot: number; acts: string[]; card: string[]; list: string[]; outside: number;
	title: string | null; back: number; card_h: number; armed: Armed | null };
type Shot = { file: string; overflow: number; menu: Menu };
const ROWS = ["Transcript", "Tool calls", "Activity", "Refresh now", "Copy link to this view", "Notifications", "Versions", "Restart session", "Restart clean"];
const ACTS = ["This page is out of date", "The Operator session is on an older version"];
const FILE = `native-operator-${"1797000000000-".repeat(4)}session.jsonl`;

// Scenario: on Chat ⊙ replaces ⋮; its Versions page names what needs attention (a stale page and Operator session)
//   Given a Chat session with long transcript and session file names, at 1440 px and 390 px   When ⊙, Versions, Restart
//   Then Versions replaces the menu (‹ Session back), the stale card hugs its content, the armed "Tap again" ellipsises
//   inside it with Cancel on its row, nothing leaves the viewport, and the menu only reads
test("apple-v2-menu: the ⊙ Session menu, its Versions panel and the phone sheet match design screens 03, 10, 20 and 21",
	{ skip: process.env.CI ? "Chrome cannot start as the CI cpci user (sandbox, crashpad); run locally: npm run test:one -- tests/e2e/viewer-apple-v2-menu.test.ts"
		: existsSync(CHROME) ? false : `no Chrome at ${CHROME}`, timeout: 240_000 }, async (t) => {
	const out = mkdtempSync(join(tmpdir(), "cp-apple-v2-menu-"));
	t.after(() => rmSync(out, { recursive: true, force: true }));
	await promisify(execFile)(process.execPath, ["tests/fixtures/sessions-chat-v2-browser.ts", "--stage", "apple-v2-menu", "--chrome", CHROME, "--out", out],
		{ cwd: REPO_ROOT, maxBuffer: 16 * 1024 * 1024 });
	const manifest = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")) as { posts: string[]; shots: Shot[] };
	const name = (shot: Shot) => shot.file.replace(/^.*\//, "");
	assert.deepEqual(manifest.shots.map(name), ["menu-desktop-dark-1440x900", "menu-desktop-light-1440x900", "versions-desktop-dark-1440x900", "armed-desktop-dark-1440x900",
		"sheet-phone-dark-390x844", "sheet-phone-light-390x844", "versions-phone-dark-390x844", "armed-phone-dark-390x844"].map((n) => `apple-v2-menu-${n}.png`));
	assert.deepEqual(manifest.posts, [], "opening the menu and Versions, and arming Restart, only read");
	for (const shot of manifest.shots) {
		const n = name(shot), phone = n.includes("-phone-"), armed = n.includes("armed-"), versions = armed || n.includes("versions-"), stale = versions || n.includes("-light-390");
		const { menu } = shot;
		assert.deepEqual([shot.overflow, menu.outside], [0, 0], `${n}: a long transcript file id never pushes the page or the menu sideways`);
		assert.equal(menu.dot, stale ? 1 : 0, `${n}: the ⊙ dot only while a version needs attention`);
		if (phone) assert.deepEqual([menu.panel[0], menu.panel[3], menu.title], [390, 64, versions ? "Versions" : "Session"], `${n}: a full-width sheet under the 64 px bar (screen 20)`);
		else assert.equal(menu.panel[0], versions ? 404 : 292, `${n}: the 292 px popover (screen 03), 404 px on Versions (screen 10)`);
		// Negative control: the old desktop panel floated beside a still-open menu with no back.
		assert.deepEqual([menu.rows.length === 0, menu.back], [versions, versions ? 1 : 0], `${n}: Versions replaces the menu, with ‹ Session back (screens 10, 21)`);
		if (!versions) {
			// The phone sheet adds Conversations and Context: screen 13's bar dropped their buttons (X6).
			const rows = phone ? [...ROWS.slice(0, 3), "Conversations", "Context", ...ROWS.slice(3)] : ROWS;
			assert.deepEqual(menu.rows, rows.map((r) => `${r} ${phone ? 48 : 30}`), `${n}: the design's rows, ${phone ? "48 px on a phone" : "30 px on a desktop"}`);
			assert.equal(menu.right.at(-1), stale ? "2 need attention" : "Up to date", `${n}: the Versions summary`);
			continue;
		}
		if (!phone) assert.deepEqual([menu.versions, menu.title], [menu.panel.slice(0, 3), "Versions"], `${n}: Versions is the popover itself, anchored at the ⊙`);
		assert.deepEqual(menu.acts, ACTS, `${n}: one attention card per outdated page or stale process (screen 10)`);
		assert.deepEqual(menu.card, [armed ? `Tap again to restart · resumes ${FILE}` : "Restart session"], `${n}: the stale Operator card carries its own Restart (screens 10, 21)`);
		// Negative control: with a nowrap armed button the squeezed note grew the card to ~580 px.
		assert.ok(menu.card_h > 0 && menu.card_h <= 230, `${n}: the stale card hugs its content (${menu.card_h} px)`);
		assert.deepEqual(menu.armed, armed ? { inside: true, row: true, ellipsis: true } : null, `${n}: the armed button ellipsises inside the card, Cancel beside it`);
		assert.deepEqual(menu.list.map((row) => /(Current|Stale|Outdated)$/.exec(row)?.[1]), ["Current", "Current", "Current", "Stale", "Outdated"], `${n}: Running now`);
	}
});

/** The served stylesheet's declarations for exactly `selector`, outside any @media. */
async function servedRule(d: { get(path: string): Promise<{ text: string }> }) {
	const css = (await d.get(String(/<link rel="stylesheet" href="([^"]+)"/.exec((await d.get("/")).text)?.[1]))).text;
	const rules = [...css.matchAll(/(@media[^{]*)\{|([^{}@]+)\{([^}]*)\}|\}/g)].reduce<{ media: boolean; out: [string, string][] }>((acc, m) => {
		if (m[1]) acc.media = true; else if (m[2] === undefined) acc.media = false; else if (!acc.media) acc.out.push([m[2].trim(), m[3]!]);
		return acc;
	}, { media: false, out: [] }).out;
	return (selector: string) => rules.filter(([s]) => s === selector).map(([, body]) => body).join(";");
}

// Scenario: the stale Operator card on the desktop Versions page (#972/#980 regressions), in CI without Chrome
//   Given a restartable Operator session on an older commit, with a long session file   When ⊙, Versions, Restart
//   Then Versions replaces the menu with a ‹ Session back, the armed button is the card's ellipsised filled button
//   beside Cancel, and the served CSS never lets the card grow (negative controls: each rule reverted fails).
//   V5 copy: a start past a day reads `1d 0h ago`, an `ok` updater `Up to date`, Upstream `At origin/main` (mono ref),
//   and the served sheet icons are 20 px (controls: the old `ago`, raw result, plain-text ref or 15 px icons fail)
test("apple-v2-menu-versions-card: Versions yields the menu; the stale card hugs its content; the armed Restart is constrained",
	{ timeout: 120_000 }, async (t) => {
	// A checkout at this HEAD with origin/main beside it, so Upstream reads `current` whatever CI's clone holds.
	const repo = mkdtempSync(join(tmpdir(), "cp-apple-v2-menu-repo-"));
	t.after(() => rmSync(repo, { recursive: true, force: true }));
	const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
	git(repo, "init", "-q", "-b", "main");
	writeFileSync(join(repo, ".git", "objects", "info", "alternates"), `${resolve(REPO_ROOT, git(REPO_ROOT, "rev-parse", "--git-common-dir"), "objects")}\n`);
	for (const ref of ["refs/heads/main", "refs/remotes/origin/main"]) git(repo, "update-ref", ref, git(REPO_ROOT, "rev-parse", "HEAD"));
	const d = await dashboard(t, { env: { CP_VERSION_REPO: repo } });
	writeFileSync(join(d.stateDir, "update.json"), JSON.stringify({ last_result: "ok", last_run_at: new Date(Date.now() - 300_000).toISOString() }));
	const file = join(d.stateDir, FILE);
	writeFileSync(file, "");
	await operatorSession(t, d.stateDir, () => true, { sessionFile: () => file, shutdown: () => {}, relaunchFile: () => join(d.stateDir, "operator", "relaunch.json"), parentSends: () => ({ ids: [], error: null }) });
	const record = JSON.parse(readFileSync(controlRecordFile(d.stateDir), "utf8")) as Record<string, unknown>;
	writeFileSync(controlRecordFile(d.stateDir), JSON.stringify({ ...record, commit: "1".repeat(40), started_at: new Date(Date.now() - (24 * 3600 + 300) * 1000).toISOString() }));
	const tab = await openTab(t, d.port, "#sessions?view=you", new Map(), undefined, {}, true);
	const menu = await tab.find(".page-header-end details.session-menu") as Element & { open: boolean };
	menu.open = true;
	menu.dispatchEvent(new tab.window.Event("toggle"));
	tab.click(await tab.find(".session-menu-pop .session-menu-row", (b) => b.textContent!.startsWith("Versions") && /1 needs attention/.test(b.textContent!)));
	const card = await tab.find(".session-menu-pop > .session-menu-panel.session-menu-versions .session-versions-act", (c) => c.querySelector("b")?.textContent === "The Operator session is on an older version");
	assert.deepEqual([tab.$$(".session-menu-pop .session-menu-panel").length, tab.$$(".session-menu-pop .session-menu-row").length, tab.$(".session-menu-pop .session-menu-back")?.textContent],
		[1, 0, "Session"], "Versions replaces the menu in place, with a visible ‹ Session back");
	tab.click(await tab.find(".session-versions-act .operator-restart-button", (b) => !b.hasAttribute("disabled") && b.textContent === "Restart session"));
	const armed = await tab.find(".session-versions-act .operator-restart-confirm");
	const text = `Tap again to restart · resumes ${FILE}`;
	assert.deepEqual([card.contains(armed), armed.textContent, armed.getAttribute("title"), armed.nextElementSibling?.className, armed.parentElement!.parentElement!.className],
		[true, text, text, "operator-restart-cancel", "session-versions-ar"], "the armed button and Cancel share the card's action row; the full text is its title");
	assert.equal(tab.requests.some((r) => r.path === "/api/operator/restart"), false, "one tap sends nothing");
	assert.match(card.querySelector("p")!.textContent!, /^It started 1d 0h ago on 1111111\./, "past a day the age rolls up to days, never `24h 5m ago`");
	const key = (name: string) => tab.$$(".session-versions-keys dt").find((dt) => dt.textContent === name)?.nextElementSibling;
	assert.deepEqual([key("Updater")?.textContent, key("Upstream")?.textContent?.split(" · ")[0], key("Upstream")?.querySelector("code")?.textContent],
		["auto-update off · Up to date · last run 5m ago", "At origin/main", "origin/main"], "an ok updater reads Up to date; Upstream names origin/main in mono");
	const rule = await servedRule(d);
	assert.match(rule(".session-versions>*"), /^flex:none$/, "every Versions block hugs its content");
	assert.match(rule(".session-menu .session-versions-ar"), /flex-wrap:wrap/, "the note wraps below a wide button instead of squeezing to one column");
	assert.match(rule(".session-menu-pop .session-versions-ar>span"), /min-width:0/);
	assert.match(rule(".session-menu .session-versions-ar .operator-restart"), /^flex:0 1 auto;.*min-width:0;max-width:100%/, "the Restart group may shrink to the card");
	assert.match(rule(".session-menu .session-versions-ar .operator-restart-button"), /min-width:0;.*white-space:nowrap;overflow:hidden;text-overflow:ellipsis/, "the filled button ellipsises");
	assert.match(rule(".session-menu-sheet :is(.session-menu-row,.operator-restart-button)>svg"), /^width:20px;height:20px$/, "screen 20's 20 px sheet icons");
	tab.click(tab.$(".session-menu-pop .session-menu-back")!);
	await tab.find(".session-menu-pop .session-menu-row", (b) => b.textContent!.startsWith("Versions"));
});
