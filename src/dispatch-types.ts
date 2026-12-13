import type { CapacityReader } from "./capacity.ts";
import type { Delivery, JobKind, JobRouting, OperatorPickRecord, Risk, Role, RoutingConfig, RoutingDecision, Scope, ThinkingLevel } from "./contracts.ts";
import type { DriverContext } from "./dispatch-driver.ts";
import type { GitRunner, WorkerObserverOptions } from "./dispatch.ts";
import type { HardBoundsWatch } from "./bounds.ts";
import type { FailureMonitor } from "./failures.ts";
import type { FleetStore } from "./fleet.ts";
import type { EnvelopeIntake } from "./intake.ts";
import type { Ledger } from "./ledger.ts";
import type { LeaseManager } from "./leases.ts";
import type { MandateStore } from "./mandate.ts";
import type { SuppliedBy } from "./pipeline.ts";
import type { BindPrInput, BoundPrFacts } from "./pr-bind.ts";
import type { Preflight, PreflightResult } from "./preflight.ts";
import type { ProjectRegistry } from "./projects.ts";
import type { QuotaEligibility } from "./quota-continuation-policy.ts";
import type { PickRequest } from "./reroute.ts";
import type { PipelineRecordedRisk } from "./risk-warning.ts";
import type { ModelProbe } from "./routing.ts";
import type { RunRegistry } from "./runs.ts";
import type { SettleWatcher } from "./settle.ts";
import type { ResolvedSkill } from "./viewer/skill-catalog.ts";
import type { WorkerManager } from "./worker-manager.ts";
import type { DepsPorts } from "./worktree-deps.ts";

export interface DispatchRequest extends PickRequest {
	jobId: string;
	task?: string;
	/** Provenance only in the brief; the reader serves the frozen input. */
	taskFile?: string;
	attachments?: string[];
	askQuestion?: true;
	approvedGate?: { jobId: string; digest: string };
	expectedGeneration?: string;
	deferInputs?: (stage: () => string) => void;
	observeForeignCi?: () => Promise<{ line: string } | undefined>;
	scope?: Scope;
	risk?: Risk;
	inputsFrom?: SuppliedBy;
	recordedRisk?: PipelineRecordedRisk;
	driver?: DriverContext["explicit"];
	model?: string;
	/** PR-2: set only by the parent's tools; such a model other than the row default needs the human's pick. */
	modelFrom?: "parent";
	thinking?: ThinkingLevel;
	profile?: string;
	base?: string;
	fetch?: boolean;
	wallClockSeconds?: number;
	toolCallCap?: number;
	foreignCi?: string;
	skills?: string[];
	pr?: string;
	queuedAt?: string;
}

export interface DispatchResult {
	job_id: string;
	mandate_id?: string;
	/** A committed continuation's admission: successor scope, remaining original budget, deadline versus expiry. */
	continuation?: string;
	/** `cp_dispatch pr`: the other ledger job that created the bound branch. */
	continues?: string;
	worker: string;
	worktree: string;
	branch: string;
	state: "dispatched" | "promote";
	receipt: "accepted" | "refused";
	model?: string;
	operator_pick?: OperatorPickRecord;
	profile?: string;
	routing?: string;
	pid?: number;
	session_id?: string;
	promote?: PreflightResult["promote"];
	findings?: PreflightResult["findings"];
	wall_clock_seconds?: number;
	risk_warning?: string;
	admission_note?: string;
	skills?: string[];
	skills_not_applied?: string[];
}

/** Dispatch rechecks authority before acquiring a lease. */
export interface DispatchPreview {
	preview: true;
	job_id: string;
	mandate_id?: string;
	admission_note?: string;
	project: string;
	kind: JobKind;
	delivery: Delivery;
	profile: string;
	routing: JobRouting;
	decision?: RoutingDecision;
	line?: string;
	availability?: { available: boolean; supported_thinking?: ThinkingLevel[] };
	error?: string;
	task: { source: "task" | "task_file"; bytes: number; path?: string };
	blockers?: string[];
	mandate_gate?: string;
	/** Why the gate would ask: the risk-source evidence. */
	mandate_gate_reason?: string;
	quota_continuation: QuotaEligibility;
	skills?: ResolvedSkill[];
}

export interface DispatcherOptions extends Pick<WorkerObserverOptions, "onUsage"> {
	capacity?: CapacityReader;
	home: string;
	profilesDir: string;
	briefsDir: string;
	ledger: Ledger;
	registry: ProjectRegistry;
	fleet: FleetStore;
	preflight: Preflight;
	leases: LeaseManager;
	manager: WorkerManager;
	routing: RoutingConfig;
	probe: ModelProbe;
	runs?: RunRegistry;
	intake?: EnvelopeIntake;
	failures?: FailureMonitor;
	settle?: SettleWatcher;
	bounds?: HardBoundsWatch;
	git?: GitRunner;
	now?: () => Date;
	promptTimeoutMs?: number;
	mandates?: MandateStore;
	deps?: DepsPorts;
	makeRoom?: (jobId: string, role: Role, driver?: Parameters<NonNullable<DriverContext["makeNativeRoom"]>>[0]) => Promise<(() => void) | string | undefined>;
	skillAgentDir?: string;
	bindPr?: (input: BindPrInput) => Promise<BoundPrFacts>;
	quota?: { recordEligibility(jobId: string, eligibility: QuotaEligibility): void };
}
