/**
 * Apple v2 phone Sessions list in real headless Chrome: `sessions-chat-v2-browser.ts --stage apple-v2-phone-list`
 * reads design screen 15 at 390×844 (dark, light); the chat's back, a project pick and Operator as real taps; and
 * the 1440×900 control where `list=1` leaves the desktop chat alone.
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
type Shot = { file: string; overflow: number; list: Record<string, unknown> };
/** Design `.lt h1`, `.sect`, `.lst`, `.li.sli` (30 px `.av.xl`, 18 px `.badge`), 48 px project rows, 60 px `.li`. */
const LIST = { list: true, panel: false, tabs: true, title: "32px 38px 700", section: "13px 400 uppercase",
	op: "60 / 30 / Operator | 2 things need your answer / 2 / 18", sections: ["SHOW MESSAGES FROM", "FLEET 4 running"],
	rows: [60, 60, 60, 78, 60], marks: [10, 12, 12, 12, 12], clamped: [false, false, false, true, false], inside: true };
/** `.ph.grpd` page and `.lst` fill per scheme (dark `#000`/`#28282b`, light `#f2f2f7`/`#f5f5f7`). */
const FILL = { dark: { page: "rgb(0, 0, 0)", group: "12px rgb(40, 40, 43)" }, light: { page: "rgb(242, 242, 247)", group: "12px rgb(245, 245, 247)" } };
const FLEET = ["CP parent | claude-sonnet-5-5 | idle", "Qualify pi 1.6.1 | cp-qualify-pi-161-70du | 10m", "Show worker role on fleet rows | cp-fleet-worker-role-ku4s | 14m",
	"Show queued time on the Jobs page, with a title long enough to wrap onto a second line and then ellipsize the rest of it | cp-az05 | 6m", "Self-review: queued-time display | cp-d8kv | 5m"];
const pick = (got: Record<string, unknown>, want: object) => Object.fromEntries(Object.keys(want).map((k) => [k, got[k]]));

test("apple-v2-phone-list: the phone Sessions list matches design screen 15 and the chat's back, a pick and Operator move between them",
	{ skip: process.env.CI ? "Chrome cannot start as the CI cpci user (sandbox, crashpad); run locally: npm run test:one -- tests/e2e/viewer-apple-v2-phone-list.test.ts"
		: existsSync(CHROME) ? false : `no Chrome at ${CHROME}`, timeout: 240_000 }, async (t) => {
	const out = mkdtempSync(join(tmpdir(), "cp-apple-v2-phone-list-"));
	t.after(() => rmSync(out, { recursive: true, force: true }));
	await promisify(execFile)(process.execPath, ["tests/fixtures/sessions-chat-v2-browser.ts", "--stage", "apple-v2-phone-list", "--chrome", CHROME, "--out", out],
		{ cwd: REPO_ROOT, maxBuffer: 16 * 1024 * 1024 });
	const manifest = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")) as { posts: string[]; shots: Shot[] };
	const shot = (name: string) => manifest.shots.find((s) => s.file.endsWith(`apple-v2-phone-list-${name}.png`))!.list;
	assert.deepEqual(manifest.shots.map((s) => s.file.replace(/^.*\//, "")), ["15-phone-dark-390x844", "15-phone-light-390x844", "back-phone-dark-390x844",
		"pick-phone-dark-390x844", "open-phone-dark-390x844", "desktop-dark-1440x900"].map((n) => `apple-v2-phone-list-${n}.png`));
	assert.deepEqual(manifest.posts, [], "the list only reads");
	assert.ok(manifest.shots.every((s) => s.overflow === 0), "no sideways scroll with a long job title");
	for (const theme of ["dark", "light"] as const) {
		const got = shot(`15-phone-${theme}-390x844`);
		assert.deepEqual(pick(got, { ...LIST, ...FILL[theme] }), { ...LIST, ...FILL[theme] }, `${theme}: the design's measured values`);
		// The Fleet is in-flight only: the fixture's exited cp-exited-q9zz has no row.
		assert.deepEqual([got.projects, got.fleet], [["#All projects ✓ 48", "#picp 48", "#snipeclub-auto-bot 48"], FLEET], `${theme}: rows`);
	}
	// The chat's back lands on the list with the typed draft still in the (hidden) composer.
	assert.deepEqual(pick(shot("back-phone-dark-390x844"), { list: true, panel: false, hash: "#sessions?view=you&transcript=1&list=1", draft: "KEEP-DRAFT" }),
		{ list: true, panel: false, hash: "#sessions?view=you&transcript=1&list=1", draft: "KEEP-DRAFT" });
	assert.deepEqual(pick(shot("pick-phone-dark-390x844"), { list: true, hash: "", projects: [] }),
		{ list: true, hash: "#sessions?list=1&project=picp", projects: ["#All projects 48", "#picp ✓ 48", "#snipeclub-auto-bot 48"] }, "a pick keeps the list open");
	assert.deepEqual(pick(shot("open-phone-dark-390x844"), { list: false, panel: true, tabs: false, hash: "" }),
		{ list: false, panel: true, tabs: false, hash: "#sessions?view=you&project=picp" }, "Operator opens the chat under the pick");
	// Negative control: from 900 px `list=1` is ignored; the sidebar chat stays and the list is hidden.
	assert.deepEqual(pick(shot("desktop-dark-1440x900"), { list: false, panel: true, tabs: false }), { list: false, panel: true, tabs: false });
});
