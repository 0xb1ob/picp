import type { ActionsRun } from "./actions-ci.ts";
import type { CommandRunner } from "./merges.ts";
import { prSkips, skipVetoReason } from "./merge-ask.ts";

const query = `query($owner:String!,$name:String!,$after:String){repository(owner:$owner,name:$name){defaultBranchRef{
  branchProtectionRule{requiresStatusChecks requiredStatusChecks{context app{databaseId}}}
  rules(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{type parameters{... on RequiredStatusChecksParameters{requiredStatusChecks{context integrationId}}}}}
}}}`;

type Gh = (args: string[]) => Promise<unknown>;
const ACTIONS_APP = 15368;
type Requirement = { context: string; integrationId?: number | null };
type Check = { name: string; state: string; app?: number; id?: number };

async function requiredNames(gh: Gh) {
	const names: Requirement[] = [];
	const cursors = new Set<string>();
	let after: string | undefined;
	do {
		const args = ["graphql", "-F", "owner={owner}", "-F", "name={repo}", "-f", `query=${query}`];
		if (after) args.push("-f", `after=${after}`);
		const page = await gh(args) as { errors?: unknown; data: { repository: { defaultBranchRef: {
			branchProtectionRule: { requiresStatusChecks: boolean; requiredStatusChecks: { context: string; app: { databaseId: number } | null }[] } | null;
			rules: { nodes: { type: string; parameters: { requiredStatusChecks: Requirement[] } }[]; pageInfo: { hasNextPage: boolean; endCursor?: string } };
		} } } };
		const { branchProtectionRule: classic, rules } = page.data.repository.defaultBranchRef;
		if (page.errors || !Array.isArray(rules.nodes) || typeof rules.pageInfo.hasNextPage !== "boolean") throw new Error();
		const add = (contexts: Requirement[]) => {
			if (!Array.isArray(contexts)) throw new Error();
			for (const { context, integrationId } of contexts) {
				if (typeof context !== "string" || !context.trim() || (integrationId != null && !Number.isSafeInteger(integrationId))) throw new Error();
				if (!names.some(n => n.context === context && n.integrationId === integrationId)) names.push({ context, integrationId });
			}
		};
		if (classic !== null) {
			if (typeof classic.requiresStatusChecks !== "boolean") throw new Error();
			if (classic.requiresStatusChecks) add(classic.requiredStatusChecks.map(({ context, app }) => {
				if (app !== null && !Number.isSafeInteger(app.databaseId)) throw new Error();
				return { context, integrationId: app?.databaseId };
			}));
		}
		for (const rule of rules.nodes) {
			if (typeof rule.type !== "string") throw new Error();
			if (rule.type === "REQUIRED_STATUS_CHECKS") add(rule.parameters.requiredStatusChecks);
		}
		if (!rules.pageInfo.hasNextPage) break;
		after = rules.pageInfo.endCursor;
		if (typeof after !== "string" || !after || cursors.has(after)) throw new Error();
		cursors.add(after);
	} while (after);
	return names;
}

/** Combined status reports only the latest state per context; check-runs likewise uses GitHub's latest filter. */
async function commitChecks(gh: Gh, head: string, source: "status" | "check-runs"): Promise<Check[] | undefined> {
	try {
		const pages = await gh([`repos/{owner}/{repo}/commits/${head}/${source}?per_page=100`, "--paginate", "--slurp"]);
		if (!Array.isArray(pages) || !pages.length) return undefined;
		const checks = new Map<number, Check>();
		const total = pages[0].total_count;
		for (const page of pages) {
			if (page.total_count !== total || (source === "status" && page.sha !== head)) return undefined;
			const rows = source === "status" ? page.statuses : page.check_runs;
			if (!Array.isArray(rows)) return undefined;
			for (const row of rows) {
				if (!Number.isSafeInteger(row.id) || checks.has(row.id)) return undefined;
				if (source === "check-runs" && (row.head_sha !== head || !Number.isSafeInteger(row.app?.id))) return undefined;
				const name = source === "status" ? row.context : row.name;
				const state = source === "status" ? row.state : row.status === "completed" ? row.conclusion : "pending";
				if (typeof name !== "string" || typeof state !== "string") return undefined;
				checks.set(row.id, { name, state, id: row.id, app: source === "check-runs" ? row.app?.id : undefined });
			}
		}
		return checks.size === total ? [...checks.values()] : undefined;
	} catch { return undefined; }
}

