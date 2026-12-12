/** The planner's `write_artifact` tool: one file write, held inside the job's artifact directory. */
import { lstatSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { WRITE_ARTIFACT_TOOL } from "../../src/apply-patch.ts";

const inside = (root: string, path: string): boolean => {
	const rel = relative(root, path);
	return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
};

const lstat = (path: string) => {
	try {
		return lstatSync(path);
	} catch {
		return undefined;
	}
};

/** `path` (absolute, or relative to the artifact dir) must resolve inside it, through no symlink out of it. */
export function registerWriteArtifact(pi: ExtensionAPI, job: { artifactPath?: string }): void {
	pi.registerTool(
		defineTool({
			name: WRITE_ARTIFACT_TOOL,
			label: "Write Artifact",
			description:
				"Write one file in your artifact directory (the directory of CP_ARTIFACT_PATH); relative paths resolve there; " +
				"parent directories are created; any other path is refused.",
			promptSnippet: "Write one file inside your artifact directory (report.md, board.json, site/...)",
			promptGuidelines: ["Use write_artifact for report.md, board.json and site/ files instead of a shell heredoc."],
			parameters: Type.Object(
				{
					path: Type.String({ description: "Absolute path, or a path relative to the artifact directory" }),
					content: Type.String({ description: "The whole file content" }),
				},
				{ additionalProperties: false },
			),
			async execute(_toolCallId, params): Promise<AgentToolResult<undefined>> {
				if (!job.artifactPath) throw new Error("write_artifact refused: this worker has no CP_ARTIFACT_PATH");
				const root = dirname(resolve(job.artifactPath));
				const target = resolve(root, params.path);
				const refused = new Error(
					`Refused: write_artifact writes only inside the artifact directory ${root} (got ${params.path}); nothing was written.`,
				);
				if (!inside(root, target)) throw refused;
				mkdirSync(root, { recursive: true });
				const realRoot = realpathSync(root);
				let ancestor = dirname(target);
				while (!lstat(ancestor)) ancestor = dirname(ancestor);
				let real: string;
				try {
					real = realpathSync(ancestor);
				} catch {
					throw refused;
				}
				if (real !== realRoot && !inside(realRoot, real)) throw refused;
				if (lstat(target)?.isSymbolicLink()) throw refused;
				mkdirSync(dirname(target), { recursive: true });
				writeFileSync(target, params.content);
				const bytes = Buffer.byteLength(params.content);
				return { content: [{ type: "text", text: `wrote ${bytes} bytes to ${target}` }], details: undefined };
			},
		}),
	);
}
