/** Saved schedule policy contract only: no persistence or production authority (docs/contracts.md). */
import {
	boolean, cronTrigger, GRANT_TEMPLATE_ACTIONS, GRANT_TEMPLATE_ASK_ON, GRANT_TEMPLATE_FORCED_ASK_ON,
	GRANT_TEMPLATE_MAX_HOURS, isObject, ISO_SECOND, line, lines, manualTrigger, number, object, oneOf,
	operatorStop, orgReviewConfig, orgReviewMaxReviewers, pattern, SCHEDULE_DELIVERIES, SCHEDULE_ID,
	SCHEDULE_JOB_KINDS, SCHEDULE_MANDATE_ID, SCHEDULE_SKILLS, subset, text, watchTrigger,
	type Check, type GrantTemplate, type OrgReviewConfig, type Schedule,
} from "./schedule-core.ts";

export const SCHEDULE_POLICY_SCHEMA_VERSION = 1;
export const SCHEDULE_EFFECTS = ["answer", "board_publish", "report", "branch_push", "pull_request", "pipeline", "org_review_approve"] as const;
export type ScheduleEffect = (typeof SCHEDULE_EFFECTS)[number];
export const SCHEDULE_MODES = ["report-only", "write"] as const;
export type ScheduleMode = (typeof SCHEDULE_MODES)[number];
const REPORT_EFFECTS: readonly ScheduleEffect[] = ["answer", "board_publish", "report"];
/** Mirrors THINKING_LEVELS (src/contracts/routing.ts) without a contracts runtime; parity is pinned by tests. */
export const RUN_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
/** Mirrors ROUTING_DRIVERS (src/contracts/routing.ts) without a contracts runtime. */
export const RUN_DRIVERS = ["pi", "claude", "codex"] as const;
export interface RunOverrides { model?: string; thinking?: (typeof RUN_THINKING_LEVELS)[number]; driver?: (typeof RUN_DRIVERS)[number]; parallelism?: number }
/** Saved run defaults: a run override wins, then these, then the pinned role, then routing. */
export type RunDefaults = Omit<RunOverrides, "parallelism">;
interface PolicyBase {
	schedule_id: string;
	revision: number;
	saved_at: string;
	saved_by: "operator-quote" | "operator-delegated" | "dashboard" | "migration";
	provenance: { channel: "dashboard" | "cp_schedule" | "migration"; request_id?: string; tool_call_id?: string; send_id?: string; delegation_rule?: string; quote_sha?: string; legacy_seed?: string; recipe_sha?: string };
	project: string;
	recipe: Omit<Schedule["job"], "skill"> & { skill: (typeof SCHEDULE_SKILLS)[number] | null };
	recipe_config: OrgReviewConfig | null;
	trigger: Schedule["trigger"];
	effects: ScheduleEffect[];
	/** `child_usd`: optional per-child USD cap (native fan-out); `child_jobs` counts jobs, anchor included. */
	limits: { usd: number; tokens: number; child_jobs: number; parallelism: number; run_hours: number; child_usd?: number };
	model_policy: { mode: "routing-default" } | { mode: "pinned"; by_role: { implementer?: string; planner?: string; reviewer?: string } };
	exclusions: NonNullable<GrantTemplate["exclusions"]>;
}
/** A grant-shaped revision: still readable and enforced for runs it already froze (docs/contracts.md). */
export interface LegacySchedulePolicy extends PolicyBase {
	approval: GrantTemplate["approval"];
	permitted_start_channels: { slot: boolean; dashboard: boolean; cp_schedule: boolean };
	effect_channels: { org_review_approve?: ["dashboard"] };
	allowed_actions: GrantTemplate["allowed_actions"];
	ask_on: GrantTemplate["ask_on"];
}
/** The saved revision is the authorization: no quote, ask_on, start channel or grant is read when a run starts. */
export interface NativeSchedulePolicy extends PolicyBase {
	authority: "native";
	mode: ScheduleMode;
	kinds: Array<(typeof SCHEDULE_JOB_KINDS)[number]>;
	run_defaults?: RunDefaults;
	/** Multi-project fan-out: one ship/pr child per target; the home `project` must be listed. */
	fanout?: { projects: string[]; gate?: string };
}
export type SchedulePolicy = LegacySchedulePolicy | NativeSchedulePolicy;
export const isNativePolicy = (policy: SchedulePolicy | undefined | null): policy is NativeSchedulePolicy => (policy as { authority?: unknown } | undefined | null)?.authority === "native";
/** Write mode follows from the declared effects; report-only work publishes artifacts only. */
export const effectsMode = (effects: readonly ScheduleEffect[]): ScheduleMode => effects.every((effect) => REPORT_EFFECTS.includes(effect)) ? "report-only" : "write";

