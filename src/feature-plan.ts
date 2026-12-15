import { existsSync } from "node:fs";
import { join } from "node:path";
import { LAYOUT, type Job, type Scope, validate } from "./contracts.ts";
import { FeatureRequestSchema, type FeatureRequest, type Strategy } from "./contracts/feature.ts";
import { ledgerFeaturesView } from "./ledger.ts";
export type { FeatureManifest, FeatureMember, FeatureRequest, Strategy } from "./contracts/feature.ts";

export function featureForJob(home: string, jobId: string) {
	if (!existsSync(join(home, LAYOUT.jobsFile))) return undefined;
	for (const manifest of ledgerFeaturesView(home)) {
		const member = manifest.members.find(item => item.job_id === jobId);
		if (member) return { manifest, member };
	}
	return undefined;
}

export function featureForPlanner(home: string, researchId: string) {
	if (!existsSync(join(home, LAYOUT.jobsFile))) return undefined;
	return ledgerFeaturesView(home).find(item => item.research_id === researchId);
}

export interface ExecutionOptions {
	feature?: FeatureRequest;
	strategy?: Strategy;
	workers?: number;
	mandateId?: string;
}

export interface ExecutionAdvice {
	strategy: Strategy;
	reason: string;
	feature?: FeatureRequest;
}

export function executionAdvice(input: ExecutionOptions & {
	task: string; scope?: Scope; delivery?: string; kind?: string; force?: string;
}): ExecutionAdvice {
	const { task, scope, workers, feature } = input;
	const single = (reason: string): ExecutionAdvice => ({ strategy: "single", reason });
	if (input.kind === "research" || input.force === "qa" || input.delivery === "local") return single("One research or local deliverable");
	if (workers === 1 || input.strategy === "single") return single("One implementer requested");
	if (feature) return { strategy: feature.strategy, reason: "Supplied responsibilities and delivery", feature };
	if (input.strategy && input.strategy !== "collaborative") return { strategy: input.strategy, reason: "Supply the requested responsibilities and dependencies" };
	if (!input.strategy && (scope === "S" || /\b(?:tightly coupled|same file|single worker|one worker|typo|rename|cosmetic)\b/i.test(task))) {
		return single("Keep small or coupled changes with one implementer");
	}
	const ui = /\b(?:front[- ]?end|ui|client-side)\b/i.test(task);
	const api = /\b(?:back[- ]?end|api|server-side)\b/i.test(task);
	const large = scope === "L" || /\b(?:build|implement|design|introduce|end.to.end|full.stack)\b/i.test(task);
	if (!ui || !api || (!large && !input.strategy && !workers)) return single("No separable implementation boundary established");
	if (/\b(?:separate|multiple|two|independent)\s+(?:prs|pull requests)\b/i.test(task)) {
		return { strategy: "independent", reason: "Name each requested deliverable before splitting" };
	}
	return {
		strategy: "collaborative",
		reason: "Two separable responsibilities with one PR owner. Confirm the interface in the task or plan.",
		feature: {
			feature: task.trim().slice(0, 500), strategy: "collaborative", delivery: "single_pr", owner: "backend",
			members: [
				{ slice_id: "backend", responsibility: "Implement the backend and API, combine both slices and validate the complete feature." },
				{ slice_id: "frontend", responsibility: "Implement the frontend and its tests against the agreed API." },
			],
			interfaces: ["Use the request and response contract in the task or approved plan. Resolve any missing agreement before coding."],
			acceptance: ["Validate the combined frontend and backend against all acceptance criteria in the original task."],
		},
	};
}

function safeRelativePath(path: string) {
	return !/[\\\x00-\x1f\x7f]/.test(path) && !/^[A-Za-z]:/.test(path) &&
		path.replace(/\/$/, "").split("/").every(part => part && ![".", "..", ".git"].includes(part));
}

export function validateFeature(feature: FeatureRequest, options: ExecutionOptions, project: string): void {
	const result = validate<FeatureRequest>(FeatureRequestSchema, feature);
	if (!result.ok) throw new Error(`invalid feature: ${result.errors.join("; ")}`);
	const { members, owner, delivery, strategy } = feature;
	if (strategy === "single" || (options.strategy && options.strategy !== strategy)) throw new Error("feature strategy does not match intake");
	if (options.workers !== undefined && members.length !== options.workers) throw new Error("feature must honor the requested worker count");
	const slices = new Map(members.map(m => [m.slice_id, m]));
	if (slices.size !== members.length || !slices.has(owner)) throw new Error("feature needs unique slice ids and one named owner");
	if ((slices.get(owner)?.project ?? project) !== project) throw new Error("the existing job owns its project");
	if (delivery === "single_pr" && members.some(m => (m.project ?? project) !== project)) throw new Error("a single PR cannot span repositories");
	if (strategy === "collaborative" && delivery !== "single_pr") throw new Error("collaborative delivery needs one PR owner");
	if (strategy === "independent" && delivery !== "independent") throw new Error("independent work needs independent delivery");
	if (feature.dedicated && (members.length < 3 || delivery !== "single_pr")) throw new Error("a dedicated integrator requires at least two contributors and one PR");
	for (const member of members) {
		// The owner can park early, but its accepted result requires every contributor.
		if (delivery === "single_pr" && member.slice_id !== owner &&
			(member.depends_on?.includes(owner) || member.inputs?.some(i => i.from === owner))) {
			throw new Error(member.slice_id + ": a contributor cannot depend on the final delivery owner");
		}
		const outputs = member.outputs ?? [];
		if (new Set(outputs.map(o => o.name)).size !== outputs.length) throw new Error(`${member.slice_id}: duplicate output`);
		for (const path of [...(member.paths ?? []), ...outputs.map(o => o.path)]) {
			if (!safeRelativePath(path)) throw new Error(`${member.slice_id}: unsafe feature path ${path}`);
		}
		const inputs = member.inputs ?? [];
		if (new Set(inputs.map(i => i.from + "." + i.output)).size !== inputs.length) throw new Error(member.slice_id + ": duplicate input");
		for (const input of inputs) {
			if (!slices.get(input.from)?.outputs?.some(o => o.name === input.output)) throw new Error(`unknown output ${input.from}.${input.output}`);
		}
	}
}

/** A topological order makes a forced serial schedule respect real prerequisites too. */
export function featureOrder(feature: FeatureRequest, serial: boolean) {
	const remaining = new Map(feature.members.map(m => [
		m.slice_id, new Set([...(m.depends_on ?? []), ...(m.inputs ?? []).map(i => i.from)]),
	]));
	if (feature.delivery === "single_pr" && (serial || feature.strategy === "sequential" || feature.dedicated)) for (const id of remaining.keys()) if (id !== feature.owner) remaining.get(feature.owner)!.add(id);
	const ordered = new Map<string, string[]>();
	while (remaining.size) {
		const next = [...remaining].find(([, deps]) => [...deps].every(id => ordered.has(id)));
		if (!next) throw new Error("unknown or cyclic feature dependency");
		const [slice, deps] = next;
		const previous = [...ordered.keys()].at(-1);
		if ((serial || feature.strategy === "sequential") && previous) deps.add(previous);
		ordered.set(slice, [...deps]);
		remaining.delete(slice);
	}
	return ordered;
}

export function jobTask(job: Job) {
	return job.description?.trim() || job.title;
}
