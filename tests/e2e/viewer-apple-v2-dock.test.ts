/**
 * Apple v2 question dock in real headless Chrome: `tests/fixtures/sessions-chat-v2-browser.ts --stage apple-v2-dock` serves
 * the built app with two open asks (one long) and fails on any box off the design (screens 00, 08, 09, 14, 19).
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
type Shot = { file: string; overflow: number; dock: { outside: string; card: string | null; strip: string | null; sheet: string | null } };

// Scenario: the dock, its minimized strip and the phone's question sheet keep the design's boxes with long text
//   Given two open asks, the second over 180 characters, and a long option label   When the chat opens at 1440×900 and 390×844
//   Then the dock card, options and Answer match the design; the long question clamps; the phone shows the strip,
//   and its sheet sits 58 px down with the design's header, field and Answer; nothing scrolls sideways and nothing posts
test("apple-v2-dock: the question dock, strip and sheet keep the design's boxes at 1440 and 390, long text included",
	{ skip: process.env.CI ? "Chrome cannot start as the CI cpci user (sandbox, crashpad); run locally: npm run test:one -- tests/e2e/viewer-apple-v2-dock.test.ts"
		: existsSync(CHROME) ? false : `no Chrome at ${CHROME}`, timeout: 300_000 }, async (t) => {
	const out = mkdtempSync(join(tmpdir(), "cp-apple-v2-dock-"));
	t.after(() => rmSync(out, { recursive: true, force: true }));
	// The fixture throws on a measured box off the design, a button off screen, a sideways scroll or any POST.
	await promisify(execFile)(process.execPath, ["tests/fixtures/sessions-chat-v2-browser.ts", "--stage", "apple-v2-dock", "--chrome", CHROME, "--out", out],
		{ cwd: REPO_ROOT, maxBuffer: 16 * 1024 * 1024 });
	const { shots, posts } = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")) as { shots: Shot[]; posts: string[] };
	const name = (shot: Shot) => shot.file.replace(/^.*\/apple-v2-dock-/, "").replace(/\.png$/, "");
	assert.deepEqual(shots.map(name), ["00-desktop-dark-1440x900", "00-desktop-light-1440x900", "08-long-desktop-dark-1440x900", "09-context-desktop-dark-1440x900",
		"min-desktop-dark-1440x900", "14-phone-dark-390x844", "14-phone-light-390x844", "19-sheet-phone-dark-390x844", "19-sheet-phone-light-390x844",
		"19-sheet-long-phone-dark-390x844", "other-phone-dark-390x844"]);
	assert.deepEqual(posts, [], "the captures only read");
	for (const shot of shots) {
		assert.deepEqual([shot.overflow, shot.dock.outside], [0, ""], `${name(shot)}: no sideways scroll, every button on screen`);
		const phone = name(shot).endsWith("390x844"), minimized = name(shot).startsWith("min-");
		assert.equal(shot.dock.card === null, phone || minimized, `${name(shot)}: the card from 900 px, the strip on a phone or minimized`);
		assert.equal(shot.dock.strip === null, !phone && !minimized, `${name(shot)}: the strip only on a phone or minimized`);
	}
});
