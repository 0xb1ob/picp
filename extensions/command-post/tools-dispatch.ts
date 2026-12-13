/**
 * cp_ask, cp_dispatch and cp_check.
 * Moved from index.ts as is, except that index.ts's closure state is read through `deps` (./shared.ts).
 */
import { StringEnum } from "../../src/contracts/string-enum.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { resolveProjectArg } from "../../src/mode.ts";
import { OperatorModelPickReferenceSchema, type QueuedDispatchRequest, RISK_CRITERIA, RISKS, SCOPE_CRITERIA, SCOPES, SkillNameSchema, type ThinkingLevel, THINKING_LEVELS } from "../../src/contracts.ts";
import { BlockedDispatchError, formatDispatchPreview, formatDispatchResult } from "../../src/dispatch.ts";
import { nativeOccupied, waitingDriver, waitingLabel } from "../../src/dispatch-queue.ts";
import { checkStoredPick } from "../../src/reroute.ts";
import { formatAskDispatch } from "./session-post.ts";
import { SpawnSafetyError } from "../../src/worker-manager.ts";
import { formatPreflight } from "../../src/preflight.ts";
import { currentRuntime } from "./helpers.ts";
import { type ExtensionDeps, toolContextOf } from "./shared.ts";

/** R1 D2: the reference `cp_parent model_pick` returned; only with an explicit model it names. */
const OperatorQuoteParam = Type.Object(OperatorModelPickReferenceSchema.properties, {
	additionalProperties: false,
	description:
		"Only the {version, proof_id, quote} the operator bridge's cp_parent model_pick returned, verbatim, with the model it names. " +
		"Never invent, edit or reuse one: it is verified against the human's own message and honoured once for this job only.",
});

/** PR-2: the human-choice rule, stated where the parent picks a model. */
export const MODEL_PARAM = "Omit: routing decides (data/routing.json). An explicit model must already be named there, else refused; " +
	"one other than the matched rule's default runs only when the human asked for it: pass the operator_quote their cp_parent model_pick returned.";

