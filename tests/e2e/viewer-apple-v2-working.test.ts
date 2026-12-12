/**
 * Apple v2 working block in real headless Chrome: `tests/fixtures/sessions-chat-v2-browser.ts --stage apple-v2-working`
 * serves the built app with a busy operator turn and reads design screens 11 (working), 12 (live steps open) and 22
 * (phone), at 1440×900 and 390×844.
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
type Shot = { file: string; overflow: number; pills: string[]; working: Record<string, unknown> };
/** Design `.wk`/`.wkl`/`.wks`/`.spin` at 1440: 22 px avatar, 24 px line at 14 px, 14 px spinner, 13 px sub-line. */
const DESKTOP = { avatar: 22, line: "24 14px", spin: 14, sub: "13px", toggle: 24 };
/** Screen 22: no avatar gutter, a 26 px line at 16 px, a 16 px spinner, a 14 px sub-line. */
const PHONE = { avatar: 0, line: "26 16px", spin: 16, sub: "14px", toggle: 24 };
const BOTH = { role: "status", who: "Operator", label: "Working…", what: "Starting the queued self-review cp-review-ku4s", steps: "4 steps so far ",
	composer_line: false, last: true };
/** Screen 12's `.stl` rows: time, tool, summary; the running step has a spinner where its time would be. */
const RAIL = ["think | Raising max_concurrent to 6. One-line config change, then dispatch the queued review.", "edit | data/native.json · max_concurrent 4 → 6",
	"cp_parent | reload config · ok", "cp_parent | dispatch cp-review-ku4s · waiting for the worker to start"];

test("apple-v2-working: the busy turn's working block, clock, reply line and live steps match design screens 11, 12 and 22",
	{ skip: process.env.CI ? "Chrome cannot start as the CI cpci user (sandbox, crashpad); run locally: npm run test:one -- tests/e2e/viewer-apple-v2-working.test.ts"
		: existsSync(CHROME) ? false : `no Chrome at ${CHROME}`, timeout: 240_000 }, async (t) => {
	const out = mkdtempSync(join(tmpdir(), "cp-apple-v2-working-"));
	t.after(() => rmSync(out, { recursive: true, force: true }));
	await promisify(execFile)(process.execPath, ["tests/fixtures/sessions-chat-v2-browser.ts", "--stage", "apple-v2-working", "--chrome", CHROME, "--out", out],
		{ cwd: REPO_ROOT, maxBuffer: 16 * 1024 * 1024 });
	const manifest = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")) as { posts: string[]; shots: Shot[] };
	const name = (shot: Shot) => shot.file.replace(/^.*\//, "");
	assert.deepEqual(manifest.shots.map(name), ["apple-v2-working-desktop-dark-1440x900.png", "apple-v2-working-steps-desktop-dark-1440x900.png",
		"apple-v2-working-phone-dark-390x844.png", "apple-v2-working-steps-phone-dark-390x844.png"]);
	assert.deepEqual(manifest.posts, [], "the block only reads");
	for (const shot of manifest.shots) {
		const w = shot.working, open = name(shot).includes("-steps-"), phone = name(shot).includes("-phone-"), want = { ...BOTH, ...(name(shot).includes("-phone-") ? PHONE : DESKTOP) };
		assert.deepEqual(Object.fromEntries(Object.keys(want).map((k) => [k, w[k]])), want, `${name(shot)}: the design's measured values`);
		assert.equal(shot.overflow, 0, `${name(shot)}: no sideways scroll with a long running step`);
		assert.match(String(w.clock), /^4\ds$/, `${name(shot)}: the turn clock counts from your last message (42 s before the capture)`);
		// Screens 12 and 22: the heading and phone bar count the block's clock; the sidebar Operator row reads Working….
		assert.match(String(w.state), phone ? /^Working · 4\ds$/ : /^Working · 4\ds · \S/, `${name(shot)}: header state (the model text is V5's)`);
		assert.equal(w.nav, phone ? null : "Working…", `${name(shot)}: sidebar Operator row`);
		assert.equal(w.sub_rows, 1, `${name(shot)}: the reply line and "N steps so far" share one row`);
		// Negative control: this turn's three recorded steps live in the block only, never also as a transcript pill.
		assert.ok(shot.pills.every((p) => !/Raising max_concurrent/.test(p)), `${name(shot)}: no duplicate steps pill (${shot.pills.join(" / ")})`);
		assert.deepEqual((w.rail as string[]).map((r) => r.replace(/^(\d\d:\d\d)? \| /, "")), open ? RAIL : [], `${name(shot)}: steps rail`);
		if (open) assert.deepEqual([w.rail_cols && String(w.rail_cols).split(" ").slice(0, 2).join(" "), w.rail_rule, w.current], ["40px 70px", "2px", true]);
	}
});
