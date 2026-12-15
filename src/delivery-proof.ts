import { featureForJob } from "./feature-plan.ts";
import { readContribution, resolveFeatureInputs } from "./feature-outputs.ts";
import { assertFeatureIntegrated, featureGit } from "./feature-integration.ts";
import type { FleetStore } from "./fleet.ts";

export function cooperativeDelivery(home: string, id: string) {
	const manifest = featureForJob(home, id)?.manifest;
	return manifest?.delivery === "single_pr" && manifest.owner_id === id ? manifest : undefined;
}

/** Recheck the published revision before spending a review or handing it to a forge. */
export async function verifyDelivery(home: string, fleet: FleetStore, id: string, head?: string) {
	const binding = featureForJob(home, id);
	if (!binding) return;
	if (binding.member.inputs?.length) await resolveFeatureInputs(home, fleet, id);
	if (binding.manifest.delivery !== "single_pr") return;
	const job = fleet.require(id);
	const cwd = job.worktree;
	const ref = "refs/heads/" + job.branch;
	if (!head || !/^[a-f0-9]{40,64}$/.test(head) || await featureGit(cwd, "ls-remote", "--refs", "origin", ref) !== head + "\t" + ref) {
		throw new Error(id + ": the combined PR head is missing or moved");
	}
	await assertFeatureIntegrated(home, fleet, id, cwd, head);
}

/** Retire only an unchanged contributor ref included in the observed merged head. */
export async function retireContributions(home: string, fleet: FleetStore, id: string, cwd: string, head?: string) {
	const manifest = cooperativeDelivery(home, id);
	const facts: string[] = [];
	if (!manifest || !head) return facts;
	for (const member of manifest.members) {
		if (member.role !== "contributor") continue;
		try {
			const receipt = readContribution(home, fleet, manifest, member);
			const ref = "refs/heads/" + member.job_id;
			const current = await featureGit(cwd, "ls-remote", "--refs", "origin", ref);
			if (!current) continue;
			if (current !== receipt.head + "\t" + ref) throw new Error("branch moved");
			await featureGit(cwd, "merge-base", "--is-ancestor", receipt.head, head);
			// Compare-and-delete at the server. A concurrent push must keep its branch.
			await featureGit(cwd, "push", "--force-with-lease=" + ref + ":" + receipt.head, "origin", ":" + ref);
			facts.push("Removed merged contribution " + member.job_id);
		} catch (error) {
			facts.push("Kept " + member.job_id + ": " + (error as Error).message);
		}
	}
	return facts;
}