export async function requiredCheckGate(cwd: string, run: CommandRunner, head: string, runs: ActionsRun[]) {
	const gh: Gh = async args => {
		const reply = await run(cwd, "gh", ["api", ...args]);
		if (reply.status !== 0) throw new Error("unreadable forge response");
		try { return JSON.parse(reply.stdout); } catch { throw new Error("malformed forge response"); }
	};
	let names: Requirement[];
	try { names = await requiredNames(gh); } catch { return { next: "retry", reason: "default branch required checks unreadable" } as const; }
	if (!names.length) return;
	const [statuses, checkRuns] = await Promise.all([commitChecks(gh, head, "status"), commitChecks(gh, head, "check-runs")]);
	// Only a superseded draft skip (and its Actions check rows) is dropped; a mixed run's skipped required job blocks.
	const skips = prSkips(runs, head);
	const stale = new Set(skips.superseded.flatMap(run => run.jobs.map(job => job.id)));
	const jobs = runs.filter(r => r.headSha.toLowerCase() === head && !skips.superseded.includes(r)).flatMap(run => run.jobs.map(job => ({ run, job })));
	// A required job the draft skip listed stays vetoed until a same-path PR run on the head ran it green (not a push).
	const unproven = (context: string) => skips.superseded.find(skip => skip.jobs.some(job => job.name === context) && !runs.some(r => r.event === "pull_request"
		&& r.workflowPath === skip.workflowPath && r.headSha.toLowerCase() === head && r.jobs.some(job => job.name === context && job.conclusion === "success")));
	const waiting: string[] = [];
	const failed = new Set<string>();
	const failedRuns = new Set<ActionsRun>();
	let externalFailure = false;
	const red = (state: string | null) => ["failure", "error", "cancelled", "timed_out", "action_required"].includes(state ?? "");
	for (const { context, integrationId } of names) {
		if (!statuses || (integrationId !== ACTIONS_APP && !checkRuns)) {
			waiting.push(`required check ${context} unreadable`);
			continue;
		}
		const actions = jobs.filter(({ job }) => job.name === context && (integrationId == null || integrationId === ACTIONS_APP));
		const external = integrationId === ACTIONS_APP ? [] : [...statuses ?? [], ...checkRuns ?? []].filter(check => check.name === context && (integrationId == null || check.app === integrationId) && !(check.app === ACTIONS_APP && stale.has(check.id!)));
		const states = actions.map(({ job }) => job.status === "completed" ? job.conclusion : "pending");
		for (const { run, job } of actions) if (job.status === "completed" && red(job.conclusion)) failedRuns.add(run);
		for (const check of external) {
			states.push(check.state);
			if (red(check.state) && !actions.some(({ job }) => check.app === ACTIONS_APP && check.id === job.id && red(job.conclusion))) externalFailure = true;
		}
		const skipped = integrationId === ACTIONS_APP || integrationId == null ? unproven(context) : undefined;
		if (states.some(red)) failed.add(context);
		else if (skipped) waiting.push(`required check ${context} not executed by a pull_request run of ${skipped.workflowPath}; a skip is not evidence`);
		else if (integrationId === ACTIONS_APP && statuses.some(s => s.name === context && s.state !== "success")) waiting.push(`required check ${context} has a non-passing commit status`);
		else if (!states.length || states.some(state => state !== "success")) waiting.push(`required check ${context} not passed`);
	}
	if (failed.size) return { next: "failed", reason: `required check ${[...failed].join(", ")} failed on ${head}`, runs: externalFailure ? [] : [...failedRuns] } as const;
	if (skips.outstanding[0]) waiting.push(skipVetoReason(skips.outstanding[0], head));
	return waiting.length ? { next: "wait", reason: `${waiting.join("; ")} on ${head}` } as const : { next: "green", reason: `all required checks passed on ${head}` } as const;
}
