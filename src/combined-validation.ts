/** A pass belongs to the whole observed candidate. Every merge path still has its own ordinary gates. */
import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { checkCombined, CombinedProblem, fullCommit, remoteTips, type Candidate } from "./combined-checkouts.ts";
import { publishCombined, receiptFile, validPass } from "./combined-receipts.ts";
import { configuredGroup } from "./combined-plan.ts";
import { LAYOUT, type Project } from "./contracts.ts";
import { featureDigest, type FeatureManifest } from "./contracts/feature.ts";
import { featureForJob } from "./feature-plan.ts";
import { FleetStore } from "./fleet.ts";
import { projectGitlabObserver } from "./forge-runtime.ts";
import { changeRequestUrl, parseChangeRequestUrl, resolveForgeRepository } from "./forge-url.ts";
import type { IntegrateResult } from "./integrate.ts";
import { ledgerJobsView, wasDropped } from "./ledger.ts";
import { MandateStore } from "./mandate.ts";
import { readMergeReceipt } from "./merges.ts";
import { ProjectRegistry, sameRemote } from "./projects.ts";
import { readLiveReport } from "./supersede.ts";
import type { CombinedMember, CombinedValidationReceipt } from "./viewer/combined-validation.ts";
import { workspaceDigest } from "./workspace-config.ts";

type Status = CombinedValidationReceipt["status"];
type ReadPr = (clone: string, url: string) => Promise<{ ok: false } | { ok: true; value: {
	url?: string; state?: string; headRefName?: string; headRefOid?: string; baseRefName?: string;
} }>;
interface Delivery {
	jobId: string;
	branch: string;
	head: string;
	prUrl: string;
	facts: string[];
}
interface Stop extends Omit<Delivery, "head"> {
	headSha: string;
	step: "permit";
	next: "wait" | "surface" | "advance";
	reason: string;
}

function rowsFor(manifest: FeatureManifest, projects?: Project[]): CombinedMember[] {
	return manifest.members.map(({ job_id, project, target, base_sha }, i) => ({
		job_id, project, target, base: base_sha, head: null, tested: null, target_head: null,
		delivery: "waiting", checks: projects?.[i]?.workspace?.combined_validate?.length ?? 0,
	}));
}

function capacities(home: string) {
	try { return featureDigest(readFileSync(join(home, LAYOUT.data, "resource-capacities.json"), "utf8")); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw new Error("cannot read resource capacities");
	}
}

function verifyPr(project: Project, url: string, id: string) {
	const ref = parseChangeRequestUrl(url);
	const resolved = resolveForgeRepository(project.clone_url, project.forge);
	const local = isAbsolute(project.clone_url) || project.clone_url.startsWith("file://");
	if (!ref || (resolved.ok ? changeRequestUrl(resolved.repository, ref.number) !== url : !local)) {
		throw new CombinedProblem(id, "expected the registered project's change request");
	}
	return ref.kind;
}

async function gitlabView(home: string, name: string, url: string): ReturnType<ReadPr> {
	const result = await projectGitlabObserver(home, name)?.readChangeRequest(url);
	if (!result?.ok) return { ok: false };
	const mr = result.observation;
	return { ok: true, value: {
		url: mr.url, state: mr.state.toUpperCase(), headRefName: mr.source_branch, headRefOid: mr.head_sha, baseRefName: mr.target_branch,
	} };
}

