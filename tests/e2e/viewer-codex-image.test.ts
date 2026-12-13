/**
 * cp_image in the chat, in real headless Chrome: `tests/fixtures/sessions-chat-v2-browser.ts --stage codex-image`
 * serves the built app with one served PNG and one the report route lost, both with a long alt, at 1440×900 and
 * 390×844.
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
type Image = { alt: string | null; natural: number; lazy: string | null; href: string | null; width: number; inside: boolean; missing: string | null; caption: string; animated: string | null };

test("codex-image: the generated PNG shows outside the Activity fold with its alt, and a lost file reads unavailable",
	{ skip: process.env.CI ? "Chrome cannot start as the CI cpci user (sandbox, crashpad); run locally: npm run test:one -- tests/e2e/viewer-codex-image.test.ts"
		: existsSync(CHROME) ? false : `no Chrome at ${CHROME}`, timeout: 240_000 }, async (t) => {
	const out = mkdtempSync(join(tmpdir(), "cp-codex-image-shots-"));
	t.after(() => rmSync(out, { recursive: true, force: true }));
	await promisify(execFile)(process.execPath, ["tests/fixtures/sessions-chat-v2-browser.ts", "--stage", "codex-image", "--chrome", CHROME, "--out", out],
		{ cwd: REPO_ROOT, maxBuffer: 16 * 1024 * 1024 });
	const manifest = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")) as { shots: Array<{ file: string; overflow: number; images: Image[] }> };
	assert.deepEqual(manifest.shots.map((shot) => shot.file.replace(/^.*\//, "")), ["codex-image-desktop-dark-1440x900.png", "codex-image-desktop-light-1440x900.png",
		"codex-image-phone-dark-390x844.png", "codex-image-phone-light-390x844.png"]);
	for (const shot of manifest.shots) {
		assert.equal(shot.overflow, 0, `${shot.file}: no sideways scroll with a long alt`);
		const [shown, lost] = shot.images;
		assert.ok(shown && lost, `${shot.file}: both cp_image rows render with the Activity fold off`);
		assert.ok(shown.alt?.startsWith("A flat blue circle") && shown.natural === 64 && shown.lazy === "lazy" && shown.width === 240 && shown.inside, JSON.stringify(shown));
		assert.equal(shown.href, "/api/report/cp-img-codex/files/screenshots/generated-01.png", "the thumbnail links the full-size file");
		assert.equal(shown.animated, "none 0s", "nothing moves, so reduced motion has nothing to stop");
		assert.ok(lost.missing === "image unavailable" && lost.inside && lost.caption === shown.caption, JSON.stringify(lost));
	}
});
