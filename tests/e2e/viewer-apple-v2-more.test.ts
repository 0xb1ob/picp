/**
 * Apple v2 More in real headless Chrome: `tests/fixtures/sessions-chat-v2-browser.ts --stage apple-v2-more` serves the
 * built app and reads design screens 06 (desktop) and 18 (phone) at 1440×900 and 390×844, dark and light.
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
type Shot = { file: string; overflow: number; more: Record<string, unknown> };
const NAV = ["#stats", "#reports", "#schedules", "#files", "#settings"];
/** Design `.tile` fills (fixed in both themes): Stats, Reports, Schedules, Files, Settings, then Push and Send. */
const TILES = ["rgb(10, 132, 255)", "rgb(142, 142, 147)", "rgb(255, 159, 10)", "rgb(100, 210, 255)", "rgb(99, 99, 102)", "rgb(255, 69, 58)", "rgb(142, 142, 147)"].map((c) => `28 7px ${c}`);
/**
 * Design `.lst`/`.li.mli`/`.ig .hd` final cascade: 620px page less 32px padding, rows 54px, 13.5px labels. Its `.tb`
 * (X9): the title at 280 over a hairline from the 260 px sidebar, no status or ⋮.
 */
const DESKTOP = { rows: NAV, list: 556, row: 54, tiles: TILES, chevrons: 5, label: "13.5px 500", head: "12px 600 none", count: null, chrome: "none", title_x: 280, hairline: 260 };
/**
 * Screen 18: Overview and Decisions (badge 2) lead the list; 60px rows, 16px labels, uppercase head, 32/38 title under
 * the `.lt` 6 px inset and empty 32 px nav row, with no shell bar above it (X8).
 */
const PHONE = { rows: ["#overview", "#decisions", ...NAV], list: 358, row: 60, tiles: ["28 7px rgb(94, 92, 230)", "28 7px rgb(255, 159, 10)", ...TILES], chevrons: 7,
	label: "16px 500", head: "13px 400 uppercase", title: "32px/38px 700", count: "2", chrome: "none", title_x: 16, title_y: 38 };
const THEME = {
	dark: { toggle: "42x25 rgb(48, 209, 88) true", send: "Send rgb(10, 132, 255)", fill: "rgb(255, 159, 10)", phone: "rgb(0, 0, 0)" },
	light: { toggle: "42x25 rgb(26, 127, 55) true", send: "Send rgb(0, 104, 217)", fill: "rgb(168, 86, 0)", phone: "rgb(242, 242, 247)" },
};

test("apple-v2-more: grouped lists, icon tiles, the push switch, Send and Updated match design screens 06 and 18",
	{ skip: process.env.CI ? "Chrome cannot start as the CI cpci user (sandbox, crashpad); run locally: npm run test:one -- tests/e2e/viewer-apple-v2-more.test.ts"
		: existsSync(CHROME) ? false : `no Chrome at ${CHROME}`, timeout: 240_000 }, async (t) => {
	const out = mkdtempSync(join(tmpdir(), "cp-apple-v2-more-"));
	t.after(() => rmSync(out, { recursive: true, force: true }));
	await promisify(execFile)(process.execPath, ["tests/fixtures/sessions-chat-v2-browser.ts", "--stage", "apple-v2-more", "--chrome", CHROME, "--out", out],
		{ cwd: REPO_ROOT, maxBuffer: 16 * 1024 * 1024 });
	const manifest = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")) as { posts: string[]; shots: Shot[] };
	const name = (shot: Shot) => shot.file.replace(/^.*\//, "");
	assert.deepEqual(manifest.shots.map(name), ["06-desktop-dark-1440x900", "06-desktop-light-1440x900", "18-phone-dark-390x844", "18-phone-light-390x844",
		"long-phone-dark-390x844", "long-desktop-dark-1440x900"].map((s) => `apple-v2-more-${s}.png`));
	assert.deepEqual(manifest.posts, [], "More only reads");
	for (const shot of manifest.shots) {
		const phone = name(shot).includes("-phone-"), theme = THEME[name(shot).includes("-light-") ? "light" : "dark"];
		const want = { ...(phone ? PHONE : DESKTOP), rule: 58, files: "7 projects · 4 worktrees", toggle: theme.toggle, send: theme.send, foot: "Updated 16:00",
			...(phone ? { count_fill: theme.fill, canvas: theme.phone } : {}) };
		const got = Object.fromEntries(Object.keys(want).map((k) => [k, shot.more[k]]));
		assert.deepEqual(got, want, `${name(shot)}: the design's measured values`);
		// Negative control: a long push error wraps inside its row rather than scrolling the page sideways.
		assert.equal(shot.overflow, 0, `${name(shot)}: no sideways scroll`);
		assert.match(String(shot.more.meta), name(shot).startsWith("apple-v2-more-long") ? /12 undelivered in 24 h \(last: abcd1234/ : /^On for this device · 2 devices on this home$/);
	}
});
