/**
 * R1 D2: where an operator pick enters routing and where it never re-enters. Any later launch of the SAME job id
 * (revive, repair send, recovery, teardown re-dispatch) replays its claimed pick; a new job id routes normally.
 */

import type { FleetRecord, OperatorModelPickReference, OperatorPickRecord, RoutingConfig, RoutingDecision, RoutingDriver, ThinkingLevel, WorkerHandle } from "./contracts.ts";
import { claimOperatorPick, operatorPickError, pickedAttempt, replayJobPick, snapshotPickedAttempt, type VerifiedPick, verifyOperatorPick } from "./operator-model-pick.ts";
import { requireRouted } from "./routed-models.ts";
import { deniedFor, loadRoutingConfig, type ModelProbe, RoutingError } from "./routing.ts";
import { driverFields } from "./dispatch-driver.ts";

/** The pick fields a dispatch request carries; `pick`/`pickSpent` are set only by `withOperatorPick`. */
export interface PickRequest {
	jobId: string; model?: string; driver?: RoutingDriver; thinking?: ThinkingLevel; operatorQuote?: OperatorModelPickReference; pick?: VerifiedPick; pickSpent?: string;
	effortSource?: "profile";
}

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

const consumed = (jobId: string, pick: VerifiedPick, attempt: string, what: string): RoutingError => operatorPickError("operator_pick_consumed",
	`${jobId} already had its one operator pick (${pick.model}${pick.driver ? ` on ${pick.driver}` : ""}, attempt ${attempt}) and a re-dispatch ` +
	`of that job id replays it, not ${what}; omit it, or dispatch a new job id for routing to decide`);

/**
 * Verify a quote (read-only, so preview may call it), or, for an already-picked job id, replay its claimed pick (model
 * and a v2 CLI; the attempt's CLI and effort: `withReplayedAttempt`). `raw`: the caller's model, before a run's pin.
 */
export function withOperatorPick<T extends PickRequest>(home: string, raw: string | undefined, request: T, config: RoutingConfig): T {
	const { pick: _pick, pickSpent: _spent, ...clean } = request;
	const pinned = request.model !== undefined && request.model !== raw;
	if (request.operatorQuote) {
		if (pinned) requireRouted(config, request.model!, "the schedule run's model pin");
		const pick = verifyOperatorPick(home, request.operatorQuote, { model: raw, jobId: request.jobId, config, ...(request.driver ? { driver: request.driver } : {}) });
		return { ...clean, model: raw, pick } as T;
	}
	const replay = replayJobPick(home, request.jobId);
	if (!replay) return clean as T;
	if (pinned) requireRouted(config, request.model!, "the schedule run's model pin");
	const { model, driver } = replay.pick, attempt = replay.record.attempt_id;
	if (raw !== undefined && raw !== model) throw consumed(request.jobId, replay.pick, attempt, `model ${raw}`);
	if (driver && request.driver && request.driver !== driver) throw consumed(request.jobId, replay.pick, attempt, `the ${request.driver} CLI`);
	return { ...clean, model, pick: replay.pick, pickSpent: attempt, ...(driver ? { driver } : {}) } as T;
}

/**
 * A replay pins its picked attempt's CLI (even under a model-only proof) and saved effort. Another CLI or thinking
 * level refuses, as does an attempt no record or matching snapshot recovers. No saved level: the profile's, flagged.
 */
export function withReplayedAttempt<T extends PickRequest>(home: string, request: T, previous: FleetRecord | undefined, profileThinking: string | undefined): T {
	if (!request.pickSpent || !request.pick) return request;
	const attempt = pickedAttempt(home, request.jobId, request.pickSpent, request.pick, previous);
	// Missing evidence is no proof the launch failed: never fill the CLI or effort from today's defaults.
	if (!attempt) {
		throw operatorPickError("operator_pick_consumed", `${request.jobId} already had its one operator pick (${request.pick.model}, attempt ${request.pickSpent}), ` +
			`but that attempt's CLI and effort are not on record (no fleet record carries it; attempts/${request.pickSpent}.json is missing, unreadable or ` +
			"does not match its claim); refusing rather than guessing: dispatch a new job id");
	}
	const driver = (attempt.worker.driver ?? "pi") as RoutingDriver, recorded = attempt.routing?.thinking;
	if (request.driver && request.driver !== driver) throw consumed(request.jobId, request.pick, request.pickSpent, `the ${request.driver} CLI (the attempt ran on ${driver})`);
	// Today's profile is no evidence of the attempt's effort, so an explicit level is only checked against a saved one.
	if (request.thinking && request.thinking !== recorded) {
		throw consumed(request.jobId, request.pick, request.pickSpent, `thinking ${request.thinking} (${recorded ? `the attempt ran at ${recorded}` : "the attempt saved no thinking level"})`);
	}
	return { ...request, driver, ...(!recorded ? { effortSource: "profile" as const } : recorded !== profileThinking ? { thinking: recorded } : {}) };
}

/** Before a queued/armed request is stored: the quote must verify now, and is verified again at admission. */
export function checkStoredPick(home: string, jobId: string, model: string | undefined, quote: OperatorModelPickReference | undefined, driver?: RoutingDriver): void {
	if (quote) verifyOperatorPick(home, quote, { model, jobId, config: loadRoutingConfig(home), ...(driver ? { driver } : {}) });
}

