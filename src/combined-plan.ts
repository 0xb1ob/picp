import type { FeatureManifest } from "./contracts/feature.ts";
import { ProjectRegistry } from "./projects.ts";

/** A required group gate cannot wait for a sibling that becomes dispatchable only after the first merge. */
export function combinedProjects(home: string, names: string[], dependent: boolean) {
	if (new Set(names).size < 2) return undefined;
	const registry = new ProjectRegistry({ home });
	const projects = names.map(name => registry.require(name));
	if (!projects.some(project => project.workspace?.combined_validate?.length)) return undefined;
	if (dependent) throw new Error("Combined validation requires all PRs before any merge. Replan with independent jobs and no intra-feature dependencies.");
	if (new Set(names.map(name => name.toLowerCase())).size !== names.length) {
		throw new Error("Combined validation needs one checkout per project. Replan with one PR for each distinct project.");
	}
	if (projects.some(p => p.archived)) throw new Error("Combined validation requires active registered projects.");
	return projects;
}

export function configuredGroup(home: string, manifest: FeatureManifest) {
	const ids = new Set(manifest.members.map(member => member.job_id));
	return combinedProjects(home, manifest.members.map(member => member.project),
		manifest.members.some(member => member.depends_on.some(id => ids.has(id))));
}
