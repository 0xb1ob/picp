/**
 * R1 D2: where an operator pick enters routing and where it never re-enters. A fresh dispatch of a picked job (retry,
 * pipeline recover) routes freshly; a respawn of the same job (revive, continue_failed, recovery) replays the pick.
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

export interface RespawnRoute { model: string; thinking?: ThinkingLevel; replayedPick?: string }

/**
 * The recorded model, driver and effort a respawn resumes; never a fresh route. Unpicked: still routed (PR2 P6).
 * The job's backed pick is replayed, never re-spent; role deny or (pi) availability refuse it, naming the pick.
 */
export function respawnRoute(options: { home: string; record: FleetRecord & { worker: WorkerHandle }; probe?: ModelProbe; where: string }): RespawnRoute {
	const { home, record, where } = options;
	const { model, driver, role } = record.worker;
	const config = loadRoutingConfig(home);
	const spent = pickedJobClaim(home, record.job_id);
	const pick = record.routing?.operator_pick;
	const thinking = record.routing?.thinking ? { thinking: record.routing.thinking } : {};
	if (!spent || pick?.attempt_id !== spent.attempt_id || pick.model !== model) {
		requireRouted(config, model, where);
		return { model, ...thinking };
	}
	const refuse = (refusal: "allowlist" | "availability", why: string): RoutingError => new RoutingError(`${where}: ${record.job_id}'s ` +
		`operator pick ${model} (attempt ${pick.attempt_id}) ${why}. A job takes one pick and its respawn never falls back to ` +
		"another model: restore the model, or tear the job down and re-dispatch it for routing to decide.", { refusal });
	const denied = deniedFor(config, role, model);
	if (denied) throw refuse("allowlist", `is now denied for role ${role} (deny_by_role.${role} matches ${denied})`);
	// A native CLI resolves its own models; pi's probe speaks only for pi workers.
	if (!driver && options.probe && !options.probe.isAvailable(model)) throw refuse("availability", "is not available to pi now");
	return { model, ...thinking, replayedPick: pick.attempt_id };
}
