/**
 * `cp_image`: one opt-in Codex image per Codex job. Refusals come before any spawn; the turn's usage lands in the
 * `image-1` side run that mandate caps count; the verified PNG goes to the job's `screenshots/` (and a board's `site/`).
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { LAYOUT, paths } from "./contracts.ts";
import { CODEX_IMAGE_PRESETS, type CodexImageOptions, type CodexImageResult, runCodexImage } from "./drivers/codex-image.ts";
import { codexHomeOf } from "./drivers/codex.ts";
import type { FleetStore } from "./fleet.ts";
import { RunRecorder } from "./run-artifacts.ts";

export const IMAGE_OPT_IN_FILE = "codex-image.json";
export const IMAGE_FILE = "screenshots/generated-01.png";
const IMAGE_RUN = "image-1";

export interface JobImage { path: string; embed: string; receipt: { path: string; sha256: string; width: number; height: number; alt: string; preset: string }; usage: CodexImageResult["usage"] }

const refuse = (why: string): never => {
	throw new Error(`Refused: ${why} Nothing was spent.`);
};

/** Whether `data/codex-image.json` reads `{"enabled": true}`; absent or malformed is off. */
export function imageOptedIn(home: string): boolean {
	try {
		return (JSON.parse(readFileSync(join(home, LAYOUT.data, IMAGE_OPT_IN_FILE), "utf8")) as { enabled?: unknown }).enabled === true;
	} catch {
		return false;
	}
}

/** Generates, verifies and files the job's one image; throws a refusal (nothing spent) or the turn's failure. */
export async function generateJobImage(input: {
	home: string; fleet: FleetStore; jobId: string; preset: string; hostEnv?: NodeJS.ProcessEnv;
	run?: (options: CodexImageOptions) => Promise<CodexImageResult>;
}): Promise<JobImage> {
	const { home, jobId } = input;
	if (!imageOptedIn(home)) refuse(`image generation is off; it needs ${LAYOUT.data}/${IMAGE_OPT_IN_FILE} with {"enabled": true}.`);
	const record = input.fleet.get(jobId) ?? refuse(`no job ${jobId} in the fleet.`);
	const driver = record.worker.driver ?? "pi";
	if (driver !== "codex") refuse(`image generation runs only on Codex CLI jobs; ${jobId} runs on ${driver}.`);
	const preset = CODEX_IMAGE_PRESETS[input.preset] ?? refuse(`no image preset ${input.preset}; use one of ${Object.keys(CODEX_IMAGE_PRESETS).join(", ")}.`);
	const artifacts = join(home, paths.artifactDir(jobId));
	const targets = [join(artifacts, IMAGE_FILE), ...(record.delivery === "board" ? [join(artifacts, "site", IMAGE_FILE)] : [])];
	if (targets.some((file) => existsSync(file))) refuse(`${jobId} already has ${IMAGE_FILE}.`);
	const runDir = join(home, paths.runDir(jobId));
	mkdirSync(runDir, { recursive: true });
	try {
		mkdirSync(join(runDir, IMAGE_RUN));
	} catch {
		refuse(`${jobId} already used its one image attempt (${paths.runDir(jobId)}/${IMAGE_RUN}).`);
	}
	const recorder = RunRecorder.open({ home, jobId, dir: join(runDir, IMAGE_RUN) });
	recorder.cp("spawned", { driver: "codex", run: "image", preset: input.preset });
	const hostEnv = input.hostEnv ?? process.env;
	const result = await (input.run ?? runCodexImage)({ preset: input.preset, codexHome: codexHomeOf(hostEnv), hostEnv });
	if (!result.ok && !result.spent) {
		// Nothing reached the model: the attempt is released, so a fixed setup can try again.
		recorder.close();
		rmSync(join(runDir, IMAGE_RUN), { recursive: true, force: true });
		throw new Error(`${result.error} Nothing was spent.`);
	}
	const { usage } = result;
	if (usage.status === "complete") {
		const piUsage = { input: usage.input, output: usage.output, cacheRead: usage.cache_read, cacheWrite: usage.cache_write, totalTokens: usage.total, cost: { total: 0 } };
		recorder.record("pi", "message_end", { type: "message_end", message: { role: "assistant", usage: piUsage }, cost_unknown: true });
	} else recorder.record("pi", "usage_unavailable", { type: "usage_unavailable", status: usage.status });
	recorder.cp("process_exit", { code: result.ok ? 0 : 1, outcome: result.ok ? "image" : "refused" });
	recorder.close();
	if (!result.ok) throw new Error(`${result.error} The turn's usage is recorded in ${paths.runDir(jobId)}/${IMAGE_RUN}.`);
	for (const file of targets) writeConfined(artifacts, file, result.png);
	const receipt = { path: IMAGE_FILE, sha256: result.sha256, width: result.width, height: result.height, alt: preset.alt, preset: input.preset };
	writeFileSync(join(runDir, IMAGE_RUN, "receipt.json"), `${JSON.stringify(receipt, null, 2)}\n`, { flag: "wx" });
	return { path: targets[0] as string, embed: `![${preset.alt}](${IMAGE_FILE})`, receipt, usage: result.usage };
}

/** Writes a new file whose real parent stays inside the artifact dir, so a worker's symlinked `screenshots/` is refused. */
function writeConfined(root: string, file: string, bytes: Buffer): void {
	const dir = join(file, "..");
	mkdirSync(dir, { recursive: true });
	const rel = relative(realpathSync(root), realpathSync(dir));
	if (rel.startsWith("..")) throw new Error(`Refused: ${dir} resolves outside the job's artifact dir; the image was not written.`);
	writeFileSync(file, bytes, { flag: "wx", mode: 0o644 });
}
