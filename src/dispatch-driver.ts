/**
 * Native routing S1: which driver a dispatch runs on. A pinned row (`driver`) binds (cp-qmry: never another CLI, a
 * full one queues); an Auto row resolves from its model, native first, and a refused native CLI falls to pi when pi is
 * checked. A started job keeps its driver (D1). Each driver's spec (src/drivers/registry.ts) decides eligibility.
 */
import { type Delivery, type FleetRecord, isScriptFleetRecord, type JobKind, type Role, type RoutingConfig, type RoutingDecision, type RoutingDriver } from "./contracts.ts";
import { liveNativeJobs, nativeBaseEnv, NativeDriverError, type NativeRefusal, nativeSlotRefusal, nativeThinkingEnv } from "./drivers/claude.ts";
import { nativeDriverSpec, type NativeDriverSpec, rowCli } from "./drivers/registry.ts";
import { deniedFor, type ModelProbe, pickModel, resolveWithCapacity, type RouteRequest, RoutingError } from "./routing.ts";
export { observeNative } from "./native-availability-observer.ts";
export { NativeDriverError };
import { enabledClis, loadNativeConfig, NATIVE_DRIVERS, nativeConfigFile, type NativeDriver } from "./worker-driver.ts";
import type { WorkerManager } from "./worker-manager.ts";

export interface DriverContext {
	home: string;
	jobId: string;
	kind: JobKind;
	delivery: Delivery;
	role: Role;
	jobs: readonly FleetRecord[];
	/** `cp_dispatch driver`: strict, refused rather than falling back; `pi` pins the job off native routing. */
	explicit?: RoutingDriver;
	/** Admission (not preview): take the home's one native slot before the async spawn. */
	reserve?: boolean;
	/** Native workers live in this parent that the fleet does not list (reviewers, N4h), per driver; each holds a slot. */
	nativeLive?: Partial<Record<NativeDriver, readonly string[]>>;
	/** The selected profile's name: `ops` makes a job ineligible for native. */
	profile?: string;
	/** A human's recorded per-job driver override (the only switch off the configured CLI), as `driver_reason` text. */
	driverOverride?: { driver: RoutingDriver; reason: string };
	/** Reviewer only: the held, idle author on the same CLI whose slot this reviewer may borrow (cp-912x ruling). */
	borrowFrom?: string;
	/** Admission on a full CLI: release one reported, held, idle author there (HeldRelease.makeRoom); its id or none. */
	makeNativeRoom?: (driver: NativeDriver) => Promise<string | undefined>;
}

/** Adapts a `makeRoom(jobId, role, driver)` port to `makeNativeRoom`; only a released author's id passes. */
export const nativeRoom = (makeRoom: ((jobId: string, role: Role, driver: NativeDriver) => Promise<unknown>) | undefined, jobId: string, role: Role) =>
	makeRoom ? { makeNativeRoom: async (driver: NativeDriver) => { const made = await makeRoom(jobId, role, driver); return typeof made === "string" ? made : undefined; } } : {};

type Capacity = Parameters<typeof resolveWithCapacity>[3];

/** Per home and driver, the jobs holding a native slot between route resolution and their fleet record (or failure). */
const slots = new Map<string, Set<string>>();
const slotKey = (home: string, driver: NativeDriver): string => `${home}\0${driver}`;

/** Runs one admission and releases the native slot it reserved when it settles (the fleet record holds it by then). */
export async function holdNativeSlot<T>(home: string, jobId: string, run: () => Promise<T>): Promise<T> {
	try {
		return await run();
	} finally {
		for (const driver of NATIVE_DRIVERS) {
			const held = slots.get(slotKey(home, driver));
			held?.delete(jobId);
			if (held?.size === 0) slots.delete(slotKey(home, driver));
		}
	}
}

/** Take `driver`'s slot for `jobId` until its `holdNativeSlot` settles. */
export function reserveNativeSlot(home: string, jobId: string, driver: NativeDriver): void {
	slots.set(slotKey(home, driver), (slots.get(slotKey(home, driver)) ?? new Set<string>()).add(jobId));
}

