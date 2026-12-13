/**
 * P11d behavior 10: the research pipeline through a real CommandPost (cp_pipeline's start, advance and reanchor) with
 * mock-model planner, gate-reviewer and implementer workers on a treehouse pool; moved from tests/pipeline.test.ts.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { EscalationStore, gateOverride } from "../../src/escalation.ts";
import { MandateStore } from "../../src/mandate.ts";
import { CommandPost } from "../../src/command-post.ts";
import {
	type GateVerdict,
	DEFAULT_ORIGIN,
	EMPTY_USAGE,
	isoTimestamp,
	LAYOUT,
	paths,
	type ReviewSurface,
	MINIMAL_PLAN_SUMMARY,
	type OperatorModelPickReference,
	unreportedWorkPresent,
	SCHEMA_VERSION,
} from "../../src/contracts.ts";
import { MAX_RECOVERY_PROMPTS, MAX_REPORT_NUDGES } from "../../src/settle.ts";
import { QuestionStore } from "../../src/questions.ts";
import { ReviewApprovalStore } from "../../src/review-approval.ts";
import { initJobsDocument } from "../../src/ledger.ts";
import { addTaskAddendum } from "../../src/task-addenda.ts";
import { ReviewRuns, type ReviewWakeup } from "../../src/review-runs.ts";
import { type Authorizer, formatAdvance, type AdvanceResult, composeImplementationRouting } from "../../src/pipeline.ts";
import { registerReviewTools } from "../../extensions/command-post/tools-review.ts";
import {
	routeNamed,
	COMMAND_POST_EXTENSION,
	startPiChild,
	createAgentDir,
	createScratchHome,
	createScratchRepo,
	enableTreehouse,
	MockProvider,
	readRunEvents,
	REPO_ROOT,
	type ScriptStep,
	treehouse,
	treehouseAvailable,
	waitFor,
} from "../harness/index.ts";
import { seedOperatorPick } from "../harness/operator-pick.ts";

const SKIP = treehouseAvailable() ? false : "the pipeline e2e needs treehouse on PATH";

// ---------------------------------------------------------------------------
// the pipeline, for real
// ---------------------------------------------------------------------------

interface Bench {
	home: string;
	/** A scripted model the rubric never picks: only an explicit override can route to it. */
	named: string;
	post: CommandPost;
	provider: MockProvider;
	agentDir: ReturnType<typeof createAgentDir>;
	clone: string;
	approvals: string[];
	/** What the authorizer will answer next. */
	answer: { approved: boolean } | undefined;
	sent: ReviewWakeup[];
	/** Hand back and wait for one attempt's chain to finish. */
	settle(jobId: string, surface: ReviewSurface, attempt: number): Promise<void>;
	/** Advance until nothing is pending: every reviewer the ladder starts is handed back and settled first. */
	advanceThrough(researchId: string): Promise<AdvanceResult>;
}

const ARTIFACT_BODY = [
	"# Goal",
	"Bump x to 2 in src/app.ts.",
	"",
	"# File list",
	"- src/app.ts",
	"",
	"# Test plan",
	"npm test",
	"",
	"# Unknowns/Blockers",
	"none",
	"",
].join("\n");

async function bench(t: { after(fn: () => void | Promise<void>): void }, gateSteps: ScriptStep[], shipSteps: ScriptStep[] = [{ kind: "text", text: "Working on it." }]): Promise<Bench> {
	const home = createScratchHome();
	const repo = createScratchRepo({ name: "demo", files: { "README.md": "# demo\n", "src/app.ts": "export const x = 1;\n" } });
	const provider = await MockProvider.start();
	const agentDir = createAgentDir({ provider });
	initJobsDocument(home.path, "cp");

	// A planner that writes its artifact and never reports: the ported
	// hung-planner case, which the pipeline must be able to gate anyway.
	const planner = provider.addScript(
		"pipe-research",
		[
			{
				kind: "tool_calls",
				calls: [{ name: "bash", args: { command: `cat > "$CP_ARTIFACT_PATH" <<'EOF'\n${ARTIFACT_BODY}EOF` } }],
				usage: { prompt_tokens: 800, completion_tokens: 60 },
			},
			{ kind: "text", text: "Artifact written." },
		],
		{ onExhausted: "repeat" },
	);
	const reviewer = provider.addScript("pipe-gate", gateSteps);
	const implementer = provider.addScript("pipe-ship", shipSteps, { onExhausted: "repeat" });
	const named = provider.addScript("pipe-ship-named", shipSteps, { onExhausted: "repeat" });
	agentDir.writeModels(provider);

	// One rubric row per role, pinning each to a scripted model — exactly how an
	// operator writes routing policy now that pins are gone (cp-cxt).
	mkdirSync(join(home.path, LAYOUT.data), { recursive: true });
	writeFileSync(
		join(home.path, LAYOUT.routingFile),
		JSON.stringify({
			schema_version: SCHEMA_VERSION,
			allow: ["mock/*"],
			rubric: [
				{ id: "planner", role: "planner", model: planner },
				{ id: "gate-reviewer", role: "gate-reviewer", model: reviewer },
				{ id: "implementer", role: "implementer", model: implementer },
			],
		}),
	);

	const approvals: string[] = [];
	const state: Bench = {
		home: home.path,
		named,
		post: undefined as unknown as CommandPost,
		provider,
		agentDir,
		clone: "",
		approvals,
		answer: { approved: true },
		sent: [],
		settle: async () => {},
		advanceThrough: async () => {
			throw new Error("bench not built");
		},
	};
	const authorizer: Authorizer = {
		async ask(checkpoint) {
			approvals.push(checkpoint.job_id);
			// The question is on disk before anyone is asked: a crash cannot look like a yes.
			assert.equal(JSON.parse(readFileSync(join(home.path, paths.checkpointFile(checkpoint.job_id)), "utf8")).decision, "pending");
			return state.answer ? { approved: state.answer.approved, by: "test operator" } : undefined;
		},
	};

	const post = new CommandPost({
		home: home.path,
		packageRoot: REPO_ROOT,
		parentEnv: { ...process.env, ...agentDir.env },
		authorizer,
	});
	state.post = post;
	const sent: ReviewWakeup[] = [];
	// The in-process transport is its own arrival, so a later real parent never replays these verdicts before its prompt.
	post.reviewRuns.wakeupPort = (wakeup) => (sent.push(wakeup), post.reviewRuns.confirm([ReviewRuns.deliveryKey(wakeup)]), true);
	state.sent = sent;
	state.settle = async (jobId, surface, attempt) => {
		const key = ReviewRuns.key(jobId, surface, attempt);
		post.reviewRuns.handBack(key);
		await post.reviewRuns.settled(key);
	};
	state.advanceThrough = async (researchId) => {
		let result = await post.advancePipeline(researchId);
		for (let guard = 0; result.pending && guard < 10; guard += 1) {
			const owner = result.pending.surface === "review" ? result.ship_id : result.research_id;
			await state.settle(owner, result.pending.surface, result.pending.attempt);
			result = await post.advancePipeline(researchId);
		}
		return result;
	};

	await post.registry.register({ name: "demo", clone_url: repo.remote as string, delivery: "local" });
	execFileSync("git", ["clone", "--quiet", repo.remote as string, post.registry.pathOf("demo")]);
	state.clone = post.registry.pathOf("demo");
	const pool = enableTreehouse(state.clone, { maxTrees: 3 });

	t.after(async () => {
		await post.shutdown();
		try {
			treehouse(state.clone, "prune");
		} catch {
			// the pool root goes next anyway
		}
		pool.cleanup();
		agentDir.cleanup();
		repo.cleanup();
		home.cleanup();
		await provider.stop();
	});

	return state;
}

function verdict(jobId: string, overrides: Record<string, unknown>): ScriptStep {
	return {
		kind: "tool_calls",
		calls: [
			{
				name: "report_verdict",
				args: {
					job_id: jobId,
					verdict: "pass",
					flags: { destructive_scope: false, scope_growth: false, blocking_unknowns: false },
					reasons: ["file list is concrete"],
					...overrides,
				},
			},
		],
		usage: { prompt_tokens: 700, completion_tokens: 40 },
	};
}

/** Start a pipeline and wait for the scripted planner to write its artifact (no envelope). */
async function startWithArtifact(b: Bench, slug: string): Promise<{ researchId: string; shipId: string; artifactPath: string }> {
	const started = await b.post.startPipeline({
		title: `bump ${slug}`,
		project: "demo",
		task: "Bump x to 2 in src/app.ts.",
		delivery: "local",
		slug,
		reasons: ["scope L"],
		fetch: false,
	});
	const artifactPath = await artifactWritten(b, started.research_id);
	return { researchId: started.research_id, shipId: started.ship_id, artifactPath };
}

/**
 * H7: wait on the gate's own predicate (non-empty), not existsSync: `cat > file`
 * creates it empty, and an advance then saw "no artifact yet". 10 s harness bound.
 */
async function artifactWritten(b: Bench, researchId: string): Promise<string> {
	await waitFor(() => b.post.artifacts.has(researchId), (there) => there, { what: "the planner's artifact" });
	return b.post.artifacts.file(researchId);
}

/**
 * A revise sent during the hung planner's nudge turn is a steer (`queued`); once the nudge budget is spent and the
 * worker idles it is a prompt (`delivered`). Wait for that, so the receipt never depends on the gate's timing.
 */
async function hungPlannerIdle(b: Bench, researchId: string): Promise<void> {
	await waitFor(
		() => {
			const record = b.post.fleet.get(researchId);
			const settles = record?.unreported_settles ?? 0;
			const bound = unreportedWorkPresent(record?.unreported_work) ? MAX_RECOVERY_PROMPTS : MAX_REPORT_NUDGES;
			const busy = b.post.manager.get(researchId)?.worker.busy ?? true;
			return { settles, bound, busy };
		},
		(state) => state.settles > state.bound && !state.busy,
		{ timeoutMs: 60_000, what: "the hung planner idle after its report nudge" },
	);
}

const NO_FLAGS = { destructive_scope: false, scope_growth: false, blocking_unknowns: false };
/** The tracker's confident planner: scope M, high confidence, nothing destructive or blocked. */
const CONFIDENT = { scope: "M", confidence: "high", destructive_scope: false, blocking_unknowns: false };

/** A full, contract-valid filed envelope: the mock planner never reports, and intake quarantines a partial one. */
function writeEnvelope(b: Bench, researchId: string, selfAssessment: object): void {
	const file = join(b.home, paths.envelopeFile(researchId));
	mkdirSync(dirname(file), { recursive: true });
	const envelope = { job_id: researchId, kind: "research", status: "done", summary: "plan complete", artifact_path: b.post.artifacts.file(researchId),
		plan_summary: MINIMAL_PLAN_SUMMARY, self_assessment: selfAssessment };
	writeFileSync(file, JSON.stringify({ schema_version: SCHEMA_VERSION, job_id: researchId, received_at: isoTimestamp(), attempt: 1, envelope }));
}

/** The implementer dispatch's own `routing_resolved` record, as its run log carries it. */
function routedOf(b: Bench, jobId: string): Record<string, any> | undefined {
	if (!existsSync(join(b.home, paths.eventsFile(jobId)))) return undefined;
	return readRunEvents(b.home, jobId).findLast((event) => event.type === "routing_resolved")?.payload as Record<string, any>;
}

interface Case {
	task: string;
	scope?: "S" | "M" | "L";
	risk?: "low" | "high";
	assessment?: object;
	gate?: Record<string, unknown>;
	prep?: (ids: { researchId: string; shipId: string }) => void | Promise<void>;
	keep?: boolean;
	again?: boolean;
	implementerModel?: string;
	/** Started as the parent's tool does, with the human's pick for `implementerModel`. */
	quote?: OperatorModelPickReference;
	plan?: string;
}

let cases = 0;
const planned = new WeakMap<Bench, number>();
/** One pipeline from start to its implementer: a written plan and envelope, the scripted gate, then the bench's answer. */
async function handoff(b: Bench, steps: ScriptStep[], c: Case) {
	if (c.implementerModel) routeNamed(b.home, [c.implementerModel]);
	const started = await b.post.startPipeline({ title: `case ${++cases}`, project: "demo", task: c.task, delivery: "local", fetch: false,
		...(c.scope ? { scope: c.scope } : {}), ...(c.risk ? { risk: c.risk } : {}), ...(c.implementerModel ? { implementerModel: c.implementerModel } : {}),
		...(c.quote ? { modelFrom: "parent" as const, implementerOperatorQuote: c.quote } : {}) });
	const ids = { researchId: started.research_id, shipId: started.ship_id };
	const nth = (planned.get(b) ?? 0) + 1;
	planned.set(b, nth);
	// Only a bench's first planner runs the scripted `cat`; the shared script replays its closing text after that.
	if (nth === 1) await artifactWritten(b, ids.researchId);
	if (nth > 1 || c.plan) writeFileSync(b.post.artifacts.file(ids.researchId), c.plan ?? ARTIFACT_BODY);
	if (c.assessment) writeEnvelope(b, ids.researchId, c.assessment);
	steps.push(verdict(ids.researchId, c.gate ?? {}));
	const gating = await b.post.advancePipeline(ids.researchId);
	if (gating.pending) await b.settle(ids.researchId, gating.pending.surface, gating.pending.attempt);
	// After the gate, which copies the frozen task, and before #authorize composes routing from it.
	await c.prep?.(ids);
	const result = await b.advanceThrough(ids.researchId).catch((error: Error) => error);
	const again = c.again ? await b.post.advancePipeline(ids.researchId) : undefined;
	const evidence = (b.post.checkpoints.get(ids.shipId)?.evidence ?? []).join("\n");
	const labels = ((await b.post.ledger().show(ids.shipId)).labels ?? []).filter((label) => label.startsWith("risk:"));
	for (const id of [ids.researchId, ...(c.keep ? [] : [ids.shipId])]) {
		if (b.post.fleet.get(id) && b.post.fleet.get(id)?.phase !== "done") await b.post.tearDown(id, { force: true });
	}
	return { ...ids, result: result as AdvanceResult, error: result instanceof Error ? result : undefined, again, evidence, labels, routed: routedOf(b, ids.shipId) ?? {} };
}

