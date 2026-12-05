/** The implementer's `apply_patch` tool: the standard patch envelope, held to the native implementer's write scope. */
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { APPLY_PATCH_TOOL, applyPatch, PatchError } from "../../src/apply-patch.ts";
import { patchPathGuard } from "../../src/apply-patch-scope.ts";

const NOTHING = "apply_patch failed; no file was changed.";
const DIRTY = "apply_patch failed and could not undo every change: run git status and repair the paths named below.";

/** Each named path must be a worktree file outside `.git`, key paths and the job's `exclude_paths`. */
export function registerApplyPatch(pi: ExtensionAPI, job: { job_id: string; worktree?: string }, home = process.env.CP_HOME?.trim() ?? ""): void {
	pi.registerTool(
		defineTool({
			name: APPLY_PATCH_TOOL,
			label: "Apply Patch",
			description:
				"Edit files with one patch in the standard envelope: `*** Begin Patch`, then per file `*** Add File: <path>` (every line `+`), " +
				"`*** Delete File: <path>`, or `*** Update File: <path>` (optional `*** Move to: <path>`) with `@@` hunks of ` ` context, " +
				"`-` and `+` lines, then `*** End Patch`. Paths are relative to the worktree. All files apply or none does. " +
				"undo_last_change does not revert it: apply the reverse patch instead.",
			promptSnippet: "Apply a multi-file patch in the standard *** Begin Patch envelope (all or nothing)",
			promptGuidelines: [
				"Use apply_patch for the standard *** Begin Patch envelope; never run apply_patch through bash.",
				"apply_patch hunks need about 3 lines of exact context; on a mismatch, read the file again and resend the whole patch.",
			],
			parameters: Type.Object(
				{ input: Type.String({ description: "The whole patch, from *** Begin Patch to *** End Patch" }) },
				{ additionalProperties: false },
			),
			async execute(_toolCallId, params): Promise<AgentToolResult<undefined>> {
				const worktree = job.worktree;
				if (!worktree) throw new Error(`${NOTHING}\nThis worker has no CP_WORKTREE, so it has no write boundary.`);
				try {
					const text = applyPatch(params.input, worktree, patchPathGuard(home, job.job_id, worktree));
					return { content: [{ type: "text", text }], details: undefined };
				} catch (error) {
					// Only commit() writes; it throws clean: false when its rollback could not restore every entry.
					const lead = error instanceof PatchError && !error.clean ? DIRTY : NOTHING;
					throw new Error(`${lead}\n${(error as Error).message}`);
				}
			},
		}),
	);
}
