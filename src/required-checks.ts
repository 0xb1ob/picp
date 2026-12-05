import type { ActionsRun } from "./actions-ci.ts";
import type { CommandRunner } from "./merges.ts";

const query = `query($owner:String!,$name:String!,$after:String){repository(owner:$owner,name:$name){defaultBranchRef{
  branchProtectionRule{requiresStatusChecks requiredStatusCheckContexts}
  rules(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{type parameters{... on RequiredStatusChecksParameters{requiredStatusChecks{context}}}}}
}}}`;

type Gh = (args: string[]) => Promise<unknown>;
type Check = { name: string; state: string };

async function requiredNames(gh: Gh) {
	const names = new Set<string>();
	const cursors = new Set<string>();
	let after: string | undefined;
	do {
		const args = ["graphql", "-F", "owner={owner}", "-F", "name={repo}", "-f", `query=${query}`];
		if (after) args.push("-f", `after=${after}`);
		const page = await gh(args) as { errors?: unknown; data: { repository: { defaultBranchRef: {
			branchProtectionRule: { requiresStatusChecks: boolean; requiredStatusCheckContexts: string[] } | null;
			rules: { nodes: { type: string; parameters: { requiredStatusChecks: { context: string }[] } }[]; pageInfo: { hasNextPage: boolean; endCursor?: string } };
		} } } };
		const { branchProtectionRule: classic, rules } = page.data.repository.defaultBranchRef;
		if (page.errors || !Array.isArray(rules.nodes) || typeof rules.pageInfo.hasNextPage !== "boolean") throw new Error();
		const add = (contexts: string[]) => {
			if (!Array.isArray(contexts)) throw new Error();
			for (const context of contexts) {
				if (typeof context !== "string" || !context.trim()) throw new Error();
				names.add(context);
			}
		};
		if (classic !== null) {
			if (typeof classic.requiresStatusChecks !== "boolean") throw new Error();
			if (classic.requiresStatusChecks) add(classic.requiredStatusCheckContexts);
		}
		for (const rule of rules.nodes) {
			if (typeof rule.type !== "string") throw new Error();
			if (rule.type === "REQUIRED_STATUS_CHECKS") add(rule.parameters.requiredStatusChecks.map(check => check.context));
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
				if (source === "check-runs" && row.head_sha !== head) return undefined;
				const name = source === "status" ? row.context : row.name;
				const state = source === "status" ? row.state : row.status === "completed" ? row.conclusion : "pending";
				if (typeof name !== "string" || typeof state !== "string") return undefined;
				checks.set(row.id, { name, state });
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
	let names: Set<string>;
	try { names = await requiredNames(gh); } catch { return { next: "retry", reason: "default branch required checks unreadable" } as const; }
	if (!names.size) return;
	const [statuses, checkRuns] = await Promise.all([commitChecks(gh, head, "status"), commitChecks(gh, head, "check-runs")]);
	const checks = runs.filter(r => r.headSha.toLowerCase() === head).flatMap(r => r.jobs.map(j => ({ name: j.name, state: j.status === "completed" ? j.conclusion : "pending" })));
	checks.push(...statuses ?? [], ...checkRuns ?? []);
	let waiting: string | undefined;
	for (const name of names) {
		const matches = checks.filter(check => check.name === name);
		if (matches.some(check => ["failure", "error", "cancelled", "timed_out", "action_required"].includes(check.state ?? ""))) {
			return { next: "failed", reason: `required check ${name} failed on ${head}` } as const;
		}
		if (!matches.length || matches.some(check => check.state !== "success")) {
			const cause = !matches.length && (!statuses || !checkRuns) ? "unreadable" : "not passed";
			waiting ??= `required check ${name} ${cause} on ${head}`;
		}
	}
	return waiting ? { next: "wait", reason: waiting } as const : { next: "green", reason: `all required checks passed on ${head}` } as const;
}
