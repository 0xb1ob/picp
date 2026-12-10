/**
 * Saved schedules (Lane X, Pier 1.5): a cron line with a time zone, a watch
 * script run every N seconds, or a manual trigger no tick fires (Run now only). A fire does exactly one thing — it records a
 * normal ledger job under a run of the schedule's active native policy revision (docs/contracts.md; no grant is
 * minted, and a schedule without an active native revision does not fire). Dispatch is never
 * here: answer/board/local fires are dispatched and torn down by the schedule
 * runner (src/schedule-runner.ts) through the ordinary `CommandPost.dispatch`,
 * pr/pipeline fires stay `cp_next`/`cp_dispatch`'s — so job caps, dispatch
 * parallelism, risk gates and review apply either way. Nothing here spawns a worker.
 *
 * It runs only while a parent holds the home: the extension ticks it on a timer
 * after `session_start`; the supervised parent (docs/service.md) is that host.
 * A parent that was down misses slots; its first tick catches each schedule up
 * once (the latest missed slot, never a backlog) and stamps the job "missed
 * <time>". This module takes its clock and its ports as arguments and knows
 * nothing about pi.
 */

import { createHash, randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isoTimestamp, isSafeScriptPath, LAYOUT, type Delivery, type JobKind } from "./contracts.ts";
import { atomicWriteJson, queued } from "./json-store.ts";
import { assertScriptIntake, type Ledger } from "./ledger.ts";
import type { MandateStore, MandateUsageJob } from "./mandate.ts";
import { type MintContext, parallelismNote, prReviewLines, type Refusal, refused, withSkillJobFloor } from "./schedule-grant.ts";
import { assertTimeZone, type GrantTemplate, latestCronSlot, localMinuteKey, orgReviewConfig, parseCron, readScheduleFile, type Schedule, SCHEDULE_SCHEMA_VERSION, SCHEDULE_SKILL_ANCHOR, SCHEDULE_SKILLS, scheduleFileErrors, SchedulerError } from "./viewer/schedule-core.ts";
import { parsePrUrl } from "./ci-watch.ts";
import { verifiedRunNowClick } from "./schedule-control.ts";
import { resolveScriptFile, scriptEnv } from "./script-runner.ts";
import { RUNNER_DELIVERIES } from "./schedule-runner.ts";
import type { ScheduleRunStore } from "./schedule-runs.ts";
import { changePolicy, policySchedule, type PolicyAction } from "./schedule-run-fire.ts";
import { isNativePolicy, type NativeSchedulePolicy, type RunDefaults, type RunOverrides, type SchedulePolicy } from "./viewer/schedule-policy.ts";
import { nativeAddPolicy, type NativeAddLimits } from "./schedule-native-add.ts";
import { formatNativeEvent, nativeStart } from "./schedule-native.ts";
import { nativeMigrationReason } from "./schedule-native-migration.ts";
import { effectivePolicyBounds } from "./schedule-policy.ts";
import { loadRoutingConfig } from "./routing.ts";
import { knobMs } from "./timer-knobs.ts";

import { policyImportBackups } from "./schedule-migrations.ts";
export { assertTimeZone, type CronSpec, latestCronSlot, nextCronSlot, ORG_REVIEW_MAX_REVIEWERS, orgReviewConfig, type OrgReviewConfig, orgReviewMaxReviewers, parseCron, readScheduleFile, type Schedule, SCHEDULE_SKILLS, scheduleFileErrors, SchedulerError } from "./viewer/schedule-core.ts";

export const SCHEDULER_TICK_MS = 30_000;
/** `CP_SCHEDULER_TICK_SECONDS` (default 30): how often the parent host ticks the scheduler and the schedule runner. */
export function schedulerTickMs(env: NodeJS.ProcessEnv = process.env): number {
	return knobMs("CP_SCHEDULER_TICK_SECONDS", SCHEDULER_TICK_MS, env);
}
const WATCH_TIMEOUT_CAP_S = 600;
/** How far back a cron checkpoint survives a clock set back; also the DST fall-back repeat window. */
const CLOCK_BACK_BOUND_MS = 2 * 3_600_000;

// ---------------------------------------------------------------------------
// Store and tick
// ---------------------------------------------------------------------------

export interface ScheduleInput {
	name: string;
	project: string;
	/** The operator's action and per-run caps: the add saves and activates native revision 1. */
	native: { action: PolicyAction; limits: NativeAddLimits; run_defaults?: RunDefaults; fanout?: NativeSchedulePolicy["fanout"] };
	cron?: string;
	tz?: string;
	watch_script?: string;
	every_seconds?: number;
	on?: "exit0" | "changed";
	title: string;
	kind: JobKind;
	delivery: Delivery;
	description?: string;
	script_path?: string;
	/** A manual schedule: never fires on a tick, only on Run now. */
	manual?: true;
	/** manual only: the fire records a deferred anchor and wakes the parent to expand it with this skill. */
	skill?: string;
}

export interface WatchRun { code: number | null; stdout: string }

