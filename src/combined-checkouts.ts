/** Disposable sibling worktrees, never a worker's lease. Only the registered origin supplies objects. */
import { execFile } from "node:child_process";
import { lstatSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Project } from "./contracts.ts";
import type { CombinedMember } from "./viewer/combined-validation.ts";
import { prepareWorkspace, validateCombinedWorkspace, workspaceScratch, type WorkspaceInput } from "./workspace.ts";

const exec = promisify(execFile);
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
export const fullCommit = (sha: unknown): sha is string => typeof sha === "string" && SHA.test(sha);

async function git(cwd: string, ...args: string[]) {
	const result = await exec("git", ["--no-replace-objects", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], {
		cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1" }, timeout: 60_000, maxBuffer: 512_000,
	});
	return result.stdout.trim();
}

export async function remoteTips(clone: string, row: CombinedMember) {
	const target = `refs/heads/${row.target}`, branch = `refs/heads/${row.job_id}`;
	const result = await git(clone, "ls-remote", "--refs", "origin", target, branch);
	const tips = new Map(result.split("\n").map(line => {
		const [sha, ref] = line.split("\t");
		return [ref, sha];
	}));
	return { target: tips.get(target), branch: tips.get(branch) };
}

export interface Candidate {
	clone: string;
	project: Project;
	row: CombinedMember;
}

export class CombinedProblem extends Error {
	readonly jobId: string;
	readonly waiting: boolean;
	constructor(id: string, message: string, waiting = false) {
		super(`${id}: ${message}`);
		this.jobId = id;
		this.waiting = waiting;
	}
}

async function checkout(candidate: Candidate, worktree: string) {
	const { clone, row } = candidate;
	const head = row.tested;
	if (!fullCommit(head) || !fullCommit(row.target_head) || !fullCommit(row.base)) throw new CombinedProblem(row.job_id, "missing full commit");
	const refs = [`refs/heads/${row.target}`];
	if (row.delivery === "open") refs.push(`refs/heads/${row.job_id}`);
	await git(clone, "fetch", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", "--refmap=", "origin", ...refs);
	await git(clone, "merge-base", "--is-ancestor", row.base, head);
	await git(clone, "merge-base", "--is-ancestor", row.base, row.target_head);
	if (row.delivery === "merged") await git(clone, "merge-base", "--is-ancestor", head, row.target_head);
	await git(clone, "worktree", "add", "--detach", "--quiet", worktree, head);
}

async function verify(input: WorkspaceInput) {
	try {
		if (lstatSync(input.worktree).isSymbolicLink() || realpathSync(input.worktree) !== input.worktree
			|| await git(input.worktree, "rev-parse", "--verify", "HEAD^{commit}") !== input.expectedHead
			|| await git(input.worktree, "status", "--porcelain", "--untracked-files=normal")) {
			throw new Error("changed");
		}
	} catch {
		throw new CombinedProblem(input.jobId, "combined checkout changed or is unreadable");
	}
}

export async function checkCombined(home: string, candidates: Candidate[], digest: string) {
	const root = workspaceScratch("combined");
	const cleanup: { clone: string; path: string; id: string }[] = [];
	const inputs: WorkspaceInput[] = [];
	let current = candidates[0]!.row.job_id;
	try {
		for (const candidate of candidates) {
			const { row, project, clone } = candidate;
			current = row.job_id;
			const worktree = join(root, project.name);
			cleanup.push({ clone, path: worktree, id: current });
			await checkout(candidate, worktree);
			inputs.push({ home, project, worktree, jobId: current, expectedHead: row.tested!, combined: true, leaseId: `combined-${digest}` });
		}
		for (const input of inputs) {
			current = input.jobId;
			await verify(input);
			const setup = await prepareWorkspace(input);
			if (setup?.outcome === "failed") throw new CombinedProblem(current, setup.error ?? "combined setup failed");
		}
		for (const input of inputs) await verify(input);
		for (const input of inputs) {
			if (!input.project.workspace?.combined_validate?.length) continue;
			current = input.jobId;
			const result = await validateCombinedWorkspace(input);
			if (result?.outcome !== "passed") throw new CombinedProblem(current, result?.error ?? "combined checks missing");
			for (const peer of inputs) await verify(peer);
		}
	} catch (error) {
		if (error instanceof CombinedProblem) throw error;
		throw new CombinedProblem(current, "could not prepare the pinned commit from the registered origin");
	} finally {
		let failure: CombinedProblem | undefined;
		for (const { clone, path, id } of cleanup.reverse()) {
			if (!lstatSync(path, { throwIfNoEntry: false })) continue;
			try { await git(clone, "worktree", "remove", "--force", path); }
			catch { failure = new CombinedProblem(id, "combined checkout cleanup failed"); }
		}
		rmSync(root, { recursive: true, force: true });
		if (failure) throw failure;
	}
}