type Recipe = Omit<Schedule["job"], "skill"> & { skill?: Schedule["job"]["skill"] | null };
/** Base effects only; org approval requires separate dashboard clearance. */
export function recipeEffects(job: Recipe): ScheduleEffect[] {
	if (job.delivery === "pipeline") return ["pipeline"];
	if (job.skill === "cp-self-review" || job.skill === "cp-pr-review") return ["board_publish"];
	if (job.kind === "research") return job.delivery === "answer" ? ["answer"] : job.delivery === "board" ? ["board_publish"] : job.delivery === "local" ? ["report"] : [];
	return job.delivery === "local" ? ["branch_push"] : job.delivery === "pr" ? ["pull_request"] : [];
}

/** Same anchor + fan-out floor as server skillJobFloor; pinned by tests. */
export function skillChildFloor(job: Recipe): number | undefined {
	if (job.skill === "cp-self-review") return 8;
	if (job.skill === "cp-pr-review") return (job.description ?? "").split("\n").filter((entry) => /^pr:/i.test(entry.trim())).length + 2;
	if (job.skill === "cp-org-pr-review") return orgReviewMaxReviewers(job.description) + 2;
	return undefined;
}

const positiveInteger = number(1, Number.MAX_SAFE_INTEGER, true);
const sendId = pattern(/^ps-[0-9]{14}-[0-9a-f]{8}$/);
const commonShape = {
	schedule_id: pattern(SCHEDULE_ID), revision: positiveInteger, saved_at: pattern(ISO_SECOND),
	saved_by: oneOf(["operator-quote", "operator-delegated", "dashboard", "migration"]),
	provenance: object({
		channel: oneOf(["dashboard", "cp_schedule", "migration"]), "request_id?": line(200), "tool_call_id?": line(200),
		"send_id?": sendId, "delegation_rule?": text(300),
		"quote_sha?": pattern(/^[0-9a-f]{12}$/), "legacy_seed?": pattern(SCHEDULE_MANDATE_ID), "recipe_sha?": pattern(/^[0-9a-f]{64}$/),
	}),
	project: line(64),
	recipe: object({
		skill: oneOf([null, ...SCHEDULE_SKILLS]), title: line(200), kind: oneOf(SCHEDULE_JOB_KINDS), delivery: oneOf(SCHEDULE_DELIVERIES),
		"description?": (v, path, errors) => { if (typeof v !== "string" || v.length > 4000) errors.push(`${path}: must be a string of at most 4000 characters`); }, "script_path?": line(1000),
	}),
	recipe_config: (v, path, errors) => {
		if (v === null) return;
		object({ org: line(39), user: (u, p, e) => { if (u !== null) line(39)(u, p, e); }, teams: lines(100, 10), holds: lines(1000, 50), max_reviewers: number(1, 3, true) })(v, path, errors);
	},
	trigger: (v, path, errors) => (isObject(v) && v.type === "watch" ? watchTrigger : isObject(v) && v.type === "manual" ? manualTrigger : cronTrigger)(v, path, errors),
	effects: subset(SCHEDULE_EFFECTS, SCHEDULE_EFFECTS.length),
	limits: object({ usd: number(0, Number.MAX_SAFE_INTEGER, false, true), tokens: positiveInteger, child_jobs: positiveInteger, parallelism: number(1, 32, true), run_hours: number(1, GRANT_TEMPLATE_MAX_HOURS, true), "child_usd?": number(0, Number.MAX_SAFE_INTEGER, false, true) }),
	model_policy: (v, path, errors) => {
		(isObject(v) && v.mode === "pinned" ? object({ mode: oneOf(["pinned"]), by_role: object({ "implementer?": line(200), "planner?": line(200), "reviewer?": line(200) }) }) : object({ mode: oneOf(["routing-default"]) }))(v, path, errors);
		if (isObject(v) && v.mode === "pinned" && isObject(v.by_role) && !Object.keys(v.by_role).length) errors.push(`${path}/by_role: must pin at least one role`);
	},
	exclusions: object({ "paths?": lines(200, 32), "subsystems?": lines(80, 32), "job_kinds?": (v, path, errors) => {
		if (!Array.isArray(v) || v.length > 4) errors.push(`${path}: must be an array of at most 4`);
		else v.forEach((item, i) => oneOf(SCHEDULE_JOB_KINDS)(item, `${path}/${i}`, errors));
	} }),
} satisfies Record<string, import("./schedule-core.ts").Check>;
const legacyShape = object({
	...commonShape,
	approval: object({ operator_quote: text(4000), decided_by: oneOf(["operator-quote", "operator-delegated"]), approved_at: pattern(ISO_SECOND), "delegation_rule?": text(300), "send_id?": sendId }),
	permitted_start_channels: object({ slot: boolean, dashboard: boolean, cp_schedule: boolean }),
	effect_channels: object({ "org_review_approve?": (v, path, errors) => { if (!Array.isArray(v) || v.length !== 1 || v[0] !== "dashboard") errors.push(`${path}: must be exactly [dashboard]`); } }),
	allowed_actions: subset(GRANT_TEMPLATE_ACTIONS, 8), ask_on: subset(GRANT_TEMPLATE_ASK_ON, 16, GRANT_TEMPLATE_FORCED_ASK_ON),
});
const runModel: Check =(v, p, e) => { line(200)(v, p, e); if (typeof v === "string" && !/^[^/\s]+\/\S+$/.test(v)) e.push(`${p}: must be provider/model`); };
const runDefaultsShape = { "model?": runModel, "thinking?": oneOf(RUN_THINKING_LEVELS), "driver?": oneOf(RUN_DRIVERS) };
const fanoutProjects: Check = (v, p, e) => {
	lines(64, 32)(v, p, e);
	if (Array.isArray(v) && (v.length < 1 || new Set(v).size !== v.length)) e.push(`${p}: must be 1-32 distinct projects`);
};
const nativeShape = object({
	...commonShape, authority: oneOf(["native"]), mode: oneOf(SCHEDULE_MODES), kinds: subset(SCHEDULE_JOB_KINDS, 2), "run_defaults?": object(runDefaultsShape),
	"fanout?": object({ projects: fanoutProjects, "gate?": text(4000) }),
});

