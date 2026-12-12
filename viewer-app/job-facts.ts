import type { JobResponse, JobTodo, OverviewResponse } from "../src/viewer/api-types.ts";

/** The in-progress todo's index (-1 when none) and the 1-based step it is on, capped at the plan's length. */
export function todoStep(todos: JobTodo[]): {current: number; step: number} {
 const current = todos.findIndex(t => t.status === "in_progress");
 const completed = todos.filter(t => t.status === "completed").length;
 return {current, step: Math.min(todos.length, completed + (current >= 0 ? 1 : 0))};
}

/** The job's Ask target: a failed job's suggested question, its reference (null when none applies) and why
 * unsupported. */
export function jobAskTarget(data: JobResponse) {
 const failed = data.job.phase === "failed";
 const question = failed ? `Explain why picp job ${data.job.id} failed and the available recovery options.` : "";
 const unsupported = data.evidence_lookup?.supported === false ? data.evidence_lookup.why : undefined;
 // The plain failure question (no reference) names no record, so it stays when the reference cannot be resolved.
 const reference = !data.ask_reference || (failed && unsupported) ? null : data.ask_reference;
 return {failed, question, reference, unsupported};
}

/** Worker slots: the active mandates' dispatch parallelism summed; null when none is active or one is unrecorded. */
export function dispatchSlots(data: OverviewResponse): number | null {
 const active = data.mandates.items.filter(m => m.status === "active");
 return active.length && active.every(m => m.dispatch_parallelism !== null) ? active.reduce((sum,m) => sum + m.dispatch_parallelism!,0) : null;
}
