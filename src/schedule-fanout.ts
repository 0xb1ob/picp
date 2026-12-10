/**
 * Native multi-project fan-out, driven by the schedule runner in code like self-review (docs/contracts.md "Native
 * multi-project runs"): an optional read-only gate in the home project picks targets from `fanout.projects`, then one
 * ship/pr child per target is created and admitted, deduped per (schedule, project). Gate text: prompts/schedules/.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isoTimestamp, paths } from "./contracts.ts";
import type { ScheduleRunStore } from "./schedule-runs.ts";
import { deliveredClose, fill, type SelfReviewPorts } from "./schedule-self-review.ts";
import { isNativePolicy, type NativeSchedulePolicy } from "./viewer/schedule-policy.ts";
import type { ScheduleRun } from "./viewer/schedule-run-core.ts";

const GATE = "gate";
const TARGET = "target:";
const GATE_WALL_CLOCK_SECONDS = 3_600;
const MAX_TARGETS = 64;
const PARAMS_MAX = 1000;

type FanoutRun = ScheduleRun & { policy: NativeSchedulePolicy & { fanout: NonNullable<NativeSchedulePolicy["fanout"]> } };
export const isFanoutRun = (run: ScheduleRun | undefined): run is FanoutRun => !!run && isNativePolicy(run.policy) && run.policy.fanout !== undefined;
/** The run's code-owned gate; its children are ordinary pr jobs the parent dispatches through cp_next. */
export const isFanoutGate = (run: ScheduleRun | undefined, jobId: string): boolean =>
	isFanoutRun(run) && run.members.some((member) => member.job_id === jobId && member.role === GATE);

export interface FanoutPorts extends SelfReviewPorts {
	/** Saved schedule ids: a removed schedule's open run expands nothing more. */
	scheduleIds: () => readonly string[];
	archivedProjects: () => readonly string[];
	/** Called once per run, after the anchor closes with the expansion. */
	notify: (text: string, details: Record<string, unknown>) => void;
}

interface Target { project: string; params: string }

const targetsFile = (runs: ScheduleRunStore, gateId: string): string => join(runs.home, paths.artifactDir(gateId), "targets.json");

/** Listed, distinct targets; an unlisted or repeated project is refused by name; a malformed file is a string. */
function readTargets(file: string, listed: readonly string[]): { targets: Target[]; refused: string[] } | string {
	let raw: unknown;
	try { raw = JSON.parse(readFileSync(file, "utf8")); } catch (error) { return `targets.json unreadable (${(error as Error).message})`; }
	const entries = (raw as { targets?: unknown } | null)?.targets;
	if (!Array.isArray(entries) || entries.length > MAX_TARGETS) return `targets.json must be {"targets": [{"project", "params"}]} with at most ${MAX_TARGETS} entries`;
	const targets: Target[] = [], refused: string[] = [];
	for (const entry of entries) {
		const { project, params = "" } = (typeof entry === "object" && entry !== null ? entry : {}) as { project?: unknown; params?: unknown };
		if (typeof project !== "string" || typeof params !== "string" || params.length > PARAMS_MAX) return `targets.json: each target is {"project": string, "params": string of at most ${PARAMS_MAX} characters}`;
		if (!listed.includes(project)) refused.push(`${project.slice(0, 64)}: not listed`);
		else if (targets.some((target) => target.project === project)) refused.push(`${project}: listed twice`);
		else targets.push({ project, params });
	}
	return { targets, refused };
}

/**
 * One idempotent step of a fan-out run: a removed schedule drops the anchor; the gate is created, dispatched and read;
 * then each target gets one child unless an earlier child of this schedule is open there; the anchor closes `expanded:`.
 */
