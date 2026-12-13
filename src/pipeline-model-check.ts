/** The advance/recover entry check: every stored model a step could spawn on must be one data/routing.json routes. */

import { LAYOUT, type OperatorModelPickReference, paths, type PipelineRecord, type QualityConfig, type TaskImpact } from "./contracts.ts";
import type { Dispatcher } from "./dispatch.ts";
import type { FleetStore } from "./fleet.ts";
import type { MandateStore } from "./mandate.ts";
import { ProjectRegistry } from "./projects.ts";
import { isEnabled, resolveQualityConfig } from "./quality.ts";
import { quoteNamesModel, replayJobPick, verifyOperatorPick } from "./operator-model-pick.ts";
import { requireReviewerChoice, requireRouted, type ReviewCell, reviewsOverride } from "./routed-models.ts";
import { loadRoutingConfig } from "./routing.ts";
import { selectReviewerModel } from "./reviewer-model.ts";
import { nativeRunOf } from "./schedule-native.ts";
import { isNativePolicy } from "./viewer/schedule-policy.ts";

export interface StoredModelsInput {
	home: string;
	record: PipelineRecord;
	/** The advance argument: a string is checked instead of the stored pin; `null` skips both. */
	implementerModel?: string | null;
	qualityDefaults?: QualityConfig;
	fleet: FleetStore;
	mandates?: MandateStore;
	now: Date;
}

/** Throws `RoutingError` (`unrouted`) before anything is written; routing.json is read only when a model is stored. */
export function requireStoredModelsRouted(input: StoredModelsInput): void {
	const { home, record, implementerModel, qualityDefaults, fleet, mandates, now } = input;
	const file = paths.pipelineFile(record.research_id);
	const fields: Array<[model: string | undefined, where: string]> = [
		[implementerModel === undefined ? record.implementer_model : undefined, `${file} implementer_model — pass implementer_model ` +
			`with a routed model, or implementer_model: null to let routing decide (cp_pipeline advance ${record.research_id}) —`],
		[typeof implementerModel === "string" ? implementerModel : undefined, "cp_pipeline advance implementer_model"],
		[record.quality?.model, `${file} quality.model`],
		[record.quality?.model === undefined && isEnabled(resolveQualityConfig(qualityDefaults, record.quality))
			? qualityDefaults?.model : undefined, `${LAYOUT.data}/quality.json model`],
		[record.review?.model, `${file} review.model`],
	];
	const runs = [[record.research_id, ["reviewer"]], [record.ship_id, ["implementer", "reviewer"]]] as const;
	for (const [jobId, roles] of runs) {
		const run = nativeRunOf(mandates?.scheduleRuns, jobId);
		if (!run) continue;
		const effective = run.execution?.effective.model;
		if (effective) fields.push([effective, `state/schedule-runs.json run ${run.id} execution.effective.model`]);
		else if (isNativePolicy(run.policy) && run.policy.model_policy.mode === "pinned") {
			for (const role of roles) {
				fields.push([run.policy.model_policy.by_role[role], `state/schedule-runs.json run ${run.id} model_policy.by_role.${role}`]);
			}
		}
	}
	const reviewed = [fleet.get(record.research_id), record.review?.enabled ? fleet.get(record.ship_id) : undefined];
	const registry = new ProjectRegistry({ home });
	for (const fleetRecord of reviewed) {
		if (!fleetRecord) continue;
		const chosen = selectReviewerModel({ record: fleetRecord, registry, ...(mandates ? { mandates } : {}), now });
		if (chosen?.source === "mandate") fields.push([chosen.model, `${paths.mandateFile(chosen.mandate_id!)} reviewer_model`]);
		if (chosen?.source === "project") fields.push([chosen.model, `${LAYOUT.projectsFile} ${fleetRecord.project} reviewer_model`]);
	}
	const present = fields.filter((field): field is [string, string] => field[0] !== undefined);
	if (present.length === 0) return;
	const config = loadRoutingConfig(home);
	for (const [model, where] of present) requireRouted(config, model, where);
}