export interface SchedulerPorts {
	home: string;
	ledger: () => Ledger;
	mandates: MandateStore;
	runs?: ScheduleRunStore;
	/** The fleet, for the mandate sweep (caps, expiry) before a fire. */
	usageJobs: () => readonly MandateUsageJob[];
	/** The project's canonical clone: where a watch script runs. */
	cloneOf: (project: string) => string;
	now?: () => Date;
	/** When this parent came up; a slot before it was missed. Defaults to construction time. */
	startedAt?: Date;
	/** Registered but archived projects (the registry's `archivedNames`): refused at add and at every fire. */
	archivedProjects?: () => readonly string[];
	runWatch?: (cwd: string, scriptPath: string, timeoutMs: number) => Promise<WatchRun>;
	/** Every fire's live inputs (defaults, project override, token ceiling); absent or throwing refuses the fire. */
	mintContext?: (project: string) => MintContext | Refusal;
	/** The project's GitHub `owner/repo` (its registered clone_url): where a cp-pr-review schedule's PRs must live. Absent or undefined refuses it. */
	repoOf?: (project: string) => string | undefined;
	/** The pid whose `claimed` line a dashboard Run now must carry to be a verified click; default `process.pid`, as ScheduleControl's. */
	controlPid?: number;
}

/** What `cp_schedule update` may change on a schedule's job; trigger, project and grant stay (`move` retargets the grant). */
export interface ScheduleJobPatch { skill?: string; description?: string; title?: string; kind?: JobKind; delivery?: Delivery }

/** A cp-pr-review schedule reviews at most this many PRs per fire (one `pr:` line each). */
export const PR_REVIEW_MAX_TARGETS = 20;

/**
 * A cp-pr-review schedule's targets: every description line starting `pr:` must be exactly
 * `pr: https://github.com/<owner>/<repo>/pull/<n>` in `repo` (the project's own `owner/repo`), 1-20 distinct. Throws naming the first fault.
 */
export function prReviewTargets(description: string, repo: string | undefined): string[] {
	if (!repo) throw new SchedulerError("cp-pr-review needs the project's GitHub repo: its registered clone_url is not a github.com remote (or this host does not wire it)");
	const urls = prReviewLines(description);
	if (urls.length < 1 || urls.length > PR_REVIEW_MAX_TARGETS) throw new SchedulerError(`cp-pr-review needs 1-${PR_REVIEW_MAX_TARGETS} description lines "pr: https://github.com/${repo}/pull/<n>"; found ${urls.length}`);
	for (const url of urls) {
		const pr = parsePrUrl(url);
		if (!pr || url !== `https://github.com/${pr.owner}/${pr.repo}/pull/${pr.number}`) throw new SchedulerError(`cp-pr-review: ${JSON.stringify(url)} is not a PR url (https://github.com/<owner>/<repo>/pull/<n>)`);
		if (`${pr.owner}/${pr.repo}`.toLowerCase() !== repo.toLowerCase()) throw new SchedulerError(`cp-pr-review: ${url} is not in the project's repo ${repo}; only its own PRs are reviewed`);
	}
	const dupe = urls.find((url, i) => urls.indexOf(url) !== i);
	if (dupe) throw new SchedulerError(`cp-pr-review: ${dupe} is listed twice`);
	return urls;
}

export interface ScheduleEvent {
	schedule_id: string;
	name: string;
	project: string;
	mandate_id?: string;
	outcome: "fired" | "skipped";
	reason: string;
	job_id?: string;
	run_id?: string;
	/** The fired job's delivery: answer/board/local fires are the schedule runner's to dispatch. */
	delivery?: Delivery;
	missed_at?: string;
	/** Run now: the dashboard request id (cp-hhuf P6) or the cp_schedule tool call id. */
	manual?: string;
	/** Which run now: the dashboard's authenticated click or cp_schedule run_now with a verified operator quote. */
	manual_via?: FireTrigger["via"];
	/** A parent-expanded run (manual + skill): `job_id` is a deferred anchor the parent expands with this skill. */
	skill?: string;
	/** A native run's start key was already accepted: the original run, nothing new dispatched. */
	replayed?: boolean;
	/** Started under a native policy: the saved revision authorized it, nothing was asked. */
	native?: boolean;
	/** A native multi-project run: the schedule runner drives its gate and fan-out in code. */
	fanout?: boolean;
}

/**
 * Who asked for a run now: the dashboard's authenticated click (tailnet, schedule token, Origin, 120 s age), or
 * `cp_schedule run_now` by the parent holding the lock. The saved native revision authorizes either; no quote is read.
 */
export type FireTrigger =
	| { via: "dashboard"; request_id: string; peer: string | null; revision?: number; overrides?: RunOverrides }
	| { via: "cp_schedule"; tool_call_id: string; revision?: number; overrides?: RunOverrides };

/** Tracked file only (the X1 script rules), in the canonical clone, with the script runner's bare environment. */
export async function runWatchScript(cwd: string, scriptPath: string, timeoutMs: number): Promise<WatchRun> {
	const file = await resolveScriptFile(cwd, scriptPath);
	return new Promise((resolve) => {
		execFile("/bin/sh", [file], { cwd, env: scriptEnv(cwd), timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 1024 * 1024 }, (error, stdout) => {
			resolve({ code: error ? (typeof error.code === "number" ? error.code : null) : 0, stdout: String(stdout) });
		});
	});
}


const minuteIso = (at: Date): string => `${at.toISOString().slice(0, 16)}Z`;

const archivedRefusal = (project: string, prefix?: string): string => `${prefix ? `${prefix}: ` : ""}archived project ${project} — unarchive with cp_project unarchive first`;

/** A derived template's notes, then its job-cap raise, then (cp-org-pr-review) its parallelism note: never applied silently. */
const templateNotes = (notes: readonly string[], floored: { template: GrantTemplate; note?: string }, job: Schedule["job"]): string[] =>
	[...notes, floored.note, parallelismNote(floored.template, job)].filter((note): note is string => note !== undefined);

