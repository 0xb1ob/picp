/**
 * Apple v2 worker session in real headless Chrome: `tests/fixtures/sessions-chat-v2-browser.ts --stage apple-v2-worker`
 * serves the built app with one running worker (short and long) and fails on any box off the design (screens 04, 16).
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
type Shot = { file: string; overflow: number; worker: { aside: number | null; card: string | null; sheet: string | null; heading: string; inside: string } };

// Scenario: a worker chat shows its heading, brief, About inspector (sheet on a phone) and watch bar like the design
//   Given a running worker job with a Parent brief, a five-step plan and long-title/long-description variants
//   When the worker chat opens at 1440×900 and 390×844, and the ⓘ toggle, brief and About card are clicked
//   Then the heading reads "Running · 14 min · picp", the inspector is 320 px, the sheet opens, nothing overflows or posts
test("apple-v2-worker: the worker heading, brief, About inspector and sheet keep the design's boxes at 1440 and 390",
	{ skip: process.env.CI ? "Chrome cannot start as the CI cpci user (sandbox, crashpad); run locally: npm run test:one -- tests/e2e/viewer-apple-v2-worker.test.ts"
		: existsSync(CHROME) ? false : `no Chrome at ${CHROME}`, timeout: 300_000 }, async (t) => {
	const out = mkdtempSync(join(tmpdir(), "cp-apple-v2-worker-"));
	t.after(() => rmSync(out, { recursive: true, force: true }));
	// The fixture throws on a measured box or text off the design, a sideways scroll or any POST.
	await promisify(execFile)(process.execPath, ["tests/fixtures/sessions-chat-v2-browser.ts", "--stage", "apple-v2-worker", "--chrome", CHROME, "--out", out],
		{ cwd: REPO_ROOT, maxBuffer: 16 * 1024 * 1024 });
	const { shots, posts } = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")) as { shots: Shot[]; posts: string[] };
	const name = (shot: Shot) => shot.file.replace(/^.*\/apple-v2-worker-/, "").replace(/\.png$/, "");
	assert.deepEqual(shots.map(name), ["04-desktop-dark-1440x900", "04-desktop-light-1440x900", "04-closed-desktop-dark-1440x900",
		"04-brief-open-desktop-dark-1440x900", "16-phone-dark-390x844", "16-phone-light-390x844", "16-sheet-phone-dark-390x844",
		"16-sheet-card-phone-light-390x844", "long-desktop-dark-1440x900", "long-phone-dark-390x844", "long-sheet-phone-dark-390x844"]);
	assert.deepEqual(posts, [], "the captures only read");
	for (const shot of shots) {
		assert.deepEqual([shot.overflow, shot.worker.inside], [0, ""], `${name(shot)}: no sideways scroll, every box on screen`);
		assert.match(shot.worker.heading, /Running · 14 min · picp$/, `${name(shot)}: the worker heading`);
		const phone = name(shot).endsWith("390x844"), closed = name(shot).startsWith("04-closed");
		assert.equal(shot.worker.aside, phone || closed ? null : 320, `${name(shot)}: the 320 px inspector from 900 px unless closed`);
		assert.equal(shot.worker.sheet !== null, name(shot).includes("sheet"), `${name(shot)}: the About sheet only once opened`);
	}
});