/** A native pipeline also declares its terminal ship effect; org approval is explicit on cp-org-pr-review only. */
function nativeEffectErrors(policy: NativeSchedulePolicy): string[] {
	const { recipe, effects } = policy;
	const errors: string[] = [];
	const base = effects.filter((effect) => effect !== "org_review_approve" && !(recipe.delivery === "pipeline" && (effect === "pull_request" || effect === "branch_push")));
	const expected = recipeEffects(recipe);
	if (!expected.length || base.length !== expected.length || expected.some((effect) => !base.includes(effect))) errors.push("/effects: must match the recipe's effects");
	if (recipe.delivery === "pipeline" && effects.filter((effect) => effect === "pull_request" || effect === "branch_push").length !== 1) errors.push("/effects: a pipeline declares exactly one terminal effect, pull_request or branch_push");
	if (recipe.delivery === "pipeline" && recipe.kind !== "research") errors.push("/recipe: a native pipeline's anchor is its research stage (kind research)");
	if (effects.includes("org_review_approve") && recipe.skill !== "cp-org-pr-review") errors.push("/effects: org_review_approve requires cp-org-pr-review");
	if (policy.mode !== effectsMode(effects)) errors.push(`/mode: must be ${effectsMode(effects)} for these effects`);
	const needed = recipe.delivery === "pipeline" ? ["research", "ship"] : [recipe.kind];
	if (needed.some((kind) => !policy.kinds.includes(kind as "ship" | "research"))) errors.push(`/kinds: must include ${needed.join(", ")}`);
	if (recipe.delivery === "pipeline" && policy.limits.child_jobs < 2) errors.push("/limits/child_jobs: a pipeline admits its anchor and its ship (at least 2)");
	if (policy.mode === "report-only" && policy.kinds.includes("ship")) errors.push("/kinds: report-only runs admit research jobs only");
	if (recipe.script_path !== undefined && (policy.run_defaults?.model !== undefined || policy.run_defaults?.thinking !== undefined)) errors.push("/run_defaults: a script_path recipe runs no model: no model or thinking");
	if (policy.limits.child_usd !== undefined && policy.limits.child_usd > policy.limits.usd) errors.push("/limits/child_usd: must not exceed limits.usd");
	const { fanout } = policy;
	if (!fanout) return errors;
	if (recipe.kind !== "ship" || recipe.delivery !== "pr" || recipe.skill || recipe.script_path !== undefined) errors.push("/fanout: a fan-out recipe is ship/pr with no skill or script_path");
	if (!fanout.projects.includes(policy.project)) errors.push(`/fanout/projects: the home project ${policy.project} must be listed`);
	if (fanout.gate !== undefined && !policy.kinds.includes("research")) errors.push("/kinds: a fan-out gate needs research");
	const floor = fanout.gate !== undefined ? 3 : 2;
	if (policy.limits.child_jobs < floor) errors.push(`/limits/child_jobs: a fan-out run admits its anchor${fanout.gate !== undefined ? ", its gate" : ""} and a child (at least ${floor})`);
	return errors;
}

