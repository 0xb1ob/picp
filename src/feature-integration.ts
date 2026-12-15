import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { type FleetRecord, paths } from "./contracts.ts";
import type { FleetStore } from "./fleet.ts";
import { featureForJob, type FeatureManifest } from "./feature-plan.ts";
import { exclusionSources } from "./implementer-exclusions.ts";
import { MandateStore, hitsNeedle } from "./mandate.ts";
import { readContribution, type Contribution } from "./feature-outputs.ts";
import { atomicWriteJson } from "./json-store.ts";
import { ProjectRegistry } from "./projects.ts";
import { validateWorkspace, workspaceDigest, workspaceReceiptPath, type WorkspaceReceipt } from "./workspace.ts";

const execute = promisify(execFile);
export const integrationPath = (home: string, jobId: string) => join(home, paths.runDir(jobId), "feature-integration.json");
export const slicePath = (home: string, jobId: string) => join(home, paths.runDir(jobId), "feature-checkpoint.json");

export async function featureGit(cwd: string, ...args: string[]) {
	try {
		return (await execute("git", ["--no-replace-objects", ...args], {
			cwd, timeout: 60_000, maxBuffer: 2_000_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_MERGE_AUTOEDIT: "no" },
		})).stdout.trimEnd();
	} catch (error) {
		throw new Error(`feature git ${args[0]} failed in ${cwd} (exit ${(error as {code?:number}).code ?? "unknown"})`);
	}
}

export async function cleanBranch(cwd: string, id: string) {
	if (await featureGit(cwd, "symbolic-ref", "HEAD") !== `refs/heads/${id}` ||
		await featureGit(cwd, "status", "--porcelain", "--untracked-files=normal")) {
		throw new Error(`${id}: commit changes on the assigned feature branch first`);
	}
	if (await mergeHead(cwd)) throw new Error(`${id}: finish the unresolved merge first`);
	return featureGit(cwd, "rev-parse", "--verify", "HEAD^{commit}");
}

async function mergeHead(cwd: string) {
	const path = await featureGit(cwd, "rev-parse", "--path-format=absolute", "--git-path", "MERGE_HEAD");
	return existsSync(path) ? readFileSync(path, "utf8").trim() : undefined;
}

async function ancestor(cwd: string, sha: string, head: string) {
	if (!/^[a-f0-9]{40,64}$/.test(sha) || !/^[a-f0-9]{40,64}$/.test(head)) throw new Error("invalid feature commit");
	return await featureGit(cwd, "merge-base", sha, head) === sha;
}

async function verifiedContributions(home: string, fleet: FleetStore, manifest: FeatureManifest, cwd: string) {
	const contributions: Contribution[] = [];
	for (const m of manifest.members.filter(m => m.role === "contributor")) {
		const receipt = readContribution(home, fleet, manifest, m);
		if (!/^[a-f0-9]{40,64}$/.test(receipt.head)) throw new Error("invalid contribution SHA");
		const ref = `refs/heads/${m.job_id}`;
		if (await featureGit(cwd, "ls-remote", "--refs", "origin", ref) !== `${receipt.head}\t${ref}`) {
			throw new Error(`${m.job_id}: contributor branch missing or moved`);
		}
		if (!await ancestor(cwd, manifest.base_sha, receipt.head)) throw new Error(`${m.job_id}: contributor has the wrong base`);
		contributions.push(receipt);
	}
	if (!contributions.length) throw new Error("no feature contributions");
	return contributions;
}

export interface SliceCheckpoint {
	pid: number;
	feature: string;
	lease: string;
	job_id: string;
	head: string;
	generation: number;
}
interface Integration {
	checkpoint: SliceCheckpoint;
	receipts: string[];
	head: string;
	pending?: string;
	combined?: boolean;
}

export function readIntegration(home: string, id: string): Integration | undefined {
	const file = integrationPath(home, id);
	return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as Integration : undefined;
}

