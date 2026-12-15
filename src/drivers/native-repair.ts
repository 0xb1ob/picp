import { accessSync, constants } from "node:fs";
import { fileURLToPath } from "node:url";
import { githubRepoFromCloneUrl } from "../mandate.ts";
import { type RepairBinding, saveRepairBinding } from "../repair-binding.ts";
import { exec, type ForgeJob } from "./native-gh-read.ts";

/** `scanned`: the commit the caller checked; pushed in place of HEAD so a HEAD moved since then never lands. */
export async function verifyRepair(job: ForgeJob, binding: RepairBinding, env: NodeJS.ProcessEnv, push = false, scanned?: string): Promise<string> {
	const run = async (file: "gh" | "git", args: string[], commandEnv = env) => {
		const result = await exec(file, file === "git" ? ["--no-replace-objects", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args] : args, job.worktree, commandEnv);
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
	const sha = scanned ?? await run("git", ["rev-parse", "--verify", "HEAD^{commit}"]);
	await run("git", ["merge-base", "--is-ancestor", old, sha]);
	if (push) {
		const ref = `refs/heads/${head}`;
		const hooks = fileURLToPath(new URL("./repair-hooks/", import.meta.url));
		// Git silently skips a missing or non-executable hook; the advertised-tip check is mandatory.
		accessSync(`${hooks}pre-push`, constants.X_OK);
		await run("git", ["-c", `core.hooksPath=${hooks}`, "-c", "remote.origin.mirror=false", "-c", "push.followTags=false",
			"push", "--recurse-submodules=no", "--", "origin", `${sha}:${ref}`],
			{ ...env, CP_REPAIR_URL: target, CP_REPAIR_NEW: sha, CP_REPAIR_REF: ref, CP_REPAIR_OLD: old });
		saveRepairBinding(job.runDir, { ...binding, pushed: sha });
	}
	return sha;
}
