/** The skip veto: a run that skipped jobs is never CI evidence; only the newest run of its workflow can replace it. */
import { type CiRun, GREEN_CONCLUSIONS, shaMatches } from "./merge-ask.ts";

/** A completed green-looking run of any event that skipped every job (`draft`) or some (`mixed`). */
function skipKind(run: CiRun): "draft" | "mixed" | undefined {
	const conclusion = (run.conclusion ?? "").toLowerCase(), skipped = run.jobs?.filter((job) => job.conclusion?.toLowerCase() === "skipped").length ?? 0;
	if (run.status !== "completed") return undefined;
	if (conclusion === "skipped" || (GREEN_CONCLUSIONS.has(conclusion) && run.jobs && skipped === run.jobs.length && (run.event === "pull_request" || run.jobs.length > 0))) return "draft";
	return GREEN_CONCLUSIONS.has(conclusion) && skipped ? "mixed" : undefined;
}

/** The newest run (highest id) of `skip`'s workflow on `head`; a pathless skip is its own newest. */
export function newestRun<T extends CiRun>(runs: readonly T[], head: string, skip: T): T {
	const same = skip.workflowPath ? runs.filter((run) => shaMatches(run.headSha, head) && run.workflowPath === skip.workflowPath) : [];
	return same.reduce((best, run) => ((run.databaseId ?? 0) > (best.databaseId ?? 0) ? run : best), skip);
}

/**
 * Skipping runs on `head`: never evidence. An all-skipped run is `superseded` only when the newest same-path run
 * executed; a job it listed that run did not run green, or a skip in that run, stays `mixed`.
 * A non-PR skip is inert only beside another workflow whose newest run executed.
 */
export function prSkips<T extends CiRun>(runs: readonly T[], head: string): { superseded: T[]; outstanding: T[]; mixed: T[] } {
	const onHead = runs.filter((run) => shaMatches(run.headSha, head)), drafts = onHead.filter((run) => skipKind(run) === "draft");
	const executed = (run: CiRun) => run.headSha.toLowerCase() === head.toLowerCase() && run.status === "completed" && run.conclusion === "success" && !!run.jobs?.some((job) => job.conclusion === "success") && run.jobs.every((job) => job.conclusion === "success" || job.conclusion === "skipped");
	const newest = (skip: T) => newestRun(runs, head, skip);
	const superseded = drafts.filter((skip) => newest(skip) !== skip && executed(newest(skip)));
	const unresolved = superseded.filter((skip) => skip.jobs?.some((job) => !newest(skip).jobs?.some((ran) => ran.name === job.name && ran.conclusion === "success")));
	const replacements = superseded.map(newest).filter((run) => skipKind(run) === "mixed");
	const inert = (skip: T) => skip.event !== "pull_request" && onHead.some((run) => run !== skip && (!skip.workflowPath || run.workflowPath !== skip.workflowPath) && newest(run) === run && executed(run));
	return {
		superseded,
		outstanding: drafts.filter((skip) => !superseded.includes(skip) && !inert(skip)),
		mixed: [...new Set([...unresolved, ...replacements, ...onHead.filter((run) => run.event === "pull_request" && skipKind(run) === "mixed")])],
	};
}

/** The operator-facing wait line for an outstanding skipping PR run. */
export function skipVetoReason(run: CiRun, head: string): string {
	const name = run.workflowPath ?? run.workflowName, what = run.jobs?.some((job) => job.conclusion?.toLowerCase() !== "skipped") ? "a job" : "every job";
	return `PR CI on ${short(head)}${name ? ` (${name})` : ""} skipped ${what}; a skip is not evidence — waiting for executed CI`;
}

function short(sha: string): string {
	return sha.trim().slice(0, 7);
}
