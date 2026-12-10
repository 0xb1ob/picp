/**
 * The schedule runner (schedlater S1): a fire of an answer/board/local schedule
 * is dispatched, collected and torn down by the parent *process* in code, with
 * no parent LLM turn. It holds no authority: every dispatch is the ordinary
 * `CommandPost.dispatch` (mandate, job cap, parallelism, risk gates) and every
 * teardown the ordinary `CommandPost.tearDown` gate.
 *
 * - An LLM schedule (no `script_path`) is dispatched with the schedule's
 *   description (else its title) as the task: one short-lived `pi --mode rpc`
 *   worker session for one run.
 * - A `script_path` schedule is dispatched with no task, so `CommandPost.dispatch`
 *   takes `dispatchScript`: the script runs directly under `/bin/sh`, no model.
 *
 * A refused dispatch is noted on the job and retried each tick; once the
 * schedule's next slot arrives (or it is disabled/removed) the job is dropped
 * with the last refusal as its reason. A refused or failed teardown — live, or
 * found by the restart sweep — sends the parent's ordinary envelope wake, and a
 * swept run whose recorded outcome is not teardown-shaped (escalate, a raised
 * escalation, unreadable) is woken without a teardown: no scheduled run ends silently.
 * A native cp-self-review run is driven here too (src/schedule-self-review.ts), with no parent wake on success, and
 * so is a native fan-out run's gate and expansion (src/schedule-fanout.ts), which notifies the parent once.
 */

import type { FleetRecord } from "./contracts.ts";
import type { IntakeResult } from "./intake.ts";
import type { Job, Ledger } from "./ledger.ts";
import { parseJobLabels } from "./ledger.ts";
import { nextCronSlot, parseCron, type Schedule } from "./viewer/schedule-core.ts";
import { parentExpandedIds } from "./schedule-expand.ts";
import { runIsSettled } from "./schedule-runs.ts";
import { wasDropped } from "./ledger.ts";
import { advanceSelfReview, isSelfReviewRun, SELF_REVIEW_SKILL, selfReviewRole } from "./schedule-self-review.ts";
import { nativeRunOf } from "./schedule-native.ts";
import { advanceFanout, isFanoutGate, isFanoutRun } from "./schedule-fanout.ts";
import { type AdvanceResult, formatAdvance } from "./pipeline.ts";

export const RUNNER_DELIVERIES: readonly string[] = ["answer", "board", "local"];
const SCHEDULE_LABEL = "schedule:";
const REFUSED = "dispatch refused";

/** A scheduled job the runner dispatches and tears down itself (never cp_next's); a parent-expanded schedule's jobs (`expanded`) are the parent's. */
export function runnerOwns(job: { labels?: readonly string[] }, expanded: ReadonlySet<string> = new Set()): boolean {
	const labels = job.labels ?? [];
	const delivery = parseJobLabels(labels).delivery;
	const label = labels.find((entry) => entry.startsWith(SCHEDULE_LABEL));
	return label !== undefined && !expanded.has(label.slice(SCHEDULE_LABEL.length)) && delivery !== undefined && RUNNER_DELIVERIES.includes(delivery);
}

const scheduleIdOf = (job: Job): string | undefined => job.labels.find((label) => label.startsWith(SCHEDULE_LABEL))?.slice(SCHEDULE_LABEL.length);

export interface RunnerPorts {
	dispatch: (request: { jobId: string; task?: string; wallClockSeconds?: number }) => Promise<unknown>;
	tearDown: (jobId: string) => Promise<{ torn_down: boolean; failure?: { message: string } }>;
	/** The recorded intake outcome of a reported run (idempotent `intake.intake`: `already`, no second onReported). */
	recorded: (jobId: string) => Promise<IntakeResult>;
	/** The parent's ordinary envelope wake-up: the fallback whenever the runner does not finish a run itself. */
	wake: (result: IntakeResult) => void;
	ledger: () => Ledger;
	fleetJobs: () => readonly FleetRecord[];
	schedules: () => readonly Schedule[];
	now: () => Date;
	log: (line: string) => void;
	runs?: import("./schedule-runs.ts").ScheduleRunStore;
	/** A native pipeline anchor's in-code advance (#444); `state` is undefined when the job started no pipeline. */
	pipeline?: { state: (researchId: string) => string | undefined; advance: (researchId: string) => Promise<AdvanceResult>; handBack: (result: AdvanceResult) => void };
	/** Wakes the parent with text (an advance that needs a human); absent, the envelope wake is the fallback. */
	notify?: (text: string, details: Record<string, unknown>) => void;
	/** Registered but archived projects: a fan-out target there is skipped and named. */
	archivedProjects?: () => readonly string[];
}

