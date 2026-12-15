import { dirname, join } from "node:path";
import { isSafeId, num, obj, readObject, readStatus, str, type ViewerState, type Json } from "./sessions.ts";
import { reviewerUsage, usageJobs } from "./fleet-view.ts";

function objects(value: unknown) {
	return Array.isArray(value) ? value.map(obj).filter((row): row is Json => row !== undefined) : [];
}

const short = (value: unknown) => (str(value) ?? "unknown").replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 140);
const cost = (value: number) => "$" + value.toFixed(4);

/** Read local evidence only. Reviewing a job must never re-run a check or open a network connection. */
export function collaborationStatus(state: ViewerState, id: string, now = Date.now()): string[] {
	if (!isSafeId(id)) return [];
	const lines: string[] = [];
	const read = (job: string, name: string) => readObject(join(state.stateDir, "runs", job, name + ".json"));
	const ledger = readObject(join(dirname(state.stateDir), "jobs.json"));
	const group = objects(ledger?.features).find(f => f.research_id === id || objects(f.members).some(m => m.job_id === id));
	const permits = objects(readObject(join(state.stateDir, "resource-permits.json"))?.queue);
	const members = objects(group?.members).filter(m => isSafeId(str(m.job_id) ?? "")).slice(0, 16);
	const ids = new Set(members.map(m => String(m.job_id)));
	ids.add(id);
	if (group?.research_id && isSafeId(String(group.research_id))) ids.add(String(group.research_id));
	if (group) {
		const entries = usageJobs(state, ids);
		const owners = group.delivery === "single_pr" ? String(group.owner_id) : "each repository PR";
		lines.push(short(group.feature) + " · " + short(group.strategy) + " · delivery by " + owners);
		let workerTokens = 0, reviewerTokens = 0, workers = 0, reviewers = 0, unknown = false;
		const starts: number[] = [], ends: number[] = [];
		for (const jobId of ids) {
			const entry = entries.find(item => item.job_id === jobId);
			const member = members.find(m => m.job_id === jobId);
			const review = reviewerUsage(state, jobId);
			workerTokens += entry?.usage?.total_tokens ?? 0;
			workers += entry?.usage?.cost_usd ?? 0;
			reviewerTokens += review?.total_tokens ?? 0;
			reviewers += review?.cost_usd ?? 0;
			const status = readStatus(state, jobId);
			unknown ||= !!entry && (!entry.usage || status?.cost_unknown === true || status?.usage_unavailable === true);
			const start = Date.parse(str(entry?.job.dispatched_at) ?? "");
			const end = Date.parse(str(entry?.job.closed_at) ?? "");
			if (Number.isFinite(start)) starts.push(start);
			if (Number.isFinite(end)) ends.push(end);
			lines.push([jobId, member ? short(member.project) + " / " + short(member.target) : "plan",
				member ? short(member.role) : "planner", entry?.phase ?? "pending", member ? short(member.responsibility) : ""].filter(Boolean).join(" · "));
			if (member && (member.role === "contributor" || objects(member.outputs).length)) {
				const gen = (num(entry?.job.supersessions) ?? 0) + 1;
				const proof = read(jobId, "outputs/" + gen);
				const valid = proof?.generation === gen && proof.feature === group.digest && proof.job_id === jobId &&
					proof.head === obj(read(jobId,"envelope")?.envelope)?.head_sha;
				const label = !proof ? "missing" : !valid ? "stale" : short(proof.head).slice(0,12);
				lines.push(jobId + " · output generation " + gen + " · " + label);
			}
		}
		const elapsed = starts.length ? Math.max(0, Math.floor(((ends.length === ids.size ? Math.max(...ends) : now) - Math.min(...starts)) / 1000)) : 0;
		lines.push("Workers " + workerTokens + " tokens " + cost(workers) + " · reviewers " + reviewerTokens + " tokens " + cost(reviewers) +
			" · " + (unknown ? "recorded subtotal " : "total ") + cost(workers + reviewers) + " · " + elapsed + " s elapsed");
		const combined = read(id, "combined-validation");
		if (combined) {
			const landed = objects(combined.members).filter(m => m.delivery === "merged").length;
			lines.push("Combined checks · " + short(combined.status) + " · " + short(combined.reason) +
				" · " + landed + "/" + objects(combined.members).length + " merged");
		}
	}
	for (const job of ids) {
		for (const phase of ["workspace", "workspace-validation"]) {
			const result = read(job, phase);
			if (result) lines.push(job + " · " + phase + " · " + short(result.outcome) + " · " + short(result.head).slice(0,12));
		}
		for (const permit of permits.filter(p => p.job === job).slice(0, 4)) {
			lines.push(job + (permit.granted_at ? " · using " : " · waiting for ") + objects(permit.request).map(r => short(r.name)).join(", "));
		}
	}
	return lines;
}