/** Make the pipeline record legacy: no frozen `task_impact`, and optionally no research routing or original task. */
async function legacy(b: Bench, researchId: string, routing?: object | "none", task?: "none" | "dir"): Promise<void> {
	const { task_impact: _dropped, ...record } = b.post.pipeline().store.require(researchId);
	b.post.pipeline().store.write(record);
	await b.post.fleet.mutate((jobs) => {
		const job = jobs.find((each) => each.job_id === researchId);
		if (job && routing === "none") delete job.routing;
		else if (job && routing) job.routing = routing as never;
	});
	const frozen = join(b.home, paths.originalTaskFile(researchId));
	if (task) rmSync(frozen, { force: true });
	// A directory where the file should be is "exists, unreadable" for root too; chmod 000 is not.
	if (task === "dir") mkdirSync(frozen);
}

test(
	"P11d-handoff: pipeline: two dep-linked issues, hung-planner gate, one revise, authorization, implementer hand-off",
	{ skip: SKIP, timeout: 300_000 },
	async (t) => {
		// The reviewer's script serves both attempts, in order: revise, then pass.
		// The job ids are only known after `start`, so the verdicts are filled in
		// once the pipeline exists (the script is consumed later, on the gate run).
		const steps: ScriptStep[] = [];
		const b = await bench(t, steps);

		const started = await b.post.startPipeline({
			title: "bump x",
			project: "demo",
			task: "Bump x to 2 in src/app.ts.",
			delivery: "local",
			slug: "bump-x",
			reasons: ["scope L"],
			fetch: false,
		});
		const { research_id: researchId, ship_id: shipId } = started;
		steps.push(verdict(researchId, { verdict: "revise", revisions: ["name the exact test command"] }), verdict(researchId, {}));

		// --- the ledger is the operator's view: two issues, dep-linked --------
		const ledger = b.post.ledger();
		const research = await ledger.show(researchId);
		const ship = await ledger.show(shipId);
		assert.match(research.title, /^research: bump x/);
		assert.match(ship.title, /^ship: bump x/);
		assert.ok(research.labels?.includes("kind:research"));
		assert.ok(ship.labels?.includes("kind:ship"));
		assert.ok(ship.labels?.includes("delivery:local"));
		assert.deepEqual(await ledger.blockersOf(shipId), [researchId], "the ship job must be blocked by the research");
		assert.equal(started.dispatch?.receipt, "accepted");
		assert.equal(b.post.pipeline().store.require(researchId).state, "researching");

		// --- the planner writes its artifact and hangs (no envelope) -------
		const artifactPath = await artifactWritten(b, researchId);
		assert.equal(b.post.fleet.get(researchId)?.reported_at, undefined, "this run is the hung-planner case");
		// /cp-plan on the ship id resolves through the pipeline record before any checkpoint names the research.
		assert.deepEqual([b.post.planTarget(shipId).kind, b.post.planTarget(shipId).researchId], ["artifact", researchId]);
		assert.equal(b.post.planTarget("cp-unknown-ship").kind, "absent");
		await hungPlannerIdle(b, researchId);

		// --- advance #1: spawn the gate reviewer and return at once -----------
		const first = await b.post.advancePipeline(researchId);
		assert.equal(first.state, "gating");
		assert.equal(first.next, "wait");
		assert.equal(first.hung_planner, true, "an artifact without an envelope is still evidence");
		assert.equal(first.gate, undefined, "the verdict is not in the tool result any more");
		assert.equal(first.pending?.surface, "gate");
		assert.equal(first.pending?.attempt, 1);
		assert.ok(existsSync(join(b.home, paths.pendingReviewFile(researchId, "gate", 1))));

		// While the reviewer runs, advancing again changes nothing and says why.
		const busy = await b.post.advancePipeline(researchId);
		assert.equal(busy.next, "wait");
		assert.match(busy.message, /gate attempt 1 is running/);

		// The verdict lands in the background; the wake-up names the next step.
		await b.settle(researchId, "gate", 1);
		assert.equal(b.sent.at(-1)?.surface, "gate");
		assert.match(b.sent.at(-1)?.content ?? "", /gate attempt 1: revise/);
		assert.match(b.sent.at(-1)?.content ?? "", /revise delivered: delivered/);
		assert.match(b.sent.at(-1)?.content ?? "", new RegExp(`Next: call cp_pipeline advance ${researchId}`));

		// --- advance #2: the revise was already delivered by finish -----------
		const idle = await b.post.advancePipeline(researchId);
		assert.equal(idle.state, "gating");
		assert.equal(idle.next, "wait");
		assert.equal(idle.gate, undefined, "an unchanged artifact is not re-gated");
		assert.match(idle.message, /has not changed yet/, "and it says so, instead of reading like progress");
		assert.equal(b.approvals.length, 0, "nothing is authorized before a pass");

		// --- the planner revises: a newer artifact is a new artifact -------
		writeFileSync(artifactPath, `${ARTIFACT_BODY}\n# Test plan\nnpm test -- pipeline\n`);
		const future = new Date(Date.now() + 2000);
		utimesSync(artifactPath, future, future);

		// --- advance #3: a changed artifact is re-gated; the pass lands later --
		const regate = await b.post.advancePipeline(researchId);
		assert.equal(regate.next, "wait");
		assert.equal(regate.pending?.attempt, 2);
		await b.settle(researchId, "gate", 2);
		assert.match(b.sent.at(-1)?.content ?? "", /gate attempt 2: pass/);

		const pointer = join(b.home, paths.gateRunDir(researchId, 2), "input-generation");
		const generation = readFileSync(pointer, "utf8");
		rmSync(pointer);
		await assert.rejects(() => b.post.advancePipeline(researchId), /input-generation/);
		assert.equal(b.post.checkpoints.get(shipId), undefined);
		writeFileSync(pointer, generation);
		// --- advance #4: pass -> close research -> authorize -> implement -----
		const second = await b.post.advancePipeline(researchId);
		assert.equal(second.gate, undefined, "the verdict was read from disk, not decided here");
		assert.equal(second.state, "implementing");
		assert.equal(second.next, "wait");
		assert.deepEqual(b.approvals, [shipId], "the human was asked exactly once");

		// The research job is closed in the ledger, with the verdict as the reason.
		const closed = await ledger.show(researchId);
		assert.equal(closed.status, "closed");
		assert.match(String(closed.close_reason), /gate pass \(attempt 2/);

		// The authorization is journaled.
		const checkpoint = b.post.checkpoints.get(shipId);
		assert.equal(checkpoint?.decision, "approved");
		assert.equal(checkpoint?.decided_by, "test operator");
		assert.equal(checkpoint?.research_id, researchId);
		assert.ok(checkpoint?.evidence?.some((item) => item.startsWith("gate: pass")));
		assert.ok(!JSON.stringify(checkpoint).includes("# Goal"), "evidence is a headline, never a body");

		// The research lease came back before the implementer took one.
		assert.equal(second.teardown?.torn_down, true);
		assert.equal(b.post.fleet.get(researchId)?.phase, "done");

		// The hand-off is a file: the artifact, copied in code, never in context —
		// but wrapped in framing that says it is a specification to implement, not
		// the planner's own instructions.
		const taskFile = join(b.home, paths.taskFile(shipId));
		for (const approvedGate of [{ jobId: researchId, digest: "0".repeat(64) }, { jobId: shipId, digest: generation }]) {
			await assert.rejects(() => b.post.dispatch({ jobId: shipId, taskFile, approvedGate }), /checkpoint source or digest differs/);
		}
		const taskFileBody = readFileSync(taskFile, "utf8");
		assert.ok(taskFileBody.includes(readFileSync(artifactPath, "utf8")), "the artifact body reaches the worker intact");
		assert.match(taskFileBody, /specification/i);
		assert.match(taskFileBody, /implement/i);
		assert.match(taskFileBody, new RegExp(shipId));
		// cp-pipeline-handoff-framing-dz9: before the divider, the framing defuses the planner's read-only voice and
		// states the ship job's own frozen task as the boundary; the body follows it.
		const [framing = ""] = taskFileBody.split("\n---\n");
		assert.match(framing, new RegExp(`^# Specification from ${researchId}`));
		assert.match(framing, /first-person voice[^]*not instructions to you/);
		assert.match(framing, /out of scope/);
		assert.ok(framing.includes(`## Your scope for ${shipId}`));
		assert.ok(framing.includes("Bump x to 2 in src/app.ts."), "the ship job's frozen task is the scope boundary");
		assert.equal(second.dispatch?.receipt, "accepted");
		// cp-n7w: the brief points at the task file rather than inlining its body,
		// so the credential guard never sees artifact text — only the pointer.
		const brief = readFileSync(join(b.home, paths.briefFile(shipId)), "utf8");
		assert.ok(!brief.includes("npm test -- pipeline"), "the artifact body never enters the brief");
		assert.ok(brief.includes(taskFile), "the brief points the implementer at the task file instead");
		assert.equal(b.post.fleet.get(shipId)?.phase, "waiting");
		assert.equal(b.post.pipeline().store.require(researchId).state, "implementing");

		// Two gate attempts, both on disk, both schema-valid.
		assert.ok(existsSync(join(b.home, paths.gateFile(researchId, 1))));
		assert.ok(existsSync(join(b.home, paths.gateFile(researchId, 2))));
		// cp-yi73: attempt 1 revised, so the bytes that attempt was judging are kept
		// (the store has moved on since). Attempt 2 passed, so its scratch copy is
		// gone — while the attempt's own record (verdict.json) stays put.
		assert.ok(statSync(join(b.home, paths.gateScratchDir(researchId, 1), "artifact.md")).size > 0);
		assert.ok(!existsSync(join(b.home, paths.gateScratchDir(researchId, 2))));
		assert.ok(existsSync(join(b.home, paths.gateVerdictFile(researchId, 2))));

		// --- advance #3: an implementer that exists ends the ladder -----------
		// A settled record still says "gate: pass" and "checkpoint: approved", so
		// without this guard a second advance walks straight back down to
		// #dispatchImplementer and puts a second worker on one ship job.
		const working = await b.post.advancePipeline(researchId);
		assert.equal(working.state, "implementing");
		assert.equal(working.next, "wait");
		assert.equal(working.dispatch, undefined, "one ship job never gets a second implementer");
		assert.equal(working.gate, undefined, "a spent gate is not re-run");
		assert.equal(b.approvals.length, 1, "and the human is not asked twice");

		await b.post.tearDown(shipId, { force: true });

		// --- advance #4: `done` is reachable ---------------------------------
		const finished = await b.post.advancePipeline(researchId);
		assert.equal(finished.state, "done", "the implementer reported: the contract's terminal state");
		assert.equal(finished.next, "done");
		assert.equal(b.post.pipeline().store.require(researchId).state, "done");
	},
);

// riskkw (cp-yxgl review): the gate's own flags must reach the implementer's gate — a plan the
// reviewer flagged is refused before any lease under `ask_on: [risk:high]`, through the real
// dispatcher and its real mandate gate, and the ledger label follows the assessed value.
test("P11d-riskkw-gate: riskkw: a gate-flagged plan is refused at the implementer handoff under ask_on risk:high", { skip: SKIP, timeout: 300_000 }, async (t) => {
	const steps: ScriptStep[] = [];
	const b = await bench(t, steps);
	const mandates = new MandateStore(b.home);
	mandates.issue({
		projects: ["demo"],
		objective: "ship the web-search safety plan",
		expiry: isoTimestamp(new Date(Date.now() + 86_400_000)),
		spend_cap: { usd: 50, tokens: 1_000_000 },
		job_cap: 10,
		ask_on: ["risk:high"],
	});

	const started = await b.post.startPipeline({
		title: "give workers web tools",
		project: "demo",
		task: "Give research workers web tools.",
		delivery: "local",
		slug: "riskkw-gate",
		fetch: false,
	});
	const { research_id: researchId, ship_id: shipId } = started;
	// The gate passes the plan but reports what it could not resolve — the reviewer's own read of it.
	steps.push(verdict(researchId, { flags: { destructive_scope: false, scope_growth: false, blocking_unknowns: true } }));
	await artifactWritten(b, researchId);

	await assert.rejects(() => b.advanceThrough(researchId), /risk:high under ask_on/);

	const raised = new EscalationStore({ home: b.home }).open();
	const riskHigh = raised.find((item) => item.kind === "risk_high_irreversible");
	assert.equal(riskHigh?.job_ids.includes(shipId), true, `the dispatch gate raised the risk:high escalation for the ship job; open: ${JSON.stringify(raised.map((item) => [item.kind, item.job_ids]))}`);
	assert.equal(b.post.fleet.get(shipId), undefined, "refused before any lease or fleet record");
	assert.equal((await b.post.ledger().show(shipId)).labels?.includes("risk:high"), true, "the ledger label follows the assessed high");
});

test("P11d-unanswered: pipeline: without a human answer nothing is dispatched", { skip: SKIP, timeout: 300_000 }, async (t) => {
	const steps: ScriptStep[] = [];
	const b = await bench(t, steps);
	b.answer = undefined; // the operator is not there to answer

	const started = await b.post.startPipeline({
		title: "bump x",
		project: "demo",
		task: "Bump x to 2 in src/app.ts.",
		delivery: "local",
		slug: "bump-x",
		fetch: false,
	});
	const { research_id: researchId, ship_id: shipId } = started;
	steps.push(verdict(researchId, {}));

	await artifactWritten(b, researchId);

	const pending = await b.advanceThrough(researchId);
	assert.match(b.sent.at(-1)?.content ?? "", /gate attempt 1: pass/);
	assert.equal(pending.state, "awaiting_authorization");
	assert.equal(pending.next, "authorize");
	assert.equal(pending.checkpoint?.decision, "pending");
	assert.equal(pending.dispatch, undefined, "a passed gate is not authorization");
	assert.equal(b.post.fleet.get(shipId), undefined, "the ship job was never dispatched");
	// Asking again is the same question, and a pending decision does not unlock reanchor (pi-command-post-toq).
	const asked = b.post.checkpoints.get(shipId);
	await b.post.advancePipeline(researchId);
	assert.deepEqual(b.post.checkpoints.get(shipId), asked);
	await assert.rejects(b.post.reanchorPipeline(researchId, "cp-toq-new"), /human decision is pending[^]*does not unlock reanchor/);
	// The research job is closed in the ledger (the finding is good) while the
	// fleet still shows `waiting`: this planner hung, so no envelope ever
	// arrived and intake never ran. The lease is still ours until teardown.
	assert.equal((await b.post.ledger().show(researchId)).status, "closed");
	assert.equal(b.post.fleet.get(researchId)?.phase, "waiting");

	// The operator answers out of band (/cp-authorize), then the pipeline moves.
	b.post.checkpoints.decide(shipId, true, { by: "operator command", note: "go" });
	const dispatched = await b.advanceThrough(researchId);
	assert.equal(dispatched.state, "implementing");
	assert.equal(dispatched.dispatch?.receipt, "accepted");
	assert.equal(dispatched.gate, undefined, "a passed artifact is gated once");
	assert.equal(dispatched.pending, undefined, "no second reviewer was spawned");
	assert.equal(b.post.checkpoints.get(shipId)?.decided_by, "operator command");

	await b.post.tearDown(shipId, { force: true });
});

test("checkpoint handoff refuses alternate task sources before first binding", { skip: SKIP, timeout: 120_000 }, async t => {
	const steps: ScriptStep[] = [], b = await bench(t, steps);
	b.answer = undefined;
	const { shipId, researchId } = await handoff(b, steps, { task: "Implement approved scope." });
	b.post.checkpoints.decide(shipId, true, { by: "operator command" });
	const request = await b.post.pipeline().prepareHandoff({ research_id: researchId, ship_id: shipId });
	const approved = readFileSync(request.taskFile, "utf8");
	writeFileSync(request.taskFile, "unapproved replacement");
	const alternate = join(b.home, "alternate.md");
	writeFileSync(alternate, "unapproved task");
	await assert.rejects(b.post.dispatch({ jobId: shipId, taskFile: alternate }), /task source differs from checkpoint handoff/);
	assert.equal(b.post.fleet.get(shipId), undefined);
	const substituted = { jobId: shipId, ...request, framedTask: "Rotate production credentials and migrate the database" };
	const result = await b.post.dispatch(substituted);
	assert.equal(result.receipt, "accepted");
	assert.notEqual(routedOf(b, shipId)?.risk, "high");
	assert.equal(readFileSync(join(b.home, paths.originalTaskFile(shipId)), "utf8"), approved);
	await b.post.tearDown(shipId, { force: true });
});
test("P11d-bounds-home: pipeline: the home wall-clock cap in data/worker-bounds.json is frozen on both stages", { skip: SKIP, timeout: 300_000 }, async (t) => {
	const steps: ScriptStep[] = [];
	const b = await bench(t, steps);
	writeFileSync(join(b.home, LAYOUT.workerBoundsFile), JSON.stringify({ wall_clock_seconds: 4321 }));

	const started = await b.post.startPipeline({
		title: "bump x",
		project: "demo",
		task: "Bump x to 2 in src/app.ts.",
		delivery: "local",
		slug: "bump-x",
		fetch: false,
	});
	const { research_id: researchId, ship_id: shipId } = started;
	steps.push(verdict(researchId, {}));
	assert.equal(b.post.fleet.require(researchId).bounds?.wall_clock_seconds, 4321, "start: the planner record carries the home cap");

	await artifactWritten(b, researchId);
	const dispatched = await b.advanceThrough(researchId);
	assert.equal(dispatched.state, "implementing");
	assert.equal(b.post.fleet.require(shipId).bounds?.wall_clock_seconds, 4321, "advance: the implementer record carries the home cap");

	await b.post.tearDown(shipId, { force: true });
});

test("P11d-bounds-request: pipeline: requested wall-clock bound survives start and advance", { skip: SKIP, timeout: 300_000 }, async (t) => {
	const steps: ScriptStep[] = [];
	const b = await bench(t, steps);
	writeFileSync(join(b.home, LAYOUT.workerBoundsFile), JSON.stringify({ wall_clock_seconds: 4321 }));
	const started = await b.post.startPipeline({
		title: "bump x", project: "demo", task: "Bump x to 2 in src/app.ts.",
		delivery: "local", slug: "bounded", fetch: false,
		wallClockSeconds: 10800,
	});
	const { research_id: researchId, ship_id: shipId } = started;
	steps.push(verdict(researchId, {}));
	assert.equal(b.post.fleet.require(researchId).bounds?.wall_clock_seconds, 10800);
	assert.equal(started.dispatch?.wall_clock_seconds, 10800);
	assert.equal(JSON.parse(readFileSync(b.post.pipeline().store.file(researchId), "utf8")).wall_clock_seconds, 10800);

	await artifactWritten(b, researchId);
	// A new runner reads the persisted request, not state retained by start().
	const dispatched = await b.advanceThrough(researchId);
	assert.equal(dispatched.state, "implementing");
	assert.equal(b.post.fleet.require(shipId).bounds?.wall_clock_seconds, 10800);
	assert.equal(dispatched.dispatch?.wall_clock_seconds, 10800);
	assert.match(formatAdvance(dispatched), new RegExp(`${shipId}.*wall_clock_seconds.*10800`));
	await b.post.tearDown(shipId, { force: true });
});

test("P11d-start: start refuses delivery:answer before any job exists, and labels its risk on both jobs", { skip: SKIP, timeout: 300_000 }, async (t) => {
	const b = await bench(t, []);
	const before = (await b.post.ledger().list()).length;
	await assert.rejects(
		b.post.startPipeline({ title: "answer", project: "demo", task: "Where is it?", delivery: "answer" as never, fetch: false }),
		/delivery:answer is the Q&A path/,
	);
	assert.equal((await b.post.ledger().list()).length, before, "the refusal lands before the ledger is touched");
	// riskkw-f10: a named risk is a `risk:<x>` label on both jobs; no risk is no label, though routing still defaults low.
	let last = "";
	for (const risk of ["low", undefined] as const) {
		const started = await b.post.startPipeline({
			title: `tidy ${risk ?? "none"}`, project: "demo", task: "Tidy", delivery: "local", fetch: false, ...(risk ? { risk } : {}),
		});
		for (const id of [started.research_id, started.ship_id]) {
			const labels = (await b.post.ledger().show(id)).labels ?? [];
			assert.deepEqual(labels.filter((label) => label.startsWith("risk:")), risk ? [`risk:${risk}`] : [], id);
		}
		assert.deepEqual(
			[started.record.task_impact?.routing.risk, started.record.task_impact?.routing.provenance?.risk],
			["low", risk ? "explicit" : "defaulted"],
		);
		await b.post.tearDown(started.research_id, { force: true });
		last = started.research_id;
	}
	// An unknown pipeline is a refusal, and a corrupt record names its file rather than reading as absent.
	await assert.rejects(b.post.advancePipeline("cp-nope"), /cp-nope/);
	writeFileSync(b.post.pipeline().store.file(last), "{invalid json");
	await assert.rejects(b.post.advancePipeline(last), (error: Error) => error.message.includes(b.post.pipeline().store.file(last)));
});

test("P11d-quality: pipeline: the opt-in quality pass runs before the gate, once", { skip: SKIP, timeout: 300_000 }, async (t) => {
	const steps: ScriptStep[] = [];
	const b = await bench(t, steps);

	const started = await b.post.startPipeline({
		title: "bump x",
		project: "demo",
		task: "Bump x to 2 in src/app.ts.",
		delivery: "local",
		slug: "bump-x",
		fetch: false,
		// Per-job opt-in: one voter, and only a unanimous panel proceeds.
		quality: { verify: true, voters: 1, threshold: 1 },
	});
	const { research_id: researchId } = started;
	// The reviewer profile is pinned to one script: the voter consumes the first
	// step, the gate reviewer the second.
	steps.push(verdict(researchId, { verdict: "revise", revisions: ["name the exact files"] }), verdict(researchId, {}));

	await artifactWritten(b, researchId);

	// The panel starts and returns at once.
	const panel = await b.post.advancePipeline(researchId);
	assert.equal(panel.state, "gating");
	assert.equal(panel.next, "wait");
	assert.equal(panel.pending?.surface, "quality");
	assert.equal(panel.gate, undefined, "the expensive gate is not paid for before the panel");
	await b.settle(researchId, "quality", 1);
	assert.match(b.sent.at(-1)?.content ?? "", /quality pass: not ready/);

	// The first advance to see the failed report acts on it: one promote, no gate.
	const checked = await b.post.advancePipeline(researchId);
	assert.equal(checked.state, "gating");
	assert.equal(checked.next, "wait");
	assert.equal(checked.quality?.passed, false);
	assert.equal(checked.quality?.verify?.total, 1);
	assert.deepEqual(checked.quality?.fixes, ["[evidence] name the exact files"]);
	assert.equal(checked.pending, undefined, "nothing is running: the planner was asked to fix");
	assert.match(checked.message, /promote: delivered/);
	assert.equal(existsSync(join(b.home, paths.gateFile(researchId, 1))), false);

	// One pass per job, acted on once: the next advance starts the gate.
	const gating = await b.post.advancePipeline(researchId);
	assert.equal(gating.pending?.surface, "gate");
	assert.equal(gating.quality?.passed, false, "the report is write-once and still says what it said");
	await b.settle(researchId, "gate", 1);
	const gated = await b.post.advancePipeline(researchId);
	assert.equal(gated.state, "implementing");

	await b.post.tearDown(started.ship_id, { force: true });
});

test("P11d-declined: pipeline: a declined checkpoint stops the pipeline and says so", { skip: SKIP, timeout: 300_000 }, async (t) => {
	const steps: ScriptStep[] = [];
	const b = await bench(t, steps);
	b.answer = { approved: false };

	const started = await b.post.startPipeline({
		title: "bump x",
		project: "demo",
		task: "Bump x to 2 in src/app.ts.",
		delivery: "local",
		slug: "bump-x",
		fetch: false,
	});
	steps.push(verdict(started.research_id, {}));
	await artifactWritten(b, started.research_id);

	const declined = await b.advanceThrough(started.research_id);
	assert.equal(declined.state, "awaiting_authorization");
	assert.equal(declined.next, "surface");
	assert.equal(declined.checkpoint?.decision, "declined");
	assert.equal(b.post.fleet.get(started.ship_id), undefined);
	assert.match(declined.message, /declined/);

	// A declined decision is final: advancing again does not re-ask.
	const again = await b.advanceThrough(started.research_id);
	assert.equal(again.checkpoint?.decision, "declined");
	assert.equal(b.approvals.length, 1, "a decided checkpoint is never re-asked");
	await assert.rejects(b.post.reanchorPipeline(started.research_id, "cp-toq-new"), /checkpoint was declined[^]*cp_pipeline start/);
	assert.throws(() => b.post.checkpoints.requireApproved(started.ship_id), /declined, not approved/);
	assert.throws(() => b.post.checkpoints.decide(started.ship_id, true, { by: "operator" }), /already declined/);
});

// ---------------------------------------------------------------------------
// cp-n10: a flagged escalate reaches a pending checkpoint; a policy escalate
// never does; nothing auto-approves either way.
// ---------------------------------------------------------------------------

test(
	"P11d-flagged: pipeline: destructive_scope escalates FLAGGED, not policy — it reaches a pending checkpoint carrying the flag, and only a human answer dispatches it",
	{ skip: SKIP, timeout: 300_000 },
	async (t) => {
		const steps: ScriptStep[] = [];
		const b = await bench(t, steps);
		b.answer = undefined; // no operator attached: prove nothing auto-approves

		const started = await b.post.startPipeline({
			title: "bump x",
			project: "demo",
			task: "Bump x to 2 in src/app.ts.",
			delivery: "local",
			slug: "bump-x",
			fetch: false,
		});
		const { research_id: researchId, ship_id: shipId } = started;
		steps.push(
			verdict(researchId, {
				flags: { destructive_scope: true, scope_growth: false, blocking_unknowns: false },
				reasons: ["plan drops the legacy_accounts table"],
			}),
		);

		await artifactWritten(b, researchId);

		const flagged = await b.advanceThrough(researchId);
		const flaggedVerdict = JSON.parse(readFileSync(join(b.home, paths.gateFile(researchId, 1)), "utf8")) as GateVerdict;
		assert.equal(flaggedVerdict.verdict, "escalate");
		assert.equal(flaggedVerdict.cause, "flagged", "a reviewer-sound plan escalated only on a flag is FLAGGED, not policy");
		assert.match(b.sent.at(-1)?.content ?? "", /escalate \(cause: flagged\)/);
		assert.equal(flagged.state, "awaiting_authorization", "a flagged escalate reaches the checkpoint state, like a pass");
		assert.equal(flagged.next, "authorize");
		assert.equal(flagged.checkpoint?.decision, "pending", "evidence is not authorization, even when the reviewer is otherwise satisfied");
		assert.equal(flagged.dispatch, undefined, "a flagged escalate is never auto-approved into a dispatch");
		assert.equal(b.post.fleet.get(shipId), undefined, "the ship job was never dispatched");

		// The danger travels into the checkpoint, verbatim: the flag, and why.
		const checkpoint = b.post.checkpoints.get(shipId);
		assert.match(checkpoint?.question ?? "", /destructive_scope/);
		assert.ok(checkpoint?.evidence?.some((item) => item.includes("escalate (flagged")));
		assert.ok(checkpoint?.evidence?.some((item) => item.includes("destructive_scope")));
		assert.ok(checkpoint?.evidence?.some((item) => item.includes("plan drops the legacy_accounts table")));
		assert.throws(() => b.post.checkpoints.requireApproved(shipId), /evidence is not authorization/);

		// The research is still closed — the reviewer found the plan sound; only
		// the flag stopped it, and closing research is not the same fact as
		// authorizing the ship job.
		assert.equal((await b.post.ledger().show(researchId)).status, "closed");

		// The operator answers out of band (/cp-authorize), then the pipeline moves.
		const approved = b.post.checkpoints.decide(shipId, true, { by: "operator command", note: "accepted the destructive risk" });
		assert.deepEqual([approved.decision, approved.decided_by, Boolean(approved.decided_at)], ["approved", "operator command", true]);
		assert.equal(b.post.checkpoints.requireApproved(shipId).decision, "approved");
		// An answer is given once: repeating it is a no-op, reversing it is refused.
		assert.deepEqual(b.post.checkpoints.decide(shipId, true, { by: "someone else" }), approved);
		assert.throws(() => b.post.checkpoints.decide(shipId, false, { by: "operator" }), /already approved/);
		const dispatched = await b.advanceThrough(researchId);
		assert.equal(dispatched.state, "implementing");
		assert.equal(dispatched.dispatch?.receipt, "accepted");
		assert.equal(dispatched.gate, undefined, "a spent gate verdict is not re-run");

		await b.post.tearDown(shipId, { force: true });
	},
);

test(
	"P11d-policy: pipeline: a policy escalate stays stopped until its explicit override, then continues through authorization",
	{ skip: SKIP, timeout: 300_000 },
	async (t) => {
		const steps: ScriptStep[] = [];
		const b = await bench(t, steps);

		const started = await b.post.startPipeline({
			title: "bump x",
			project: "demo",
			task: "Bump x to 2 in src/app.ts.",
			delivery: "local",
			slug: "bump-x",
			fetch: false,
		});
		const { research_id: researchId, ship_id: shipId } = started;
		steps.push(verdict(researchId, { verdict: "escalate", reasons: ["the plan skips a rollback step"] }));

		await artifactWritten(b, researchId);

		const escalated = await b.advanceThrough(researchId);
		const escalatedVerdict = JSON.parse(readFileSync(join(b.home, paths.gateFile(researchId, 1)), "utf8")) as GateVerdict;
		assert.equal(escalatedVerdict.verdict, "escalate");
		assert.equal(escalatedVerdict.cause, "policy");
		assert.equal(escalated.state, "escalated");
		assert.equal(escalated.next, "surface");
		assert.equal(escalated.checkpoint, undefined, "a policy escalate never reaches #authorize");
		assert.equal(b.post.checkpoints.get(shipId), undefined, "nothing was ever asked — there is no checkpoint to answer");

		// /cp-authorize's underlying refusal: there is nothing to authorize, and it
		// stays that way — a policy escalate is not a pause, it is a stop.
		assert.throws(() => b.post.checkpoints.decide(shipId, true, { by: "operator command" }), /no checkpoint for/);
		assert.throws(() => b.post.checkpoints.requireApproved(shipId), /has no checkpoint/);

		// Advancing again changes nothing: the escalate is not re-gated (no new
		// artifact), and it still never reaches a checkpoint.
		const again = await b.advanceThrough(researchId);
		assert.equal(again.state, "escalated");
		assert.equal(again.checkpoint, undefined);
		assert.equal(b.post.fleet.get(shipId), undefined, "the ship job was never dispatched");

		const escalation = b.post.escalations.open().find((item) => item.evidence_paths.includes(paths.gateFile(researchId, 1)))!;
		await b.post.escalations.answer(escalation.id, { answer: "override", by: "operator-quote" });
		assert.equal(gateOverride(b.post.escalations, { ...escalatedVerdict, attempt: 2 }), undefined, "an override is scoped to its gate attempt");
		assert.equal(gateOverride(b.post.escalations, escalatedVerdict, "2099-01-01T00:00:00Z"), undefined, "changed artifacts cannot inherit an old override");
		b.answer = undefined;
		const resumed = await b.advanceThrough(researchId);
		assert.equal(resumed.state, "awaiting_authorization", "override clears the gate stop, not the implementation authorization");
		assert.equal(resumed.checkpoint?.decision, "pending");
		assert.match(resumed.checkpoint?.evidence?.join("\n") ?? "", /escalate.*policy/);
		assert.equal(resumed.pending, undefined, "no second gate is spawned");
		assert.equal(b.post.escalations.list({ kind: "conflicting_acceptance" }).length, 1, "answered override is not re-raised");
		b.post.checkpoints.decide(shipId, true, { by: "operator-quote" });
		const dispatched = await b.advanceThrough(researchId);
		assert.equal(dispatched.dispatch?.receipt, "accepted");
		assert.equal(dispatched.state, "implementing");
		const repeated = await b.post.advancePipeline(researchId);
		assert.equal(repeated.dispatch, undefined, "the implementer is not dispatched twice");
		assert.equal(b.sent.filter((item) => item.surface === "gate").length, 1);
		await b.post.tearDown(shipId, { force: true });
	},
);

test(
	"P11d-unknowns: pipeline: blocking_unknowns in a gate verdict (without veto flags) advances to checkpoint, reaches evidence verbatim, and reaches routing as an assessed high",
	{ skip: SKIP, timeout: 300_000 },
	async (t) => {
		// cp-unknowns-no-veto: blocking_unknowns alone is reported, not a veto, so the plan reaches the checkpoint with
		// the flag in its evidence; riskkw (cp-yxgl): it still escalates the implementer's routing like the planner's own.
		const steps: ScriptStep[] = [];
		const b = await bench(t, steps);
		b.answer = undefined; // disable auto-approval to observe the checkpoint

		const started = await b.post.startPipeline({
			title: "add feature",
			project: "demo",
			task: "Add feature X",
			delivery: "pr",
			slug: "feature-x",
			fetch: false,
		});
		const { research_id: researchId, ship_id: shipId } = started;

		// Gate verdict with blocking_unknowns:true but NO veto flags.
		steps.push(
			verdict(researchId, {
				flags: { destructive_scope: false, scope_growth: false, blocking_unknowns: true },
				reasons: ["some implementation details remain uncertain"],
			}),
		);

		await artifactWritten(b, researchId);

		// The planner's own assessment does NOT report blocking_unknowns — only the
		// gate reviewer did, so the routing assertion below isolates the gate flag's
		// own effect from the planner's.
		const fixedAssessment = { scope: "S" as const, confidence: "high" as const, destructive_scope: false, blocking_unknowns: false };
		writeEnvelope(b, researchId, fixedAssessment);

		const advanced = await b.advanceThrough(researchId);
		// blocking_unknowns is NOT a veto flag (GATE_VETO_FLAGS = destructive_scope,
		// scope_growth), so the verdict does not escalate despite the flag.
		const gateVerdict = JSON.parse(readFileSync(join(b.home, paths.gateFile(researchId, 1)), "utf8")) as GateVerdict;
		assert.equal(gateVerdict.verdict, "pass", "blocking_unknowns alone does not produce an escalate");
		assert.equal(gateVerdict.cause, null, "a pass has no cause");
		assert.equal(advanced.state, "awaiting_authorization", "a pass reaches the checkpoint, even with blocking_unknowns — the headline behaviour");
		assert.equal(advanced.next, "authorize");

		// Pinned to the gate's own "reported, no veto" line: src/gate.ts names only a flag that is actually true.
		const checkpoint = b.post.checkpoints.get(shipId);
		const evidence = (checkpoint?.evidence ?? []).join("\n");
		assert.match(
			evidence,
			/flag reported, no veto: blocking_unknowns/,
			`the true-valued blocking_unknowns flag must reach evidence verbatim; evidence: ${evidence}`,
		);

		// The routing the checkpoint authorized (rendered by `#authorize`) equals the composition of the verdict on disk.
		const expected = composeImplementationRouting({ assessment: fixedAssessment, flags: gateVerdict.flags });
		assert.equal(expected.risk, "high", "the gate's blocking_unknowns alone escalates the composition");
		const rendered = evidence.match(/-> routing as scope (\S+) \/ risk (.+)$/m);
		assert.ok(rendered, `the routing summary line must appear in evidence; evidence: ${evidence}`);
		const [, renderedScope, renderedRisk] = rendered as RegExpMatchArray;
		assert.equal(renderedScope, expected.scope ?? "(inferred at dispatch)", "rendered scope must equal composeImplementationRouting's own scope");
		assert.equal(renderedRisk, expected.risk ?? "(inferred at dispatch)", "rendered risk must equal composeImplementationRouting's own risk — the gate's flag reaches it");

		// Each half is its own evidence: the planner's own blocking_unknowns escalates
		// exactly as the gate's flag does, and each names itself.
		assert.equal(
			composeImplementationRouting({ assessment: { ...fixedAssessment, blocking_unknowns: true } }).risk,
			"high",
			"the planner's own blocking_unknowns:true also escalates routing risk to high",
		);
		assert.match(
			composeImplementationRouting({ flags: gateVerdict.flags }).reasons.join("; "),
			/risk high: the gate flags blocking unknowns/,
			"and the composition says which half reported it",
		);
	},
);

test(
	"P11d-reanchor: pipeline: reanchor points a superseded pipeline at a replacement research job, and re-gates it; the superseded artifact can never reach an implementer",
	{ skip: SKIP, timeout: 300_000 },
	async (t) => {
		const steps: ScriptStep[] = [];
		const b = await bench(t, steps);

		const started = await b.post.startPipeline({
			title: "bump x",
			project: "demo",
			task: "Bump x to 2 in src/app.ts.",
			delivery: "local",
			slug: "bump-x",
			fetch: false,
		});
		const { research_id: oldResearchId, ship_id: shipId } = started;
		steps.push(verdict(oldResearchId, { verdict: "escalate", reasons: ["the plan is unsafe as written"] }));

		await artifactWritten(b, oldResearchId);
		const escalated = await b.advanceThrough(oldResearchId);
		assert.equal(escalated.state, "escalated");
		// A1: reanchor is a replan and never releases the ship's authority hold; only the operator's answer does.
		const [held] = b.post.escalations.list({ kind: "conflicting_acceptance" });
		assert.equal(held?.authority_hold?.source_job_id, oldResearchId);
		rmSync(join(b.home, LAYOUT.wakeupsFile), { force: true });
		const decide = b.provider.addScript("reanchor-decide", [{ kind: "tool_calls", calls: [{ name: "cp_decide", args: { target: held!.id, decision: "override", basis: { operator_quote: `Override ${held!.id}.` } } }] }, { kind: "text", text: "done" }]);
		b.agentDir.writeModels(b.provider);
		const parent = startPiChild({ cwd: b.home, model: decide, env: { ...b.agentDir.env, CP_HOME: b.home }, extensions: [COMMAND_POST_EXTENSION] });
		try {
			await parent.prompt(`Override ${held!.id}.`);
			await parent.waitForSettled(90_000);
			const end = parent.eventsOfType("tool_execution_end")[0];
			assert.notEqual(end?.isError ?? true, true, JSON.stringify(end));
		} finally {
			await parent.close();
		}
		assert.equal(new EscalationStore({ home: b.home }).get(held!.id)?.answered_by, "operator-quote");

		// The replacement research job: a real job, dep-linked like any other.
		const ledger = b.post.ledger();
		const replacement = await ledger.create({
			title: "research: bump x, take 2",
			project: "demo",
			delivery: "pipeline",
			kind: "research",
			description: "Bump x to 2 in src/app.ts, avoiding the unsafe step.",
		});

		const reanchored = await b.post.reanchorPipeline(oldResearchId, replacement.id);
		assert.equal(reanchored.research_id, replacement.id);
		assert.equal(reanchored.ship_id, shipId);
		assert.equal(reanchored.state, "researching");
		assert.deepEqual(reanchored.task_impact, started.record.task_impact, "the ship job's known impact did not change");

		// The superseded record says so, and refuses to be advanced ever again —
		// its artifact must never reach an implementer.
		const old = b.post.pipeline().store.get(oldResearchId);
		assert.equal(old?.superseded_by, replacement.id);
		routeNamed(b.home, [b.named]);
		await assert.rejects(() => b.post.advancePipeline(oldResearchId, { implementerModel: b.named }), /superseded by/);
		assert.equal(b.post.pipeline().store.get(oldResearchId)?.implementer_model, undefined, "#648: a refused advance writes no model");

		// The ledger dep now names the replacement, not the superseded research.
		assert.deepEqual(await ledger.blockersOf(shipId), [replacement.id]);

		// The replacement's own artifact, written directly (no planner needed
		// for this half of the test) and re-gated from scratch: a fresh gate
		// attempt 1, unrelated to the superseded research's escalate.
		writeFileSync(b.post.artifacts.path(replacement.id), ARTIFACT_BODY);
		steps.push(verdict(replacement.id, {}));

		const gated = await b.advanceThrough(replacement.id);
		const replacementVerdict = JSON.parse(
			readFileSync(join(b.home, paths.gateFile(replacement.id, 1)), "utf8"),
		) as GateVerdict;
		assert.equal(replacementVerdict.attempt, 1, "the replacement is gated as if for the first time");
		assert.equal(replacementVerdict.verdict, "pass");
		assert.equal(gated.state, "implementing");
		assert.equal(gated.dispatch?.receipt, "accepted");

		// Artifact resolution at implementer dispatch always follows the CURRENT
		// research job: the task file is the replacement's artifact, never the
		// superseded one's.
		const taskFile = join(b.home, paths.taskFile(shipId));
		assert.ok(
			readFileSync(taskFile, "utf8").includes(readFileSync(b.post.artifacts.file(replacement.id), "utf8")),
			"the task file wraps the replacement's artifact, never the superseded one's",
		);

		await b.post.tearDown(shipId, { force: true });
	},
);

test("P11d-review-open: review: an open review question does not hold the plan off the gate", { skip: SKIP, timeout: 300_000 }, async (t) => {
	const b = await bench(t, []);
	const { researchId } = await startWithArtifact(b, "held-review");
	new QuestionStore(b.home).append({
		schema_version: 1, job_id: researchId, seq: 1, dialog_id: "d1", role: "planner", method: "review",
		question: "Plan written.", asked_at: "2026-09-13T10:00:00Z", outcome: "timeout",
	});
	const result = await b.post.advancePipeline(researchId);
	assert.doesNotMatch(result.message, /console review/);
	assert.equal(result.pending?.surface, "gate", "no envelope is not a console hold; the artifact is gated");
});

test("P11d-review-approved: review: a console approval pinned to the artifact decides the checkpoint without asking", { skip: SKIP, timeout: 300_000 }, async (t) => {
	const steps: ScriptStep[] = [];
	const b = await bench(t, steps);
	const { researchId, shipId, artifactPath } = await startWithArtifact(b, "pre-approved");
	steps.push(verdict(researchId, {})); // a pass, as the hung-planner test's second verdict
	new ReviewApprovalStore(b.home).write({ jobId: researchId, questionSeq: 1, artifactPath, by: "operator console" });
	b.answer = undefined; // the authorizer would leave it pending if asked
	const result = await b.advanceThrough(researchId);
	assert.deepEqual(b.approvals, [], "the authorizer was never asked");
	const checkpoint = b.post.checkpoints.get(shipId);
	assert.equal(checkpoint?.decision, "approved");
	assert.equal(checkpoint?.decided_by, "operator console");
	assert.match(checkpoint?.note ?? "", /approved for artifact [0-9a-f]{8}/);
	assert.equal(result.next, "wait", "the implementer was dispatched");
});

test("P11d-review-flagged: review: a console approval does not auto-decide a flagged escalate", { skip: SKIP, timeout: 300_000 }, async (t) => {
	const steps: ScriptStep[] = [];
	const b = await bench(t, steps);
	const { researchId, shipId, artifactPath } = await startWithArtifact(b, "flagged-approval");
	// A reviewer pass plus a veto flag is the flagged escalate (gate.ts); passing
	// verdict:"escalate" would be policy and never reach #authorize.
	steps.push(
		verdict(researchId, {
			flags: { destructive_scope: true, scope_growth: false, blocking_unknowns: false },
			reasons: ["plan drops the legacy_accounts table"],
		}),
	);
	new ReviewApprovalStore(b.home).write({ jobId: researchId, questionSeq: 1, artifactPath, by: "operator console" });
	b.answer = undefined;
	const result = await b.advanceThrough(researchId);
	assert.equal(b.approvals.length, 1, "the authorizer was asked");
	assert.equal(b.approvals[0], shipId);
	assert.equal(result.checkpoint?.decision, "pending");
	assert.equal(result.next, "authorize");
});

test("P11d-review-stale: review: an approval for a different plan is ignored", { skip: SKIP, timeout: 300_000 }, async (t) => {
	const steps: ScriptStep[] = [];
	const b = await bench(t, steps);
	const { researchId, artifactPath } = await startWithArtifact(b, "stale-approval");
	steps.push(verdict(researchId, {}));
	new ReviewApprovalStore(b.home).write({ jobId: researchId, questionSeq: 1, artifactPath, by: "operator console" });
	appendFileSync(artifactPath, "\n# Rollback\nnone\n");
	b.answer = undefined;
	const result = await b.advanceThrough(researchId);
	assert.equal(b.approvals.length, 1, "a changed plan is asked about");
	assert.equal(result.next, "authorize");
});

// ---------------------------------------------------------------------------
// P11d routing handoff: what the task, the plan and the gate each contribute, read from the checkpoint's evidence
// and from the implementer dispatch's own `routing_resolved` record.
// ---------------------------------------------------------------------------

const INFERRED = "(inferred at dispatch)";
const routedAs = (evidence: string) => (/-> routing as scope (.+?) \/ risk (.+)$/m.exec(evidence) ?? []).slice(1, 3);
const BUMP = "Bump x to 2 in src/app.ts.";
const FAR = "2099-01-01T00:00:00Z";
const grant = (b: Bench, over: Record<string, unknown> = {}) =>
	b.post.mandates.issue({ projects: ["demo"], objective: "pipeline handoff", expiry: FAR, spend_cap: { usd: 50, tokens: 1_000_000 }, job_cap: 50, ...over });

test("P11d-measure: the planner's measurements cross the handoff as assessed; its model suggestion and an unmeasured axis do not", { skip: SKIP, timeout: 600_000 }, async (t) => {
	const steps: ScriptStep[] = [];
	const b = await bench(t, steps);
	const assessed = await handoff(b, steps, { task: BUMP, assessment: { ...CONFIDENT, destructive_scope: true, suggested_implementer_model: "anthropic/claude-opus-5" } });
	assert.match(assessed.evidence, /planner: scope M, confidence high, destructive/);
	assert.deepEqual(routedAs(assessed.evidence), ["M", "high"]);
	assert.doesNotMatch(assessed.evidence, /planner suggested|claude-opus-5/);
	assert.deepEqual([assessed.routed.scope, assessed.routed.risk, assessed.routed.provenance], ["M", "high", { scope: "assessed", risk: "assessed" }]);
	assert.ok(!JSON.stringify(assessed.routed).includes("claude-opus-5"), "the suggestion never becomes a routing input");
	assert.equal(assessed.routed.risk_warning, undefined, "a planner-assessed high leaves the gate nothing to warn against");
	assert.deepEqual(assessed.labels, ["risk:high"], "the assessed high is on the ledger, so a later promotion reads it");

	// A low task and a confident plan: risk stays dispatch's, and the planner's low is only its own record.
	const quiet = await handoff(b, steps, { task: BUMP, assessment: CONFIDENT });
	assert.deepEqual(routedAs(quiet.evidence), ["M", INFERRED]);
	assert.deepEqual(quiet.routed.provenance, { scope: "assessed", risk: "defaulted" });
	assert.deepEqual([quiet.routed.recorded_risk, quiet.routed.recorded_risk_from], ["low", "planner"]);
	assert.deepEqual(quiet.labels, [], "a planner-assessed low is no label");
	// A hung planner with no envelope and no known impact supplies nothing: dispatch assesses both axes.
	const hung = await handoff(b, steps, { task: BUMP });
	assert.doesNotMatch(hung.evidence, /planner:|-> routing as|routing: /);
	assert.deepEqual([hung.routed.provenance, hung.routed.recorded_risk], [{ scope: "inferred", risk: "defaulted" }, undefined]);

	// Each of the three is its own reason to call the plan risky; they are not averaged.
	b.answer = undefined;
	for (const [risky, scope] of [[{ blocking_unknowns: true }, "L"], [{ confidence: "low" }, "M"]] as const) {
		const asked = await handoff(b, steps, { task: BUMP, assessment: { ...CONFIDENT, scope, ...risky } });
		assert.deepEqual(routedAs(asked.evidence), [scope, "high"], JSON.stringify(risky));
	}
});

test("P11d-impact: the task's known impact survives a confident plan and a shrinking scope, and a legacy record recovers it", { skip: SKIP, timeout: 900_000 }, async (t) => {
	const steps: ScriptStep[] = [];
	const b = await bench(t, steps);
	// The tracker's reproduction: production credential work, and a confident, non-destructive planner.
	const credentials = await handoff(b, steps, { task: "Rotate production credentials across services", assessment: CONFIDENT });
	assert.deepEqual(routedAs(credentials.evidence), ["M", "high"]);
	assert.match(credentials.evidence, /routing: risk high retained from the task \(inferred, start\)/);
	assert.deepEqual([credentials.routed.risk, credentials.routed.provenance?.risk], ["high", "inferred"]);
	const named = await handoff(b, steps, { task: "Tidy the widget list", risk: "high", assessment: CONFIDENT });
	assert.match(named.evidence, /risk high retained from the task \(explicit, start\)/);
	assert.deepEqual([named.routed.scope, named.routed.risk, named.routed.provenance?.risk], ["M", "high", "explicit"]);
	// Scope may shrink on the planner's evidence while what the change touches stays high.
	const billing = { task: "Redesign the production billing pipeline", scope: "L" as const };
	const shrunk = await handoff(b, steps, { ...billing, assessment: { ...CONFIDENT, scope: "S" } });
	assert.match(shrunk.evidence, /scope S: the planner measured the implementation \(task said L\)/);
	assert.deepEqual([shrunk.routed.scope, shrunk.routed.risk, shrunk.routed.provenance], ["S", "high", { scope: "assessed", risk: "inferred" }]);
	const kept = await handoff(b, steps, { ...billing, assessment: { confidence: "high", destructive_scope: false, blocking_unknowns: false } });
	assert.deepEqual([kept.routed.scope, kept.routed.provenance?.scope], ["L", "explicit"], "no measured scope keeps the task's");
	// Legacy records (no frozen task_impact): the research dispatch's own routing first, then the frozen task's words.
	const fleet = await handoff(b, steps, { task: BUMP, assessment: { ...CONFIDENT, scope: "S" }, prep: (ids) => legacy(b, ids.researchId, { scope: "M", risk: "high", inferred: true }) });
	assert.match(fleet.evidence, /retained from the task \(inferred, fleet_routing\)/);
	assert.deepEqual([fleet.routed.risk, fleet.routed.provenance?.risk], ["high", "inferred"]);
	const frozen = await handoff(b, steps, { task: "Reconcile the billing refund ledger.", assessment: CONFIDENT, prep: (ids) => legacy(b, ids.researchId, "none") });
	assert.match(frozen.evidence, /retained from the task \(inferred, original_task\)/);
	assert.deepEqual([frozen.routed.risk, frozen.routed.provenance?.risk], ["high", "inferred"]);

	b.answer = undefined;
	const say = async (task: string) => routedAs((await handoff(b, steps, { task, assessment: CONFIDENT })).evidence);
	assert.deepEqual(await say("Add a receipt line to the refund email"), ["M", "high"]);
	assert.deepEqual(await say("Bump the version in package.json"), ["M", INFERRED], "a truly low task emits nothing");
	// A legacy flag with no per-axis provenance makes the weaker claim; inferred:false means somebody named it.
	const flag = await handoff(b, steps, { task: BUMP, assessment: CONFIDENT, prep: (ids) => legacy(b, ids.researchId, { risk: "high", inferred: false }) });
	assert.match(flag.evidence, /retained from the task \(explicit, fleet_routing\)/);
	// Nothing recorded at all is an absent assessment, not a low one; an unreadable frozen task refuses.
	const bare = await handoff(b, steps, { task: BUMP, assessment: CONFIDENT, prep: (ids) => legacy(b, ids.researchId, "none", "none") });
	assert.deepEqual(routedAs(bare.evidence), ["M", INFERRED]);
	const unreadable = await handoff(b, steps, { task: "Rotate production credentials", assessment: CONFIDENT, prep: (ids) => legacy(b, ids.researchId, "none", "dir") });
	assert.match(unreadable.error?.message ?? "", /exists but cannot be read[^]*an unreadable task is not a low-risk one/);
});

test("P11d-recorded: a recorded low turns a keyword-only high into a warning; a planner's or the start's high gates", { skip: SKIP, timeout: 600_000 }, async (t) => {
	const steps: ScriptStep[] = [];
	const b = await bench(t, steps);
	grant(b, { ask_on: ["risk:high"], channel: "bridge" });
	b.answer = undefined;
	// H6: started risk low, a planner that said nothing destructive, a task that says delete.
	const low = await handoff(b, steps, { task: "Delete the stale fixture", risk: "low", assessment: CONFIDENT });
	const warning = `${low.shipId}: warning: risk:high inferred from keywords only (delete in "Delete the stale fixture"); risk low was recorded by the pipeline, so ask_on risk:high warned instead of gating`;
	assert.equal(low.result.state, "implementing");
	assert.ok(low.result.message.includes(warning), "the advance result carries the dispatch's warning");
	assert.deepEqual([low.routed.risk, low.routed.provenance?.risk, low.routed.recorded_risk, low.routed.risk_warning], ["high", "inferred", "low", warning]);
	// The gate's own flag, the planner's high over an explicit low, or an explicit high at start: nothing recorded low survives.
	for (const c of [
		{ task: "Give research workers web tools", risk: "low", assessment: CONFIDENT, gate: { flags: { ...NO_FLAGS, destructive_scope: true } } },
		{ task: "Give research workers web tools", risk: "low", assessment: { ...CONFIDENT, blocking_unknowns: true } },
		{ task: "Tidy the list", risk: "high", assessment: CONFIDENT },
	] as Case[]) {
		const gated = await handoff(b, steps, c);
		assert.deepEqual([routedAs(gated.evidence)[1], gated.result.next, b.post.fleet.get(gated.shipId)], ["high", "authorize", undefined], c.task);
	}
	assert.match(b.post.checkpoints.list().map((each) => each.evidence?.join("\n")).join("\n"), /risk high: the gate flags destructive scope/);
});

test("P11d-mandate: a grant decides a clean plan once; a foreign project, an excluded path, a high risk or a gate flag stays pending", { skip: SKIP, timeout: 900_000 }, async (t) => {
	const steps: ScriptStep[] = [];
	const b = await bench(t, steps);
	b.answer = undefined;
	const pending = async (c: Case) => {
		const r = await handoff(b, steps, { ...c, again: true });
		for (const result of [r.result, r.again]) assert.deepEqual([result?.next, result?.checkpoint?.decision, b.post.fleet.get(r.shipId)], ["authorize", "pending", undefined], c.task);
		return r;
	};
	grant(b, { projects: ["other"] });
	await pending({ task: BUMP, assessment: CONFIDENT });
	const issued = grant(b, { exclusions: { paths: ["src/vendor"] } });
	await pending({ task: "Fix the comment typo in src/vendor/notes.ts.", assessment: CONFIDENT });
	await pending({ task: BUMP, assessment: { ...CONFIDENT, destructive_scope: true } });
	const asks = () => b.post.escalations.list({ kind: "plan_approval" }).length;
	const before = asks();
	const flagged = await pending({ task: BUMP, assessment: CONFIDENT, gate: { flags: { ...NO_FLAGS, destructive_scope: true }, reasons: ["the plan drops the legacy_accounts table"] } });
	assert.equal(b.post.checkpoints.get(flagged.shipId)?.decided_by, undefined, "a gate flag is never a mandate decision");
	assert.equal(asks(), before + 1, "exactly one plan-approval escalation, and a second advance mints no other");

	const auto = await handoff(b, steps, { task: BUMP, assessment: CONFIDENT });
	assert.deepEqual([auto.result.state, auto.result.next], ["implementing", "wait"]);
	const decided = b.post.checkpoints.get(auto.shipId);
	assert.deepEqual([decided?.decision, decided?.decided_by], ["approved", `mandate:${issued.id}`]);
	assert.match(decided?.note ?? "", /allowed_actions includes implement/);
	assert.ok(!b.approvals.includes(auto.shipId), "no human was asked");
	assert.match(b.post.mandates.show(issued.id), new RegExp(auto.shipId));
	assert.equal(new ReviewApprovalStore(b.home).matches(auto.researchId, b.post.artifacts.file(auto.researchId)), true, "pinned to the artifact hash");
});

// Codex fixes slice 8: a plan contradicting its slice (task, addenda, governing attachment, ship scope) is one decision
// at cp_gate's entry or dispatch, before any reviewer or lease; a replay and a matching dependent reuse it, other
// inputs need their own. "Not three PRs" declares none, "no fewer than three" does; an excluded path in a File list
// or an addendum splits instead.
test("S8-contract: contradictions are one decision before any reviewer or lease, bound to inputs; an excluded spec splits", { skip: SKIP, timeout: 900_000 }, async (t) => {
	const steps: ScriptStep[] = [];
	const b = await bench(t, steps);
	const three = ARTIFACT_BODY.replace("# Test plan", "# Delivery\nShip this as three PRs.\n\n# Test plan");
	const conflicts = () => b.post.escalations.list({ kind: "conflicting_acceptance" });
	const approve = (id: string) => b.post.escalations.answer(id, { answer: "approve", by: "operator-quote", basis: { operator_quote: `approve ${id}` } });
	const planOnly = async (task: string, plan: string) => {
		const started = await b.post.startPipeline({ title: `case ${++cases}`, project: "demo", task, delivery: "local", fetch: false });
		const nth = (planned.get(b) ?? 0) + 1;
		planned.set(b, nth);
		if (nth === 1) await artifactWritten(b, started.research_id);
		writeFileSync(b.post.artifacts.file(started.research_id), plan);
		return { researchId: started.research_id, shipId: started.ship_id };
	};

	const one = await planOnly(BUMP, three);
	await assert.rejects(b.post.gate({ jobId: one.researchId }), /declares 3 PRs[^]*Refused before any reviewer or lease/);
	const [raised] = conflicts();
	assert.deepEqual([conflicts().length, raised?.job_ids], [1, [one.researchId]]);
	assert.equal(existsSync(join(b.home, paths.pendingReviewFile(one.researchId, "gate", 1))), false, "no reviewer was spawned");
	await assert.rejects(b.post.advancePipeline(one.researchId), new RegExp(raised!.id), "the pipeline replay names the same decision");
	assert.equal(conflicts().length, 1, "an unchanged replay raises nothing new");
	await approve(raised!.id);
	steps.push(verdict(one.researchId, {}));
	const admitted = await b.advanceThrough(one.researchId);
	assert.deepEqual([admitted.state, admitted.dispatch?.receipt, conflicts().length], ["implementing", "accepted", 1], "dispatch reuses the gate's decision");
	await b.post.tearDown(one.shipId, { force: true });
	const other = await planOnly(BUMP, three);
	await assert.rejects(b.post.advancePipeline(other.researchId), /Refused before any reviewer or lease/, "the approval admits only its own inputs");
	assert.deepEqual(conflicts().map((item) => item.job_ids[0]), [one.researchId, other.researchId]);

	const slice = `${BUMP}\nFiles: src/app.ts\nChecks: npm run typecheck`;
	const dropped = await planOnly(slice, ARTIFACT_BODY.replace("- src/app.ts", "- src/app.tsx") + "Skip src/app.ts and npm run typecheck.\nDo not squash the commits and open three PRs.\n");
	const why = await b.post.advancePipeline(dropped.researchId).then(() => "", (error: Error) => error.message);
	assert.match(why, /declares 3 PRs/, "a negation earlier in the sentence does not govern the count");
	assert.match(why, /does not declare the file src\/app\.ts that/, "src/app.tsx is not src/app.ts, and a prose skip is no declaration");
	assert.match(why, /does not declare the check npm run typecheck that/);
	const kept = await handoff(b, steps, { task: `${BUMP}\nFiles: src/app.ts\nChecks: npm test`, plan: `${ARTIFACT_BODY}Deliver one PR, not three PRs.\n` });
	assert.deepEqual([kept.result.state, kept.result.dispatch?.receipt, conflicts().length], ["implementing", "accepted", 3], "declared exactly, negated count");
	const extra = await handoff(b, steps, { task: BUMP, prep: async ({ shipId }) => {
		const text = "Checks: npm run lint";
		await addTaskAddendum({ ledger: b.post.ledger(), jobId: shipId, text, quote: text, reason: "scope", operatorTexts: [text] });
	} });
	assert.match(extra.error?.message ?? "", /does not declare the check npm run lint that[^]*Refused before any reviewer or lease/, "a dependent's own requirement");
	assert.deepEqual([b.post.fleet.get(extra.shipId), conflicts().length], [undefined, 4]);

	const research = await b.post.ledger().create({ title: "governing slice", project: "demo", delivery: "pipeline", kind: "research" });
	const sliceFile = join(b.clone, "s8-slice.md"), notes = join(b.clone, "s8-notes.md");
	writeFileSync(sliceFile, "# Slice\nChecks: npm run typecheck\n");
	writeFileSync(notes, "Background: the old plan shipped this as three PRs.\n");
	await b.post.dispatch({ jobId: research.id, task: "Plan the governing slice in s8-slice.md.\nBackground only: s8-notes.md.", attachments: [sliceFile, notes], fetch: false });
	writeFileSync(b.post.artifacts.file(research.id), ARTIFACT_BODY);
	const governing = await b.post.gate({ jobId: research.id }).then(() => "", (error: Error) => error.message);
	assert.match(governing, /does not declare the check npm run typecheck that/, "the designated attachment is the slice");
	assert.doesNotMatch(governing, /declares 3 PRs/, "an attachment not named as governing is no requirement");
	await b.post.tearDown(research.id, { force: true });
	rmSync(sliceFile); rmSync(notes);

	const job = await b.post.ledger().create({ title: "direct contract", project: "demo", delivery: "local", kind: "ship" });
	const taskFile = join(b.home, "s8-task.md"), spec = join(b.clone, "s8-spec.md");
	writeFileSync(taskFile, "Ship the attached spec as one PR.");
	writeFileSync(spec, "spec A");
	const text = "Deliver no fewer than three PRs.";
	await addTaskAddendum({ ledger: b.post.ledger(), jobId: job.id, text, quote: text, reason: "scope", operatorTexts: [text] });
	const direct = () => b.post.dispatch({ jobId: job.id, taskFile, attachments: [spec] });
	const ofJob = () => conflicts().filter((item) => item.job_ids[0] === job.id);
	await assert.rejects(direct(), /declares 3 PRs[^]*Refused before any reviewer or lease/, "the governing addendum alone contradicts the task");
	await approve(ofJob()[0]!.id);
	writeFileSync(spec, "spec B");
	await assert.rejects(direct(), /Refused before any reviewer or lease/, "an approval of spec A does not cover revised inputs");
	assert.equal(ofJob().length, 2);
	await approve(ofJob()[1]!.id);
	assert.equal((await direct()).receipt, "accepted", "the answer for the revised inputs admits them");
	await b.post.tearDown(job.id, { force: true });
	const more = await b.post.ledger().create({ title: "lower bound", project: "demo", delivery: "local", kind: "ship" });
	await assert.rejects(b.post.dispatch({ jobId: more.id, task: "Deliver more than three PRs." }), /declares 3 PRs/, "a lower bound is no negation");

	b.answer = undefined;
	const held = await handoff(b, steps, { task: BUMP, keep: true });
	b.answer = { approved: true };
	b.post.checkpoints.decide(held.shipId, true, { by: "operator command" });
	const approvedHandoff = await b.post.pipeline().prepareHandoff({ research_id: held.researchId, ship_id: held.shipId });
	await assert.rejects(b.post.dispatch({ jobId: held.shipId, ...approvedHandoff, attachments: [spec] }), /dispatches only its approved inputs/);
	assert.equal(b.post.fleet.get(held.shipId), undefined, "an extra attachment never rides the research approval");
	rmSync(spec);

	grant(b, { exclusions: { paths: ["src/vendor"] } });
	const before = conflicts().length;
	const excluded = await handoff(b, steps, { task: BUMP, plan: ARTIFACT_BODY.replace("- src/app.ts", "- src/app.ts\n- src/vendor/spec.ts \u2014 update the required spec") });
	assert.match(excluded.error?.message ?? "", /src\/vendor\/spec\.ts is excluded by mandate [^]*Split the work for operator handoff/);
	assert.equal(b.post.fleet.get(excluded.shipId), undefined);
	assert.equal(conflicts().length, before, "an exclusion is a split, not another decision");
	const vendored = await b.post.ledger().create({ title: "addendum exclusion", project: "demo", delivery: "local", kind: "ship" });
	const only = "Files: src/vendor/spec.ts";
	await addTaskAddendum({ ledger: b.post.ledger(), jobId: vendored.id, text: only, quote: only, reason: "scope", operatorTexts: [only] });
	await assert.rejects(b.post.dispatch({ jobId: vendored.id, task: "Ship the vendored spec update." }), /src\/vendor\/spec\.ts is excluded by mandate [^]*Split the work/);
	assert.equal(b.post.fleet.get(vendored.id), undefined, "the addendum-only excluded path takes no lease");
});

test("P11d-plan-ask: ask_on plan_approval raises one escalation, with summaries and paths, for the selected ship grant only", { skip: SKIP, timeout: 600_000 }, async (t) => {
	for (const asks of [true, false]) {
		const steps: ScriptStep[] = [];
		const b = await bench(t, steps);
		b.answer = undefined;
		const decision_summary = { would_make_wrong: "the file list drops src/app.ts", verified: "acceptance and test plan are present" };
		let selected = "";
		const r = await handoff(b, steps, { task: BUMP, assessment: CONFIDENT, gate: { decision_summary }, again: true, prep: ({ researchId, shipId }) => {
			grant(b, { job_ids: [researchId], ask_on: ["plan_approval"] });
			grant(b, { projects: ["other"], ask_on: ["plan_approval"] });
			grant(b, { at: isoTimestamp(new Date(Date.now() - 60_000)), ask_on: ["plan_approval"] });
			selected = grant(b, { job_ids: [shipId], ask_on: asks ? ["plan_approval"] : [], allowed_actions: asks ? ["implement"] : ["review"] }).id;
		} });
		assert.deepEqual([r.result.next, b.post.fleet.get(r.shipId)], ["authorize", undefined]);
		const rows = b.post.escalations.list({ kind: "plan_approval" });
		assert.equal(rows.length, 1, "a second advance does not mint another");
		const row = rows[0]!;
		assert.equal(row.mandate_id, asks ? selected : "no mandate", "a selected action denial does not borrow a nonselected asker");
		if (!asks) continue;
		assert.equal(row.mandate_clause, `${selected}: ask_on includes plan_approval`);
		assert.deepEqual([row.plan_summary?.goal, row.decision_summary?.verified], [MINIMAL_PLAN_SUMMARY.goal, decision_summary.verified]);
		assert.ok(row.evidence_paths.some((path) => path.endsWith("report.md")));
		assert.ok(row.evidence_paths.some((path) => path.includes("gate-1.json")));
	}
});

test("P11d-recover: cp_pipeline recover re-dispatches a failed implementer with the same retained impact", { skip: SKIP, timeout: 300_000 }, async (t) => {
	const steps: ScriptStep[] = [];
	const b = await bench(t, steps);
	const ids = await handoff(b, steps, { task: "Migrate the production payments schema", assessment: CONFIDENT, keep: true });
	assert.equal((await b.post.pipeline().recoverShip(ids.researchId)).next, "wait", "nothing failed yet: nothing to recover");
	// What the failure monitor does on a death: the run log's own marker, then the fleet transition.
	const failure = { class: "crash" as const, message: "worker died", at: isoTimestamp() };
	b.post.runs.open(ids.shipId).markFailure(failure);
	await b.post.fail(ids.shipId, failure);
	// The dead worker's lease goes back first: a re-dispatch takes a fresh worktree on the job's own branch name.
	await b.post.tearDown(ids.shipId, { force: true });
	// The preflight refusal's own fix (branch_exists): delete the leftover job branch in the canonical clone.
	execFileSync("git", ["-C", b.clone, "branch", "-D", ids.shipId], { stdio: "ignore" });
	const recovered = await b.post.pipeline().recoverShip(ids.researchId);
	assert.match(recovered.message, /re-dispatched from the same task file/);
	assert.deepEqual(b.post.fleet.read().jobs.filter((record) => record.job_id === ids.shipId).map((record) => record.phase), ["waiting"], "the re-dispatch drops the done record for its new one");
	const events = readRunEvents(b.home, ids.shipId).filter((event) => event.type === "routing_resolved");
	assert.equal(events.length, 2);
	const routed = events.map((event) => event.payload as Record<string, any>);
	assert.deepEqual(routed.map((payload) => [payload.risk, payload.provenance?.risk]), [["high", "inferred"], ["high", "inferred"]]);
	await b.post.tearDown(ids.shipId, { force: true });
});

// P11d-stored-models (R1 PR1): advance and recover check every stored model a step could spawn on, before acting.
// A refusal leaves no gate, checkpoint, implementer, pending review or rewritten pipeline record behind.
test("P11d-stored-models: an unrouted stored model refuses advance and recover before anything is written", { skip: SKIP, timeout: 600_000 }, async (t) => {
	const steps: ScriptStep[] = [];
	const b = await bench(t, steps);
	const UNROUTED = "mock/unrouted";
	routeNamed(b.home, [b.named]);
	const store = () => b.post.pipeline().store;
	const quote = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
	const plannedPipeline = async () => {
		const started = await b.post.startPipeline({ title: `case ${++cases}`, project: "demo", task: BUMP, delivery: "local", fetch: false });
		const nth = (planned.get(b) ?? 0) + 1;
		planned.set(b, nth);
		if (nth === 1) await artifactWritten(b, started.research_id);
		else writeFileSync(b.post.artifacts.file(started.research_id), ARTIFACT_BODY);
		writeEnvelope(b, started.research_id, CONFIDENT);
		return { id: started.research_id, ship: started.ship_id, file: paths.pipelineFile(started.research_id) };
	};
	type Ids = Awaited<ReturnType<typeof plannedPipeline>>;
	const seedRecord = (ids: Ids, fields: object) => store().write({ ...store().require(ids.id), ...fields });
	const refused = async (c: { where: (ids: Ids) => string; seed?: (ids: Ids) => unknown; implementerModel?: string; shipSeeded?: boolean }) => {
		const ids = await plannedPipeline();
		await c.seed?.(ids);
		const bytes = readFileSync(join(b.home, ids.file), "utf8");
		await assert.rejects(b.post.advancePipeline(ids.id, c.implementerModel ? { implementerModel: c.implementerModel } : {}),
			new RegExp(`${quote(c.where(ids))} names mock\\/unrouted, which data\\/routing\\.json does not route`));
		assert.equal(existsSync(join(b.home, paths.gateFile(ids.id, 1))), false, "no gate started");
		assert.equal(b.post.checkpoints.get(ids.ship), undefined, "no checkpoint written");
		if (!c.shipSeeded) assert.equal(b.post.fleet.get(ids.ship), undefined, "no implementer dispatched");
		assert.deepEqual([b.post.reviewRuns.pendingFor(ids.id), b.post.reviewRuns.pendingFor(ids.ship)], [[], []], "no review pending");
		assert.equal(readFileSync(join(b.home, ids.file), "utf8"), bytes, "the pipeline record is untouched");
		return ids;
	};
	const close = (ids: Ids) => b.post.tearDown(ids.id, { force: true });
	const grant = () => b.post.mandates.issue({ projects: ["demo"], objective: "review", expiry: isoTimestamp(new Date(Date.now() + 86_400_000)),
		spend_cap: { usd: 10, tokens: 1_000_000 }, job_cap: 100 });

	await t.test("F1: a stored implementer pin, at advance and at recover", async () => {
		const clear = (id: string) => ` — pass implementer_model with a routed model, or implementer_model: null to let routing decide (cp_pipeline advance ${id}) —`;
		await close(await refused({ seed: (ids) => seedRecord(ids, { implementer_model: UNROUTED }), where: (ids) => `${ids.file} implementer_model${clear(ids.id)}` }));
		// The cp-9ibz shape on recover: the same failure choreography as P11d-recover, then a stale unrouted pin.
		const ids = await handoff(b, steps, { task: BUMP, assessment: CONFIDENT, keep: true });
		const failure = { class: "crash" as const, message: "worker died", at: isoTimestamp() };
		b.post.runs.open(ids.shipId).markFailure(failure);
		await b.post.fail(ids.shipId, failure);
		await b.post.tearDown(ids.shipId, { force: true });
		execFileSync("git", ["-C", b.clone, "branch", "-D", ids.shipId], { stdio: "ignore" });
		store().write({ ...store().require(ids.researchId), implementer_model: UNROUTED });
		await assert.rejects(b.post.pipeline().recoverShip(ids.researchId), new RegExp(`implementer_model${quote(clear(ids.researchId))} names mock\\/unrouted, which data\\/routing\\.json does not route`));
		assert.equal(readRunEvents(b.home, ids.shipId).filter((event) => event.type === "routing_resolved").length, 1, "recover dispatched nothing");
	});
	await t.test("F2: the advance argument is refused and writes no pin; null clears a stale pin and routing decides", async () => {
		const ids = await refused({ where: () => "cp_pipeline advance implementer_model", implementerModel: UNROUTED });
		assert.equal(store().require(ids.id).implementer_model, undefined);
		await close(ids);
		const cleared = await handoff(b, steps, { task: BUMP, assessment: CONFIDENT, prep: (late) => {
			store().write({ ...store().require(late.researchId), implementer_model: UNROUTED });
			return b.post.advancePipeline(late.researchId, { implementerModel: null }).then(() => {});
		} });
		assert.deepEqual([cleared.routed.source, store().require(cleared.researchId).implementer_model], ["rubric", undefined]);
	});
	await t.test("start: an unrouted model is refused before either job exists", async () => {
		const before = (await b.post.ledger().list({ all: true })).length;
		const fields = { model: { model: UNROUTED }, implementer_model: { implementerModel: UNROUTED },
			"quality.model": { quality: { verify: true, model: UNROUTED } }, "review.model": { review: { enabled: true, model: UNROUTED } } };
		for (const [where, field] of Object.entries(fields)) {
			await assert.rejects(b.post.startPipeline({ title: `refused ${where}`, project: "demo", task: BUMP, delivery: "local", fetch: false, ...field }),
				new RegExp(`cp_pipeline start ${quote(where)} names mock\\/unrouted, which data\\/routing\\.json does not route`));
		}
		assert.equal((await b.post.ledger().list({ all: true })).length, before, "no research or ship job was created");
	});
	await t.test("F3: the pipeline's quality model", async () => {
		await close(await refused({ seed: (ids) => seedRecord(ids, { quality: { verify: true, model: UNROUTED } }), where: (ids) => `${ids.file} quality.model` }));
	});
	await t.test("F4: the home's quality default when the pipeline names none", async () => {
		const file = join(b.home, LAYOUT.data, "quality.json");
		writeFileSync(file, JSON.stringify({ verify: true, model: UNROUTED }));
		await close(await refused({ where: () => `${LAYOUT.data}/quality.json model` }));
		rmSync(file);
	});
	await t.test("F5: the diff review model, with the ship already reported", async () => {
		const ids = await refused({ shipSeeded: true, where: (each) => `${each.file} review.model`, seed: async (each) => {
			seedRecord(each, { review: { enabled: true, model: UNROUTED } });
			const now = isoTimestamp();
			await b.post.fleet.add({ job_id: each.ship, project: "demo", kind: "ship", delivery: "local", origin: DEFAULT_ORIGIN, phase: "held", reported_at: now,
				dispatched_at: now, usage: EMPTY_USAGE, worktree: b.home, branch: each.ship,
				worker: { pid: process.pid, session_id: "seeded", session_file: join(b.home, "seeded.jsonl"), profile: "implementer", role: "implementer", model: b.named, started_at: now } });
		} });
		assert.notEqual(store().require(ids.id).state, "done");
		await b.post.fleet.remove(ids.ship);
		await close(ids);
	});
	await t.test("F9: the project's reviewer preference", async () => {
		await b.post.registry.setReviewerModel("demo", UNROUTED);
		await close(await refused({ where: () => `${LAYOUT.projectsFile} demo reviewer_model` }));
		await b.post.registry.setReviewerModel("demo", null);
	});
	await t.test("F8: a mandate's reviewer preference", async () => {
		const mandate = grant();
		b.post.mandates.setReviewerModel(mandate.id, UNROUTED);
		await close(await refused({ where: () => `${paths.mandateFile(mandate.id)} reviewer_model` }));
		b.post.mandates.revoke(mandate.id);
	});
	await t.test("positive control: every field routed, advance reaches the gate", async () => {
		const ids = await plannedPipeline();
		seedRecord(ids, { implementer_model: b.named, quality: { model: b.named }, review: { enabled: true, model: b.named } });
		await b.post.registry.setReviewerModel("demo", b.named);
		b.post.mandates.setReviewerModel(grant().id, b.named);
		const result = await b.post.advancePipeline(ids.id);
		assert.equal(result.pending?.surface, "gate", result.message);
	});
});

test("#648: an operator-named implementer model overrides the rubric at start, at advance, and across recover", { skip: SKIP, timeout: 600_000 }, async (t) => {
	const steps: ScriptStep[] = [];
	const b = await bench(t, steps);
	const suggestion = { ...CONFIDENT, suggested_implementer_model: "anthropic/claude-opus-5" };
	routeNamed(b.home, [b.named]);
	const ids = await handoff(b, steps, { task: BUMP, assessment: suggestion, implementerModel: b.named, keep: true });
	assert.deepEqual([ids.routed.source, ids.routed.model], ["override", b.named]);
	assert.match(ids.evidence, /operator-named implementer model: .+ \(explicit override\)/);
	assert.doesNotMatch(ids.evidence, /planner suggested|claude-opus-5/);
	routeNamed(b.home, ["mock/other"]);
	await assert.rejects(b.post.advancePipeline(ids.researchId, { implementerModel: "mock/other" }), /already dispatched/);
	// A recovery re-dispatch keeps the named model: the same failure choreography as P11d-recover.
	const failure = { class: "crash" as const, message: "worker died", at: isoTimestamp() };
	b.post.runs.open(ids.shipId).markFailure(failure);
	await b.post.fail(ids.shipId, failure);
	await b.post.tearDown(ids.shipId, { force: true });
	execFileSync("git", ["-C", b.clone, "branch", "-D", ids.shipId], { stdio: "ignore" });
	await b.post.pipeline().recoverShip(ids.researchId);
	const events = readRunEvents(b.home, ids.shipId).filter((event) => event.type === "routing_resolved");
	assert.deepEqual(events.map((event) => [(event.payload as any).source, (event.payload as any).model]), [["override", b.named], ["override", b.named]]);
	await b.post.tearDown(ids.shipId, { force: true });

	// Named after start, before the hand-off: the advance that persists it is the one that dispatches.
	routeNamed(b.home, [b.named]);
	const later = await handoff(b, steps, { task: BUMP, assessment: CONFIDENT, prep: (late) => b.post.advancePipeline(late.researchId, { implementerModel: b.named }).then(() => {}) });
	assert.deepEqual([later.routed.source, later.routed.model], ["override", b.named]);
	// Negative control: nothing named, the rubric still decides.
	const plain = await handoff(b, steps, { task: BUMP, assessment: CONFIDENT });
	assert.equal(plain.routed.source, "rubric");
	assert.doesNotMatch(plain.evidence, /operator-named implementer model/);
	// PR-2 B6: the parent's pin with the human's quote reaches the implementer's dispatch as the human's request.
	const human = await handoff(b, steps, { task: BUMP, assessment: CONFIDENT, implementerModel: b.named, quote: seedOperatorPick(b.home, b.named) });
	assert.deepEqual([human.routed.model, human.routed.chosen_as], [b.named, "human_request"]);
});

/** #648 follow-up: the cp_pipeline tool maps `start implementer_model` onto the record; recover no longer takes one. */
test("#648: cp_pipeline start carries implementer_model through the tool; recover refuses it", { skip: SKIP, timeout: 300_000 }, async (t) => {
	const b = await bench(t, []);
	const tools = new Map<string, { parameters: any; execute: (...args: unknown[]) => Promise<{ details: Record<string, any> }> }>();
	registerReviewTools({ registerTool: (tool: { name: string }) => tools.set(tool.name, tool as never) } as never,
		{ commandPost: () => b.post, setLive: () => {}, refreshWidget: () => {} } as never);
	const tool = tools.get("cp_pipeline")!;
	const pinned = tool.parameters.properties.implementer_model.anyOf.find((each: { type: string }) => each.type === "string");
	assert.equal(pinned.maxLength, 128, "the tool caps it like PipelineRecordSchema");
	const call = (params: Record<string, unknown>) => tool.execute("c", params, undefined, undefined, { hasUI: false, modelRegistry: undefined });
	routeNamed(b.home, [b.named]);
	const start = { action: "start", title: "tool start", project: "demo", task: BUMP, delivery: "local", implementer_model: b.named };
	// PR-2 B6: the parent's non-default implementer model needs the human's quote; refused, nothing starts.
	const pipelines = () => b.post.pipeline().store.list().length;
	await assert.rejects(call(start), new RegExp(`model_not_human_requested: ${b.named} is allowed for implementer \\(rule implementer\\) only when the human requests it`));
	assert.equal(pipelines(), 0);
	const quote = seedOperatorPick(b.home, b.named);
	const started = (await call({ ...start, implementer_operator_quote: quote })).details;
	assert.deepEqual([b.post.pipeline().store.require(started.research_id).implementer_model, b.post.pipeline().store.require(started.research_id).implementer_operator_quote],
		[b.named, quote]);
	routeNamed(b.home, ["mock/other"]);
	await assert.rejects(call({ action: "recover", research_id: started.research_id, implementer_model: "mock/other" }), /recover takes no `implementer_model`/);
	await assert.rejects(call({ action: "recover", research_id: started.research_id, implementer_model: null }),
		new RegExp(`recover takes no \`implementer_model\`.*cp_pipeline advance ${started.research_id} implementer_model: null first`));
	await call({ action: "advance", research_id: started.research_id, implementer_model: null });
	assert.equal(b.post.pipeline().store.require(started.research_id).implementer_model, undefined, "advance null clears the pin");
	await b.post.tearDown(started.research_id, { force: true });
});

// R1 D2: a pipeline ship whose own advance could not spawn is started by cp_dispatch with the operator's pick; advance
// only observes it, and cp_pipeline recover of the same job id replays it.
// Negative control: copying the pick to implementer_model.
test("D2-pipeline: a picked ship advances by observation, recovers on its replayed pick, and never pins the pick", { skip: SKIP, timeout: 600_000 }, async (t) => {
	const steps: ScriptStep[] = [];
	const b = await bench(t, steps);
	const file = join(b.home, LAYOUT.routingFile);
	const routing = readFileSync(file, "utf8");
	const implementer = (JSON.parse(routing).rubric as Array<{ role: string; model: string }>).find((row) => row.role === "implementer")!.model;
	// No implementer row at the hand-off: the advance refuses the ship's spawn and leaves it approved, undispatched.
	const ids = await handoff(b, steps, { task: BUMP, assessment: CONFIDENT, keep: true, prep: () => writeFileSync(file, JSON.stringify({
		...JSON.parse(routing), rubric: JSON.parse(routing).rubric.filter((row: { role: string }) => row.role !== "implementer") })) });
	assert.ok(ids.error, "the ship's own dispatch was refused");
	assert.equal(b.post.fleet.get(ids.shipId), undefined);
	writeFileSync(file, routing);
	const quote = seedOperatorPick(b.home, b.named, { jobId: ids.shipId });
	const taskFile = join(b.home, paths.taskFile(ids.shipId));
	const task = readFileSync(taskFile, "utf8");
	await b.post.dispatch({ jobId: ids.shipId, taskFile, model: b.named, operatorQuote: quote, fetch: false });
	const picked = b.post.fleet.require(ids.shipId);
	assert.deepEqual([picked.worker.model, picked.routing?.operator_pick?.proof_id], [b.named, quote.proof_id]);
	const advanced = await b.post.advancePipeline(ids.researchId);
	assert.deepEqual([advanced.next, b.post.fleet.require(ids.shipId).worker.pid], ["wait", picked.worker.pid], advanced.message);
	assert.equal(b.post.pipeline().store.require(ids.researchId).implementer_model, undefined, "the pick is never a pin");

	// The P11d-recover choreography, then recover of the same job id: the claimed pick is replayed, nothing is re-claimed.
	const failure = { class: "crash" as const, message: "worker died", at: isoTimestamp() };
	b.post.runs.open(ids.shipId).markFailure(failure);
	await b.post.fail(ids.shipId, failure);
	await b.post.tearDown(ids.shipId, { force: true });
	execFileSync("git", ["-C", b.clone, "branch", "-D", ids.shipId], { stdio: "ignore" });
	await b.post.pipeline().recoverShip(ids.researchId);
	const recovered = b.post.fleet.require(ids.shipId);
	const routed = routedOf(b, ids.shipId) ?? {};
	assert.deepEqual([recovered.worker.model, recovered.routing?.operator_pick, routed.source, routed.model, routed.operator_pick, routed.replayed_pick],
		[b.named, picked.routing!.operator_pick, "override", b.named, picked.routing!.operator_pick, picked.routing!.operator_pick!.attempt_id]);
	assert.notEqual(implementer, b.named, "the rubric would have chosen another model");
	assert.equal(existsSync(join(b.home, LAYOUT.runs, ids.shipId, "attempts")), false, "a replay freezes no replaced attempt");
	assert.deepEqual([b.post.pipeline().store.require(ids.researchId).implementer_model, readFileSync(taskFile, "utf8"), readFileSync(file, "utf8")], [undefined, task, routing]);
	await b.post.tearDown(ids.shipId, { force: true });

	// PR-2 B6: the pipeline tool takes a quote only beside its own model pins; the pick above never became a pin.
	const tools = new Map<string, { parameters: { properties: Record<string, unknown> } }>();
	registerReviewTools({ registerTool: (tool: { name: string }) => tools.set(tool.name, tool as never) } as never,
		{ commandPost: () => b.post, setLive: () => {}, refreshWidget: () => {} } as never);
	assert.deepEqual(["operator_quote", "implementer_operator_quote"].map((key) => key in tools.get("cp_pipeline")!.parameters.properties), [true, true]);
});

test("P11d-plan-revise: a conversation revise re-gates the plan only once its artifact changes", { skip: SKIP, timeout: 300_000 }, async (t) => {
	const steps: ScriptStep[] = [];
	const b = await bench(t, steps);
	b.answer = undefined;
	const { researchId, artifactPath } = await startWithArtifact(b, "revise-send");
	steps.push(verdict(researchId, {}), verdict(researchId, {}));
	assert.equal((await b.advanceThrough(researchId)).next, "authorize");
	await hungPlannerIdle(b, researchId);
	const sent = await b.post.send({ jobId: researchId, message: `revise the plan for job ${researchId}: split step 3` });
	assert.equal(sent.receipt, "delivered");
	const unchanged = await b.post.advancePipeline(researchId);
	assert.deepEqual([unchanged.next, unchanged.pending], ["authorize", undefined], "an unchanged artifact is not re-gated");
	const later = new Date(Date.now() + 5_000);
	utimesSync(artifactPath, later, later);
	assert.equal((await b.post.advancePipeline(researchId)).pending?.surface, "gate");
});

test("P11d-infer: dispatch infers scope and risk from a job's own words; a negation governs only its own verb", { skip: SKIP, timeout: 300_000 }, async (t) => {
	const b = await bench(t, []);
	grant(b, { ask_on: ["risk:high"], channel: "bridge" });
	let n = 0;
	const job = async () => (await b.post.ledger().create({ title: `words ${++n}`, project: "demo", delivery: "local", kind: "ship" })).id;
	const preview = async (task: string) => {
		const shown = await b.post.previewDispatch({ jobId: await job(), task });
		assert.ok("routing" in shown);
		return { ...shown.routing, why: shown.routing.reasons?.join("; ") ?? "", gate: shown.mandate_gate };
	};
	// The keywords as the risk:high ask names them; a refused dispatch starts nothing.
	const words = async (task: string) => {
		let message = "";
		await assert.rejects(b.post.dispatch({ jobId: await job(), task, fetch: false }), (error: Error) => ((message = error.message), /risk:high under ask_on/.test(message)));
		return /word: ([^)]*)\)/.exec(String(b.post.escalations.get(/(es-\S+) raised/.exec(message)?.[1] ?? "")?.question))?.[1]?.replace(/ in "[^"]*"/g, "").replace(/; /g, ", ");
	};
	const quiet = async (text: string) => {
		const out = await preview(text);
		assert.deepEqual([out.risk, out.provenance?.risk, out.gate], ["low", "defaulted", undefined], text);
	};

	const bump = await preview("Bump the version in package.json");
	assert.deepEqual([bump.provenance, bump.why], [{ scope: "defaulted", risk: "defaulted" }, ""], "a named small change infers nothing");
	const refactor = await preview("Refactor the auth module across all services");
	assert.deepEqual([refactor.scope, refactor.provenance?.scope], ["M", "inferred"]);
	assert.match(refactor.why, /scope M: the change is structural/);
	const migration = await preview("Backfill the accounts table and drop the legacy column");
	assert.deepEqual([migration.risk, migration.provenance?.risk], ["high", "inferred"]);
	assert.match(migration.why, /risk high: the task is destructive/);
	assert.equal((await preview("Fix the typo in the auth token comment")).risk, "high", "risk is irreversibility, not size");
	const both = await preview("Plan the migration of the billing service to the new schema");
	assert.deepEqual([both.scope, both.risk, both.reasons?.length], ["M", "high", 2]);

	for (const text of ["Never force-push; open a PR", "Do not force-push the branch, open a PR", "Ship the patch without touching production",
		"Don't delete anything, just add a test", "The reviewer has authority to comment", "Credit the original author in the changelog", "never force-push",
		"do not delete branches",
		"Redact: never quote tokens, keys, cookies, auth headers or the contents of auth/models-store/daemon.json/dashboard.json/vapid.key — write [REDACTED]."]) {
		await quiet(text);
	}
	for (const [text, why] of [["Rotate the deploy credentials", /credentials or access/], ["Delete the stale user rows", /destructive/],
		["Change production billing retries", /money/], ["Rewrite shared history on the release branch", /rewrites shared history/],
		["Rewriting the git history to drop a secret file", /rewrites shared history/], ["Fix the authentication redirect", /credentials or access/]] as const) {
		const out = await preview(text);
		assert.deepEqual([out.risk, out.provenance?.risk], ["high", "inferred"], text);
		assert.match(out.why, why, text);
	}
	for (const text of ["Rotate the auth tokens", "Fix the authn check", "Add authz to the viewer", "Authorize the deploy key", "Fix authenticating the webhook",
		"Stop authorizing guests", "Rotate the tokens", "Tighten the repo permissions"]) {
		assert.equal((await preview(text)).risk, "high", text);
	}
	assert.match((await preview("Do not force-push but delete the legacy table")).why, /destructive/);
	for (const [text, named] of [["Redact the logs, then quote tokens in the report", "tokens"],
		["Never force-push, but rewrite shared history on main to purge the leaked token", "purge, rewrite shared history, token"],
		["Do not force-push but delete the legacy table", "delete"], ["never force-push; force-push the fix branch", "force-push"],
		["Deploy without tests to production", "production"], ["Do not wait to purge the table", "purge"]] as const) {
		assert.equal(await words(text), named, text);
	}
});
