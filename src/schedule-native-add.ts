/** Native schedule creation: limits from the live mandate-defaults ladder, revision 1 authorized by the add itself. */
import { isoTimestamp } from "./contracts.ts";
import { effectivePolicyBounds } from "./schedule-policy.ts";
import { refused, skillJobFloor, type MintContext, type Refusal } from "./schedule-grant.ts";
import type { PolicyAction } from "./schedule-run-fire.ts";
import { GRANT_TEMPLATE_MAX_HOURS, orgReviewConfig, type Schedule } from "./viewer/schedule-core.ts";
import { nativePolicyDraft, schedulePolicyErrors, type NativeSchedulePolicy, type RunDefaults } from "./viewer/schedule-policy.ts";

/** Explicit per-schedule limits; each omitted one falls back to the project override, then the home default. */
export interface NativeAddLimits { usd?: number; tokens?: number; child_jobs?: number; parallelism?: number; run_hours?: number; child_usd?: number }

/** The policy a native add saves and activates, narrowed by the live home bounds; never a grant. */
export function nativeAddPolicy(input: { schedule: Schedule; limits: NativeAddLimits; run_defaults?: RunDefaults; fanout?: NativeSchedulePolicy["fanout"]; context: MintContext; action: PolicyAction; now: Date }): NativeSchedulePolicy | Refusal {
	const { schedule, context, now } = input;
	const home = context.defaults, project = context.projectOverride;
	const limits = {
		usd: input.limits.usd ?? project?.spend_usd ?? home.spend_usd,
		tokens: Math.min(input.limits.tokens ?? project?.spend_tokens ?? home.spend_tokens, context.ceiling),
		// One skill fan-out plus its anchor always fits; a lower cap is raised, as the legacy template did.
		child_jobs: Math.max(input.limits.child_jobs ?? project?.job_cap ?? home.job_cap, skillJobFloor(schedule.job) ?? 1),
		parallelism: Math.min(32, input.limits.parallelism ?? project?.dispatch_parallelism ?? home.dispatch_parallelism),
		run_hours: Math.min(GRANT_TEMPLATE_MAX_HOURS, Math.max(1, Math.round(input.limits.run_hours ?? project?.expiry_hours ?? home.expiry_hours))),
		...(input.limits.child_usd !== undefined ? { child_usd: input.limits.child_usd } : {}),
	};
	const { skill, ...job } = schedule.job;
	const policy = nativePolicyDraft({
		schedule_id: schedule.id, project: schedule.project, recipe: { ...job, skill: skill ?? null }, trigger: schedule.trigger, limits,
		recipe_config: skill === "cp-org-pr-review" ? orgReviewConfig(job.description ?? "") : null,
		...(input.run_defaults ? { run_defaults: input.run_defaults } : {}), ...(input.fanout ? { fanout: input.fanout } : {}),
	}, { revision: 1, saved_at: isoTimestamp(now), saved_by: input.action.saved_by, provenance: input.action.provenance });
	const errors = schedulePolicyErrors(policy);
	if (errors.length) return { refusal: `invalid schedule policy: ${errors.join("; ")}` };
	const bounds = effectivePolicyBounds(policy, context, schedule.project, schedule.job.kind, now);
	return refused(bounds) ? bounds : { ...policy, limits: bounds.limits, exclusions: bounds.exclusions };
}
