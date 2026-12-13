/**
 * Find in the open conversation and a job's log in real headless Chrome (board item 01):
 * `sessions-chat-v2-browser.ts --stage apple-v2-find` opens the bar with Ctrl+F at 390×844 and 1440×900, reveals a folded
 * hit with a long unbroken token, honours prefers-reduced-motion, and Esc restores the scroll and the fold.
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
type Find = { status: string; bar_inside: boolean; targets: number[]; hit: boolean; folds: boolean[]; hit_inside: boolean; focus: boolean; runs: (string | null)[] };
type Shot = { file: string; overflow: number; find: Find; closed: { bar: boolean; hit: boolean; restored: boolean; folds_closed: boolean } };

test("apple-v2-find: Ctrl+F finds a folded hit, fits 390 and 1440 px, respects reduced motion, and Esc restores the view",
	{ skip: process.env.CI ? "Chrome cannot start as the CI cpci user (sandbox, crashpad); run locally: npm run test:one -- tests/e2e/viewer-apple-v2-find.test.ts"
		: existsSync(CHROME) ? false : `no Chrome at ${CHROME}`, timeout: 240_000 }, async (t) => {
	const out = mkdtempSync(join(tmpdir(), "cp-apple-v2-find-"));
	t.after(() => rmSync(out, { recursive: true, force: true }));
	await promisify(execFile)(process.execPath, ["tests/fixtures/sessions-chat-v2-browser.ts", "--stage", "apple-v2-find", "--chrome", CHROME, "--out", out],
		{ cwd: REPO_ROOT, maxBuffer: 16 * 1024 * 1024 });
	const shots = (JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")) as { shots: Shot[] }).shots;
	const name = (shot: Shot) => shot.file.replace(/^.*\//, "");
	assert.deepEqual(shots.map(name), ["apple-v2-find-chat-desktop-dark-1440x900.png", "apple-v2-find-chat-phone-dark-390x844.png",
		"apple-v2-find-chat-reduced-phone-dark-390x844.png", "apple-v2-find-job-desktop-dark-1440x900.png", "apple-v2-find-job-phone-dark-390x844.png"]);
	for (const shot of shots) {
		const f = shot.find, chat = name(shot).includes("-chat-");
		assert.equal(shot.overflow, 0, `${name(shot)}: no sideways scroll with a long unbroken hit`);
		assert.equal(f.status, `1 of 1 · loaded entries`, `${name(shot)}: position and scope`);
		assert.deepEqual([f.bar_inside, f.hit, f.hit_inside, f.focus], [true, true, true, true], `${name(shot)}: bar and hit inside the view, input focused`);
		assert.ok(f.targets.every(n => n >= 44), `${name(shot)}: 44 px targets (${f.targets.join(", ")})`);
		if (chat) assert.deepEqual(f.folds, [true], `${name(shot)}: the folded Details opened on the hit`);
		assert.deepEqual(f.runs, [name(shot).includes("-reduced-") ? "auto" : "smooth"], `${name(shot)}: scroll motion`);
		assert.deepEqual(shot.closed, { bar: false, hit: false, restored: true, folds_closed: true }, `${name(shot)}: Esc restores the view`);
	}
});
