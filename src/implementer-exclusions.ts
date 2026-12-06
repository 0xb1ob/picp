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

/** Paths a task declares under a files/edits/targets/checks list; `check` marks a checks list. */
export function* declaredTargets(task: string): Generator<{ path: string; check: boolean }> {
	let list = false, check = false;
	let fence: string | undefined;
	for (const line of task.split(/\r?\n/)) {
		const text = line.trim();
		const marker = /^(?:`{3,}|~{3,})/.exec(text)?.[0];
		if (fence) {
			if (marker === text && marker.startsWith(fence)) fence = undefined;
			continue;
		}
		if (!text) continue;
		if (marker && !(marker.startsWith("`") && text.includes("`", marker.length))) {
			list = false;
			fence = marker;
			continue;
		}
		const heading = /^(?:#{1,6}\s+)?(files|file list|edits|targets|checks)(?::\s*(.*)|\s*$)/i.exec(text);
		const bullet = /^(?:[-*+]|\d+[.)])\s+(.+)$/.exec(text);
		list = Boolean(heading || (list && bullet));
		if (!list) continue;
		if (heading) check = heading[1]!.toLowerCase() === "checks";
		const items = heading?.[2] ?? bullet?.[1];
		if (!items) continue;
		for (const item of items.split(",")) {
			// A bare token is a path; a token with a description after it must look like one (a slash or an extension).
			const path = /^(?:([`'"])(.+)\1|([^\s`'"]+))$/.exec(item.trim()) ??
				/^(?:([`'"])(.+?)\1|([^\s`'"]*[/.][^\s`'"]*?)):?\s+\S/.exec(item.trim());
			if (path) yield { path: (path[2] ?? path[3]!).replace(/^\.\//, ""), check };
		}
	}
}

export function workflowHandoff(store: MandateStore, jobId: string, project: string, task: string): { refusal?: string; note?: string } {
	let sources: ReturnType<typeof exclusionSources> | undefined;
	function exclusion(path: string): string | undefined {
		sources ??= exclusionSources(store, jobId, project, "ship");
		for (const source of sources) {
			const needle = source.paths.find((ex) => hitsNeedle(path, ex) || hitsNeedle(`${path}/`, ex));
			if (needle) return `${path} is excluded by ${source.origin} (${needle}); owner: operator.`;
		}
		return undefined;
	}
	for (const { path } of declaredTargets(task)) {
		const why = exclusion(path);
		if (why) return { refusal: `${jobId}: ${why} Split the work for operator handoff before dispatching the remaining work.` };
	}
	const notes = new Set<string>();
	for (const match of task.matchAll(/(?:^|[\s`"'(=:])(?:\.\/)?(\.github\/workflows\/[\w./*-]*)/g)) {
		const why = exclusion(match[1]!);
		if (why) notes.add(why);
	}
	return notes.size ? { note: `${[...notes].join(" ")} If this work is required, file a blocked report_result rather than attempt it.` } : {};
}