export function registerDispatchTools(pi: ExtensionAPI, deps: ExtensionDeps): void {
	const { commandPost, askQuestion } = deps;
	const toolContext = (ctx: ExtensionContext) => toolContextOf(deps, ctx);
	/**
	 * cp-u3o4: the Q&A path as a tool, for a question the operator asked in chat.
	 *
	 * It is `cp_dispatch` with the decision already made — one job
	 * (`kind:research`, `delivery:answer`), a read-only worker, scope S — and it
	 * returns the **dispatch record**. The answer never comes back through this
	 * tool: it lands as a card in the operator's transcript, which is the whole
	 * point. The parent still never reads it.
	 */
	pi.registerTool({
		name: "cp_ask",
		label: "Ask",
		description:
			"Ask a small question about a registered project: creates one job (kind:research, delivery:answer) and " +
			"dispatches a read-only worker to answer it. Returns the dispatch record as JSON — the answer itself lands as " +
			"a card in the operator's transcript and never enters this session. Use it when the deliverable is an answer a " +
			"human reads once; if the deliverable is a plan an implementer acts on, that is kind:research, and if it is a " +
			"change, that is kind:ship.",
		promptSnippet: "Ask a small question about a project and get an answer card (cp_ask)",
		promptGuidelines: [
			"Use cp_ask when the operator asks a small factual question about an onboarded project: a worker looks, and the answer is shown to the operator directly.",
			"If the honest deliverable is a plan or a change, do not use cp_ask: dispatch kind:research or kind:ship instead.",
			"Never answer a question about project source from your own memory — you never read that source, and a worker is the only thing that looks.",
			"Escalating from an answer to action is a new job, never a promote of the Q&A worker.",
		],
		parameters: Type.Object({
			project: Type.Optional(
				Type.String({ description: "Registered project name" }),
			),
			question: Type.String({ description: "The question, as the operator asked it. It becomes the job title and the worker's task." }),
			model: Type.Optional(Type.String({ description: MODEL_PARAM })),
			thinking: Type.Optional(StringEnum([...THINKING_LEVELS], { description: "Explicit effort override" })),
			operator_quote: Type.Optional(OperatorQuoteParam),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const tc = toolContext(ctx);
			tc.setLive();
			const result = await askQuestion({
				...(params.project ? { project: params.project } : {}),
				question: params.question,
				...(params.model ? { model: params.model, modelFrom: "parent" as const } : {}),
				...(params.thinking ? { thinking: params.thinking as ThinkingLevel } : {}),
				...(params.operator_quote ? { operatorQuote: params.operator_quote } : {}),
				registry: tc.registry,
			});
			tc.refresh();
			return {
				content: [
					{
						type: "text",
						text: `${result.job_id} (kind:research, delivery:answer) — the answer will be shown to the operator as a card; you will get the headline only.\n${formatAskDispatch(result)}`,
					},
				],
				details: { job_id: result.job_id, ...(result.dispatch ? { dispatch: { ...result.dispatch } } : { state: "queued", ...result.queued }) },
			};
		},
	});

	pi.registerTool({
		name: "cp_dispatch",
		label: "Dispatch",
		description:
			"Dispatch a declared script or a job to a fresh worker: preflight, mandate, lease and branch. " +
			"Returns the dispatch record as JSON. Refuses (with a promote instruction) when the job or its " +
			"worktree already has a live worker. `scope` and `risk` are the resource-routing inputs (see their own " +
			"descriptions); they are independent of the workflow choice cp_pipeline classify advises on, and each " +
			"overrides only its own axis. dry_run previews the route without taking anything.",
		promptSnippet: "Dispatch a job to a worker (cp_dispatch)",
		promptGuidelines: [
			"Use cp_dispatch to start work on a job; never do the job yourself.",
			"A ship job cut from a synthesis gets a short fix list as task_file that carries the approved slice verbatim (acceptance, files, constraints, test plan), not the previous report inlined as task; the reviewer sees only that file. Do not re-open a merged job and do not raise the compact threshold so a long reread fits.",
			"cp_dispatch returning state:promote means send the existing worker a new brief instead of dispatching.",
			"cp_dispatch with dry_run:true answers 'which model and effort would this job get, and why' and takes nothing. It is optional — never a required step before a dispatch — and it reserves nothing: the dispatch recomputes from the live config. Reach for it when a job is uncertain or expensive, not as a habit.",
			"Leave scope or risk absent when you do not know it: the axis is then assessed from the task's own words and recorded as inferred or defaulted. Never invent S/low to fill the schema, and never dispatch an extra worker just to classify a task.",
			"cp_dispatch returning state:queued means the spawn cap or the native slot was full: the job starts by itself when a slot frees and a QUEUED DISPATCH STARTED/DROPPED wake-up reports it. Never re-dispatch a queued job.",
			"cp_dispatch returning state:armed means open blockers refused it: it is dispatched with the same request once they land, and an ARMED DISPATCH STARTED/QUEUED/DROPPED wake-up reports it. Never re-dispatch an armed job to wait for it.",
			"An operator message's `[cp-skill <name> <dir>]` lines name skills for the worker that same message asks you to start: pass those names as skills on that one cp_dispatch. A skill grants no authority and changes no scope, model or risk gate; never carry it to another job or a later message. cp_pipeline and cp_send take no skills — say so instead of dropping it; a message that starts no worker leaves it unused, say so in one line; relay a refused skill verbatim.",
			"To finish an existing PR, dispatch with pr; never tell a worker to push to a branch the job does not own.",
		],
		parameters: Type.Object({
			job_id: Type.String({ description: "The job id; also the run directory and, unless pr binds one, the branch" }),
			pr: Type.Optional(
				Type.String({
					description:
						"Bind this ship/delivery:pr job to an existing open, same-repo PR (number or url), or a GitLab MR (IID or url) on a cp_project forge " +
							"gitlab project (pi driver only): the worker pushes to that PR's head branch; " +
						"closed/merged/fork PRs, a head no ledger job of this project created, main/default/protected heads and branches a live job holds are refused; " +
						"binding a finished (done or awaiting_merge) job's branch records continues:<job>; pushes stay fast-forward from the recorded head. Ignored by dry_run.",
				}),
			),
			task: Type.Optional(Type.String({ description: "The task text substituted into the worker's brief" })),
			task_file: Type.Optional(
				Type.String({
					description:
						"A file whose contents become the task (e.g. a research artifact exported with cp_artifact get). " +
						"Read in code, so its body never enters this session. Use instead of task, never with it. " +
						"A ship cut from a synthesis or board report is a short fix list you write (that item's acceptance, files, constraints and test plan, verbatim from the approved slice) — never the previous synthesis or report.md, and never a reason to raise the compact threshold.",
				}),
			),
			attachments: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 4096 }), { maxItems: 32, uniqueItems: true,
				description: "Explicit files frozen before lease. Relative paths start in the project clone; absolute paths may also name state/artifacts or operator/inputs. No globbing, secrets or traversal." })),
			scope: Type.Optional(StringEnum([...SCOPES], { description: SCOPE_CRITERIA })),
			risk: Type.Optional(StringEnum([...RISKS], { description: RISK_CRITERIA })),
			model: Type.Optional(Type.String({ description: MODEL_PARAM })),
			operator_quote: Type.Optional(OperatorQuoteParam),
			thinking: Type.Optional(
				StringEnum([...THINKING_LEVELS], {
					description:
						"Explicit effort override, usable with or without model. Wins over the rubric row's level and the " +
						"profile's; a level the model cannot serve is refused before anything is leased, never substituted.",
				}),
			),
			profile: Type.Optional(Type.String({ description: "Worker profile; defaults to the job's kind" })),
			driver: Type.Optional(
				StringEnum(["pi", "claude", "codex"], {
					description:
						"Omit to let routing decide: the CLI the settings name binds, and a full CLI queues the job, never another CLI. " +
						"\"pi\" is refused when the job's row names claude or codex: your choice is not an override, only the operator's own per-job request is. \"claude\" runs a research job (delivery local or answer) on the installed Claude CLI; " +
						"refused before any spawn unless the Settings switch is on, no other native worker is live and claude is the pinned version. " +
						"\"codex\" runs a research job (delivery local or answer) on the installed Codex CLI, refused unless codex_research is on.",
				}),
			),
			base: Type.Optional(Type.String({ description: "Base branch; defaults to origin/HEAD" })),
			wall_clock_seconds: Type.Optional(
				Type.Integer({
					minimum: 1,
					description: "Per-job wall-clock cap since spawn; home/env default otherwise",
				}),
			),
			tool_call_cap: Type.Optional(
				Type.Integer({
					minimum: 1,
					description: "Per-job tool-start cap; home/env default otherwise",
				}),
			),
			skills: Type.Optional(
				Type.Array(SkillNameSchema, {
					minItems: 1,
					maxItems: 8,
					uniqueItems: true,
					description: "Installed pi skill names (never paths) the operator mentioned for THIS worker; re-resolved under ~/.pi/agent/skills or <home>/skills",
				}),
			),
			dry_run: Type.Optional(
				Type.Boolean({
					description:
						"Preview the route instead of dispatching: the same task loading, profile selection, input " +
						"assessment and model resolution, returning effective inputs and provenance, source/rule, " +
						"model/effort and what the probe knows about the model. Takes nothing — no lease, no branch, no " +
						"worker, no fleet/ledger/routing write, no auth refresh — and returns no task-file body. Dispatch " +
						"recomputes from the live config, so a preview reserves nothing and authorizes nothing.",
				}),
			),
			queue: Type.Optional(
				Type.Boolean({
					description:
						"Default true: a dispatch refused only by the spawn cap or a full native slot is queued (state/dispatch-queue.json) and started, fully re-gated, " +
						"when a worker slot frees. false keeps the plain refusal. Script jobs are never queued.",
				}),
			),
			when_ready: Type.Optional(
				Type.Boolean({
					description:
						"Default true: a dispatch refused only by open blockers is armed (state/armed-dispatches.json) with this request and " +
						"dispatched, fully re-gated, once every blocker has landed. false keeps the plain refusal. Pipeline and script jobs are never armed.",
				}),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const tc = toolContext(ctx);
			tc.setLive();
			if (params.operator_quote && (await commandPost(tc.registry).ledger().show(params.job_id)).script) throw new Error(`${params.job_id} is a script job: operator_quote is refused, a script runs no model`);
			if (params.dry_run === true) {
				// No `refreshWidget`: preview changes no fleet state.
				const preview = await commandPost(tc.registry).previewDispatch({
					jobId: params.job_id,
					...(params.task === undefined ? {} : { task: params.task }),
					...(params.task_file === undefined ? {} : { taskFile: params.task_file }),
					...(params.attachments ? { attachments: params.attachments } : {}),
					...(params.scope ? { scope: params.scope as "S" | "M" | "L" } : {}),
					...(params.risk ? { risk: params.risk as "low" | "high" } : {}),
					...(params.model ? { model: params.model, modelFrom: "parent" as const } : {}),
					...(params.thinking ? { thinking: params.thinking as ThinkingLevel } : {}),
					...(params.profile ? { profile: params.profile } : {}),
					...(params.driver ? { driver: params.driver as "pi" | "claude" | "codex" } : {}),
					...(params.base ? { base: params.base } : {}),
					...(params.wall_clock_seconds !== undefined ? { wallClockSeconds: params.wall_clock_seconds } : {}),
					...(params.tool_call_cap !== undefined ? { toolCallCap: params.tool_call_cap } : {}),
					...(params.skills ? { skills: params.skills } : {}),
					...(params.operator_quote ? { operatorQuote: params.operator_quote } : {}),
				});
				return {
					content: [{ type: "text", text: formatDispatchPreview(preview) }],
					details: { ...preview },
				};
			}
			const post = commandPost(tc.registry);
			// 4b-2: a queued job starts when a slot frees; a second dispatch would race it.
			const queuedAt = post.dispatchQueue.position(params.job_id);
			if (queuedAt !== undefined) throw new Error(`${params.job_id} is already queued at position ${queuedAt} — it starts when a worker slot frees; the outcome arrives as a wake-up. Do not re-dispatch.`);
			let result: Awaited<ReturnType<typeof post.dispatch>>;
			let stage: (() => string) | undefined;
			const deferred = () => stage ? { approved_generation: stage() } : {};
			const parentModel = params.model ? { model_from: "parent" as const } : {};
			try {
				result = await post.dispatch({
					jobId: params.job_id,
					deferInputs: prepare => { stage = prepare; },
					...(params.task === undefined ? {} : { task: params.task }),
					...(params.task_file === undefined ? {} : { taskFile: params.task_file }),
					...(params.attachments ? { attachments: params.attachments } : {}),
					...(params.scope ? { scope: params.scope as "S" | "M" | "L" } : {}),
					...(params.risk ? { risk: params.risk as "low" | "high" } : {}),
					...(params.model ? { model: params.model, modelFrom: "parent" as const } : {}),
					...(params.thinking ? { thinking: params.thinking as ThinkingLevel } : {}),
					...(params.profile ? { profile: params.profile } : {}),
					...(params.driver ? { driver: params.driver as "pi" | "claude" | "codex" } : {}),
					...(params.base ? { base: params.base } : {}),
					...(params.wall_clock_seconds !== undefined ? { wallClockSeconds: params.wall_clock_seconds } : {}),
					...(params.tool_call_cap !== undefined ? { toolCallCap: params.tool_call_cap } : {}),
					...(params.skills ? { skills: params.skills } : {}),
					...(params.pr ? { pr: params.pr } : {}),
					...(params.operator_quote ? { operatorQuote: params.operator_quote } : {}),
				});
			} catch (error) {
				// unload-parent PR2: only open blockers arm, unless when_ready:false.
				if (error instanceof BlockedDispatchError && params.when_ready !== false) {
					const { job_id: _id, dry_run: _dry, queue: _queue, when_ready: _ready, ...request } = params;
					let armed: { rearmed: boolean };
					try {
						checkStoredPick(post.home, params.job_id, params.model, params.operator_quote, params.driver as "pi" | "claude" | "codex" | undefined);
						armed = post.armedDispatches.arm(params.job_id, { ...request, ...deferred(), ...parentModel } as QueuedDispatchRequest, error.blockers);
					} catch (armError) {
						// The blocked refusal stands; why it was not armed is named on it.
						error.message += ` (not armed: ${(armError as Error).message.split("\n")[0]})`;
						throw error;
					}
					tc.refresh();
					return {
						content: [{ type: "text", text: `${armed.rearmed ? "re-armed" : "armed"}: ${error.blockers.length > 0 ? `${params.job_id} starts when ${error.blockers.join(", ")} land(s)` : error.message}; every gate re-runs then, and the outcome arrives as a wake-up — do not re-dispatch` }],
						details: { state: "armed", job_id: params.job_id, blockers: error.blockers, rearmed: armed.rearmed },
					};
				}
				// Only the spawn cap or a full native slot queues, only for a non-script job, and only unless queue:false.
				if (!((error instanceof SpawnSafetyError && error.code === "spawn_cap") || nativeOccupied(error)) || params.queue === false) throw error;
				if ((await post.ledger().show(params.job_id).catch(() => undefined))?.script) throw error;
				const { job_id: _id, dry_run: _dry, queue: _queue, when_ready: _ready, ...request } = params;
				let position: number;
				try {
					checkStoredPick(post.home, params.job_id, params.model, params.operator_quote, params.driver as "pi" | "claude" | "codex" | undefined);
					position = post.dispatchQueue.enqueue(params.job_id, { ...request, ...deferred(), ...parentModel } as QueuedDispatchRequest, waitingDriver(error));
				} catch (queueError) {
					// Today's refusal stands; the queue failure is named on it.
					(error as Error).message += ` (not queued: ${(queueError as Error).message.split("\n")[0]})`;
					throw error;
				}
				tc.refresh();
				const waiting = waitingLabel(error) ?? "waiting for a worker slot";
				return {
					content: [{ type: "text", text: `queued (position ${position}): ${params.job_id} ${waiting}; it starts when a slot frees, on the same CLI, and the outcome arrives as a wake-up — do not re-dispatch` }],
					details: { state: "queued", position, job_id: params.job_id, waiting },
				};
			}
			// A dispatch that started supersedes any armed request for the same job; a fault there never hides the dispatch.
			let armedLine = "";
			try {
				post.armedDispatches.disarm(params.job_id);
			} catch (error) {
				armedLine = `\n  armed entry not cleared (its release drops it as already in the fleet): ${(error as Error).message.split("\n")[0]}`;
			}
			tc.refresh();
			return {
				content: [{ type: "text", text: `${formatDispatchResult(result)}${armedLine}` }],
				details: { ...result },
			};
		},
	});

	// Preflight on its own. T12 built the policy and dispatch calls it, but until
	// T27's parity review nothing exposed it: "may this job be dispatched here,
	// right now?" is a question the parent must be able to ask *before* it takes
	// a lease, and the answer (ok | promote | fail) is how promote-not-spawn stops
	// being a rule somebody has to remember.
	pi.registerTool({
		name: "cp_check",
		label: "Check",
		description:
			"Preflight a job without dispatching, leasing or writing anything: canonical clone, git preflight " +
			"(clean base, fetched, correct origin), worktree state and occupancy. Returns {status: ok|promote|fail, " +
			"findings[], promote?}; every finding carries a code and a fix. Branch on the code, never on the prose.",
		promptSnippet: "Preflight a job before dispatching it (cp_check)",
		promptGuidelines: [
			"Use cp_check when you are unsure whether a job may be dispatched, or which worktree it belongs in.",
			"cp_check returning status:promote means send the existing worker a new brief instead of dispatching.",
		],
		parameters: Type.Object({
			project: Type.Optional(Type.String({ description: "Registered project name" })),
			job_id: Type.String({ description: "The job; it is also the branch a new lease would get" }),
			model: Type.Optional(
				Type.String({
					description: "Resolved model. Without it occupancy fails closed: 'same model' cannot be asserted about a model nobody named.",
				}),
			),
			worktree: Type.Optional(Type.String({ description: "A lease already held, to check instead of a fresh one" })),
			base: Type.Optional(Type.String({ description: "Base branch; defaults to origin/HEAD" })),
			fetch: Type.Optional(Type.Boolean({ description: "Run `git fetch origin` first. Default true." })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const result = await commandPost(toolContext(ctx).registry).preflight.check({
				project: resolveProjectArg(currentRuntime(), params.project, "cp_check"),
				jobId: params.job_id,
				...(params.model ? { model: params.model } : {}),
				...(params.worktree ? { worktree: params.worktree } : {}),
				...(params.base ? { base: params.base } : {}),
				...(params.fetch === undefined ? {} : { fetch: params.fetch }),
			});
			return {
				content: [{ type: "text", text: formatPreflight(result) }],
				details: { ...result },
			};
		},
	});
}