export function readSlice(home: string, job: FleetRecord): SliceCheckpoint | undefined {
	const file = slicePath(home, job.job_id);
	if (!existsSync(file)) return undefined;
	const data: SliceCheckpoint = JSON.parse(readFileSync(file, "utf8"));
	if (data.pid !== job.worker.pid) return undefined;
	if (data.feature !== featureForJob(home, job.job_id)?.manifest.digest || data.job_id !== job.job_id ||
		data.lease !== (job.lease_id ?? job.worktree) || data.generation !== (job.supersessions ?? 0) + 1 || !/^[a-f0-9]{40,64}$/.test(data.head)) {
		throw new Error(`${job.job_id}: invalid or stale slice checkpoint`);
	}
	return data;
}

const receipts = (contributions: Contribution[]) => contributions.map(c => c.digest);

function sameContributions(progress: Integration, contributions: Contribution[], manifest: FeatureManifest) {
	if (progress.checkpoint.feature !== manifest.digest || JSON.stringify(progress.receipts) !== JSON.stringify(receipts(contributions))) {
		throw new Error(`${manifest.owner_id}: the approved contributions changed during integration`);
	}
}

export interface CombinedResult {
	note: string;
	conflict?: string;
}

/** Persist intent before each exact-SHA merge. An interrupted merge may only resume on the same parents. */
export async function combineFeature(home: string, fleet: FleetStore, job: FleetRecord, manifest: FeatureManifest, checkpoint: SliceCheckpoint): Promise<CombinedResult> {
	const cwd = job.worktree, id = job.job_id;
	if (manifest.owner_id !== id || manifest.delivery !== "single_pr" || job.branch !== id ||
		await featureGit(cwd, "symbolic-ref", "HEAD") !== `refs/heads/${id}`) throw new Error("feature owner branch changed");
	const contributions = await verifiedContributions(home, fleet, manifest, cwd);
	const prior = readIntegration(home, id);
	if (prior) sameContributions(prior, contributions, manifest);
	const path = integrationPath(home, id);
	const progress: Integration = prior ?? { checkpoint, receipts: receipts(contributions), head: checkpoint.head };
	const conflict = (item: Contribution) => ({
		conflict: item.head, note: `Resolve the in-progress merge of ${item.job_id} (${item.head}) in this lease. Commit the resolution and call cp_finish_slice again. Do not open a PR yet.`,
	});
	const active = await mergeHead(cwd);
	if (active) {
		const current = contributions.find(c => c.head === active);
		if (current && progress.pending === active && await featureGit(cwd, "rev-parse", "HEAD") === progress.head) return conflict(current);
		throw new Error("unexpected in-progress merge in the lead lease");
	}
	let head = await cleanBranch(cwd, id);
	if (progress.pending && head !== progress.head) {
		const parents = await featureGit(cwd, "show", "-s", "--format=%P", head);
		if (parents !== `${progress.head} ${progress.pending}`) throw new Error("interrupted merge has unexpected parents");
		progress.head = head;
		delete progress.pending;
		atomicWriteJson(path, progress);
	}
	if (progress.combined && progress.head !== head && await ancestor(cwd, progress.head, head)) progress.head = head;
	if (progress.head !== head || !await ancestor(cwd, checkpoint.head, head)) throw new Error("lead HEAD moved beyond its checkpoint");
	for (const item of contributions) {
		if (await ancestor(cwd, item.head, head)) continue;
		progress.pending = item.head;
		atomicWriteJson(path, progress);
		try {
			await featureGit(cwd, "merge", "--no-edit", "--no-ff", "-m", `Integrate ${item.job_id} into ${id}`, item.head);
		} catch (error) {
			if (await mergeHead(cwd) === item.head) return conflict(item);
			throw error;
		}
		head = await cleanBranch(cwd, id);
		if (await featureGit(cwd, "show", "-s", "--format=%P", head) !== `${progress.head} ${item.head}`) throw new Error("unexpected merge parents");
		progress.head = head;
		delete progress.pending;
		atomicWriteJson(path, progress);
	}
	progress.combined = true;
	atomicWriteJson(path, progress);
	let validation = "Run the complete required checks before publishing.";
	try { await assertFeatureIntegrated(home, fleet, id, cwd, head); }
	catch (error) {
		if (!(error instanceof ValidationError)) throw error;
		validation = `${error.message}. Fix the combined tree and run all checks again before publishing.`;
	}
	return { note: `All contributions are combined at ${head}. ${validation} Push the complete feature, open the single draft PR against ${manifest.target}, then file report_result.` };
}