/** A teardown-shaped outcome on a runner-owned job; anything else (hold, escalate, an escalation raised) is the parent's. */
function teardownShaped(result: IntakeResult): boolean {
	return result.accepted && (result.next === "teardown" || result.next === "answer") && result.escalation_id === undefined;
}

export class ScheduleRunner {
	readonly #ports: RunnerPorts;
	readonly #inflight = new Set<string>();
	readonly #noted = new Set<string>();
	/** Runs this process already finished or handed to the parent: never torn down or woken twice. */
	readonly #handled = new Set<string>();
	#swept = false;
	/** One self-review advance at a time per run: a fire, an envelope and a tick never interleave their writes. */
	readonly #advancing = new Map<string, Promise<void>>();
	readonly #pipelineAdvancing = new Map<string, Promise<boolean>>();

	constructor(ports: RunnerPorts) {
		this.#ports = ports;
	}

	/** A fired event: dispatch its job now, or drive a native self-review or fan-out run in code. Never throws. */
	async onFired(event: { schedule_id: string; job_id?: string; run_id?: string; skill?: string; native?: boolean; fanout?: boolean }): Promise<void> {
		if (event.native && (event.skill === SELF_REVIEW_SKILL || event.fanout) && event.run_id) return this.#advance(event.run_id);
		if (!event.job_id) return;
		const schedule = this.#ports.schedules().find((entry) => entry.id === event.schedule_id);
		if (!schedule) return this.#ports.log(`schedule runner: ${event.schedule_id} is gone; ${event.job_id} is dropped on the next tick`);
		await this.#dispatch(event.job_id, schedule.job.script_path !== undefined ? {} : { task: schedule.job.description ?? schedule.job.title });
	}

