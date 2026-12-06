/**
 * The auto-updater's busy predicate (cp-ccm0) and its decision-time read: one leaf module that drain.ts, the update
 * hold and cp-update share without importing one another.
 */
import type { FleetRecord, RunPhase } from "./contracts.ts";
import { FleetStore, isPidAlive } from "./fleet.ts";
import { readStatusFile } from "./run-artifacts.ts";

/** Fleet phases whose worker or script may still be running. */
export const IN_FLIGHT = ["launching", "waiting", "held"];

/** The updater's busy set at decision time (`restartActivity`), with each job's recorded pid. */
export type UpdateActivity = { working: string[]; scripts: string[]; pid?: (jobId: string) => number | undefined };

/**
 * What blocks an auto-update restart (cp-ccm0): live script pids — a drain never waits for them — and live
 * workers whose run is not `idle` (absent/unreadable status fails closed as working). An idle held/waiting
 * worker is what a drain leaves revivable, so it blocks nothing.
 */
export function restartActivity(records: readonly FleetRecord[], runPhase: (jobId: string) => RunPhase | undefined): { working: string[]; scripts: string[] } {
	const working: string[] = [];
	const scripts: string[] = [];
	for (const record of records) {
		if (!IN_FLIGHT.includes(record.phase)) continue;
		if (!record.worker) {
			const pid = record.script_process?.pid;
			if (pid !== undefined && !record.script_process?.exited_at && isPidAlive(pid)) scripts.push(record.job_id);
		} else if (!record.worker.exited_at && isPidAlive(record.worker.pid) && runPhase(record.job_id) !== "idle") working.push(record.job_id);
	}
	return { working, scripts };
}

/** `restartActivity` over `home`'s fleet and run status now; pids indexed in one pass. */
export function updateActivity(home: string): UpdateActivity {
	const records = new FleetStore({ home }).list();
	const pids = new Map(records.map((record) => [record.job_id, record.worker ? record.worker.pid : record.script_process?.pid]));
	return { ...restartActivity(records, (jobId) => readStatusFile(home, jobId)?.phase), pid: (jobId) => pids.get(jobId) };
}
