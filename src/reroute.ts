/**
 * R1 D2: where an operator pick enters routing and where it never re-enters. A re-launch of the same job id (revive,
 * repair send, recovery) replays it (`sameJobPick`); a teardown re-dispatch (retry, pipeline recover) routes freshly.
 */

import type { FleetRecord, OperatorModelPickReference, OperatorPickRecord, RoutingConfig, RoutingDecision, RoutingDriver, ThinkingLevel, WorkerHandle } from "./contracts.ts";
import { claimOperatorPick, pickedJobClaim, snapshotPickedAttempt, type VerifiedPick, verifyOperatorPick } from "./operator-model-pick.ts";
import { requireRouted } from "./routed-models.ts";
import { deniedFor, loadRoutingConfig, type ModelProbe, RoutingError } from "./routing.ts";
import { driverFields } from "./dispatch-driver.ts";

/** The pick fields a dispatch request carries; `pick`/`pickSpent` are set only by `withOperatorPick`. */
export interface PickRequest { jobId: string; model?: string; driver?: RoutingDriver; operatorQuote?: OperatorModelPickReference; pick?: VerifiedPick; pickSpent?: string }

/** cp-qmry: a v2 pick's recorded human driver override (the only switch off the configured CLI), with its source. */
export function driverOverrideOf(pick: VerifiedPick | undefined): { driverOverride?: { driver: RoutingDriver; reason: string } } {
	if (!pick?.driver) return {};
	const { source, proof_id } = pick.proof;
	return { driverOverride: { driver: pick.driver, reason: `override: human ${source.kind} ${source.control_id ?? source.entry_id} proof ${proof_id} asked for ${pick.driver}` } };
}

/** The `driver_override` record on `routing_resolved`: the human's quote, where it was typed, and its proof. */
export function driverOverrideEvent(pick: VerifiedPick): Record<string, unknown> {
	const { source, proof_id, quote } = pick.proof;
	return { driver: pick.driver, proof_id, quote, kind: source.kind, entry_id: source.entry_id, ...(source.control_id ? { control_id: source.control_id } : {}) };
}

/**
 * Verify a quote (read-only, so preview may call it), or, for an already-picked job, validate then drop the model.
 * `raw` is the caller's own model, before a schedule run overlaid its pin: the quote exempts only that model.
 */
export function withOperatorPick<T extends PickRequest>(home: string, raw: string | undefined, request: T, config: RoutingConfig): T {
	const { pick: _pick, pickSpent: _spent, ...clean } = request;
	const pinned = request.model !== undefined && request.model !== raw;
	if (request.operatorQuote) {
		if (pinned) requireRouted(config, request.model!, "the schedule run's model pin");
		const pick = verifyOperatorPick(home, request.operatorQuote, { model: raw, jobId: request.jobId, config, ...(request.driver ? { driver: request.driver } : {}) });
		return { ...clean, model: raw, pick } as T;
	}
	const spent = pickedJobClaim(home, request.jobId);
	if (!spent) return clean as T;
	if (request.model) requireRouted(config, request.model, pinned ? "the schedule run's model pin" : "model");
	const { model: _model, ...rest } = clean;
	return { ...rest, pickSpent: spent.attempt_id } as T;
}

/** Before a queued/armed request is stored: the quote must verify now, and is verified again at admission. */
export function checkStoredPick(home: string, jobId: string, model: string | undefined, quote: OperatorModelPickReference | undefined, driver?: RoutingDriver): void {
	if (quote) verifyOperatorPick(home, quote, { model, jobId, config: loadRoutingConfig(home), ...(driver ? { driver } : {}) });
}

/** At admission, before any side effect: freeze a picked previous attempt, then spend this request's pick. */
export function admitOperatorPick(home: string, request: PickRequest, previous: FleetRecord | undefined, now: Date): OperatorPickRecord | undefined {
	if (previous) snapshotPickedAttempt(home, previous);
	return request.pick ? claimOperatorPick(home, request.pick, request.jobId, now) : undefined;
}

/** The decision half of `cp:routing_resolved`. */
export function decisionFields(d: RoutingDecision): Record<string, unknown> {
	return { model: d.model, source: d.source, rule: d.rule, ...(d.thinking ? { thinking: d.thinking } : {}), ...(d.attempted ? { attempted: d.attempted } : {}),
		...(d.capacity ? { capacity: d.capacity } : {}), ...(d.quota ? { quota: d.quota } : {}), ...driverFields(d) };
}

/** The split: a re-launch of the SAME job id replays its backed pick; a new job id has none and routes normally. */
export type SameJobPick = { replay: OperatorPickRecord } | { inconsistent: string } | undefined;

/** The record's pick, when its job claim and worker model back it; `inconsistent` names a pick they do not back. */
export function sameJobPick(home: string, record: FleetRecord & { worker: WorkerHandle }): SameJobPick {
	const spent = pickedJobClaim(home, record.job_id);
	const pick = record.routing?.operator_pick;
	if (!pick) return undefined;
	if (spent?.attempt_id === pick.attempt_id && pick.model === record.worker.model) return { replay: pick };
	return { inconsistent: `the record's operator pick ${pick.model} (attempt ${pick.attempt_id}; job claim ${spent?.attempt_id ?? "missing"})` };
}

export interface RelaunchRoute { model: string; thinking?: ThinkingLevel; replayedPick?: string }

/**
 * The recorded model, driver and effort any re-launch of the same job id keeps (revive, repair send, redispatch);
 * never a fresh route. Unpicked: still routed (P6). An inconsistent pick, role deny or pi unavailability refuse.
 */
export function relaunchRoute(options: { home: string; record: FleetRecord & { worker: WorkerHandle }; probe?: ModelProbe; where: string }): RelaunchRoute {
	const { home, record, where } = options;
	const { model, driver, role } = record.worker;
	const config = loadRoutingConfig(home);
	const same = sameJobPick(home, record);
	const replay = same && "replay" in same ? same.replay : undefined;
	if (!replay) requireRouted(config, model, where);
	const subject = `${record.job_id}'s ${replay ? `operator pick ${model} (attempt ${replay.attempt_id})` : `recorded model ${model}`}`;
	const refuse = (refusal: "allowlist" | "availability", why: string): RoutingError => new RoutingError(`${where}: ${subject} ${why}. ` +
		"A re-launch never falls back to another model: restore it, or tear the job down and re-dispatch it for routing to decide.", { refusal });
	if (same && "inconsistent" in same) throw refuse("allowlist", `does not match ${same.inconsistent}, so neither identity is authorized`);
	const denied = deniedFor(config, role, model);
	if (denied) throw refuse("allowlist", `is now denied for role ${role} (deny_by_role.${role} matches ${denied})`);
	// A native CLI resolves its own models; pi's probe speaks only for pi workers.
	if (!driver && options.probe && !options.probe.isAvailable(model)) throw refuse("availability", "is not available to pi now");
	const thinking = record.routing?.thinking ? { thinking: record.routing.thinking } : {};
	return { model, ...thinking, ...(replay ? { replayedPick: replay.attempt_id } : {}) };
}