/** Unknown fields and invalid shapes fail closed before semantic validation. */
export function schedulePolicyErrors(value: unknown): string[] {
	const errors: string[] = [];
	const native = isObject(value) && value.authority !== undefined;
	(native ? nativeShape : legacyShape)(value, "", errors);
	if (errors.length) return errors;
	const policy = value as SchedulePolicy;
	const { recipe } = policy;
	if (isNativePolicy(policy)) errors.push(...nativeEffectErrors(policy));
	else {
		const expected = recipeEffects(recipe);
		const base = policy.effects.filter((effect) => effect !== "org_review_approve");
		if (!expected.length || base.length !== expected.length || expected.some((effect) => !base.some((item) => item === effect))) errors.push("/effects: must match the recipe's effects");
		const approve = policy.effects.includes("org_review_approve");
		if (approve && (recipe.skill !== "cp-org-pr-review" || !policy.effect_channels.org_review_approve || !policy.permitted_start_channels.dashboard)) errors.push("/effects: org_review_approve requires cp-org-pr-review and dashboard-only effect clearance");
		if (!approve && policy.effect_channels.org_review_approve) errors.push("/effect_channels: org_review_approve needs its effect");
	}
	if (recipe.skill && (recipe.kind !== "research" || recipe.delivery !== "local" || recipe.script_path !== undefined || policy.trigger.type !== "manual")) errors.push("/recipe: skills require a manual research/local anchor without script_path");
	const floor = skillChildFloor(recipe);
	if (floor !== undefined && policy.limits.child_jobs < floor) errors.push(`/limits/child_jobs: must be at least the skill floor ${floor}`);
	if (recipe.skill === "cp-org-pr-review") {
		try {
			const config = orgReviewConfig(recipe.description ?? "");
			if (!policy.recipe_config || config.org !== policy.recipe_config.org || config.user !== policy.recipe_config.user || config.max_reviewers !== policy.recipe_config.max_reviewers || JSON.stringify(config.teams) !== JSON.stringify(policy.recipe_config.teams) || JSON.stringify(config.holds) !== JSON.stringify(policy.recipe_config.holds)) errors.push("/recipe_config: must match orgReviewConfig(recipe.description)");
		} catch (error) { errors.push(`/recipe_config: ${(error as Error).message}`); }
	} else if (policy.recipe_config !== null) errors.push("/recipe_config: non-null only for cp-org-pr-review");
	return errors;
}

