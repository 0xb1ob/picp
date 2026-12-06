/**
 * R1 D2: where an operator pick enters routing and where it never re-enters. A new session of a picked job (retry,
 * recovery redispatch, pipeline recover) routes freshly; a resume of its session (revive, continue_failed) replays it.
 */

import type { FleetRecord, JobRouting, OperatorModelPickReference, OperatorPickRecord, RoutingConfig, RoutingDecision, RoutingDriver, ThinkingLevel, WorkerHandle } from "./contracts.ts";
import { claimOperatorPick, pickedJobClaim, snapshotPickedAttempt, type VerifiedPick, verifyOperatorPick } from "./operator-model-pick.ts";
import { loadProfile } from "./profiles.ts";
import { requireRouted } from "./routed-models.ts";
import { ALWAYS_AVAILABLE, deniedFor, loadRoutingConfig, type ModelProbe, resolveModel, RoutingError } from "./routing.ts";
import { driverFields } from "./dispatch-driver.ts";
import type { NativeDriver } from "./worker-driver.ts";
import { nativeDriverSpec } from "./drivers/registry.ts";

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

export interface RespawnRoute { model: string; thinking?: ThinkingLevel; routing?: JobRouting; priorPick?: string }

/**
 * The model a new-session respawn (recovery redispatch) runs. Never picked: the recorded model, which must still be
 * routed (PR2 P6). Picked: a fresh rubric route without override, recorded without `operator_pick`.
 */
export function respawnRoute(options: {
	home: string; profilesDir: string; record: FleetRecord & { worker: WorkerHandle }; probe?: ModelProbe; where: string;
}): RespawnRoute {
	const { home, record } = options;
	const config = loadRoutingConfig(home);
	const spent = pickedJobClaim(home, record.job_id);
	if (!spent) {
		requireRouted(config, record.worker.model, options.where);
		return { model: record.worker.model, ...(record.routing?.thinking ? { thinking: record.routing.thinking } : {}) };
	}
	const { operator_pick: _pick, thinking: _thinking, ...kept } = record.routing ?? { inferred: false };
	// shortcut: availability probe only, no capacity scores; upgrade when respawns need capacity-ordered fallbacks.
	const decision = resolveModel({
		profile: loadProfile(options.profilesDir, record.worker.profile), jobId: record.job_id, project: record.project, kind: record.kind,
		...(kept.scope ? { scope: kept.scope } : {}), ...(kept.risk ? { risk: kept.risk } : {}),
	}, config, options.probe ?? ALWAYS_AVAILABLE);
	// D1: a fresh pick never moves a native job to pi; a model the recorded driver cannot run refuses the respawn.
	if (record.worker.driver) nativeDriverSpec(record.worker.driver as NativeDriver).modelId(decision.model);
	const thinking = decision.thinking ? { thinking: decision.thinking } : {};
	return { model: decision.model, ...thinking, routing: { ...kept, ...thinking }, priorPick: spent.attempt_id };
}

export interface ResumeRoute { model: string; thinking?: ThinkingLevel; replayedPick?: string }

/**
 * The recorded model, driver and effort a session resume keeps; never a fresh route. Unpicked: still routed (P6).
 * A backed pick is replayed, never re-spent. An inconsistent pick, role deny or pi unavailability refuse by name.
 */
export function resumeRoute(options: { home: string; record: FleetRecord & { worker: WorkerHandle }; probe?: ModelProbe; where: string }): ResumeRoute {
	const { home, record, where } = options;
	const { model, driver, role } = record.worker;
	const config = loadRoutingConfig(home);
	const spent = pickedJobClaim(home, record.job_id);
	const pick = record.routing?.operator_pick;
	const backed = spent !== undefined && pick?.attempt_id === spent.attempt_id && pick.model === model;
	if (!backed) requireRouted(config, model, where);
	const subject = `${record.job_id}'s ${backed ? `operator pick ${model} (attempt ${pick!.attempt_id})` : `recorded model ${model}`}`;
	const refuse = (refusal: "allowlist" | "availability", why: string): RoutingError => new RoutingError(`${where}: ${subject} ${why}. ` +
		"A resume never falls back to another model: restore it, or tear the job down and re-dispatch it for routing to decide.", { refusal });
	if (pick && !backed) {
		throw refuse("allowlist", `does not match the record's operator pick ${pick.model} (attempt ${pick.attempt_id}; job claim ` +
			`${spent?.attempt_id ?? "missing"}), so neither identity is authorized`);
	}
	const denied = deniedFor(config, role, model);
	if (denied) throw refuse("allowlist", `is now denied for role ${role} (deny_by_role.${role} matches ${denied})`);
	// A native CLI resolves its own models; pi's probe speaks only for pi workers.
	if (!driver && options.probe && !options.probe.isAvailable(model)) throw refuse("availability", "is not available to pi now");
	const thinking = record.routing?.thinking ? { thinking: record.routing.thinking } : {};
	return { model, ...thinking, ...(backed ? { replayedPick: pick!.attempt_id } : {}) };
}
