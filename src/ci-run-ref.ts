/**
 * The source of a red CI fact (picp-wzq): which run failed on the head, and where to read it.
 * One rule for "the failing run", the same one `evaluateMergeAskCi` refuses on — a completed run
 * on that exact head whose conclusion is not green — so a `skipped` run is never blamed. The run
 * URL is derived from the PR URL (`https://github.com/<owner>/<repo>/pull/<n>`), so no extra query
 * and no change to the pinned `gh run list` fields; any other PR URL shape gives the id alone.
 */
import { type CiRun, GREEN_CONCLUSIONS, prSkips, shaMatches } from "./merge-ask.ts";

/** One completed re-run attempt on the head, named so its wake differs from the earlier red notice. */
export interface RerunFact {
	run_id: number;
	workflow?: string;
	attempt: number;
	conclusion: string;
}

/** The failing run (never part of the key), its workflow, and the head's completed re-run attempts. */
export interface CiRunRef {
	run_id?: number;
	run_url?: string;
	workflow?: string;
	reruns?: RerunFact[];
}

/** The first completed run on `head` whose conclusion is not green, or `undefined`. */
export function failedRunOn(runs: readonly CiRun[], head: string | undefined): CiRun | undefined {
	return runs.find((run) => shaMatches(run.headSha, head) && run.status === "completed" && !GREEN_CONCLUSIONS.has((run.conclusion ?? "").toLowerCase()));
}

/** The Actions URL of run `id` in the PR's repository, or `undefined` for a PR URL that is not github.com's. */
export function runUrl(prUrl: string | undefined, id: number): string | undefined {
	const repo = /^(https:\/\/github\.com\/[^/\s]+\/[^/\s]+)\/pull\/\d+/.exec(prUrl ?? "")?.[1];
	return repo ? `${repo}/actions/runs/${id}` : undefined;
}

/** The failing run's id and URL; empty when there is no failing run or it carries no `databaseId`. */
export function ciRunRef(runs: readonly CiRun[], head: string | undefined, prUrl: string | undefined): CiRunRef {
	const id = failedRunOn(runs, head)?.databaseId;
	if (id === undefined) return {};
	const url = runUrl(prUrl, id);
	return { run_id: id, ...(url ? { run_url: url } : {}) };
}

/** Completed runs on `head` past their first attempt (at most 5, by id); `{}` when there are none. */
export function rerunsOn(runs: readonly CiRun[], head: string | undefined): { reruns?: RerunFact[] } {
	const reruns = runs
		.filter((run) => shaMatches(run.headSha, head) && run.status === "completed" && run.databaseId !== undefined && (run.attempt ?? 1) > 1)
		.map((run): RerunFact => ({ run_id: run.databaseId!, ...(run.workflowName ? { workflow: run.workflowName } : {}), attempt: run.attempt!, conclusion: (run.conclusion ?? "unknown").toLowerCase() }))
		.sort((a, b) => a.run_id - b.run_id)
		.slice(0, 5);
	return reruns.length > 0 ? { reruns } : {};
}

/**
 * `""`, or ` (run <id>[ <url>])`, then `; rerun: [<workflow> ]run <id> attempt <n> -> <conclusion>` per re-run,
 * and `; still red: [<workflow> ]run <id>` when a re-run went green while another run stays red.
 */
export function formatRunRef(ref: CiRunRef): string {
	const failing = ref.run_id === undefined ? "" : ` (run ${ref.run_id}${ref.run_url ? ` ${ref.run_url}` : ""})`;
	const named = (workflow: string | undefined) => (workflow ? `${workflow} ` : "");
	const reruns = (ref.reruns ?? []).map((rerun) => `; rerun: ${named(rerun.workflow)}run ${rerun.run_id} attempt ${rerun.attempt} -> ${rerun.conclusion}`);
	const stillRed = ref.run_id !== undefined && (ref.reruns ?? []).some((rerun) => rerun.run_id !== ref.run_id && GREEN_CONCLUSIONS.has(rerun.conclusion));
	return `${failing}${reruns.join("")}${stillRed ? `; still red: ${named(ref.workflow)}run ${ref.run_id}` : ""}`;
}

/** One bounded line naming a red fact's failing tests (src/ci-watch.ts reads them), or why none are named. */
export function failingTestsLine(fact: { failing_tests?: readonly string[]; failing_tests_unread?: string }): string {
	const tests = fact.failing_tests ?? [];
	if (tests.length === 0) return `failing tests: none named — ${fact.failing_tests_unread ?? "the failed log lists no failing test (a non-test step failed, or the log is cut)"}`;
	const shown = tests.slice(0, 10).join("; ");
	return `failing tests (${tests.length}): ${shown.length > 400 ? `${shown.slice(0, 400)}…` : shown}${tests.length > 10 ? `; +${tests.length - 10} more` : ""}`;
}

/** A skipped PR job is unproven by a replacement run; a skip that lists no jobs cannot prove which job ran. */
export function skipWake(runs: readonly CiRun[], head: string): boolean {
	const skips = prSkips(runs, head);
	return skips.mixed.length > 0 || skips.superseded.some((run) => !run.jobs?.length);
}
