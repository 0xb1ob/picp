/** `cp_dispatch`'s mandate permission before the lease; split out of src/dispatch.ts (its size cap). */
import { DispatchError } from "./dispatch-error.ts";
import { MandateError, type MandateUsageJob } from "./mandate-accounting.ts";
import { assertContinuationTask, continuityInputsBlock } from "./mandate-continuity.ts";
import type { MandateStore } from "./mandate.ts";
import { ScheduleAuthorityError } from "./schedule-authority.ts";

/** The grant that admits the job; a committed continuation also checks its frozen task and names its governing inputs. */
export async function admitDispatch(
	mandates: MandateStore | undefined, home: string, subject: Parameters<MandateStore["assertDispatchAllowed"]>[0],
	jobs: readonly MandateUsageJob[], taskText: string,
): Promise<{ mandateId?: string; runId?: string; startedBy?: string; continuityNote: string }> {
	try {
		const permission = await mandates?.assertDispatchAllowed(subject, jobs);
		const selected = permission?.selected;
		let continuityNote = "";
		if (selected?.continuity?.phase === "committed") {
			assertContinuationTask(selected, subject.jobId, taskText, home);
			continuityNote = continuityInputsBlock(mandates, subject.jobId, selected);
		}
		return { ...(permission?.run ? { runId: permission.run.id } : {}), ...(selected ? { mandateId: selected.id } : {}), ...(permission?.run?.started_by ? { startedBy: permission.run.started_by } : {}), continuityNote };
	} catch (error) {
		throw (error instanceof MandateError && error.code) || (error instanceof ScheduleAuthorityError && error.code === "parallelism_full") ? error : new DispatchError((error as Error).message); // coded: dispatch queue
	}
}