async function observe(home: string, manifest: FeatureManifest, input: Delivery, read: ReadPr, members: CombinedMember[]) {
	const current = featureForJob(home, input.jobId);
	if (current?.manifest.digest !== manifest.digest) throw new Error("feature changed");
	const projects = configuredGroup(home, manifest);
	if (!projects) throw new Error("combined checks changed");
	const registry = new ProjectRegistry({ home });
	const fleet = new FleetStore({ home });
	const mandate = new MandateStore(home);
	const grant = mandate.require(manifest.mandate_id);
	const jobs = new Map(ledgerJobsView(home).map(job => [job.id, job]));
	const candidates: Candidate[] = [];
	const inputs = [];
	for (const [i, row] of members.entries()) {
		const id = row.job_id;
		const project = projects[i]!;
		if (grant.revoked_at || !grant.projects.includes(project.name) || !grant.allowed_actions.includes("implement")
			|| (grant.job_ids?.length && !grant.job_ids.includes(id))) throw new CombinedProblem(id, "outside feature mandate");
		const job = jobs.get(id);
		if (!job || wasDropped(job)) throw new CombinedProblem(id, "missing or dropped feature job");
		const live = fleet.get(id);
		if (!live || live.phase === "waiting" || live.phase === "launching") {
			throw new CombinedProblem(id, "waiting for an accepted ship report", true);
		}
		if (live.kind !== "ship" || live.delivery !== "pr" || live.project !== row.project || live.branch !== id || !live.reported_at
			|| live.closed_reason === "forced" || readLiveReport(home, id).state !== "done") {
			throw new CombinedProblem(id, "expected a successful report for this feature member");
		}
		const landed = readMergeReceipt(home, id);
		const url = live.receipts?.find(receipt => receipt.kind === "pr")?.url;
		if (!url || (input.jobId === id && input.prUrl !== url)) throw new CombinedProblem(id, "feature PR identity differs");
		const forge = verifyPr(project, url, id);
		const clone = registry.assertCanonicalClone(project.name);
		if (!sameRemote(registry.originUrl(project.name) ?? "", project.clone_url)) throw new CombinedProblem(id, "origin changed");
		let remote;
		try { remote = await remoteTips(clone, row); }
		catch { throw new CombinedProblem(id, "registered origin is unreadable"); }
		if (!fullCommit(remote.target)) throw new CombinedProblem(id, `missing target ${row.target}`);
		row.target_head = remote.target;
		if (landed) {
			if (landed.job_id !== id || landed.base_branch !== row.target || landed.head_branch !== id || landed.pr_url !== url
				|| !fullCommit(landed.head_sha) || !fullCommit(landed.merge_commit_sha) || id === input.jobId) {
				throw new CombinedProblem(id, "merge receipt does not identify the intended delivery");
			}
			row.delivery = "merged";
			row.head = landed.head_sha;
			row.tested = landed.merge_commit_sha;
		} else {
			if (live.phase !== "held" && live.phase !== "awaiting_merge") throw new CombinedProblem(id, "missing a verified delivery");
			const view = forge === "gitlab" ? await gitlabView(home, project.name, url) : await read(clone, url);
			if (!view.ok) throw new CombinedProblem(id, "PR unreadable");
			const pr = view.value;
			if (pr.state === "MERGED") throw new CombinedProblem(id, "waiting for observed merge receipt", true);
			if (pr.url !== url || pr.state !== "OPEN" || pr.headRefName !== id || pr.baseRefName !== row.target) {
				throw new CombinedProblem(id, `PR must be open from ${id} into ${row.target}`);
			}
			if (!fullCommit(pr.headRefOid) || remote.branch !== pr.headRefOid || (input.jobId === id && input.head !== pr.headRefOid)) {
				throw new CombinedProblem(id, "PR head moved or differs from the exact pushed branch");
			}
			row.delivery = "open";
			row.tested = row.head = pr.headRefOid;
		}
		candidates.push({ clone, project, row });
		inputs.push({ row, url, generation: (live.supersessions ?? 0) + 1, reported: live.reported_at, config: workspaceDigest(project),
			merge_policy: project.merge_policy, forge: project.forge });
	}
	// Configuration edits and worker promotions can race a remote read.
	for (const [i, candidate] of candidates.entries()) {
		const id = candidate.row.job_id, live = fleet.get(id);
		const current = registry.require(candidate.project.name);
		if (!live || live.reported_at !== inputs[i]!.reported || candidate.project.merge_policy !== current.merge_policy
			|| current.archived || workspaceDigest(current) !== inputs[i]!.config || !!readMergeReceipt(home, id) !== (candidate.row.delivery === "merged")) {
			throw new CombinedProblem(id, "membership, report or configuration moved during observation");
		}
	}
	const digest = featureDigest({ feature: manifest.digest, inputs, capacities: capacities(home) });
	return { digest, candidates };
}