/** Strict run-only overrides: they never edit the policy or widen its scope or budget. */
export function runOverrideErrors(value: unknown): string[] {
	const errors: string[] = [];
	object({ ...runDefaultsShape, "parallelism?": number(1, 32, true) })(value, "", errors);
	return errors;
}

/** A native draft derived from the recipe: the narrowest mode, kinds and effects it needs. */
export function nativePolicyDraft(input: Pick<PolicyBase, "schedule_id" | "project" | "recipe" | "recipe_config" | "trigger" | "limits"> & Partial<Pick<PolicyBase, "model_policy" | "exclusions">> & Pick<NativeSchedulePolicy, "run_defaults" | "fanout">, stamp: Pick<PolicyBase, "revision" | "saved_at" | "saved_by" | "provenance">): NativeSchedulePolicy {
	const effects: ScheduleEffect[] = [...recipeEffects(input.recipe), ...(input.recipe.delivery === "pipeline" ? ["pull_request" as const] : [])];
	return structuredClone({
		...stamp, schedule_id: input.schedule_id, project: input.project, recipe: input.recipe, recipe_config: input.recipe_config, trigger: input.trigger,
		effects, limits: input.limits, model_policy: input.model_policy ?? { mode: "routing-default" }, exclusions: input.exclusions ?? {},
		authority: "native", mode: effectsMode(effects), kinds: input.recipe.delivery === "pipeline" || input.fanout?.gate !== undefined ? ["research", "ship"] : [input.recipe.kind],
		...(input.run_defaults ? { run_defaults: input.run_defaults } : {}), ...(input.fanout ? { fanout: input.fanout } : {}),
	});
}

/** Pure legacy snapshot; omitted parallelism retains the existing serial fallback. No adoption or writes. */
export function policyFromLegacy(schedule: Schedule, template: GrantTemplate, seed?: { id: string; schedule_grant?: boolean; schedule_fire?: unknown; status?: unknown; pause_reason?: unknown; revoked_by?: unknown; risk_preapproval?: { scope?: unknown; operator_quote?: unknown; granted_at?: unknown } }): LegacySchedulePolicy {
	const pre = seed?.risk_preapproval;
	const approve = schedule.job.skill === "cp-org-pr-review" && seed?.id === template.seed_mandate_id && seed.schedule_grant === true && seed.schedule_fire === undefined && !operatorStop(seed) && pre?.scope === "mandate_jobs" && typeof pre.operator_quote === "string" && pre.operator_quote.length > 0 && typeof pre.granted_at === "string" && pre.granted_at.length > 0;
	return structuredClone({
		schedule_id: schedule.id, revision: 1, saved_at: template.approval.approved_at, saved_by: "migration",
		provenance: { channel: "migration", legacy_seed: template.seed_mandate_id }, approval: template.approval, project: schedule.project,
		recipe: { ...schedule.job, skill: schedule.job.skill ?? null }, recipe_config: schedule.job.skill === "cp-org-pr-review" ? orgReviewConfig(schedule.job.description ?? "") : null,
		trigger: schedule.trigger, effects: [...recipeEffects(schedule.job), ...(approve ? ["org_review_approve" as const] : [])],
		permitted_start_channels: { slot: schedule.trigger.type !== "manual", dashboard: true, cp_schedule: true }, effect_channels: approve ? { org_review_approve: ["dashboard"] } : {},
		limits: { usd: template.spend_usd, tokens: template.spend_tokens, child_jobs: template.job_cap, parallelism: template.dispatch_parallelism ?? 1, run_hours: template.expiry_hours },
		model_policy: { mode: "routing-default" }, allowed_actions: template.allowed_actions, ask_on: template.ask_on, exclusions: template.exclusions ?? {},
	});
}
