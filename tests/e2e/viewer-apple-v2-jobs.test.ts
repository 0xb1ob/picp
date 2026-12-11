/**
 * Apple v2 Jobs list in real headless Chrome: `tests/fixtures/sessions-chat-v2-browser.ts --stage apple-v2-jobs`
 * serves the built app with every group, two open asks and a long queued job; it fails on any box off screens 05 and 17.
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
type Shot = { file: string; overflow: number; small_targets: string[]; small_fields: string[] };

// Scenario: the Jobs list keeps the design's grouped rows, callout and toolbar at 1440 and 390 with long text
//   Given running, held, team, queued, done and failed jobs, two open asks and a queued job with a long title and id
//   When #jobs opens at 1440×900 and 390×844, dark and light, and "fonts" is typed into Search jobs
//   Then the groups, row heights, list radius, callout, segmented control and search match the design;
//   the asked job reads "Needs answer"; the search leaves one row; no sideways scroll, nothing posts
test("apple-v2-jobs: the Jobs list keeps the design's groups, rows and toolbar at 1440 and 390, long text included",
	{ skip: process.env.CI ? "Chrome cannot start as the CI cpci user (sandbox, crashpad); run locally: npm run test:one -- tests/e2e/viewer-apple-v2-jobs.test.ts"
		: existsSync(CHROME) ? false : `no Chrome at ${CHROME}`, timeout: 300_000 }, async (t) => {
	const out = mkdtempSync(join(tmpdir(), "cp-apple-v2-jobs-"));
	t.after(() => rmSync(out, { recursive: true, force: true }));
	// The fixture throws on a measured box off the design, a sideways scroll or any POST.
	await promisify(execFile)(process.execPath, ["tests/fixtures/sessions-chat-v2-browser.ts", "--stage", "apple-v2-jobs", "--chrome", CHROME, "--out", out],
		{ cwd: REPO_ROOT, maxBuffer: 16 * 1024 * 1024 });
	const { shots, posts } = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")) as { shots: Shot[]; posts: string[] };
	const name = (shot: Shot) => shot.file.replace(/^.*\/apple-v2-jobs-/, "").replace(/\.png$/, "");
	assert.deepEqual(shots.map(name), ["05-desktop-dark-1440x900", "05-desktop-light-1440x900", "17-phone-dark-390x844", "17-phone-light-390x844",
		"search-desktop-dark-1440x900"]);
	assert.deepEqual(posts, [], "the captures only read");
	for (const shot of shots) {
		assert.equal(shot.overflow, 0, `${name(shot)}: no sideways scroll`);
		// A phone field under 16 px zooms iOS Safari on focus; a phone tap target under 44 px is too small.
		if (name(shot).endsWith("390x844")) assert.deepEqual([shot.small_targets, shot.small_fields], [[], []], `${name(shot)}: phone fields and targets`);
	}
});
