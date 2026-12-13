/**
 * Apple v2 shell in real headless Chrome: `tests/fixtures/sessions-chat-v2-browser.ts --stage apple-v2-shell`
 * serves the built app and measures the desktop sidebar on Chat, Jobs and More at 1440×900 and the phone tab bar
 * at 390×844.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { dashboard, openTab, until } from "../harness/dashboard.ts";
import { REPO_ROOT } from "../harness/index.ts";

const CHROME = "/usr/bin/google-chrome";
type Shell = { sidebar: number; brand: boolean; search: number | null; nav: number[]; labels: string[]; badge: number | null; badge_bg: string | null;
	running: string | null; group: number | null; foot: string[]; foot_font: string | null; fleet: string[]; tabs: [string, boolean][] | null };
type Shot = { file: string; overflow: number; shell: Shell };

test("apple-v2-shell: a 260 px sidebar without the brand, 30 px rows, the badge on Operator, the status foot; the phone badge on Chat",
	{ skip: process.env.CI ? "Chrome cannot start as the CI cpci user (sandbox, crashpad); run locally: npm run test:one -- tests/e2e/viewer-apple-v2-shell.test.ts"
		: existsSync(CHROME) ? false : `no Chrome at ${CHROME}`, timeout: 240_000 }, async (t) => {
	const out = mkdtempSync(join(tmpdir(), "cp-apple-v2-shell-"));
	t.after(() => rmSync(out, { recursive: true, force: true }));
	await promisify(execFile)(process.execPath, ["tests/fixtures/sessions-chat-v2-browser.ts", "--stage", "apple-v2-shell", "--chrome", CHROME, "--out", out],
		{ cwd: REPO_ROOT, maxBuffer: 16 * 1024 * 1024 });
	const shots = (JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")) as { shots: Shot[] }).shots;
	const name = (shot: Shot) => shot.file.replace(/^.*\//, "");
	assert.deepEqual(shots.map(name), ["apple-v2-shell-chat-desktop-1440x900.png", "apple-v2-shell-jobs-desktop-1440x900.png",
		"apple-v2-shell-more-desktop-1440x900.png", "apple-v2-shell-jobs-phone-390x844.png", "apple-v2-shell-more-phone-390x844.png"]);
	for (const shot of shots) assert.equal(shot.overflow, 0, `${name(shot)}: no sideways scroll, long fleet titles included`);
	// Desktop: the design's `.sb` on every page, Chat's column included. Negative control: the old 261/208 px rail, brand.
	for (const shot of shots.slice(0, 3)) {
		const s = shot.shell;
		assert.deepEqual([s.sidebar, s.brand, s.search, s.nav, s.labels], [260, false, 30, [30, 30, 30, 30], ["Operator", "Jobs", "Reports", "Schedules", "More"]], `${name(shot)}: the rail`);
		// Jobs' own read carries no awaiting count (as before this PR), so its rail shows no badge.
		const badge = name(shot).includes("-jobs-") ? [null, null] : [18, "rgb(255, 159, 10)"];
		assert.deepEqual([s.badge, s.badge_bg, s.running, s.group], [...badge, "4 running", 24], `${name(shot)}: badge on Operator, Jobs count, group header`);
		assert.deepEqual([s.foot, s.foot_font], [["Claude ok · viewer connected", "$11.04 today · 2 done"], "11px"], `${name(shot)}: the status foot`);
		assert.equal(s.tabs, null, `${name(shot)}: no tab bar on desktop`);
	}
	assert.equal(shots[1]!.shell.fleet.length, 2, "Fleet expands to the in-flight jobs");
	// Phone: Chat, Jobs, More with the awaiting badge on Chat. Negative control: the badge on More.
	for (const shot of shots.slice(3)) assert.deepEqual(shot.shell.tabs, [["Chat", !name(shot).includes("-jobs-")], ["Jobs", false], ["More", false]], `${name(shot)}: the tab bar`);
});

// Scenario: Fleet off Chat names its empty and unreadable states; an unknown awaiting count draws no Operator subline
//   Given the served app on Jobs at 1440 px with no job in flight   When Fleet expands, then the fleet file breaks
//   Then it reads "No jobs in flight", then after a re-expand "In-flight jobs unavailable"
test("apple-v2-shell-fleet: Fleet's empty and unavailable notes; Jobs' Operator row has no subline without a count", { timeout: 120_000 }, async (t) => {
	// No refresh window, whatever env the runner hands down: each fleet change is its own frame (hermetic-env.ts default).
	const d = await dashboard(t, { env: { CP_VIEWER_REFRESH_WINDOW_MS: "0" } });
	const tab = await openTab(t, d.port, "#jobs", new Map(), undefined, {}, true);
	const fleet = await tab.find(".shell-sidebar button.shell-group");
	assert.equal(tab.$(".shell-nav-operator small"), null, "no awaiting count on Jobs: no subline, never a bare \"Chat\"");
	const note = () => tab.$(".shell-fleet-note")?.textContent ?? null;
	tab.click(fleet);
	assert.equal(await until(note, (text) => text !== null && text !== "Loading", "the empty fleet"), "No jobs in flight");
	writeFileSync(join(d.stateDir, "fleet.json"), "{nope");
	// The fake stream never signals the fleet.json change, so the page keeps its cached overview until refreshed.
	tab.refresh();
	tab.click(fleet);
	await until(() => tab.$(".shell-fleet"), (list) => list === null, "Fleet collapsed");
	tab.click(fleet);
	assert.equal(await until(note, (text) => text === "In-flight jobs unavailable", "the unreadable fleet"), "In-flight jobs unavailable");
});