/** The routing decision plus the driver it runs on; the pi lane is `resolveWithCapacity` unchanged. */
export async function resolveDriverRoute(
	route: RouteRequest, config: RoutingConfig, probe: ModelProbe, capacity: Capacity, ctx: DriverContext,
): Promise<RoutingDecision> {
	const prior = ctx.jobs.find((job) => job.job_id === ctx.jobId);
	const locked = prior && !isScriptFleetRecord(prior) ? (prior.worker.driver ?? "pi") : undefined;
	const enabled = checkedClis(ctx.home);
	// The CLI settings bind this job to: its row's pin or Auto CLI without any model override (no row is pi).
	const configuredRow = overrideRow(route, config);
	const configuredCli = configuredRow ? rowCli(configuredRow, enabled).cli : "pi";
	const configured = configuredCli === undefined || configuredCli === "pi" ? undefined : configuredCli;
	const override = ctx.driverOverride !== undefined && ctx.driverOverride.driver === ctx.explicit ? ctx.driverOverride : undefined;
	// P3: an explicit driver other than the configured CLI is a parent's choice unless the human's v2 pick names it.
	if (ctx.explicit !== undefined && locked === undefined && ctx.explicit !== configuredCli && !override) {
		const where = configured ? `the ${nativeDriverSpec(configured).label}` : configuredCli ? "pi" : "no checked worker CLI";
		const rule = configuredRow ? `rule ${configuredRow.id}` : "no row names a CLI";
		throw new NativeDriverError(`refused: ${ctx.jobId} is configured to run on ${where} (${rule}), and a parent's driver choice is not an override; only the operator's own per-job request (cp_parent model_pick with driver) switches the CLI`, "switch", configured);
	}
	if (ctx.explicit === "pi") {
		if (locked !== undefined && locked !== "pi") throw new NativeDriverError(`refused: ${ctx.jobId} started on ${locked} and a started job keeps its driver; dispatch a new job to run pi`);
		if (locked === undefined && !enabled.includes("pi")) throw piUnchecked(ctx.jobId, "asks for pi");
		const pi = await resolveWithCapacity(route, config, probe, capacity);
		return { ...pi, requested_driver: "pi", driver: "pi", driver_reason: bounded(override?.reason ?? "explicit: cp_dispatch driver pi") };
	}
	if (locked === "pi" && ctx.explicit) {
		throw new NativeDriverError(`refused: ${ctx.jobId} started on pi and a started job keeps its driver; dispatch a new job to run native`);
	}
	if (locked !== undefined && ctx.explicit !== undefined && ctx.explicit !== locked) {
		throw new NativeDriverError(`refused: ${ctx.jobId} started on ${locked} and a started job keeps its driver; dispatch a new job to run ${ctx.explicit}`);
	}
	const picked = pickModel(route, config);
	const fresh = ctx.explicit === undefined && locked === undefined;
	const rule = !route.override ? rowOf(picked, config) : fresh ? configuredRow : undefined;
	// An Auto row resolves from the picked model (an override's included); a pin stays its CLI.
	const resolved = fresh && rule ? rowCli({ model: picked.model, thinking: picked.thinking, driver: rule.driver }, enabled) : undefined;
	const auto = resolved?.pinned === false;
	if (resolved && resolved.cli === undefined) {
		throw new NativeDriverError(`refused: ${ctx.jobId}: no checked worker CLI runs ${picked.model}${picked.thinking ? ` at thinking ${picked.thinking}` : ""} (rule ${rule!.id}, Auto; checked: ${enabled.join(", ") || "none"}); pin the rule to a CLI that runs it or pick another model`, "switch");
	}
	if (resolved?.pinned && resolved.cli === "pi" && !enabled.includes("pi")) throw piUnchecked(ctx.jobId, `is pinned to pi (rule ${rule!.id})`);
	const rowDriver = resolved?.cli === undefined || resolved.cli === "pi" ? undefined : resolved.cli;
	// A model-only change never changes a pinned CLI: a model the pinned CLI cannot run refuses (J4 used to run pi).
	if (fresh && !auto && rowDriver !== undefined && route.override && !nativeDriverSpec(rowDriver).isModel(route.override)) {
		throw new NativeDriverError(`refused: ${ctx.jobId} asks for ${route.override}, which cannot run on the configured ${nativeDriverSpec(rowDriver).label} (rule ${rule!.id}); a model change never changes the CLI — pick a model that CLI runs, or omit model`, "model", rowDriver);
	}
	// `explicit` is not `pi` here, and `locked` is a fleet `worker.driver` (a native name) or `pi`.
	const wanted = (ctx.explicit ?? (locked !== undefined && locked !== "pi" ? locked : undefined) ?? (fresh ? rowDriver : undefined)) as NativeDriver | undefined;
	// Only a fresh route no rubric rule names reaches pi here unchecked: Auto rows never resolve to it then.
	if (wanted === undefined && fresh && !enabled.includes("pi")) throw piUnchecked(ctx.jobId, "routes to pi (no rubric rule)");
	if (wanted === undefined) return resolveWithCapacity(route, config, probe, capacity);
	const spec = nativeDriverSpec(wanted);
	const why = override ? override.reason : ctx.explicit ? `explicit: cp_dispatch driver ${wanted}` : locked ? `lock: the job started on ${wanted}`
		: `${auto ? "auto" : "rule"}: ${rule!.id} ${auto ? "resolves to" : "prefers"} ${wanted}${route.override ? `; override ${route.override}` : ""}`;
	// A config error, never a silent fallback: the native primary is the row's (or caller's) own explicit model.
	spec.modelId(picked.model);
	spec.assertEffort(picked.thinking);
	const choose = async (at: DriverContext) => {
		// Selection counts fleet slots too: a lent author's is not counted there either.
		const jobs = at.borrowFrom === undefined ? at.jobs : at.jobs.filter((job) => job.job_id !== at.borrowFrom);
		const selection = { home: at.home, jobId: at.jobId, driver: wanted, kind: at.kind, role: at.role, delivery: at.delivery, jobs,
			...(at.profile !== undefined ? { profile: at.profile } : {}) };
		let selected: ReturnType<NativeDriverSpec["selectionRefusal"]> | undefined;
		let note: string | undefined;
		let model: string | undefined;
		let skipped: { category: NativeRefusal; why: string } | undefined;
		// J5: the row's native candidates in order; the first undenied one S2's subscription evidence does not block wins.
		// An explicit model is never substituted: a blocked override refuses.
		const candidates = route.override ? [picked.model] : [picked.model, ...(rule?.fallbacks ?? [])];
		for (const candidate of candidates.filter(spec.isModel)) {
			const blocked = denyRefusal(config, at.role, candidate)
				?? await (selected ??= spec.selectionRefusal(selection))
				?? (spec.availability ? await spec.availability(at.home, candidate).then((seen) => ((note = seen.note), seen.blocked)) : undefined);
			if (!blocked) { model = candidate; break; }
			skipped ??= blocked;
		}
		// The slot is still taken synchronously after the last await.
		return { model, note, skipped, refusal: model === undefined ? skipped : slotRefusal(at, wanted) };
	};
	let chosen = await choose(ctx);
	// PR-B: a full CLI releases one reported, held, idle author on it once; makeRoom holds the freed slot for this job.
	const released = chosen.refusal?.category === "occupied" && ctx.reserve ? await ctx.makeNativeRoom?.(wanted) : undefined;
	if (released !== undefined) {
		const live = ctx.nativeLive?.[wanted]?.filter((key) => key !== released);
		ctx = { ...ctx, jobs: ctx.jobs.filter((job) => job.job_id !== released), ...(live ? { nativeLive: { ...ctx.nativeLive, [wanted]: live } } : {}) };
		chosen = await choose(ctx);
	}
	const { model, note, skipped, refusal } = chosen;
	const freed = released === undefined ? "" : `; released ${released}`;
	// Only an Auto row crosses CLIs, and never on a role deny (policy, not capacity); pi re-runs its own checks.
	if (refusal && auto && refusal.category !== "denied" && enabled.includes("pi")) {
		const pi = await resolveWithCapacity(route, config, probe, capacity);
		return { ...pi, requested_driver: wanted, driver: "pi", driver_reason: bounded(`auto: ${wanted} ${refusal.category}: ${refusal.why}${freed}; pi fallback`) };
	}
	// Never another CLI: a full CLI is `occupied` (the caller queues), every other refusal is named.
	if (refusal) throw new NativeDriverError(`refused: ${ctx.jobId} cannot run on the ${spec.label} driver: ${refusal.why}${freed}`, refusal.category, wanted);
	const borrowed = ctx.borrowFrom !== undefined && slotRefusal({ ...ctx, borrowFrom: undefined }, wanted) !== undefined
		? `borrowed: reviewer using held author's slot (${ctx.borrowFrom}); ` : "";
	if (ctx.reserve) reserveNativeSlot(ctx.home, ctx.jobId, wanted);
	const native: RoutingDecision = {
		model: model!, source: picked.source, rule: picked.rule,
		...(picked.thinking ? { thinking: picked.thinking } : {}),
		...(route.override ? { requested: route.override } : {}),
		...(route.thinking ? { requested_thinking: route.thinking } : {}),
	};
	const fellBack = skipped ? `; ${skipped.category}: ${skipped.why}; native fallback ${model}` : "";
	return { ...native, requested_driver: wanted, driver: wanted, driver_reason: bounded(`${borrowed}${why}; effort ${picked.thinking ?? "CLI default"}${fellBack}${note ? `; ${note}` : ""}${freed}`) };
}