async function evaluate(home: string, manifest: FeatureManifest, input: Delivery, read: ReadPr) {
	let members = rowsFor(manifest);
	let digest = manifest.digest;
	const record = (status: Status, reason: string, failed: string[] = []) => {
		const landed = members.filter(m => m.delivery === "merged").map(m => m.job_id);
		const partial = landed.length ? `Partial delivery: ${landed.join(", ")} already merged. ` : "";
		const receipt: CombinedValidationReceipt = {
			schema_version: 1, owner_id: manifest.owner_id, feature_digest: manifest.digest, digest, members,
			checked_at: new Date().toISOString(), status, reason: partial + reason, failed_job_ids: failed,
		};
		publishCombined(home, receipt);
		return receipt;
	};
	let executing = false;
	try {
		const projects = configuredGroup(home, manifest);
		if (!projects) return record("unconfigured", "No combined checks configured. Each PR keeps its normal delivery gates.");
		members = rowsFor(manifest, projects);
		const snapshot = await observe(home, manifest, input, read, members);
		digest = snapshot.digest;
		if (validPass(home, manifest, digest)) return undefined;
		record("running", "Checking the exact pushed commits in disposable sibling checkouts.");
		executing = true;
		await checkCombined(home, snapshot.candidates, digest);
		const again = await observe(home, manifest, input, read, rowsFor(manifest, projects));
		if (again.digest !== digest) return record("invalidated", "A head, target or configuration moved during validation. Repeat integration.");
		return record("passed", "Combined checks passed. Re-read review, CI, merge authority and candidate inputs before delivery.");
	} catch (error) {
		if (error instanceof CombinedProblem) {
			return record(error.waiting ? "waiting" : "failed", error.message, error.waiting ? [] : [error.jobId]);
		}
		return record(executing ? "invalidated" : "failed", "Feature membership, registry or configuration changed or is unreadable.");
	}
}

export async function combinedGate(home: string, input: Delivery, read: ReadPr, write: (stop: Stop) => IntegrateResult) {
	const { jobId, branch, head, prUrl, facts } = input;
	const stop = (reason: string, next: Stop["next"]) => write({ jobId, branch, prUrl, facts, headSha: head, step: "permit", next, reason });
	try {
		const manifest = featureForJob(home, jobId)?.manifest;
		if (!manifest || new Set(manifest.members.map(m => m.project)).size < 2) return undefined;
		const outcome = await evaluate(home, manifest, input, read);
		if (!outcome) {
			facts.push("combined validation: verified pass for these exact inputs");
			return undefined;
		}
		const note = `combined validation: ${outcome.status} · ${outcome.reason}`;
		facts.push(note);
		if (outcome.status === "unconfigured") return undefined;
		return stop(`${jobId}: ${note}`, outcome.status === "passed" ? "advance" : outcome.status === "waiting" ? "wait" : "surface");
	} catch {
		return stop(`${jobId}: combined validation records unavailable. Nothing delivered.`, "surface");
	}
}

const lanes = new Map<string, Promise<void>>();

/** Preserve the per-project queue while serializing competing deliveries of the same cross-project feature. */
export async function featureStep<T>(home: string, jobId: string, run: () => Promise<T>): Promise<T> {
	const manifest = featureForJob(home, jobId)?.manifest;
	if (!manifest || new Set(manifest.members.map(m => m.project)).size < 2) return run();
	const key = receiptFile(home, manifest.owner_id);
	const next = (lanes.get(key) ?? Promise.resolve()).then(run);
	const tail = next.then(() => undefined, () => undefined);
	lanes.set(key, tail);
	try { return await next; }
	finally { if (lanes.get(key) === tail) lanes.delete(key); }
}
