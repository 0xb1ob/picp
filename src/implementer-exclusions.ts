import { covers } from "./mandate-accounting.ts";
import { loadMandateDefaults } from "./mandate-defaults.ts";
import { hitsNeedle, liveGrants, type MandateStore } from "./mandate.ts";

export function exclusionSources(store: MandateStore, jobId: string, project?: string, jobKind?: "ship" | "research") {
	const scope = { jobId, project: project ?? "", ...(jobKind ? { jobKind } : {}), ...store.scheduleOf(jobId) };
	const grants = liveGrants(store.list()).filter((grant) => project === undefined || covers(grant, scope));
	return [
		{ origin: "home mandate defaults", paths: loadMandateDefaults(store.home).exclude_paths },
		...grants.map((grant) => ({ origin: `mandate ${grant.id} (${grant.provenance?.exclude_paths ?? "recorded"} exclude_paths)`, paths: grant.exclusions?.paths ?? [] })),
	];
}

export function workflowHandoff(store: MandateStore, jobId: string, project: string, task: string): string | undefined {
	const paths = task.matchAll(/(?:^|[\s`"'(=:])(?:\.\/)?(\.github\/workflows\/[\w./*-]*)/g);
	let sources: ReturnType<typeof exclusionSources> | undefined;
	for (const [, path] of paths) {
		if (!path) continue;
		sources ??= exclusionSources(store, jobId, project, "ship");
		for (const source of sources) {
			const needle = source.paths.find((ex) => hitsNeedle(path, ex));
			if (needle) return `${jobId}: ${path} is excluded by ${source.origin} (${needle}). Split the CI work for operator handoff before dispatching the remaining work.`;
		}
	}
	return undefined;
}
