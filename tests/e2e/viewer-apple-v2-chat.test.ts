/**
 * Apple v2 chat in real headless Chrome: `tests/fixtures/sessions-chat-v2-browser.ts --stage apple-v2-chat` serves the
 * built app and reads design screens 01 (answered), 02 (asks waiting, steps open) and 13 (phone),
 * at 1440×900 and 390×844.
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
type Chat = Record<string, unknown>;
type Shot = { file: string; overflow: number; chat: Chat };
/** The design's final cascade: `.me .bb`, `.col`, `.av`, `.op`, `.stamp`, `.tag`, `.steps`, `.tb`, `.ctx`. */
const DESKTOP = { own: "19px 9px 14px 76% 14px/20px", column: "720px 32px", avatar: "22 flex", inset: 34, bar: 54, bar_shown: true, top: null };
/**
 * Screen 13: the phone bubble 80% at 16/21, replies full width with no avatar; the ring stays in the ⋯ sheet. Its `.nav`
 * is ‹ and ⊙ only around the centred `Operator` over `Idle · 36% context`, with no live strip under it (X6/X7).
 */
const PHONE = { own: "19px 9px 14px 80% 16px/21px", column: "none 14px", avatar: "0 none", inset: 0, bar_shown: false,
	top: "Back to Sessions, Session menu | Idle · 36% context | 0 | no strip" };
const BOTH = { stamp: "11px 500 rgba(0, 0, 0, 0)", tag: "18 9px", steps: 24, source: ["From dashboard"], codes: 0, corners: ["12px 12px 0px 0px", "0px 0px 12px 12px"],
	ring: "36% context", arc: "13.6 37.7" };
const ASKS = ["Raise the Claude CLI worker limit from 4 to 6?", "Drop the stale question job cp-qth9 that has waited since last week for an answer nobody gave it?"];

test("apple-v2-chat: bubbles, avatar, column, stamp, tags, steps, ask rows, answered pills and the context ring match design screens 01, 02 and 13",
	{ skip: process.env.CI ? "Chrome cannot start as the CI cpci user (sandbox, crashpad); run locally: npm run test:one -- tests/e2e/viewer-apple-v2-chat.test.ts"
		: existsSync(CHROME) ? false : `no Chrome at ${CHROME}`, timeout: 240_000 }, async (t) => {
	const out = mkdtempSync(join(tmpdir(), "cp-apple-v2-chat-"));
	t.after(() => rmSync(out, { recursive: true, force: true }));
	await promisify(execFile)(process.execPath, ["tests/fixtures/sessions-chat-v2-browser.ts", "--stage", "apple-v2-chat", "--chrome", CHROME, "--out", out],
		{ cwd: REPO_ROOT, maxBuffer: 16 * 1024 * 1024 });
	const manifest = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")) as { posts: string[]; shots: Shot[] };
	const name = (shot: Shot) => shot.file.replace(/^.*\//, "");
	assert.deepEqual(manifest.shots.map(name), ["apple-v2-chat-answered-desktop-dark-1440x900.png", "apple-v2-chat-answered-desktop-light-1440x900.png",
		"apple-v2-chat-answered-phone-dark-390x844.png",
		"apple-v2-chat-open-desktop-dark-1440x900.png", "apple-v2-chat-open-phone-dark-390x844.png"]);
	assert.deepEqual(manifest.posts, [], "the chat only reads");
	for (const shot of manifest.shots) {
		const open = name(shot).includes("-open-"), want = { ...BOTH, ...(name(shot).includes("-phone-") ? PHONE : DESKTOP) };
		const got = Object.fromEntries(Object.keys(want).map((k) => [k, shot.chat[k]]));
		assert.deepEqual(got, want, `${name(shot)}: the design's measured values`);
		assert.equal(shot.overflow, 0, `${name(shot)}: no sideways scroll with a long question`);
		assert.match(String(shot.chat.state), /^Idle · .*Claude CLI$/, `${name(shot)}: "● Idle · model · driver"`);
		// Negative controls: an open ask never reads as answered, and "Nothing needs you" never shows beside one.
		assert.deepEqual(shot.chat.asks, ASKS.map((q, i) => `${q} | ${open ? "Waiting for you" : ["Keep 4", "Drop it"][i]}`), `${name(shot)}: one row per ask`);
		assert.deepEqual([shot.chat.waiting, shot.chat.clear], open ? ["rgb(255, 159, 10)", null] : [null, "Nothing needs you"], `${name(shot)}: amber only while waiting`);
		assert.deepEqual(shot.chat.answered, open ? [] : ["Answered 08:12 Keep 4 Drop it"], `${name(shot)}: answers clicked together share one row`);
		// X10: the asks between a reply's paragraphs never re-head it; only the reply after your answers does.
		assert.deepEqual(shot.chat.pill_lines, open ? [] : [1, 1], `${name(shot)}: each answer pill is one line`);
		assert.equal(shot.chat.heads, open ? 1 : 2, `${name(shot)}: Operator reply headers`);
		assert.deepEqual((shot as unknown as { days: string[] }).days.map((d) => d.replace(/\d\d:\d\d$/, "HH:MM")), ["Thu, Oct 15 HH:MM"], `${name(shot)}: day pill with its time (X14)`);
		assert.deepEqual(shot.chat.projects, name(shot).includes("-phone-") ? [] : ["picp", "snipeclub-auto-bot"], `${name(shot)}: each ask names its project on desktop`);
	}
});
