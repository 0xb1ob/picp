import { existsSync } from "node:fs";
import { join } from "node:path";
import { paths } from "./contracts.ts";
import { featureForJob } from "./feature-plan.ts";
import { ValidationError, verifyForPublication, cleanBranch, featureGit, readIntegration, readSlice, slicePath, type SliceCheckpoint } from "./feature-integration.ts";
import { FleetStore } from "./fleet.ts";
import { atomicWriteJson } from "./json-store.ts";
import { assertNoAuthorityHold } from "./authority-hold.ts";
import { exclusionSources } from "./implementer-exclusions.ts";
import { MandateStore, capReached, hitsNeedle } from "./mandate.ts";

export const FINISH_SLICE = "cp_finish_slice";

export function sliceRole(home: string | undefined, jobId: string) {
	if (!home) return;
	const binding = featureForJob(home, jobId);
	if (!binding || binding.manifest.delivery !== "single_pr") return;
	return binding.member.role;
}

export function sliceInstruction(home: string | undefined, jobId: string) {
	const role = sliceRole(home, jobId);
	if (!role) return "";
	return role === "contributor"
		? "\nThis is a feature contribution. Commit only your slice and call cp_finish_slice with no arguments to publish to your own branch. Then report_result with head_sha. Do not create a PR."
		: "\nThis is the single PR owner. After committing your slice call cp_finish_slice with no arguments and end the turn without report_result. A dedicated integrator may start with a clean unchanged tree. Wait for the integration result. Only after integration, validate the combined changes, open one draft PR, and report_result. If blocked, report the blocker.";
}

export function sliceReviveInstruction(home: string, jobId: string) {
	const instructions = sliceInstruction(home, jobId);
	if (!instructions || readIntegration(home, jobId)?.combined) return;
	return "Your previous run stopped before completing this feature. Continue on the same branch from the existing changes." + instructions;
}

export function sliceTool(home: string | undefined, jobId: string) {
	const role = sliceRole(home, jobId);
	if (!home || !role) return;
	return {
		name: FINISH_SLICE,
		description: role === "contributor" ? "Publish this committed contribution to its own branch. Then report_result." :
			"Checkpoint this committed slice for host integration. End the turn, no report_result until resumed.",
		async execute() {
			const fleet = new FleetStore({ home });
			const job = fleet.require(jobId);
			const binding = featureForJob(home, jobId);
			if (!binding || binding.member.role !== role || binding.manifest.delivery !== "single_pr" ||
				job.phase !== "waiting" || job.branch !== jobId || job.bound_pr || job.reported_at || job.kind !== "ship" ||
				job.project !== binding.member.project || job.job_id === binding.member.target || job.job_id === "main" ||
				existsSync(join(home, paths.envelopeFile(jobId)))) throw new Error("slice is not eligible for publication");
			const { manifest, member } = binding;
			const integration = readIntegration(home, jobId);
			const store = new MandateStore(home);
			const subject = { jobId, project: job.project, kind: "ship" as const, pathHints: member.paths };
			const jobs = fleet.read().jobs;
			assertNoAuthorityHold(store, subject);
			const permission = store.selection("promote", subject, jobs);
			if (permission?.grant.id !== manifest.mandate_id || permission.at.standing !== "permit" ||
				capReached(permission.grant, store.withReviewerSpend(jobs, [permission.grant]))) throw new Error("feature authority changed, keep the lease");
			const cwd = job.worktree;
			const head = await cleanBranch(cwd, jobId);
			if (integration?.combined) {
				try {
					await verifyForPublication(home, fleet, jobId, cwd, head);
					throw new Error("integration already complete, deliver the validated head");
				} catch (error) {
					if (!(error instanceof ValidationError)) throw error;
				}
			}
			await featureGit(cwd, "merge-base", "--is-ancestor", member.base_sha, head);
			const files = (await featureGit(cwd, "diff", "--no-renames", "--name-only", "-z", member.base_sha, head, "--")).split("\0").filter(Boolean);
			if (!integration) {
				for (const source of exclusionSources(store, jobId, job.project, "ship")) {
					if (files.some(file => source.paths.some(path => hitsNeedle(file, path)))) throw new Error(`change excluded by ${source.origin}`);
				}
			}
			if (!files.length && role !== "integrator") throw new Error("empty slice, commit your changes first");
			if (!integration && member.paths && files.some(file =>
				!member.paths!.some(p => file === p || file.startsWith(p.replace(/\/$/, "") + "/")))) throw new Error("change outside the assigned paths");
			if (role === "contributor") {
				const { forgeWrites } = await import("./drivers/native-forge.ts");
				const writer = forgeWrites({ worktree: cwd, job_id: jobId, runDir: join(home, paths.runDir(jobId)) },
					{ ...process.env, CP_BASE_BRANCH: member.target }, { hooksOff: job.worker.driver === "codex", contributionHead: head });
				const pushed = await writer.push({ branch: jobId });
				if (pushed.isError) throw new Error(pushed.text);
				const ref = `refs/heads/${jobId}`;
				if (await featureGit(cwd, "ls-remote", "--refs", "origin", ref) !== `${head}\t${ref}`) throw new Error("published contribution moved");
				return `Published ${head}. Call report_result with that head_sha and no PR.`;
			}
			const checkpoint: SliceCheckpoint = {
				pid: job.worker.pid, feature: manifest.digest, lease: job.lease_id ?? job.worktree, job_id: jobId, head, generation: (job.supersessions ?? 0) + 1,
			};
			const previous = readSlice(home, job);
			if (previous && previous.head !== head) throw new Error("the recorded lead checkpoint moved");
			atomicWriteJson(slicePath(home, jobId), checkpoint);
			return "Slice checkpointed. End this turn immediately. Do not file report_result. The host resumes this session after integration.";
		},
	};
}

export function slicePending(home: string | undefined, id: string) {
	return !!home && existsSync(slicePath(home, id)) && !!readSlice(home, new FleetStore({ home }).require(id));
}

export function sliceReportRefusal(home: string | undefined, id: string) {
	const role = sliceRole(home, id);
	if (home && role && role !== "contributor" && !readIntegration(home, id)?.combined) {
		return "call cp_finish_slice and wait for integration before reporting the complete feature";
	}
	return undefined;
}

export async function featurePublicationRefusal(home: string | undefined, id: string, cwd: string, head?: string) {
	if (!home || !sliceRole(home, id)) return;
	try {
		const selected = await cleanBranch(cwd, id);
		if (head && selected !== head) throw new Error("publication HEAD changed");
		await verifyForPublication(home, new FleetStore({ home }), id, cwd, selected);
	} catch (error) { return (error as Error).message; }
}
