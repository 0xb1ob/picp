/**
 * cp_image (Codex-only image generation) through the real parent tool, the fake `codex` CLI and the real viewer:
 * a Codex job gets one verified PNG, a pi job and a missing opt-in are refused before any spawn, and a bad PNG is
 * refused with nothing published. No real Codex or OpenAI endpoint is reached; every image is a synthetic 1x1 PNG.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_ORIGIN, type Delivery, EMPTY_USAGE, isoTimestamp, LAYOUT, paths } from "../../src/contracts.ts";
import { verifyPng } from "../../src/drivers/codex-image.ts";
import { FleetStore } from "../../src/fleet.ts";
import { reviewerUsage } from "../../src/mandate-accounting.ts";
import type { SessionsResponse } from "../../src/viewer/api-types.ts";
import { fakeSpawns } from "../harness/codex-mock.ts";
import { codexWorkerHome } from "../harness/codex-worker.ts";
import { startViewer } from "../harness/dashboard.ts";
import { type ScriptStep, treehouseAvailable } from "../harness/index.ts";

const skip = treehouseAvailable() ? false : "needs treehouse on PATH";
const image = (jobId: string, preset = "blue-circle"): ScriptStep => ({ kind: "tool_calls", calls: [{ name: "cp_image", args: { job_id: jobId, preset } }] });
const text = (end?: { result: { content?: unknown } }) => JSON.stringify(end?.result.content ?? null);

async function seedJob(home: string, id: string, driver: "codex" | undefined, delivery: Delivery = "local"): Promise<void> {
	const now = isoTimestamp();
	await new FleetStore({ home }).add({
		job_id: id, project: "demo", kind: "research", delivery, origin: DEFAULT_ORIGIN, phase: "done", reported_at: now, dispatched_at: now, usage: EMPTY_USAGE, branch: id,
		worker: { pid: process.pid, session_id: "s", session_file: join(home, `${id}.jsonl`), profile: "planner", role: "planner", model: "openai/gpt-picp-fake", started_at: now, ...(driver ? { driver } : {}) },
		worktree: join(home, "recycled", id),
	});
	mkdirSync(join(home, paths.artifactDir(id)), { recursive: true });
}

test("cp_image: a Codex job gets one verified PNG in its report, board site and chat; pi and a second try are refused", { skip, timeout: 300_000 }, async (t) => {
	const h = await codexWorkerHome(t);
	const home = h.b.home;
	writeFileSync(join(home, LAYOUT.data, "codex-image.json"), JSON.stringify({ enabled: true }));
	await seedJob(home, "cp-img-codex", "codex", "board");
	await seedJob(home, "cp-img-pi", undefined);
	h.setScript({ turns: [[{ kind: "message", text: "Drawing." }, { kind: "image" }, { kind: "message", text: "Done." }]] });
	const sessions = join(home, LAYOUT.state, "sessions", "parent-run");
	mkdirSync(sessions, { recursive: true });
	const results = await h.b.run([image("cp-img-codex"), image("cp-img-pi"), image("cp-img-codex")], h.env, undefined, 240_000, sessions);
	const [made, pi, again] = results.filter((each) => each.toolName === "cp_image");
	assert.ok(made && !made.isError, `the Codex job's image is filed: ${text(made)}`);
	assert.match(text(made), /!\[A flat blue circle centered on a white square\]\(screenshots\/generated-01\.png\)/);

	// The PNG: verified, ancillary text stripped, byte-identical in the report dir and the board's site.
	const file = join(home, paths.artifactDir("cp-img-codex"), "screenshots", "generated-01.png");
	const png = readFileSync(file);
	const checked = verifyPng(png);
	assert.ok(typeof checked !== "string" && checked.width === 1 && checked.height === 1, String(checked));
	assert.ok(!png.includes(Buffer.from("tEXt")), "the CLI's text chunk is stripped");
	assert.deepEqual(readFileSync(join(home, paths.artifactDir("cp-img-codex"), "site", "screenshots", "generated-01.png")), png, "a board job's site gets the same file");
	const run = join(home, paths.runDir("cp-img-codex"), "image-1");
	const receipt = JSON.parse(readFileSync(join(run, "receipt.json"), "utf8")) as Record<string, unknown>;
	assert.deepEqual(receipt, { path: "screenshots/generated-01.png", sha256: createHash("sha256").update(png).digest("hex"), width: 1, height: 1, alt: "A flat blue circle centered on a white square", preset: "blue-circle" });

	// One accounting path: the side run's usage is measured, cost unknown, and counted by mandate caps.
	const status = JSON.parse(readFileSync(join(run, "status.json"), "utf8")) as { usage: { total_tokens: number }; cost_unknown?: boolean };
	assert.ok(status.usage.total_tokens > 0 && status.cost_unknown === true, JSON.stringify(status));
	assert.equal(reviewerUsage(home, "cp-img-codex")?.total_tokens, status.usage.total_tokens);

	// The isolated turn: image on, shell off, no hook, a constant public prompt, the thread deleted.
	const servers = fakeSpawns(h.state).filter((spawn) => spawn.argv[0] === "app-server");
	assert.equal(servers.length, 1, "exactly one app-server: the pi job and the second try spawned none");
	const argv = servers[0]?.argv.join(" ") ?? "";
	assert.ok(argv.includes("--enable image_generation") && argv.includes("--disable shell_tool") && !argv.includes("hooks.PreToolUse"), argv);
	const prompts = h.lines<{ text: string }>("prompts.jsonl").map((each) => each.text);
	assert.equal(prompts.length, 1);
	assert.ok(prompts[0]?.includes("One flat blue circle") && !prompts[0].includes("cp-img") && !prompts[0].includes("demo"), prompts[0]);
	assert.deepEqual(readdirSync(join(h.state, "threads")), [], "the image thread is deleted");

	assert.ok(pi?.isError && /only on Codex CLI jobs; cp-img-pi runs on pi\. Nothing was spent\./.test(text(pi)), text(pi));
	assert.ok(!existsSync(join(home, paths.runDir("cp-img-pi"), "image-1")), "a refused pi job reserves nothing");
	assert.ok(again?.isError && /already/.test(text(again)), text(again));

	// The chat: the real parent transcript's cp_image entry carries the thumbnail, outside the Activity fold.
	const [transcript] = readdirSync(sessions).filter((name) => name.endsWith(".jsonl"));
	assert.ok(transcript, "the parent session was persisted");
	writeFileSync(join(home, LAYOUT.state, "sessions", "cp-parent-control.json"), JSON.stringify({ sessionFile: join(sessions, transcript) }));
	const viewer = await startViewer(t, { home, requireTailnet: false });
	const view = JSON.parse((await viewer.get("/api/sessions?view=parent")).text) as SessionsResponse;
	const shown = (view.entries ?? []).filter((entry) => entry.generated_image);
	assert.equal(shown.length, 1, "only the successful call shows an image");
	assert.deepEqual(shown[0]?.generated_image, { src: "/api/report/cp-img-codex/files/screenshots/generated-01.png", alt: "A flat blue circle centered on a white square", width: 1, height: 1 });
	const served = await viewer.get(shown[0]?.generated_image?.src ?? "");
	assert.equal(served.status, 200);
});

test("cp_image: off without the opt-in, and a malformed PNG is refused with nothing published", { skip, timeout: 300_000 }, async (t) => {
	const h = await codexWorkerHome(t);
	const home = h.b.home;
	await seedJob(home, "cp-img-off", "codex");
	await seedJob(home, "cp-img-bad", "codex");
	h.setScript({ turns: [[{ kind: "image", bytes: "bad" }]] });
	const [off] = (await h.run([image("cp-img-off")])).filter((each) => each.toolName === "cp_image");
	assert.ok(off?.isError && /image generation is off/.test(text(off)), text(off));
	assert.equal(fakeSpawns(h.state).filter((spawn) => spawn.argv[0] === "app-server").length, 0, "no opt-in, no spawn");

	writeFileSync(join(home, LAYOUT.data, "codex-image.json"), JSON.stringify({ enabled: true }));
	await h.b.closeParents();
	const [bad] = (await h.run([image("cp-img-bad")])).filter((each) => each.toolName === "cp_image");
	assert.ok(bad?.isError && /a bad CRC in IEND; nothing was published/.test(text(bad)), text(bad));
	assert.ok(!existsSync(join(home, paths.artifactDir("cp-img-bad"), "screenshots")), "nothing is published");
	const status = JSON.parse(readFileSync(join(home, paths.runDir("cp-img-bad"), "image-1", "status.json"), "utf8")) as { usage: { total_tokens: number } };
	assert.ok(status.usage.total_tokens > 0, "a spent turn's usage is still counted");
});
