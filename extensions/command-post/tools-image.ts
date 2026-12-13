/** cp_image: the parent launches one isolated Codex image turn for a Codex CLI job (src/job-image.ts). */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { StringEnum } from "../../src/contracts/string-enum.ts";
import { CODEX_IMAGE_PRESETS } from "../../src/drivers/codex-image.ts";
import { generateJobImage } from "../../src/job-image.ts";
import { type ExtensionDeps, toolContextOf } from "./shared.ts";

export function registerImageTools(pi: ExtensionAPI, deps: ExtensionDeps): void {
	pi.registerTool({
		name: "cp_image",
		label: "Image",
		description:
			"Generate one image for a Codex CLI job in a separate, isolated Codex turn: a fixed public preset, no project text, " +
			"one attempt per job, a verified PNG filed as screenshots/generated-01.png. Off unless data/codex-image.json is " +
			"{\"enabled\": true}; a pi or Claude job is refused before anything is spent.",
		promptSnippet: "Generate a job's one preset image on Codex CLI (cp_image)",
		promptGuidelines: [
			"Call cp_image only when the operator asks for an image on a job that runs on Codex CLI; it spends Codex plan usage.",
			"Never put project text in an image: cp_image takes a preset name only.",
		],
		parameters: Type.Object({
			job_id: Type.String({ description: "The Codex CLI job the image belongs to" }),
			preset: StringEnum(Object.keys(CODEX_IMAGE_PRESETS), { description: "The fixed public prompt to draw" }),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const tc = toolContextOf(deps, ctx);
			tc.setLive();
			const post = deps.commandPost(tc.registry);
			const image = await generateJobImage({ home: post.home, fleet: post.fleet, jobId: params.job_id, preset: params.preset });
			const { receipt, usage } = image;
			const spent = usage.status === "complete" ? `${usage.total} tokens, cost unknown` : "usage unavailable, cost unknown";
			return {
				content: [{ type: "text", text: `Filed ${image.path} (${receipt.width}x${receipt.height}, sha256 ${receipt.sha256}; ${spent}). Embed in the report: ${image.embed}` }],
				details: { ...image } as unknown as Record<string, unknown>,
			};
		},
	});
}