	/** Serialized per run; a fault is logged and the next event or tick retries the same idempotent step. */
	#advance(runId: string): Promise<void> {
		const runs = this.#ports.runs;
		if (!runs?.active) return Promise.resolve();
		const step = async (): Promise<void> => {
			try {
				const ports = {
					runs, ledger: this.#ports.ledger(), fleetJobs: this.#ports.fleetJobs, now: this.#ports.now,
					dispatch: ({ jobId, ...request }: { jobId: string; task: string; wallClockSeconds: number }) => this.#dispatch(jobId, request),
					scheduleIds: () => this.#ports.schedules().map((schedule) => schedule.id), archivedProjects: () => this.#ports.archivedProjects?.() ?? [],
					notify: (text: string, details: Record<string, unknown>) => this.#ports.notify ? this.#ports.notify(text, details) : this.#ports.log(text),
				};
				await advanceSelfReview(ports, runId);
				await advanceFanout(ports, runId);
			} catch (error) {
				this.#ports.log(`schedule runner: run ${runId} did not advance: ${(error as Error).message}`);
			}
		};
		const next = (this.#advancing.get(runId) ?? Promise.resolve()).then(step);
		this.#advancing.set(runId, next);
		void next.then(() => { if (this.#advancing.get(runId) === next) this.#advancing.delete(runId); });
		return next;
	}

	/** The run of a code-owned member: a self-review role or a fan-out gate. */
	#codeRunOf(jobId: string): string | undefined {
		try {
			const run = this.#ports.runs?.active ? this.#ports.runs.runOfJob(jobId) : undefined;
			return selfReviewRole(run, jobId) || isFanoutGate(run, jobId) ? run!.id : undefined;
		} catch {
			return undefined; // unreadable runs: the parent's to see
		}
	}

	/** Each tick: retry every open runner-owned job with no fleet record, or drop it once its next slot has come. */
	async retryPending(): Promise<void> {
		const ledger = this.#ports.ledger();
		const inFleet = new Set(this.#ports.fleetJobs().map((record) => record.job_id));
		const now = this.#ports.now();
		const expanded = parentExpandedIds(this.#ports.schedules());
		for (const job of ledger.read().jobs) {
			if (job.status !== "open" || !runnerOwns(job, expanded) || inFleet.has(job.id) || this.#inflight.has(job.id) || this.#codeRunOf(job.id)) continue;
			const id = scheduleIdOf(job);
			const schedule = this.#ports.schedules().find((entry) => entry.id === id);
			const next = schedule ? nextSlot(schedule, new Date(job.created_at)) : undefined;
			const stale = !schedule ? `schedule ${id} is gone` : !schedule.enabled ? `schedule ${id} is disabled` : next && next <= now ? "not dispatched before the next slot" : undefined;
			if (!stale) {
				await this.#dispatch(job.id, schedule!.job.script_path !== undefined ? {} : { task: schedule!.job.description ?? schedule!.job.title });
				continue;
			}
			const last = [...job.comments].reverse().find((comment) => comment.text.startsWith(REFUSED))?.text;
			try {
				await ledger.drop(job.id, `${stale}${last ? `: ${last}` : ""}`.slice(0, 1900));
				this.#ports.log(`schedule runner: dropped ${job.id} (${stale})`);
			} catch (error) {
				this.#ports.log(`schedule runner: could not drop ${job.id}: ${(error as Error).message}`);
			}
		}
		for (const run of this.#ports.runs?.active ? this.#ports.runs.runs() : []) {
			if (run.phase !== "closed" && (isSelfReviewRun(run) || isFanoutRun(run))) await this.#advance(run.id);
		}
		await this.#closeSettledRuns();
	}

	async #closeSettledRuns(): Promise<void> {
		const runs = this.#ports.runs;
		if (!runs?.active) return;
		const jobs = this.#ports.ledger().read().jobs;
		for (const run of runs.runs().filter((row) => row.phase !== "closed")) {
			if (runIsSettled(run, jobs)) await runs.closeRun(run.id, jobs.some((job) => run.members.some((member) => member.job_id === job.id) && wasDropped(job)) ? "partial" : "completed", this.#ports.now().toISOString().replace(/\.\d{3}Z$/, "Z"));
		}
	}
	/** Whether a fresh envelope is the runner's to tear down (the rest wake the parent as before). */
	claims(result: IntakeResult): boolean {
		return !result.already && this.#claimable(result) && this.#owns(result.job_id);
	}

	/** Whether a fresh `advance` envelope is a native scheduled pipeline's anchor, advanced here in code (#444). */
	claimsPipeline(result: IntakeResult): boolean {
		return !result.already && result.accepted && result.next === "advance" && this.#nativePipelineAnchor(result.job_id);
	}

	#nativePipelineAnchor(jobId: string): boolean {
		return this.#nativePipelineState(jobId) !== undefined;
	}

	/** A native run anchor's pipeline state; undefined for any other job or an unreadable store (the parent's to see). */
	#nativePipelineState(jobId: string): string | undefined {
		try {
			return nativeRunOf(this.#ports.runs, jobId)?.anchor_job_id === jobId ? this.#ports.pipeline?.state(jobId) : undefined;
		} catch {
			return undefined;
		}
	}

	/**
	 * Advance a claimed pipeline anchor once (serialized per research id). `wait`/`done` wake nobody; `authorize`/`surface`
	 * notify the parent with the advance text; a throw sends the envelope wake. Returns whether nobody needed waking.
	 */
	onPipelineReported(result: IntakeResult): Promise<boolean> {
		const id = result.job_id, pipeline = this.#ports.pipeline;
		this.#handled.add(id);
		if (!pipeline) return Promise.resolve(false);
		const step = async (): Promise<boolean> => {
			try {
				const advanced = await pipeline.advance(id);
				if (advanced.pending) pipeline.handBack(advanced);
				this.#ports.log(`schedule runner: pipeline ${id} advanced in code → ${advanced.next} (${advanced.state})`);
				if (advanced.next !== "authorize" && advanced.next !== "surface") return true;
				if (this.#ports.notify) this.#ports.notify(formatAdvance(advanced), { ...advanced });
				else this.#ports.wake(result);
			} catch (error) {
				this.#ports.log(`schedule runner: pipeline ${id} did not advance: ${(error as Error).message}; waking the parent`);
				this.#ports.wake(result);
			}
			return false;
		};
		const next = (this.#pipelineAdvancing.get(id) ?? Promise.resolve(true)).then(step);
		this.#pipelineAdvancing.set(id, next);
		void next.then(() => { if (this.#pipelineAdvancing.get(id) === next) this.#pipelineAdvancing.delete(id); });
		return next;
	}

	/** A recipe member is the runner's only on a done envelope: a blocked or failed one is the parent's exception. */
	#claimable(result: IntakeResult): boolean {
		return teardownShaped(result) && (result.status === "done" || !this.#codeRunOf(result.job_id));
	}

	/**
	 * Tear a claimed run down. On a refusal or a throw the parent gets the
	 * ordinary envelope wake instead, so no scheduled run ends silently; returns
	 * whether the run was torn down.
	 */
	async onReported(result: IntakeResult): Promise<boolean> {
		this.#handled.add(result.job_id);
		try {
			const outcome = await this.#ports.tearDown(result.job_id);
			if (outcome.torn_down) {
				const run = this.#codeRunOf(result.job_id);
				if (run) await this.#advance(run);
				await this.#closeSettledRuns();
				return true;
			}
			this.#ports.log(`schedule runner: teardown of ${result.job_id} refused: ${outcome.failure?.message ?? "not torn down"}; waking the parent`);
		} catch (error) {
			this.#ports.log(`schedule runner: teardown of ${result.job_id} failed: ${(error as Error).message}; waking the parent`);
		}
		this.#ports.wake(result);
		return false;
	}

	/**
	 * Once per process: finish runner-owned runs that reported while nobody was
	 * listening (a parent restart between intake and teardown). Each run's
	 * recorded intake outcome decides: teardown-shaped → tear down (wake on a
	 * refusal); anything else (escalate, an escalation raised) → the parent's wake.
	 */
	async sweepReported(): Promise<void> {
		if (this.#swept) return;
		this.#swept = true;
		for (const record of this.#ports.fleetJobs()) {
			if (record.phase !== "held" || !record.reported_at || this.#handled.has(record.job_id)) continue;
			// A native pipeline anchor that reported while no parent was up still owes its gate (#444).
			const unadvanced = this.#nativePipelineState(record.job_id) === "researching";
			if (!unadvanced && !this.#owns(record.job_id)) continue;
			let result: IntakeResult;
			try {
				result = await this.#ports.recorded(record.job_id);
			} catch (error) {
				const message = `schedule runner: could not read ${record.job_id}'s recorded envelope: ${(error as Error).message}`;
				this.#ports.log(message);
				result = { job_id: record.job_id, accepted: false, already: true, phase: record.phase, summary: message };
			}
			if (this.#handled.has(record.job_id)) continue; // a live onReported took it meanwhile
			if (unadvanced) {
				// Only a recorded `advance` is ours; anything else stays with the parent's own intake path.
				if (result.accepted && result.next === "advance") await this.onPipelineReported(result);
				continue;
			}
			if (this.#claimable(result)) await this.onReported(result);
			else {
				this.#handled.add(record.job_id);
				this.#ports.wake(result);
			}
		}
	}

	#owns(jobId: string): boolean {
		try {
			const job = this.#ports.ledger().read().jobs.find((entry) => entry.id === jobId);
			return (job !== undefined && runnerOwns(job, parentExpandedIds(this.#ports.schedules()))) || this.#codeRunOf(jobId) !== undefined;
		} catch {
			return false; // an unreadable ledger is the parent's to see
		}
	}

	async #dispatch(jobId: string, request: { task?: string; wallClockSeconds?: number }): Promise<void> {
		if (this.#inflight.has(jobId)) return;
		this.#inflight.add(jobId);
		try {
			await this.#ports.dispatch({ jobId, ...request });
		} catch (error) {
			const message = (error as Error).message;
			const key = `${jobId}|${message}`;
			if (this.#noted.has(key)) return;
			this.#noted.add(key);
			this.#ports.log(`schedule runner: ${REFUSED} for ${jobId}: ${message}`);
			try {
				await this.#ports.ledger().comment(jobId, `${REFUSED} ${this.#ports.now().toISOString()}: ${message}`.slice(0, 4000));
			} catch (noteError) {
				this.#ports.log(`schedule runner: could not note the refusal on ${jobId}: ${(noteError as Error).message}`);
			}
		} finally {
			this.#inflight.delete(jobId);
		}
	}
}

/** The slot after `after`: cron's next wall-clock slot, a watch's next interval. */
function nextSlot(schedule: Schedule, after: Date): Date | undefined {
	const trigger = schedule.trigger;
	if (trigger.type === "manual") return undefined;
	if (trigger.type === "watch") return new Date(after.getTime() + trigger.every_seconds * 1000);
	return nextCronSlot(parseCron(trigger.cron), trigger.tz, after);
}
