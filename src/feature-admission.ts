import { combinedProjects } from "./combined-plan.ts";
import { execFileSync } from "node:child_process";
import { type Job, type Mandate, type Scope } from "./contracts.ts";
import { featureDigest, type FeatureManifest, type FeatureRequest } from "./contracts/feature.ts";
import { assertNoAuthorityHold } from "./authority-hold.ts";
import { EscalationStore } from "./escalation.ts";
import { executionAdvice, type ExecutionOptions, featureForJob, featureOrder, jobTask, validateFeature } from "./feature-plan.ts";
import { requireJobLabels } from "./ledger.ts";
import { capReached, enrollCapacity, isActive, mandateSpend, type MandateStore, pathExcluded, subsystemExcluded } from "./mandate.ts";
import type { PipelineOptions, StartRequest } from "./pipeline.ts";
import { ProjectRegistry } from "./projects.ts";
import { workflowHandoff } from "./implementer-exclusions.ts";

type Ports = Pick<PipelineOptions, "home" | "ledger" | "fleet" | "mandates" | "escalations">;
export interface PlanRequest extends ExecutionOptions {
	jobId: string;
	task?: string;
	base?: string;
	scope?: Scope;
	researchId?: string;
}

/** A retry after a refused split or interrupted start reuses its blocked anchors. */
export function featureAnchors(ports: Ports, request: StartRequest, title: string) {
	if ((request.delivery ?? "pr") !== "pr") throw new Error("feature planning requires delivery:pr");
	return ports.ledger.stageFeature((doc, create) => {
		const common = { project: request.project, description: request.task, ...(request.risk ? { risk: request.risk } : {}) };
		const name = `ship: ${title}`;
		const prior = doc.jobs.find(j => j.title === name && j.labels.includes(`project:${request.project}`) && j.status !== "closed");
		if (prior) {
			const research = doc.jobs.find(j => prior.blocked_by.includes(j.id) && j.title === `research: ${title}` && j.description === request.task);
			if (!research || prior.description !== request.task || !research.labels.includes("delivery:pipeline")) throw new Error("conflicting existing feature intake");
			return { ship: prior, research };
		}
		const research = create({ ...common, title: `research: ${title}`, delivery: "pipeline", kind: "research" });
		const ship = create({ ...common, title: name, delivery: "pr", kind: "ship" });
		ship.blocked_by.push(research.id);
		return { ship, research };
	});
}