export class ValidationError extends Error {}

/** Review and publication must see the same commits, including after a repair or a base update. */
export async function assertFeatureIntegrated(home: string, fleet: FleetStore, jobId: string, cwd: string, head: string): Promise<void> {
	await verifyIntegrated(home, fleet, jobId, cwd, head, true);
}

export async function verifyForPublication(home: string, fleet: FleetStore, jobId: string, cwd: string, head: string): Promise<void> {
	await verifyIntegrated(home, fleet, jobId, cwd, head, false);
}

async function verifyIntegrated(home: string, fleet: FleetStore, jobId: string, cwd: string, head: string, parent: boolean) {
	const binding = featureForJob(home, jobId);
	if (!binding || binding.manifest.delivery !== "single_pr") return;
	const { manifest } = binding;
	if (manifest.owner_id !== jobId) throw new Error(`${jobId}: only ${manifest.owner_id} may deliver the PR`);
	const progress = readIntegration(home, jobId);
	if (!progress?.combined || progress.pending) throw new Error(`${jobId}: complete cp_finish_slice and integration before publishing`);
	const contributions = await verifiedContributions(home, fleet, manifest, cwd);
	sameContributions(progress, contributions, manifest);
	for (const sha of [progress.checkpoint.head, progress.head, ...contributions.map(c => c.head)]) {
		if (!await ancestor(cwd, sha, head)) throw new Error(`${jobId}: missing exact integrated commit ${sha}`);
	}
	const record = fleet.require(jobId);
	const diff = (...range: string[]) => featureGit(cwd, "diff", "--name-only", "--no-renames", "-z", ...range, "--")
		.then(paths => paths.split("\0").filter(Boolean));
	const outside = (files: string[], paths: string[]) =>
		files.some(file => !paths.some(p => p === file || file.startsWith(p.replace(/\/$/, "") + "/")));
	const own = binding.member.paths;
	if (own && outside(await diff(manifest.base_sha, progress.checkpoint.head), own)) throw new Error("lead changed paths outside its slice");
	const files = await diff("origin/" + manifest.target + "..." + head);
	if (manifest.members.every(m => m.paths) && outside(files, manifest.members.flatMap(m => m.paths ?? []))) {
		throw new Error("combined change outside the approved feature paths");
	}
	for (const source of exclusionSources(new MandateStore(home), jobId, record.project, "ship")) {
		if (files.some(file => source.paths.some(path => hitsNeedle(file, path)))) throw new Error("combined change excluded by " + source.origin);
	}
	const project = new ProjectRegistry({ home }).require(manifest.project);
	if (project.workspace?.validate?.length) {
		const path = workspaceReceiptPath({ home, jobId }, "validate");
		const cached: WorkspaceReceipt | undefined = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
		if (cached && ["passed", "warning"].includes(cached.outcome) && cached.phase === "validate" && cached.job_id === jobId &&
			cached.project === manifest.project && cached.digest === workspaceDigest(project) && cached.head === head &&
			cached.lease_id === (record.lease_id ?? null)) return;
		if (!parent) throw new ValidationError(`${jobId}: call cp_finish_slice to validate the current combined HEAD`);
		const checked = await validateWorkspace({ home, jobId, project, worktree: cwd, leaseId: record.lease_id, expectedHead: head });
		if (!checked || checked.head !== head || checked.outcome === "failed") throw new ValidationError(`${jobId}: combined validation failed at ${head}`);
	}
}
