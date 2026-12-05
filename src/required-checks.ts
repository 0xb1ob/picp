import type { ActionsRun } from "./actions-ci.ts";
import type { CommandRunner } from "./merges.ts";

const query = `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){defaultBranchRef{
  branchProtectionRule{requiresStatusChecks requiredStatusCheckContexts}
  rules(first:100){pageInfo{hasNextPage} nodes{type parameters{... on RequiredStatusChecksParameters{requiredStatusChecks{context}}}}}
}}}`;

/** Read classic protection and effective rulesets together; partial policy is not an empty requirement. */
export async function requiredCheckGate(cwd: string, run: CommandRunner, head: string, runs: ActionsRun[]) {
	const unreadable = { next: "retry", reason: "default branch required checks unreadable" } as const;
	const reply = await run(cwd, "gh", ["api", "graphql", "-F", "owner={owner}", "-F", "name={repo}", "-f", `query=${query}`]);
	if (reply.status !== 0) return unreadable;
	try {
		const { data, errors } = JSON.parse(reply.stdout);
		const { branchProtectionRule: classic, rules } = data.repository.defaultBranchRef;
		if (errors || rules.pageInfo.hasNextPage !== false || !Array.isArray(rules.nodes)) return unreadable;
		const names = new Set<string>();
		const add = (contexts: unknown) => {
			if (!Array.isArray(contexts)) throw new Error("missing required check list");
			for (const context of contexts) {
				if (typeof context !== "string" || !context.trim()) throw new Error("missing required check name");
				names.add(context);
			}
		};
		if (classic !== null) {
			if (typeof classic.requiresStatusChecks !== "boolean") return unreadable;
			if (classic.requiresStatusChecks) add(classic.requiredStatusCheckContexts);
		}
		for (const rule of rules.nodes) {
			if (typeof rule.type !== "string") return unreadable;
			if (rule.type === "REQUIRED_STATUS_CHECKS") add(rule.parameters.requiredStatusChecks.map((check: { context: unknown }) => check.context));
		}
		for (const name of names) {
			const matches = runs.filter(r => r.headSha.toLowerCase() === head.toLowerCase())
				.flatMap(run => run.jobs.filter(job => job.name === name).map(job => ({ run, job })));
			const failed = matches.find(({ job }) => job.status === "completed" && job.conclusion === "failure");
			if (failed) return { next: "failed", reason: `required check ${name} failed on ${head}` } as const;
			if (!matches.length || !matches.every(({ run, job }) => [run, job].every(x => x.status === "completed" && x.conclusion === "success"))) {
				return { next: "wait", reason: `required check ${name} has not passed on ${head}` } as const;
			}
		}
	} catch { return unreadable; }
}