function pinnedBase(registry: ProjectRegistry, project: string, base?: string) {
	const config = registry.require(project);
	const git = (...args: string[]) => execFileSync("git", args, { cwd: registry.pathOf(project), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
	let target = base ?? config.base_branch;
	if (!target) {
		try { target = git("symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD").replace(/^origin\//, ""); }
		catch { target = "main"; }
	}
	if (!/^[a-zA-Z0-9_][a-zA-Z0-9_./-]*$/.test(target)) throw new Error("unsafe feature target");
	git("check-ref-format", `refs/heads/${target}`);
	const base_sha = git("rev-parse", "--verify", `refs/remotes/origin/${target}^{commit}`);
	return { target, base_sha };
}

class OutsideGrant extends Error {}

export function checkMember(store: MandateStore, grant: Mandate, member: { job_id: string; project: string; paths?: string[] }, text: string) {
	const { project, job_id: jobId, paths } = member;
	if (!grant.projects.includes(project) || grant.exclusions?.job_kinds?.includes("ship") || !grant.allowed_actions.includes("implement")) {
		throw new OutsideGrant(`${grant.id} does not permit implementation in ${project}`);
	}
	const excluded = pathExcluded(grant, paths, text) ?? subsystemExcluded(grant, undefined, text);
	if (excluded) throw new OutsideGrant(`${grant.id} excludes ${excluded}`);
	const handoff = workflowHandoff(store, jobId, project, [text, ...(paths ?? []).map(path => `Files: ${path}`)].join("\n"));
	if (handoff.refusal) throw new OutsideGrant(handoff.refusal);
	assertNoAuthorityHold(store, { jobId, project, kind: "ship", pathHints: paths });
}

function authority(ports: Ports, owner: Job, project: string, request: PlanRequest, count: number) {
	const { mandates: store } = ports;
	if (!store) throw new OutsideGrant("no mandate for a split");
	const fleet = ports.fleet.read().jobs;
	const selection = store.selection("dispatch", { jobId: owner.id, project, kind: "ship" }, fleet);
	const grant = request.mandateId ? store.require(request.mandateId) : selection?.grant;
	if (!grant || grant.schedule_grant || grant.continuity || grant.coverage_superseded || !isActive(grant, store.authorityNow())) {
		throw new OutsideGrant("a split requires active authority for new work");
	}
	if (selection && selection.grant.id !== grant.id) throw new OutsideGrant(`${owner.id}: already covered by ${selection.grant.id}`);
	if (request.researchId && (!grant.allowed_actions.includes("plan") || grant.exclusions?.job_kinds?.includes("research"))) {
		throw new OutsideGrant(`${grant.id} excludes planning`);
	}
	if (!request.researchId && grant.ask_on.includes("plan_approval")) throw new OutsideGrant(`${grant.id} requires a pipeline and plan approval`);
	const jobs = store.withReviewerSpend(fleet, [grant]);
	const open = new Set(ports.ledger.read().jobs.filter(j => j.status !== "closed").map(j => j.id));
	const required = count + Number(!!request.researchId);
	const already = [owner.id, request.researchId].filter(id => id && grant.job_ids?.includes(id)).length;
	const free = grant.job_ids?.length ? enrollCapacity(grant, jobs, open) + already : grant.job_cap - mandateSpend(grant, jobs).jobs;
	if (capReached(grant, jobs) || free < required) throw new OutsideGrant(`${grant.id}: need ${required} jobs within the remaining job and spend caps`);
	return grant;
}

function enroll(ports: Ports, manifest: FeatureManifest) {
	const { mandates: store } = ports;
	if (!store) throw new Error("missing feature mandate store");
	const grant = store.require(manifest.mandate_id);
	if (!grant.job_ids?.length) return;
	const open = new Set(ports.ledger.read().jobs.filter(j => j.status !== "closed").map(j => j.id));
	const jobs = ports.fleet.read().jobs;
	if (manifest.research_id) store.enroll(grant.id, { jobId: manifest.research_id, project: manifest.project, kind: "research" }, jobs, open);
	for (const m of manifest.members) store.enroll(grant.id, { jobId: m.job_id, project: m.project, kind: "ship" }, jobs, open);
}

export function memberScope(manifest: Pick<FeatureManifest, "task" | "interfaces" | "acceptance">, member: FeatureRequest["members"][number]) {
	return [manifest.task, member.responsibility, ...manifest.interfaces, ...manifest.acceptance, ...(member.outputs ?? []).map(o => o.path)].join("\n");
}

function publish(ports: Ports, owner: Job, request: PlanRequest, feature: FeatureRequest, task: string, request_digest: string, grant: Mandate) {
	const { project, risk } = requireJobLabels(owner);
	const registry = new ProjectRegistry({ home: ports.home });
	const root = pinnedBase(registry, project, request.base ?? feature.members.find(m => m.slice_id === feature.owner)?.target);
	// A held independent PR frees the slot. Requiring its closure would deadlock a combined gate.
	const serial = feature.delivery === "single_pr" && (grant.dispatch_parallelism ?? 1) === 1;
	const order = featureOrder(feature, serial);
	combinedProjects(ports.home, feature.members.map(m => m.project ?? project), [...order.values()].some(deps => deps.length > 0));
	const pins = new Map(feature.members.map(m => {
		if ((m.project ?? project) === project && (!m.target || m.target === root.target)) return [m.slice_id, root];
		if (feature.delivery === "single_pr" || m.slice_id === feature.owner) throw new Error("feature target mismatch");
		return [m.slice_id, pinnedBase(registry, m.project ?? project, m.target)];
	}));
	return ports.ledger.stageFeature((doc, create) => {
		const existing = doc.features?.find(f => f.members.some(m => m.job_id === owner.id));
		if (existing) {
			if (existing.request_digest !== request_digest) throw new Error("cannot replace a committed feature");
			return existing;
		}
		const lead = doc.jobs.find(j => j.id === owner.id);
		if (!lead || JSON.stringify(lead) !== JSON.stringify(owner) || ports.fleet.get(owner.id)) throw new Error(`${owner.id}: job changed during feature admission`);
		const inherited = [...lead.blocked_by];
		const jobs = new Map(feature.members.map(m => [m.slice_id, m.slice_id === feature.owner ? lead : create({
			title: `[${lead.id}/${m.slice_id}] ${lead.title}`.slice(0, 500),
			description: m.responsibility, project: m.project ?? project, kind: "ship",
			delivery: feature.delivery === "single_pr" ? "local" : "pr", ...(risk ? { risk } : {}),
		})]));
		const members = [...order].map(([id, deps]) => {
			const job = jobs.get(id)!;
			const { depends_on: _deps, project: memberProject, target: _target, ...m } = feature.members.find(slice => slice.slice_id === id)!;
			const role = feature.delivery === "independent" ? "independent" : job.id !== lead.id ? "contributor" : feature.dedicated ? "integrator" : "lead";
			job.blocked_by = [...new Set([...inherited, ...deps.map(dep => jobs.get(dep)!.id)])];
			const member: FeatureManifest["members"][number] = {
				...m, role, job_id: job.id, project: memberProject ?? project, ...pins.get(id)!, depends_on: [...job.blocked_by],
			};
			checkMember(ports.mandates!, grant, member, memberScope({ task, ...feature }, member));
			return member;
		});
		const body: Omit<FeatureManifest, "digest"> = {
			schema_version: 1, project, ...root, owner_id: lead.id, mandate_id: grant.id, request_digest,
			...(request.researchId ? { research_id: request.researchId } : {}), ...(risk ? { risk } : {}),
			task, feature: feature.feature, strategy: feature.strategy, delivery: feature.delivery,
			interfaces: feature.interfaces, acceptance: feature.acceptance, members,
		};
		const manifest = { ...body, digest: featureDigest(body) };
		(doc.features ??= []).push(manifest);
		return manifest;
	});
}

export async function planFeature(ports: Ports, request: PlanRequest) {
	const owner = await ports.ledger.show(request.jobId);
	const { project, kind, delivery } = requireJobLabels(owner);
	const task = request.task ?? jobTask(owner);
	if (request.task !== undefined && owner.description?.trim() && task.trim() !== owner.description.trim()) {
		throw new Error("the feature task must match its recorded job description");
	}
	const advice = executionAdvice({ ...request, task, delivery, kind });
	const explicit = !!request.feature || !!request.strategy || (request.workers ?? 0) > 1;
	const requestDigest = featureDigest({ ...request, task });
	const existing = featureForJob(ports.home, owner.id)?.manifest;
	if (existing) {
		if (existing.request_digest !== requestDigest) throw new Error(`${owner.id}: immutable feature already recorded`);
		enroll(ports, existing);
		return { strategy: existing.strategy, manifest: existing, replay: true };
	}
	if (!advice.feature && (!explicit || request.strategy === "single" || request.workers === 1)) return advice;
	if (owner.status !== "open" || kind !== "ship" || delivery !== "pr" || owner.script || owner.labels.some(label => label.startsWith("schedule:"))) {
		throw new Error("feature admission requires an open, unscheduled ship/pr owner");
	}
	if (!advice.feature) throw new Error("specify the requested responsibilities, dependencies and delivery in feature");
	validateFeature(advice.feature, request, project);
	let grant: Mandate | undefined;
	try {
		grant = authority(ports, owner, project, request, advice.feature.members.length);
		const manifest = await publish(ports, owner, request, advice.feature, task, requestDigest, grant);
		enroll(ports, manifest);
		return { strategy: manifest.strategy, manifest };
	} catch (error) {
		if (!(error instanceof OutsideGrant)) throw error;
		if (!explicit) return { strategy: "single" as const, reason: error.message };
		const escalation = await (ports.escalations ?? new EscalationStore({ home: ports.home })).raise({
			job_ids: [owner.id], kind: "scope_expansion", ...(grant ? { mandate_id: grant.id } : {}),
			question: `${owner.id}: requested split needs authority. ${error.message}`.slice(0, 1000),
			mandate_clause: error.message.slice(0, 300),
			options: [
				{ id: "single", label: "Keep one implementer", consequence: "No new jobs", cost: "Serial work" },
				{ id: "grant", label: "Authorize a split", consequence: "Issue sufficient authority before retry", cost: "Additional jobs" },
			],
			recommended: "single",
		});
		throw new Error(`${error.message}; cp_decide ${escalation.id} before retrying the split`);
	}
}