/** The checked worker CLIs; an unreadable data/native.json resolves Auto as pi (native pins refuse by name). */
function checkedClis(home: string): RoutingDriver[] {
	try {
		return enabledClis(loadNativeConfig(nativeConfigFile(home)));
	} catch {
		return ["pi"];
	}
}

const piUnchecked = (jobId: string, what: string): NativeDriverError =>
	new NativeDriverError(`refused: ${jobId} ${what}, and pi is unchecked as a worker CLI (data/native.json pi_workers is false); check pi or pick a checked CLI`, "switch");

const rowOf = (picked: ReturnType<typeof pickModel>, config: RoutingConfig) =>
	picked.source === "rubric" ? config.rubric.find((row) => row.id === picked.rule) : undefined;

/**
 * J4: the row the role would get without the override; only its `driver` is read. No row (or a refused one) is pi.
 * The J5 walk reads a row's fallbacks only without an override: an explicit model is never substituted.
 */
function overrideRow(route: RouteRequest, config: RoutingConfig): RoutingConfig["rubric"][number] | undefined {
	try {
		return rowOf(pickModel({ ...route, override: undefined }, config), config);
	} catch (error) {
		if (error instanceof RoutingError) return undefined;
		throw error;
	}
}

/** `pickModel` skips role deny for a row with fallbacks (the pi walk filters there): check the native primary. */
function denyRefusal(config: RoutingConfig, role: Role, model: string): { category: NativeRefusal; why: string } | undefined {
	const pattern = deniedFor(config, role, model);
	return pattern === undefined ? undefined : { category: "denied", why: `deny_by_role.${role} matches ${pattern} for ${model}` };
}

