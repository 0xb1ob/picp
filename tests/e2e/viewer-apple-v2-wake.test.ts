/**
 * A fleet wake's turn in real headless Chrome (cp-hide-wakeups): `sessions-chat-v2-browser.ts --stage apple-v2-wake`
 * reads the Woken dot's pulse, its steadiness under prefers-reduced-motion and the 390×844 and 1440×900 layouts.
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
type Wake = { animation: string; opacity: string[]; dot: number; state: string; label: boolean; steps: boolean; relay: boolean; reply: string | null; reply_inside: boolean; hint: string | null; nav: string | null };
type Shot = { file: string; overflow: number; wake: Wake };

test("apple-v2-wake: the Woken dot pulses, holds under reduced motion, and the wake's reply fits at 390 and 1440 px",
	{ skip: process.env.CI ? "Chrome cannot start as the CI cpci user (sandbox, crashpad); run locally: npm run test:one -- tests/e2e/viewer-apple-v2-wake.test.ts"
		: existsSync(CHROME) ? false : `no Chrome at ${CHROME}`, timeout: 240_000 }, async (t) => {
	const out = mkdtempSync(join(tmpdir(), "cp-apple-v2-wake-"));
	t.after(() => rmSync(out, { recursive: true, force: true }));
	await promisify(execFile)(process.execPath, ["tests/fixtures/sessions-chat-v2-browser.ts", "--stage", "apple-v2-wake", "--chrome", CHROME, "--out", out],
		{ cwd: REPO_ROOT, maxBuffer: 16 * 1024 * 1024 });
	const manifest = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")) as { shots: Shot[] };
	const name = (shot: Shot) => shot.file.replace(/^.*\//, "");
	assert.deepEqual(manifest.shots.map(name), ["apple-v2-wake-desktop-dark-1440x900.png", "apple-v2-wake-phone-dark-390x844.png",
		"apple-v2-wake-reduced-desktop-dark-1440x900.png", "apple-v2-wake-reduced-phone-dark-390x844.png"]);
	for (const shot of manifest.shots) {
		const w = shot.wake, reduced = name(shot).includes("-reduced-");
		assert.equal(shot.overflow, 0, `${name(shot)}: no sideways scroll with a long unbroken reply`);
		assert.match(w.state, /^Woken · \d+s/, `${name(shot)}: the header's state line`);
		assert.equal(w.dot, 6, `${name(shot)}: a small dot`);
		assert.deepEqual([w.label, w.steps, w.relay], [false, false, false], `${name(shot)}: no Working… line, steps or relay body`);
		assert.match(w.reply ?? "", /^\[picp\] cp-wake-ku4s CI failed/, `${name(shot)}: the streaming human-facing reply stays`);
		assert.ok(w.reply_inside, `${name(shot)}: the reply stays inside the viewport`);
		const phone = name(shot).includes("-phone-");
		if (phone) assert.match(w.hint ?? "", /^\d+ wake-ups hidden · Show 44px$/, `${name(shot)}: the phone hint, a 44 px target`);
		else assert.deepEqual([w.hint, w.nav], [null, "Woken"], `${name(shot)}: no hint on desktop; the sidebar reads Woken`);
		if (reduced) assert.deepEqual([w.animation, new Set(w.opacity).size], ["none", 1], `${name(shot)}: steady under reduced motion`);
		else assert.deepEqual([w.animation, new Set(w.opacity).size > 1], ["session-woken", true], `${name(shot)}: the dot pulses`);
	}
});
