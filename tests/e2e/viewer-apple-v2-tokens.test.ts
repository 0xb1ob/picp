/**
 * Apple v2 tokens in real headless Chrome: `tests/fixtures/sessions-chat-v2-browser.ts --stage apple-v2-tokens` serves
 * the built app and reads the chat's computed colors and font at 1440×900 and 390×844, dark and light scheme.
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
type Shot = { file: string; overflow: number; tokens: { body: string; text: string; font: string; scheme: string; own: string | null; own_text: string | null } };
/** picp-new-design-2026-12-11.html, final cascade: `--win`, `--l1` and `--me` (= `--acc`), dark then `.light`. */
const WANT = {
	dark: { body: "rgb(28, 28, 30)", text: "rgb(245, 245, 247)", own: "rgb(10, 132, 255)" },
	light: { body: "rgb(255, 255, 255)", text: "rgb(29, 29, 31)", own: "rgb(0, 104, 217)" },
};

test("apple-v2-tokens: the chat computes the design's window, text and own-bubble colors in dark and light at 1440 and 390",
	{ skip: process.env.CI ? "Chrome cannot start as the CI cpci user (sandbox, crashpad); run locally: npm run test:one -- tests/e2e/viewer-apple-v2-tokens.test.ts"
		: existsSync(CHROME) ? false : `no Chrome at ${CHROME}`, timeout: 240_000 }, async (t) => {
	const out = mkdtempSync(join(tmpdir(), "cp-apple-v2-tokens-"));
	t.after(() => rmSync(out, { recursive: true, force: true }));
	await promisify(execFile)(process.execPath, ["tests/fixtures/sessions-chat-v2-browser.ts", "--stage", "apple-v2-tokens", "--chrome", CHROME, "--out", out],
		{ cwd: REPO_ROOT, maxBuffer: 16 * 1024 * 1024 });
	const shots = (JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")) as { shots: Shot[] }).shots;
	const name = (shot: Shot) => shot.file.replace(/^.*\//, "");
	assert.deepEqual(shots.map(name), ["apple-v2-tokens-desktop-dark-1440x900.png", "apple-v2-tokens-desktop-light-1440x900.png",
		"apple-v2-tokens-phone-dark-390x844.png", "apple-v2-tokens-phone-light-390x844.png"]);
	for (const shot of shots) {
		const want = WANT[name(shot).includes("-light-") ? "light" : "dark"];
		const { body, text, own, own_text, font, scheme } = shot.tokens;
		assert.deepEqual({ body, text, own }, want, `${name(shot)}: window, text and own bubble`);
		assert.equal(own_text, "rgb(255, 255, 255)", `${name(shot)}: white text on the own bubble`);
		assert.match(font, /^-apple-system, BlinkMacSystemFont, "SF Pro Text"/, `${name(shot)}: the design's system font stack`);
		assert.equal(scheme, "light dark", `${name(shot)}: native controls follow the scheme`);
		assert.equal(shot.overflow, 0, `${name(shot)}: no sideways scroll`);
	}
});