/** Checked synchronously after the last await, so admissions in one parent never overfill a driver's N slots. */
function slotRefusal(ctx: DriverContext, driver: NativeDriver): { category: NativeRefusal; why: string } | undefined {
	const holders = [...liveNativeJobs(ctx.jobs, driver), ...(slots.get(slotKey(ctx.home, driver)) ?? []), ...(ctx.nativeLive?.[driver] ?? [])]
		.filter((id) => id !== ctx.borrowFrom);
	const spec = nativeDriverSpec(driver);
	return nativeSlotRefusal(holders, ctx.jobId, spec.maxConcurrent(ctx.home), "live or being admitted", spec.noun);
}

/** Keys of this parent's live native workers other than `except`'s, per driver: reviewers hold slots, no record. */
export function liveNativeWorkers(manager: Pick<WorkerManager, "active">, except: string): Partial<Record<NativeDriver, string[]>> {
	const live: Partial<Record<NativeDriver, string[]>> = {};
	for (const worker of manager.active) if (worker.driver !== undefined && worker.key !== except) (live[worker.driver] ??= []).push(worker.key);
	return live;
}

/** The three driver fields `JobRouting` and `cp:routing_resolved` persist; absent is pi. */
export function driverFields(decision: RoutingDecision): Pick<RoutingDecision, "requested_driver" | "driver" | "driver_reason"> {
	const { requested_driver, driver, driver_reason } = decision;
	return { ...(requested_driver ? { requested_driver } : {}), ...(driver ? { driver } : {}), ...(driver_reason ? { driver_reason } : {}) };
}

/** Spawn fields for the decided driver: the native worker gets its routed effort and the job's base branch (its
 * forge tools' PR base and refused push target); pi gets nothing extra. */
export function nativeSpawn(decision: RoutingDecision, base?: string): { driver?: NativeDriver; extraEnv?: Record<string, string> } {
	if (decision.driver === "codex") return { driver: "codex", extraEnv: { ...nativeThinkingEnv(decision.thinking), ...nativeBaseEnv(base) } };
	return decision.driver === "claude" ? { driver: "claude", extraEnv: { ...nativeThinkingEnv(decision.thinking), ...nativeBaseEnv(base) } } : {};
}

function bounded(reason: string): string {
	return reason.length > 200 ? `${reason.slice(0, 199)}…` : reason;
}