/** At admission, before any side effect: a replay keeps its claimed attempt; else freeze, then spend the pick. */
export function admitOperatorPick(home: string, request: PickRequest, previous: FleetRecord | undefined, now: Date): OperatorPickRecord | undefined {
	if (request.pickSpent) return replayJobPick(home, request.jobId)?.record;
	if (previous) snapshotPickedAttempt(home, previous);
	return request.pick ? claimOperatorPick(home, request.pick, request.jobId, now) : undefined;
}

/** The decision half of `cp:routing_resolved`. */
export function decisionFields(d: RoutingDecision): Record<string, unknown> {
	return { model: d.model, source: d.source, rule: d.rule, ...(d.thinking ? { thinking: d.thinking } : {}), ...(d.attempted ? { attempted: d.attempted } : {}),
		...(d.capacity ? { capacity: d.capacity } : {}), ...(d.quota ? { quota: d.quota } : {}), ...driverFields(d), ...chosenFields(d) };
}

/** cp-nxpu: the chosen-as pair `JobRouting` and `cp:routing_resolved` persist; absent on legacy records. */
export function chosenFields(d: RoutingDecision): Pick<RoutingDecision, "chosen_as" | "chosen_reason"> {
	return { ...(d.chosen_as ? { chosen_as: d.chosen_as } : {}), ...(d.chosen_reason ? { chosen_reason: d.chosen_reason } : {}) };
}

/**
 * cp-nxpu: why the job runs on `d.model`: a human pick, a configured model, the row's default, or a failover.
 * PR-2: `parentDefault` is the parent's tool naming its row's default, which is still the default.
 */
export function withChosenAs(d: RoutingDecision, config: RoutingConfig, picked: boolean, schedulePin: boolean, parentDefault = false): RoutingDecision {
	const { chosen_reason: resolverReason, ...rest } = d;
	if (picked) return { ...rest, chosen_as: "human_request" };
	if (parentDefault) return { ...rest, chosen_as: "default" };
	if (schedulePin || d.source === "override") return { ...rest, chosen_as: "configured", chosen_reason: schedulePin ? "schedule pin" : "explicit model" };
	const row = config.rubric.find((each) => each.id === d.rule);
	if (!row || row.model === d.model) return { ...rest, chosen_as: "default" };
	return { ...rest, chosen_as: "failover", chosen_reason: resolverReason ?? d.attempted?.find((each) => each.model === row.model)?.refusal ?? "cli" };
}

/** The split: a re-launch of the SAME job id replays its backed pick; a new job id has none and routes normally. */
export type SameJobPick = { replay: OperatorPickRecord } | { inconsistent: string; claimed: boolean } | undefined;

/**
 * The record's pick when its job claim and proof back it (attempt, model, CLI); `inconsistent` names any other,
 * including a valid claim beside a record without `operator_pick` (a legacy fresh-routed retry).
 */
export function sameJobPick(home: string, record: FleetRecord & { worker: WorkerHandle }): SameJobPick {
	const backed = replayJobPick(home, record.job_id);
	const pick = record.routing?.operator_pick;
	if (!pick && !backed) return undefined;
	const proven = backed?.record, cli = backed?.pick.driver;
	if (pick && proven && pick.attempt_id === proven.attempt_id && pick.proof_id === proven.proof_id && pick.model === proven.model &&
		record.worker.model === proven.model && (!cli || cli === (record.worker.driver ?? "pi"))) return { replay: pick };
	const authorized = proven ? `${proven.model}${cli ? ` on ${cli}` : ""}, attempt ${proven.attempt_id}` : "missing";
	const held = pick ? `the record's operator pick ${pick.model} (attempt ${pick.attempt_id}; ` : "a record without its operator pick (";
	return { inconsistent: `${held}job claim and proof: ${authorized})`, claimed: proven !== undefined };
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
	const inconsistent = same && "inconsistent" in same ? same : undefined;
	const subject = `${record.job_id}'s ${replay ? `operator pick ${model} (attempt ${replay.attempt_id})` : `recorded model ${model}`}`;
	// A re-dispatch of a picked job id replays the same pick, so only a new job id lets routing decide.
	const remedy = replay ? "dispatch a new job id for routing to decide" : "tear the job down and re-dispatch it (a backed claim replays, else routing decides)";
	const refuse = (refusal: "allowlist" | "availability", why: string): RoutingError => new RoutingError(`${where}: ${subject} ${why}. ` +
		`A re-launch never falls back to another model: restore it, or ${remedy}.`, { refusal });
	const mismatch = (): RoutingError => refuse("allowlist", `does not match ${inconsistent!.inconsistent}, so neither identity is authorized`);
	// A claimed job is picked, so a rubric row cannot fix its mismatch; P6 applies only without a claim.
	if (inconsistent?.claimed) throw mismatch();
	if (!replay) requireRouted(config, model, where);
	if (inconsistent) throw mismatch();
	const denied = deniedFor(config, role, model);
	if (denied) throw refuse("allowlist", `is now denied for role ${role} (deny_by_role.${role} matches ${denied})`);
	// A native CLI resolves its own models; pi's probe speaks only for pi workers.
	if (!driver && options.probe && !options.probe.isAvailable(model)) throw refuse("availability", "is not available to pi now");
	const thinking = record.routing?.thinking ? { thinking: record.routing.thinking } : {};
	return { model, ...thinking, ...(replay ? { replayedPick: replay.attempt_id } : {}) };
}
