import { githubRepoFromCloneUrl } from "../mandate.ts";
import { type RepairBinding, saveRepairBinding } from "../repair-binding.ts";
import { exec, type ForgeJob } from "./native-gh-read.ts";

export async function verifyRepair(job: ForgeJob, binding: RepairBinding, env: NodeJS.ProcessEnv, push = false): Promise<string> {
	const run = async (file: "gh" | "git", args: string[]) => {
		const result = await exec(file, file === "git" ? ["--no-replace-objects", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args] : args, job.worktree, env);
		if (!result.ok) throw new Error(`${file} ${args[0]} failed: ${result.out}`);
		return result.out;
	};
	const old = binding.pushed ?? binding.headSha;
	const { repo, head, base, url, number } = binding;
	const target = await run("git", ["remote", "get-url", "--push", "--all", "origin"]);
	if (target.includes("\n") || githubRepoFromCloneUrl(target)?.toLowerCase() !== repo.toLowerCase() ||
		["main", base, env.CP_BASE_BRANCH].includes(head) || await run("git", ["symbolic-ref", "HEAD"]) !== `refs/heads/${head}`) {
		throw new Error("checkout or push target does not match the bound PR");
	}
	const pr = JSON.parse(await run("gh", ["pr", "view", String(number), "--repo", repo, "--json", "number,url,state,isCrossRepository,headRefName,headRefOid,baseRefName"]));
	if (pr.number !== number || pr.url !== url || pr.state !== "OPEN" || pr.isCrossRepository !== false ||
		pr.headRefName !== head || pr.baseRefName !== base || pr.headRefOid !== old) throw new Error("bound PR moved or changed owner");
	if (await run("gh", ["api", `repos/${repo}/branches/${encodeURIComponent(head)}`, "--jq", ".protected"]) !== "false") {
		throw new Error("bound PR head is protected or protection is unknown");
	}
	const sha = await run("git", ["rev-parse", "--verify", "HEAD^{commit}"]);
	await run("git", ["merge-base", "--is-ancestor", old, sha]);
	if (push) {
		const ref = `refs/heads/${head}`;
		// The explicit lease compares old atomically; the immutable source SHA above proves this can only fast-forward.
		await run("git", ["-c", "push.followTags=false", "push", "--recurse-submodules=no", `--force-with-lease=${ref}:${old}`, "--", target, `${sha}:${ref}`]);
		saveRepairBinding(job.runDir, { ...binding, pushed: sha });
	}
	return sha;
}