/** `cp_pipeline start`: every explicit model must be routed before either job exists. */
export function requireStartModelsRouted(home: string, models: Record<string, string | undefined>): void {
	const present = Object.entries(models).filter((field): field is [string, string] => field[1] !== undefined);
	if (present.length === 0) return;
	const config = loadRoutingConfig(home);
	for (const [where, model] of present) requireRouted(config, model, `cp_pipeline start ${where}`);
}

/**
 * Routing PR-3 at `cp_pipeline start`: a panel model off the gate-reviewer default for the task's cell needs
 * `review_operator_quote`, verified for the first such model and naming any other. Returns the quote the diff review
 * claims: only one bound to `review.model`.
 */
export function requirePanelChoices(home: string, project: string, cell: ReviewCell, models: { quality?: string | undefined; review?: string | undefined },
	quote?: OperatorModelPickReference): OperatorModelPickReference | undefined {
	if (!quote && !models.quality && !models.review) return undefined;
	const config = loadRoutingConfig(home);
	const off = (model?: string) => model !== undefined && reviewsOverride(config, model, [project], [cell]) !== undefined;
	const picked = [models.review, models.quality].find(off) ?? models.review ?? models.quality;
	if (quote) verifyOperatorPick(home, quote, { model: picked, jobId: "(new cp_pipeline job)", config, reviewer: true });
	for (const [where, model] of [["quality.model", models.quality], ["review.model", models.review]] as const) {
		if (model) requireReviewerChoice(config, model, `cp_pipeline start ${where}`, () => quote !== undefined && (model === picked || quoteNamesModel(quote.quote, model)),
			"the human's cp_parent model_pick reference as review_operator_quote", [project], [cell]);
	}
	return quote && picked === models.review ? quote : undefined;
}

type PipelinePick = { modelFrom?: "parent"; operatorQuote?: OperatorModelPickReference };

/**
 * PR-2 at `cp_pipeline start`/`advance`, before anything is written: a parent-named planner or implementer model other
 * than its row's default (from the task's own axes) needs the human's quote. Each job's dispatch re-checks.
 */
export function requireHumanChoices(dispatcher: Pick<Dispatcher, "requireHumanChoice">, job: { project: string; impact?: TaskImpact },
	picks: { planner?: [model: string | undefined, PipelinePick]; implementer?: [model: string | undefined, PipelinePick] }): void {
	const axes = { ...(job.impact?.routing.scope ? { scope: job.impact.routing.scope } : {}), ...(job.impact?.routing.risk ? { risk: job.impact.routing.risk } : {}) };
	for (const [kind, entry] of [["research", picks.planner], ["ship", picks.implementer]] as const) {
		if (entry?.[1].modelFrom === "parent") dispatcher.requireHumanChoice({ project: job.project, kind, ...axes }, entry[0], entry[1].operatorQuote !== undefined);
	}
}

/** The record's implementer pin with its quote and origin; none without a model. */
export function implementerPin(pin: Pick<PipelineRecord, "implementer_model" | "implementer_operator_quote" | "implementer_model_from">):
	Pick<PipelineRecord, "implementer_model" | "implementer_operator_quote" | "implementer_model_from"> {
	if (!pin.implementer_model) return {};
	return { implementer_model: pin.implementer_model, ...(pin.implementer_operator_quote ? { implementer_operator_quote: pin.implementer_operator_quote } : {}),
		...(pin.implementer_model_from ? { implementer_model_from: pin.implementer_model_from } : {}) };
}

/** The implementer dispatch's origin and quote; once its job claimed the pick, a re-dispatch replays it instead. */
export function implementerPick(home: string, record: PipelineRecord): PipelinePick {
	if (!record.implementer_model) return {};
	const quote = record.implementer_operator_quote && !replayJobPick(home, record.ship_id) ? { operatorQuote: record.implementer_operator_quote } : {};
	return { ...(record.implementer_model_from ? { modelFrom: record.implementer_model_from } : {}), ...quote };
}
