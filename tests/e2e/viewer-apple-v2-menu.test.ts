/**
 * Apple v2 Session menu in real headless Chrome: `tests/fixtures/sessions-chat-v2-browser.ts --stage apple-v2-menu`
 * clicks the Chat screen's ⊙ and Versions, and reads design screens 03 and 10 (1440×900), 20 and 21 (390×844).
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { REPO_ROOT } from "../harness/index.ts";

const CHROME = "/usr/bin/google-chrome";
type Menu = { panel: number[]; versions: number[] | null; rows: string[]; right: string[]; dot: number; acts: string[]; card: string[]; list: string[]; outside: number; title: string | null };
type Shot = { file: string; overflow: number; menu: Menu };
const ROWS = ["Transcript", "Tool calls", "Activity", "Refresh now", "Copy link to this view", "Notifications", "Versions", "Restart session", "Restart clean"];
const ACTS = ["This page is out of date", "The Operator session is on an older version"];

// Scenario: on Chat ⊙ replaces ⋮; its Versions panel names what needs attention (a stale page and Operator session)
//   Given a Chat session with a long transcript file, at 1440 px and at 390 px   When ⊙ is clicked, then Versions
//   Then the rows follow the design order and size, Versions says "2 need attention" with one card each, nothing
//   leaves the viewport, and the menu only reads
test("apple-v2-menu: the ⊙ Session menu, its Versions panel and the phone sheet match design screens 03, 10, 20 and 21",
	{ skip: process.env.CI ? "Chrome cannot start as the CI cpci user (sandbox, crashpad); run locally: npm run test:one -- tests/e2e/viewer-apple-v2-menu.test.ts"
		: existsSync(CHROME) ? false : `no Chrome at ${CHROME}`, timeout: 240_000 }, async (t) => {
	const out = mkdtempSync(join(tmpdir(), "cp-apple-v2-menu-"));
	t.after(() => rmSync(out, { recursive: true, force: true }));
	await promisify(execFile)(process.execPath, ["tests/fixtures/sessions-chat-v2-browser.ts", "--stage", "apple-v2-menu", "--chrome", CHROME, "--out", out],
		{ cwd: REPO_ROOT, maxBuffer: 16 * 1024 * 1024 });
	const manifest = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")) as { posts: string[]; shots: Shot[] };
	const name = (shot: Shot) => shot.file.replace(/^.*\//, "");
	assert.deepEqual(manifest.shots.map(name), ["menu-desktop-dark-1440x900", "menu-desktop-light-1440x900", "versions-desktop-dark-1440x900",
		"sheet-phone-dark-390x844", "sheet-phone-light-390x844", "versions-phone-dark-390x844"].map((n) => `apple-v2-menu-${n}.png`));
	assert.deepEqual(manifest.posts, [], "opening the menu and Versions only reads");
	for (const shot of manifest.shots) {
		const n = name(shot), phone = n.includes("-phone-"), stale = n.includes("versions-") || n.includes("-light-390"), versions = n.includes("versions-");
		const { menu } = shot;
		assert.deepEqual([shot.overflow, menu.outside], [0, 0], `${n}: a long transcript file id never pushes the page or the menu sideways`);
		assert.equal(menu.dot, stale ? 1 : 0, `${n}: the ⊙ dot only while a version needs attention`);
		if (phone) assert.deepEqual([menu.panel[0], menu.panel[3], menu.title], [390, 64, versions ? "Versions" : "Session"], `${n}: a full-width sheet under the 64 px bar (screen 20)`);
		else assert.equal(menu.panel[0], 292, `${n}: the 292 px popover (screen 03)`);
		if (phone && versions) assert.deepEqual(menu.rows, [], `${n}: Versions is the sheet's second page (screen 21)`);
		else {
			// The phone sheet adds Conversations and Context: screen 13's bar dropped their buttons (X6).
			const rows = phone ? [...ROWS.slice(0, 3), "Conversations", "Context", ...ROWS.slice(3)] : ROWS;
			assert.deepEqual(menu.rows, rows.map((r) => `${r} ${phone ? 48 : 30}`),`${n}: the design's rows, ${phone ? "48 px on a phone" : "30 px on a desktop"}`);
			assert.equal(menu.right.at(-1), stale ? "2 need attention" : "Up to date", `${n}: the Versions summary`);
		}
		if (!versions) continue;
		assert.deepEqual(menu.acts, ACTS, `${n}: one attention card per outdated page or stale process (screen 10)`);
		assert.deepEqual(menu.card, ["Restart session"],
			`${n}: the stale Operator card carries its own Restart (screens 10, 21)`);
		assert.deepEqual(menu.list.map((row) => /(Current|Stale|Outdated)$/.exec(row)?.[1]), ["Current", "Current", "Current", "Stale", "Outdated"], `${n}: Running now`);
		if (!phone) assert.deepEqual([menu.versions![0], menu.versions![2]! <= menu.panel[1]!], [404, true], `${n}: the 404 px panel beside the popover`);
	}
});