export async function advanceFanout(ports: FanoutPorts, runId: string): Promise<void> {
	const { runs, ledger } = ports;
	let run = runs.run(runId);
	if (!isFanoutRun(run) || run.phase === "closed" || !run.anchor_job_id) return;
	const anchor = ledger.read().jobs.find((job) => job.id === run!.anchor_job_id);
	if (!anchor || anchor.status === "closed") return;
	const { fanout, project: home, recipe } = run.policy;
	const label = `schedule:${run.schedule_id}`;
	const fleet = new Set(ports.fleetJobs().map((record) => record.job_id));
	let jobs = new Map(ledger.read().jobs.map((job) => [job.id, job]));
	const unstarted = (id: string): boolean => jobs.get(id)?.status === "open" && !fleet.has(id);
	let gateId = run.members.find((member) => member.role === GATE)?.job_id;
	if (!ports.scheduleIds().includes(run.schedule_id)) {
		if (gateId && unstarted(gateId)) await ledger.drop(gateId, `run ${run.id}: schedule removed; not started`);
		await ledger.drop(anchor.id, `schedule removed: no new targets (fan-out run ${run.id})`);
		return;
	}
	let picked: { targets: Target[]; refused: string[] } | string = { targets: fanout.projects.map((project) => ({ project, params: "" })), refused: [] };
	if (fanout.gate !== undefined) {
		if (!gateId) {
			const title = `gate: ${recipe.title} [${anchor.id}]`;
			const job = ledger.findDuplicate({ title, project: home }) ?? await ledger.create({ title, project: home, kind: "research", delivery: "local", labels: [label] });
			run = await runs.admitMember(run.id, { job_id: job.id, role: GATE, admitted_at: job.created_at }) as FanoutRun;
			gateId = job.id;
			jobs = new Map(ledger.read().jobs.map((job) => [job.id, job]));
		}
		const cap = run.cap_notices.find((key) => key.endsWith(":1"));
		const stop = isoTimestamp(ports.now()) >= run.deadline_at ? "deadline passed" : cap ? `${cap.split(":")[0]} cap reached` : undefined;
		if (unstarted(gateId)) {
			const file = targetsFile(runs, gateId);
			if (!stop) return ports.dispatch({ jobId: gateId, wallClockSeconds: GATE_WALL_CLOCK_SECONDS,
				task: fill("fanout-gate.md", { schedule: run.schedule_id, run: run.id, gate: fanout.gate, projects: fanout.projects.join(", "), targets: file, params_max: PARAMS_MAX }) });
			await ledger.drop(gateId, `run ${run.id}: ${stop}; not started`);
			jobs = new Map(ledger.read().jobs.map((job) => [job.id, job]));
		}
		const gate = jobs.get(gateId);
		if (gate?.status !== "closed") return;
		if (!deliveredClose(gate)) return void await ledger.drop(anchor.id, `fan-out run ${run.id}: gate ${gateId} closed without delivery (${gate.close_reason})`);
		picked = readTargets(targetsFile(runs, gateId), fanout.projects);
		if (typeof picked === "string") return void await ledger.drop(anchor.id, `fan-out run ${run.id}: gate ${gateId}: ${picked}`);
	}
	const { targets, refused } = picked;
	const archived = ports.archivedProjects();
	// A closed run's members are all closed, so only open earlier runs can hold a target.
	const earlier = runs.runs().filter((other) => other.schedule_id === run!.schedule_id && other.id !== run!.id && other.phase !== "closed").flatMap((other) => other.members);
	const created: string[] = [], skipped: string[] = [];
	for (const { project, params } of targets) {
		const role = `${TARGET}${project}`;
		const mine = run.members.find((member) => member.role === role);
		if (mine) { created.push(`${project} ${mine.job_id}`); continue; }
		// An unknown job counts as open: dedupe fails closed.
		const open = earlier.find((member) => member.role === role && jobs.get(member.job_id)?.status !== "closed");
		if (archived.includes(project)) { skipped.push(`${project}: archived`); continue; }
		if (open) { skipped.push(`${project}: open ${open.job_id}`); continue; }
		if (run.members.length >= run.policy.limits.child_jobs) { refused.push(`${project}: child cap ${run.policy.limits.child_jobs} reached`); continue; }
		const title = `${recipe.title} [${project}] [${anchor.id}]`;
		const description = [recipe.description, `Target project: ${project}`, params && `Parameters: ${params}`].filter(Boolean).join("\n\n");
		const job = ledger.findDuplicate({ title, project }) ?? await ledger.create({ title, project, kind: "ship", delivery: "pr", description, labels: [label] });
		run = await runs.admitMember(run.id, { job_id: job.id, role, admitted_at: job.created_at }) as FanoutRun;
		created.push(`${project} ${job.id}`);
	}
	const summary = [`created ${created.join(", ") || "none"}`, ...(skipped.length ? [`skipped ${skipped.join("; ")}`] : []), ...(refused.length ? [`refused ${refused.join("; ")}`] : [])].join("; ");
	await ledger.close(anchor.id, `expanded: ${summary} (fan-out run ${run.id})`.slice(0, 1900));
	ports.notify(`[${home}] schedule ${run.schedule_id}: fan-out run ${run.id} expanded: ${summary}.${created.length ? ` Call cp_next: each created job is a member of ${run.id}; the saved policy's caps, scope and review apply, nothing to ask.` : ""}`.slice(0, 4000),
		{ schedule_id: run.schedule_id, run_id: run.id, job_id: anchor.id });
}