/** Why a schedule without an active native revision does not fire: the migration's saved reason, else needs setup. */
const notNative = (schedule: Schedule): string =>
	nativeMigrationReason(schedule) ?? `schedule ${schedule.id} has no active native policy (needs setup: save or adopt a native revision); no fire mints a grant`;

export class Scheduler {
	readonly file: string;
	readonly #ports: SchedulerPorts;
	readonly #startedAt: Date;
	#running = false;
	#lane: Promise<unknown> = Promise.resolve();

	constructor(ports: SchedulerPorts) {
		this.#ports = ports;
		this.file = join(ports.home, LAYOUT.state, "schedules.json");
		this.#startedAt = ports.startedAt ?? this.#now();
	}

	#now(): Date {
		return (this.#ports.now ?? (() => new Date()))();
	}

	list(): Schedule[] {
		return readScheduleFile(this.file).map(s=>policySchedule(s,this.#ports.runs?.openRun(s.id)?.policy ?? this.#ports.runs?.activePolicy(s.id)));
	}

	#mutate<T>(fn: (schedules: Schedule[]) => T): Promise<T> {
		return queued(this.file, async () => {
			if (existsSync(this.file) && JSON.parse(readFileSync(this.file, "utf8")).schema_version === 1) policyImportBackups(this.#ports.home, this.#ports.mandates, this.#now());
			const schedules = readScheduleFile(this.file);
			const out = fn(schedules);
			const doc = { schema_version: SCHEDULE_SCHEMA_VERSION, schedules };
			const errors = scheduleFileErrors(doc);
			if (errors.length) throw new SchedulerError(`refusing to write an invalid schedule:\n  ${errors.join("\n  ")}`);
			atomicWriteJson(this.file, doc);
			return out;
		});
	}

	/** Every add is native: the operator's action saves and activates revision 1; no seed grant is read or minted. */
	async add(input: ScheduleInput): Promise<Schedule> {
		const cron = input.cron !== undefined;
		const manual = input.manual === true;
		if ([cron, input.watch_script !== undefined, manual].filter(Boolean).length !== 1) throw new SchedulerError("a schedule is exactly one of cron (cron + tz), watch (watch_script + every_seconds + on) or manual (manual:true, Run now only)");
		this.#validateSkill(input, manual, input.project);
		if (cron) {
			parseCron(input.cron as string);
			if (!input.tz) throw new SchedulerError("a cron schedule needs tz (an IANA time zone, e.g. UTC)");
			assertTimeZone(input.tz);
		} else if (!manual) {
			if (!isSafeScriptPath(input.watch_script as string)) throw new SchedulerError(`unsafe watch script path ${JSON.stringify(input.watch_script)}`);
			if (!input.every_seconds || !input.on) throw new SchedulerError("a watch schedule needs every_seconds (30-86400) and on (exit0 | changed)");
		}
		assertScriptIntake({ kind: input.kind, delivery: input.delivery, ...(input.script_path !== undefined ? { scriptPath: input.script_path } : {}) });
		// The home rule (listed in fanout.projects) is the policy validator's; each listed project is checked as the home is.
		for (const project of new Set([input.project, ...(input.native?.fanout?.projects ?? [])])) this.#assertProject(project, "cp_schedule add refused", project !== input.project);
		const now = this.#now();
		const job: Schedule["job"] = {
			title: input.title.trim(), kind: input.kind, delivery: input.delivery,
			...(input.description ? { description: input.description } : {}),
			...(input.script_path !== undefined ? { script_path: input.script_path } : {}),
			...(input.skill ? { skill: input.skill as (typeof SCHEDULE_SKILLS)[number] } : {}),
		};
		const trigger: Schedule["trigger"] = manual
			? { type: "manual" }
			: cron
				? { type: "cron", cron: (input.cron as string).trim(), tz: input.tz as string }
				: { type: "watch", script_path: input.watch_script as string, every_seconds: input.every_seconds as number, on: input.on as "exit0" | "changed" };
		const base = { id: `sch-${randomBytes(3).toString("hex")}`, name: input.name.trim(), project: input.project, trigger, job, enabled: true, created_at: now.toISOString() };
		return this.#nativeAdd(base, input.native, now);
	}

	/** Registered and not archived; `bounds`: live policy bounds must resolve too (a listed non-home project). */
	#assertProject(project: string, prefix: string, bounds: boolean): void {
		const known = this.#ports.ledger().knownProjects;
		if (known && !known.includes(project)) throw new SchedulerError(`unknown project ${JSON.stringify(project)}; known: ${known.join(", ") || "(none)"}`);
		if (this.#ports.archivedProjects?.().includes(project)) throw new SchedulerError(archivedRefusal(project, prefix));
		const context = bounds ? this.#ports.mintContext?.(project) ?? { refusal: "live policy bounds are not wired" } : undefined;
		if (context && refused(context)) throw new SchedulerError(`${prefix}: project ${project}: ${context.refusal}`);
	}

	/** Native add, in the fire lane: schedule written, then revision 1 saved and activated; a failed save removes it. */
	#nativeAdd(schedule: Schedule, native: ScheduleInput["native"], now: Date): Promise<Schedule> {
		return this.#serial(async () => {
			const runs = this.#ports.runs;
			if (!native || !runs?.active) throw new SchedulerError("cp_schedule add needs the operator's quote and an active schedule run store");
			const taken = (schedules: readonly Schedule[]) => { if (schedules.some((entry) => entry.name === schedule.name && entry.project === schedule.project)) throw new SchedulerError(`project ${schedule.project} already has a schedule named ${JSON.stringify(schedule.name)}`); };
			taken(this.list()); let context: MintContext | Refusal;
			try { context = this.#ports.mintContext?.(schedule.project) ?? { refusal: "live policy bounds are not wired" }; } catch (error) { context = { refusal: `live policy bounds unreadable (${(error as Error).message})` }; }
			const policy = refused(context) ? context : nativeAddPolicy({ schedule, limits: native.limits, ...(native.run_defaults ? { run_defaults: native.run_defaults } : {}), ...(native.fanout ? { fanout: native.fanout } : {}), context, action: native.action, now });
			if (refused(policy)) throw new SchedulerError(`cp_schedule add refused: ${policy.refusal}`);
			await this.#mutate((schedules) => { taken(schedules); schedules.push(schedule); });
			try { await runs.savePolicyRevision(policy, { at: isoTimestamp(now), provenance: policy.provenance }); } catch (error) { await this.#mutate((schedules) => { const at = schedules.findIndex((entry) => entry.id === schedule.id); if (at >= 0) schedules.splice(at, 1); }); throw error; }
			return schedule;
		});
	}

	/**
	 * A schedule's current grant is revoked with it (in-flight workers are not killed) unless another schedule still
	 * names it; `note` says so. Other grants are never touched. Serialized with fires, so a fire never mints for a
	 * schedule being removed.
	 */
	remove(id: string): Promise<{ schedule: Schedule; note: string }> {
		return this.#serial(() => this.#removeOnce(id));
	}

	async #removeOnce(id: string): Promise<{ schedule: Schedule; note: string }> {
		let named: (string | undefined)[] = [];
		const schedule = await this.#mutate((schedules) => {
			const index = schedules.findIndex((entry) => entry.id === id);
			if (index < 0) throw new SchedulerError(`no schedule ${id}`);
			const removed = schedules.splice(index, 1)[0] as Schedule;
			named = schedules.map((entry) => entry.mandate_id);
			return removed;
		});
		if (!schedule.grant_template) return { schedule, note: "" };
		return { schedule, note: this.#retire(schedule.mandate_id, named) };
	}

	/** Revokes a schedule's former pointer when it is active or paused and no schedule (`named`) still names it. */
	#retire(id: string | undefined, named: readonly (string | undefined)[]): string {
		if (!id) return "";
		if (named.includes(id)) return `; its grant ${id} is still named by another schedule, not revoked`;
		const grant = this.#ports.mandates.list().find((entry) => entry.id === id);
		if (grant?.status !== "active" && grant?.status !== "paused") return `; its grant ${id} is ${grant?.status ?? "missing"}, nothing to revoke`;
		this.#ports.mandates.revoke(grant.id, { by: "system" });
		return `; revoked its grant ${grant.id} (in-flight workers were not killed)`;
	}

	/** The first production policy writer; every operation shares the fire lane. */
	savePolicy(id: string, draft: SchedulePolicy, action: PolicyAction, base: number): Promise<import("./viewer/schedule-run-core.ts").PolicyRecord> {
		return this.#policy("save", id, action, base, draft);
	}
	activatePolicy(id: string, action: PolicyAction, revision: number): Promise<import("./viewer/schedule-run-core.ts").PolicyRecord> {
		return this.#policy("adopt", id, action, revision);
	}
	deactivatePolicy(id: string, action: PolicyAction): Promise<import("./viewer/schedule-run-core.ts").PolicyRecord> {
		return this.#policy("deactivate", id, action);
	}
	/**
	 * `cp_schedule projects`: edits a native schedule's fan-out list in place; a single-project one converts. Adding a
	 * project (so any conversion) needs a fresh operator quote, removing one does not; the validator keeps the home listed.
	 */
	setProjects(id: string, projects: string[], action: PolicyAction, base: number): Promise<import("./viewer/schedule-run-core.ts").PolicyRecord> {
		const active = this.#ports.runs?.activePolicy(id);
		if (!isNativePolicy(active)) throw new SchedulerError(`cp_schedule projects refused: schedule ${id} has no active native policy`);
		const added = projects.filter((project) => !(active.fanout?.projects ?? [active.project]).includes(project));
		const narrowing = added.length === 0 && active.fanout !== undefined;
		if (!narrowing && !action.provenance.quote_sha) throw new SchedulerError(`cp_schedule projects refused: ${active.fanout ? `adding ${added.join(", ")}` : "converting a single-project schedule"} needs a fresh operator quote naming the schedule`);
		for (const project of added) this.#assertProject(project, "cp_schedule projects refused", project !== active.project);
		return this.#policy("save", id, action, base, { ...structuredClone(active), fanout: { ...active.fanout, projects } }, narrowing);
	}
	#policy(op: "save" | "adopt" | "deactivate", id: string, action: PolicyAction, base?: number, draft?: SchedulePolicy, narrowing = false): Promise<import("./viewer/schedule-run-core.ts").PolicyRecord> {
		return this.#serial(async () => {
			const schedule = this.list().find(s => s.id === id), runs = this.#ports.runs;
			if (!schedule || !runs?.active) throw new SchedulerError(`no schedule or active policy store for ${id}`);
			if (action.provenance.channel === "dashboard") {
				const click = verifiedRunNowClick(dirname(this.file), action.provenance.request_id ?? "", id, this.#ports.controlPid ?? process.pid, op === "save" ? "save_policy" : op === "adopt" ? "adopt" : "deactivate");
				if (!click.ok) throw new SchedulerError(`policy action unauthenticated: ${click.why}`);
			} else if (action.provenance.channel !== "cp_schedule" || (!action.provenance.quote_sha && !narrowing) || !action.provenance.tool_call_id) throw new SchedulerError("policy action requires an authenticated operator action");
			const context = op === "deactivate" ? undefined : this.#ports.mintContext?.(schedule.project) ?? { refusal: "live policy bounds are not wired" };
			if (context && refused(context)) throw new SchedulerError(context.refusal);
			const record = await changePolicy({ op, schedule, runs, ledger: this.#ports.ledger(), mandates: this.#ports.mandates, context, action, now: this.#now(), base, draft,
				validate: s => { this.#validateSkill(s.job, s.trigger.type === "manual", s.project); assertScriptIntake({kind:s.job.kind,delivery:s.job.delivery,...(s.job.script_path ? {scriptPath:s.job.script_path} : {})}); } });
			if (op === "deactivate") return record;
			this.#retire(schedule.mandate_id, this.list().filter(s => s.id !== id).map(s => s.mandate_id));
			// A native save or adopt leaves no standing grant authority behind (a migration-skipped schedule included).
			if (schedule.mandate_id || schedule.grant_template || nativeMigrationReason(schedule)) await this.#mutate((schedules) => {
				const entry = schedules.find((candidate) => candidate.id === id);
				if (!entry) return;
				delete entry.mandate_id; delete entry.grant_template;
				if (nativeMigrationReason(entry)) delete entry.last_skip;
			});
			return record;
		});
	}


	/** Add's skill rules, shared with `update`: a known skill, a manual trigger, the anchor's kind/delivery, no script, valid targets. */
	#validateSkill(job: { kind: JobKind; delivery: Delivery; description?: string; script_path?: string; skill?: string }, manual: boolean, project: string): void {
		if (job.skill === undefined) return;
		if (!(SCHEDULE_SKILLS as readonly string[]).includes(job.skill)) throw new SchedulerError(`unknown skill ${JSON.stringify(job.skill)}; known: ${SCHEDULE_SKILLS.join(", ")}`);
		const anchor = SCHEDULE_SKILL_ANCHOR[job.skill as (typeof SCHEDULE_SKILLS)[number]];
		if (!manual || job.kind !== anchor.kind || job.delivery !== anchor.delivery || job.script_path !== undefined) throw new SchedulerError(`skill needs a manual schedule with kind ${anchor.kind}, delivery ${anchor.delivery} and no script_path`);
		if (job.skill === "cp-pr-review") prReviewTargets(job.description ?? "", this.#ports.repoOf?.(project));
		else if (job.skill === "cp-org-pr-review") orgReviewConfig(job.description ?? "");
	}

	/**
	 * `cp_schedule update`: changes the job's skill, description, title, kind or delivery under add's rules
	 * (`#validateSkill`, the script intake), in the fire lane. Refused while a run is open (any `schedule:<id>` job not
	 * closed), when the template excludes the kind, or when the seed holds a risk:high pre-approval and the result is no
	 * cp-org-pr-review schedule. A skill's job-cap floor is raised and named, never lowered. Trigger, project, grant and
	 * history stay; a skill is never cleared here (remove and re-add).
	 */
	update(id: string, patch: ScheduleJobPatch): Promise<{ schedule: Schedule; notes: string[] }> {
		return this.#serial(async () => {
			const given = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)) as ScheduleJobPatch;
			if (Object.keys(given).length === 0) throw new SchedulerError("cp_schedule update needs at least one of skill, description, title, kind, delivery");
			const found = this.list().find((entry) => entry.id === id);
			if (!found) throw new SchedulerError(`no schedule ${id}`);
			if (this.#ports.runs?.activePolicy(id)) throw new SchedulerError("use save_policy to update an activated schedule");
			const open = await this.#ports.ledger().list({ labels: [`schedule:${id}`] });
			if (open.length) throw new SchedulerError(`schedule ${id} has an open run (${open.map((job) => job.id).join(", ")}); update it once every job of that run is closed`);
			const job = { ...found.job, ...given, ...(given.title !== undefined ? { title: given.title.trim() } : {}) } as Schedule["job"];
			this.#validateSkill(job, found.trigger.type === "manual", found.project);
			assertScriptIntake({ kind: job.kind, delivery: job.delivery, ...(job.script_path !== undefined ? { scriptPath: job.script_path } : {}) });
			const template = found.grant_template;
			if (template?.exclusions?.job_kinds?.includes(job.kind)) throw new SchedulerError(`cp_schedule update refused: the template of ${template.seed_mandate_id} excludes ${job.kind} jobs`);
			const seed = template ? this.#ports.mandates.list().find((entry) => entry.id === template.seed_mandate_id) : undefined;
			if (seed?.risk_preapproval && job.skill !== "cp-org-pr-review") throw new SchedulerError(`cp_schedule update refused: seed ${seed.id} carries a risk:high pre-approval, which only a cp-org-pr-review schedule may name; save a native policy in the editor instead`);
			const floored = template ? withSkillJobFloor(template, job) : undefined;
			const schedule = await this.#mutate((schedules) => {
				const entry = schedules.find((candidate) => candidate.id === id);
				if (!entry) throw new SchedulerError(`no schedule ${id}`);
				entry.job = job;
				if (floored) entry.grant_template = floored.template;
				return entry;
			});
			return { schedule, notes: floored ? templateNotes([], floored, job) : [] };
		});
	}

	/**
	 * Enable is refused unless the schedule's next fire could start (cp-hhuf P6: one rule for `cp_schedule enable` and
	 * the Schedules page): an active native revision whose bounds hold against the live home. Enabling a disabled cron
	 * schedule restarts slot evaluation at the enable time, so a slot that passed while it was disabled never fires.
	 */
	async setEnabled(id: string, enabled: boolean): Promise<Schedule> {
		if (!enabled) return this.#patch(id, { enabled }, true) as Promise<Schedule>;
		const schedule = this.list().find((entry) => entry.id === id);
		if (!schedule) throw new SchedulerError(`no schedule ${id}`);
		const now = this.#now();
		const policy = this.#ports.runs?.activePolicy(id);
		const context = isNativePolicy(policy) ? this.#ports.mintContext?.(schedule.project) ?? { refusal: "live policy bounds are not wired" } : undefined;
		const bounds = isNativePolicy(policy) && context ? (refused(context) ? context : effectivePolicyBounds(policy, context, schedule.project, policy.recipe.kind, now)) : undefined;
		const refusal = bounds ? (refused(bounds) ? bounds.refusal : undefined) : notNative(schedule);
		if (refusal) throw new SchedulerError(`enable ${id} refused: ${refusal}`);
		return this.#mutate((schedules) => {
			const found = schedules.find((entry) => entry.id === id);
			if (!found) throw new SchedulerError(`no schedule ${id}`);
			if (!found.enabled && found.trigger.type === "cron") {
				// Never rewinds: a checkpoint ahead of the clock (a clock set back) keeps the exactly-once guard.
				const previous = Date.parse(found.last_checked_at ?? found.created_at);
				found.last_checked_at = new Date(Math.max(previous, now.getTime())).toISOString();
			}
			found.enabled = true;
			return found;
		});
	}

	/**
	 * Run now (cp-hhuf P6): one manual fire under the same grant checks as a slot; never writes last_fire/last_skip.
	 * A string trigger is a dashboard request id with no peer (the pre-S2 signature).
	 */
	async fireNow(id: string, trigger: string | FireTrigger): Promise<ScheduleEvent> {
		const schedule = this.list().find((entry) => entry.id === id);
		if (!schedule) throw new SchedulerError(`no schedule ${id}`);
		if (!schedule.enabled) throw new SchedulerError(`schedule ${id} is disabled; enable it first`);
		const now = this.#now();
		const manual: FireTrigger = typeof trigger === "string" ? { via: "dashboard", request_id: trigger, peer: null } : trigger;
		return (await this.#fire(schedule, now, false, now, now, manual)) as ScheduleEvent;
	}

	#patch(id: string, patch: Partial<Schedule>, required = false): Promise<Schedule | undefined> {
		return this.#mutate((schedules) => {
			const found = schedules.find((entry) => entry.id === id);
			if (!found) {
				if (required) throw new SchedulerError(`no schedule ${id}`);
				return undefined; // removed mid-tick: nothing to record
			}
			Object.assign(found, patch);
			return found;
		});
	}

	/** One pass over every enabled schedule. Never overlaps itself; returns what happened, skips included. */
	async tick(): Promise<ScheduleEvent[]> {
		if (this.#running) return [];
		this.#running = true;
		try {
			const events: ScheduleEvent[] = [];
			const now = this.#now();
			for (const saved of this.list()) {
				const schedule = policySchedule(saved, this.#ports.runs?.activePolicy(saved.id));
				if (!schedule.enabled) continue;
				let event: ScheduleEvent | undefined;
				try {
					event = await this.#check(schedule, now);
				} catch (error) {
					event = await this.#skip(schedule, now, error instanceof Error ? error.message : String(error));
				}
				if (event) events.push(event);
			}
			return events;
		} finally {
			this.#running = false;
		}
	}

	async #check(schedule: Schedule, now: Date): Promise<ScheduleEvent | undefined> {
		const trigger = schedule.trigger;
		if (trigger.type === "manual") return undefined; // fires only on Run now; a tick writes nothing to it
		const checked = { last_checked_at: now.toISOString() };
		if (trigger.type === "cron") {
			// Exactly once per slot: a clock set back (up to CLOCK_BACK_BOUND_MS) never rewinds last_checked_at, so an already-fired slot is never found again.
			const previous = Date.parse(schedule.last_checked_at ?? schedule.created_at);
			if (previous - now.getTime() > CLOCK_BACK_BOUND_MS) {
				// ponytail: a checkpoint this far ahead is a corrected forward jump; restart from now so cron is silent at most CLOCK_BACK_BOUND_MS. A clock set back over the bound is an operational fault: slots it had fired may fire again, except the last one (checked below).
				await this.#patch(schedule.id, checked);
				return this.#skip(schedule, now, `last checked ${schedule.last_checked_at} is ahead of the clock by over ${CLOCK_BACK_BOUND_MS / 3_600_000} h; slot evaluation restarts from ${minuteIso(now)}`);
			}
			const lastSlot = schedule.last_fire ? new Date(schedule.last_fire.slot) : undefined;
			// previous >= lastSlot in normal flow; a future lastSlot (fired during a corrected forward jump) must not hold `after` there.
			const slot = latestCronSlot(parseCron(trigger.cron), trigger.tz, new Date(previous), now);
			await this.#patch(schedule.id, { last_checked_at: new Date(Math.max(previous, now.getTime())).toISOString() });
			if (!slot) return undefined;
			// The last fired slot again is refused. Its DST fall-back repeat (same local minute, within the bound) is refused only for a fixed hour field:
			// a wildcard or step hour (`*`, `*/2`, `1-23/2`) fires in both real hours of the repeated local hour, as classic cron does.
			const hourField = trigger.cron.trim().split(/\s+/)[1] ?? "";
			const fixedHour = !hourField.startsWith("*") && !hourField.includes("/");
			const sameMinute = lastSlot !== undefined && Math.abs(slot.getTime() - lastSlot.getTime()) < CLOCK_BACK_BOUND_MS && localMinuteKey(slot, trigger.tz) === localMinuteKey(lastSlot, trigger.tz);
			if (lastSlot && sameMinute && (fixedHour || slot.getTime() === lastSlot.getTime())) {
				return this.#skip(schedule, now, `fire at ${minuteIso(slot)} not recorded: it repeats the local minute of ${minuteIso(lastSlot)}, already fired`);
			}
			return this.#fire(schedule, slot, slot < this.#startedAt, now);
		}
		const due = schedule.last_checked_at ? Date.parse(schedule.last_checked_at) + trigger.every_seconds * 1000 : Date.parse(schedule.created_at);
		if (now.getTime() < due) return undefined;
		const run = await (this.#ports.runWatch ?? runWatchScript)(this.#ports.cloneOf(schedule.project), trigger.script_path, Math.min(trigger.every_seconds, WATCH_TIMEOUT_CAP_S) * 1000);
		if (run.code !== 0) {
			await this.#patch(schedule.id, checked);
			// exit0: a nonzero exit is the ordinary "not yet". changed: the output is not an observation.
			return trigger.on === "changed" ? this.#skip(schedule, now, `watch script ${trigger.script_path} exited ${run.code ?? "abnormally (timeout, signal or output over 1 MiB)"}`) : undefined;
		}
		const sha = createHash("sha256").update(run.stdout).digest("hex");
		await this.#patch(schedule.id, { ...checked, last_output_sha: sha });
		const fires = trigger.on === "exit0" || (schedule.last_output_sha !== undefined && schedule.last_output_sha !== sha);
		return fires ? this.#fire(schedule, now, due < this.#startedAt.getTime(), now, new Date(due)) : undefined;
	}

	/** Fires are serialized (slot and run now), so a tick's open-fire check always sees a run now's job, and the reverse. */
	#serial<T>(fn: () => Promise<T>): Promise<T> {
		const run = this.#lane.then(fn);
		this.#lane = run.catch(() => undefined);
		return run;
	}

	#fire(schedule: Schedule, slot: Date, missed: boolean, now: Date, missedAt: Date = slot, manual?: FireTrigger): Promise<ScheduleEvent | undefined> {
		return this.#serial(() => this.#fireOnce(schedule, slot, missed, now, missedAt, manual));
	}

	/**
	 * The one fire path: an active native revision starts a run (src/schedule-native.ts). Anything else is refused and
	 * named — no grant is minted. `manual`: a run now's trigger — its refusals are reported and never recorded.
	 */
	async #fireOnce(schedule: Schedule, slot: Date, missed: boolean, now: Date, missedAt: Date, manual?: FireTrigger): Promise<ScheduleEvent | undefined> {
		const latestSchedule = this.list().find(s => s.id === schedule.id);
		if (!latestSchedule?.enabled) throw new SchedulerError(`schedule ${schedule.id} was removed or disabled`);
		const currentPolicy = this.#ports.runs?.activePolicy(schedule.id);
		// A start may omit the revision (no read round trip); an explicit stale one still refuses.
		if (manual?.revision !== undefined && manual.revision !== (currentPolicy?.revision ?? 0)) throw new SchedulerError("Schedule changed; review updated settings");
		schedule = policySchedule(latestSchedule, currentPolicy);
		if (isNativePolicy(currentPolicy)) return this.#nativeFire(schedule, currentPolicy, slot, missed, now, missedAt, manual);
		const open = this.#ports.runs?.openRun(schedule.id)?.id ?? (await this.#ports.ledger().list({ labels: [`schedule:${schedule.id}`] }))[0]?.id;
		const why = open ? `legacy run ${open} is still open: it continues under its original authority, and the schedule migrates to a native policy once it drains` : notNative(latestSchedule);
		if (manual === undefined) return this.#skip(schedule, now, why); // no slot in the reason: a standing refusal is news once
		return { schedule_id: schedule.id, name: schedule.name, project: schedule.project, outcome: "skipped", reason: `run now not recorded: ${why}`, manual: manual.via === "dashboard" ? manual.request_id : manual.tool_call_id, manual_via: manual.via };
	}

	/** A native start (src/schedule-native.ts): no grant, quote or ask; a replayed start key returns its original run. */
	async #nativeFire(schedule: Schedule, policy: NativeSchedulePolicy, slot: Date, missed: boolean, now: Date, missedAt: Date, manual?: FireTrigger): Promise<ScheduleEvent | undefined> {
		const base = { schedule_id: schedule.id, name: schedule.name, project: schedule.project, native: true };
		const manualFields = manual === undefined ? {} : { manual: manual.via === "dashboard" ? manual.request_id : manual.tool_call_id, manual_via: manual.via };
		const refuse = (why: string) => manual !== undefined ? Promise.resolve<ScheduleEvent>({ ...base, outcome: "skipped", reason: `run now not recorded: ${why}`, ...manualFields }) : this.#skip(schedule, now, `fire at ${minuteIso(slot)} not recorded: ${why}`);
		if (this.#ports.archivedProjects?.().includes(schedule.project)) return refuse(archivedRefusal(schedule.project));
		if (!this.#ports.runs) return refuse("this host does not wire the schedule run store");
		const title = manual !== undefined ? `${schedule.job.title} (${schedule.name} run now ${minuteIso(now)})` : `${schedule.job.title} (${schedule.name} ${minuteIso(slot)})`;
		const context = (): MintContext | Refusal => {
			try { return this.#ports.mintContext?.(schedule.project) ?? { refusal: "this host does not wire live policy bounds" }; }
			catch (error) { return { refusal: `live policy bounds unreadable (${(error as Error).message})` }; }
		};
		const overrides = manual?.overrides ? { overrides: manual.overrides } : {};
		const trigger = manual === undefined ? {} : { manual: manual.via === "dashboard" ? { via: "dashboard" as const, request_id: manual.request_id, peer: manual.peer, ...overrides } : { via: "cp_schedule" as const, tool_call_id: manual.tool_call_id, ...overrides } };
		const routing = () => loadRoutingConfig(this.#ports.home);
		const started = await nativeStart({ runs: this.#ports.runs, ledger: this.#ports.ledger(), schedule, policy, context, routing, title, now, slot, missed, missedAt, ...trigger });
		if (refused(started)) return refuse(started.refusal);
		if (!manual && !started.replayed && started.job_id) await this.#patch(schedule.id, { last_fire: { at: now.toISOString(), slot: slot.toISOString(), job_id: started.job_id, missed } });
		return { ...base, outcome: "fired", ...started, delivery: schedule.job.delivery, ...(schedule.job.skill ? { skill: schedule.job.skill } : {}), ...(policy.fanout ? { fanout: true } : {}), ...(missed ? { missed_at: minuteIso(missedAt) } : {}), ...manualFields };
	}


	/** Recorded on the schedule every time; reported only when the reason changed, so a paused grant is news once. */
	async #skip(schedule: Schedule, now: Date, reason: string): Promise<ScheduleEvent | undefined> {
		await this.#patch(schedule.id, { last_skip: { at: now.toISOString(), reason } });
		if (schedule.last_skip?.reason === reason) return undefined;
		return { schedule_id: schedule.id, name: schedule.name, project: schedule.project, mandate_id: schedule.mandate_id, outcome: "skipped", reason };
	}
}

export function formatScheduleEvent(event: ScheduleEvent): string {
	const head = `[${event.project}] schedule ${event.name} (${event.schedule_id})`;
	if (event.outcome === "skipped") return `${head} skipped: ${event.reason}`;
	const via = event.manual ? (event.manual_via === "cp_schedule" ? `; run now via cp_schedule on a verified operator quote (${event.manual})` : `; run now from the dashboard (${event.manual})`) : "";
	const fired = `${head} fired: ${event.reason}${event.missed_at ? `; missed ${event.missed_at} while no parent was up` : ""}${via}. `;
	if (event.native) return formatNativeEvent(event, head);
	if (event.skill) return `${fired}${event.job_id} is a parent-expanded run (deferred anchor): use skill ${event.skill} to expand it — its jobs carry label schedule:${event.schedule_id}; never dispatch the anchor.`;
	return fired +
		(event.delivery !== undefined && RUNNER_DELIVERIES.includes(event.delivery)
			? `${event.job_id} is dispatched by the schedule runner — the mandate's job cap, dispatch parallelism and risk gate apply; no cp_next needed.`
			: `Call cp_next: ${event.job_id} is an ordinary job — the mandate's job cap, dispatch parallelism, risk gate and review apply.`);
}

export function formatSchedules(schedules: readonly Schedule[]): string {
	if (schedules.length === 0) return "no schedules";
	return schedules.map((s) => {
		const trigger = s.trigger.type === "cron" ? `cron "${s.trigger.cron}" ${s.trigger.tz}`
			: s.trigger.type === "manual" ? `manual (fires only on Run now)${s.job.skill ? ` → expanded by skill ${s.job.skill}` : ""}`
			: `watch ${s.trigger.script_path} every ${s.trigger.every_seconds}s on ${s.trigger.on}`;
		return [
			`${s.id} ${s.name} [${s.project}] ${s.enabled ? "enabled" : "disabled"}: ${trigger} → ${s.job.kind}/${s.job.delivery} "${s.job.title}" under ${s.mandate_id ?? "saved policy (or needs setup)"}`,
			...(s.grant_template ? [formatTemplate(s.grant_template, s.mandate_id)] : []),
			...(s.last_fire ? [`  last fire: ${s.last_fire.at} → ${s.last_fire.job_id}${s.last_fire.missed ? " (missed slot)" : ""}`] : []),
			...(s.last_skip ? [`  last skip: ${s.last_skip.at} — ${s.last_skip.reason}`] : []),
		].join("\n");
	}).join("\n");
}

function formatTemplate(t: GrantTemplate, current: string | undefined): string {
	const exclusions = [...(t.exclusions?.paths ?? []), ...(t.exclusions?.subsystems ?? []), ...(t.exclusions?.job_kinds ?? [])];
	return `  legacy grant template (no fire mints a grant; migrates to a native policy) of ${t.seed_mandate_id} (${t.expiry_hours} h, $${t.spend_usd}, ${t.spend_tokens} tokens, job cap ${t.job_cap}` +
		`${t.dispatch_parallelism ? `, parallelism ${t.dispatch_parallelism}` : ""}; allowed ${t.allowed_actions.join(", ")}; ask_on ${t.ask_on.join(", ")}${exclusions.length ? `; excludes ${exclusions.join(", ")}` : ""})` +
		`, approved "${t.approval.operator_quote}" (${t.approval.decided_by}) at ${t.approval.approved_at}; current fire grant ${current}`;
}
