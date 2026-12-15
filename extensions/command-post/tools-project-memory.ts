/**
 * cp_project and cp_memory.
 * Moved from index.ts as is, except that index.ts's closure state is read through `deps` (./shared.ts).
 */
import { existsSync } from "node:fs";
import { StringEnum } from "../../src/contracts/string-enum.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { formatMemoryStatus } from "../../src/memory.ts";
import { formatCurationAudit, formatCurationPlan, formatMemoryReport, PROMOTABLE_TIERS, REJECT_CAUSES } from "../../src/curation.ts";
import { type ForgeConfig, resolveForgeRepository } from "../../src/forge-url.ts";
import type { MergePolicy, Project } from "../../src/contracts.ts";
import { detectMergePolicy, ghMergeFlowProbe, type MergeFlowProbe } from "../../src/merge-policy-detect.ts";
import { formatAfterMergeDeploy, formatEnsured, formatForge, formatProjects } from "../../src/projects.ts";
import { type CommandRunner, execRunner, whichAll } from "../../src/doctor.ts";
import { formatReadiness, piReadiness } from "../../src/project-readiness.ts";
import { probePiSync } from "../../src/pi-compat-probe.ts";
import { PACKAGE_ROOT } from "../../src/home.ts";
import { requireRoutedPreference, reviewsOverride } from "../../src/routed-models.ts";
import { requireOperatorQuote } from "../../src/decide.ts";
import { loadRoutingConfig } from "../../src/routing.ts";
import { type ExtensionDeps, toolContextOf } from "./shared.ts";

/** `probe` reads who merges a newly added GitHub project, `ciRun` runs add's CI read;
 * both injectable so tests need no network. */
export function registerProjectMemoryTools(
	pi: ExtensionAPI, deps: ExtensionDeps, probe: MergeFlowProbe = ghMergeFlowProbe(), ciRun: CommandRunner = execRunner,
): void {
	const { commandPost } = deps;
	const toolContext = (ctx: ExtensionContext) => toolContextOf(deps, ctx);

	// Project registration (cp-sdm). Until this existed, `cp_dispatch` refused
	// every job in a repository the registry had never heard of, and the only way
	// to teach it one was hand-editing data/projects.json — the README promised
	// otherwise, and a first run ended in a text editor.
	pi.registerTool({
		name: "cp_project",
		label: "Projects",
		description:
			"Register a project (and clone it on demand), or list what is registered. A `project:<name>` job label " +
			"must name a registered project; `projects/<name>` is a clone-on-demand cache, never a place to keep work.",
		promptSnippet: "Register or list command post projects (cp_project)",
		promptGuidelines: [
			"Use cp_project add before the first dispatch into a repository this home has never worked in.",
			"A project name is what `project:<name>` labels use; it must match ^[a-z0-9][a-z0-9._-]{0,63}$.",
			"reviewer_model sets the reviewer model (must be named in data/routing.json) for plan/diff reviewers; null clears. Explicit review model wins, then the newest eligible configured mandate, then project, then existing routing. This changes no author routing or permission.",
			"forge declares a self-managed GitLab (kind gitlab, web_base_url, optional api_base_url, token_env = the variable NAME); null clears. Never pass a token value.",
			"cp_project add without policy detects who merges: a solo GitHub repo gets repo, a team or unreadable one human_handoff. A team-owned repo is merge_policy, never a standing order.",
			"Set after_merge_deploy only on the operator's explicit instruction; it creates (never dispatches) one ops:deploy job per merge into branch, gated by risk:high at dispatch.",
		],
		parameters: Type.Object({
			action: StringEnum(["list", "add", "show", "archive", "unarchive", "merge_policy", "reviewer_model", "forge", "after_merge_deploy"], { description: "list registered projects, add one, show one, archive/unarchive one (archived: skipped by pollers, refused for new jobs, mandates and dispatch; clone and history kept), set its merge_policy, set/clear reviewer_model, set/clear its forge, or set/clear after_merge_deploy" }),
			deploy: Type.Optional(
				Type.Union(
					[
						Type.Object(
							{
								branch: Type.Optional(Type.String({ description: "Merges into this branch trigger a deploy job; default: the project's base_branch" })),
								task: Type.String({ description: "The standing deploy instruction, copied into every deploy job's task file" }),
								resources: Type.Array(Type.String(), { description: "1–8 resource names; each deploy job carries resource:<name> so deploys serialize" }),
							},
							{ additionalProperties: false },
						),
						Type.Null(),
					],
					{ description: "after_merge_deploy: {branch?, task, resources}, or null to turn it off" },
				),
			),
			name: Type.Optional(Type.String({ description: "Project name; required except for list" })),
			forge: Type.Optional(
				Type.Union(
					[
						Type.Object(
							{
								kind: StringEnum(["github", "gitlab"]),
								web_base_url: Type.Optional(Type.String({ description: "GitLab only: HTTPS installation root (port and path prefix allowed)" })),
								api_base_url: Type.Optional(Type.String({ description: "GitLab only: HTTPS API root; default <web_base_url>/api/v4" })),
								token_env: Type.Optional(Type.String({ description: "GitLab only: NAME of the environment variable holding the token — never the token itself" })),
							},
							{ additionalProperties: false },
						),
						Type.Null(),
					],
					{ description: "add/forge: which forge hosts the remote; null clears. github.com and gitlab.com need none; a self-managed GitLab needs kind gitlab and web_base_url." },
				),
			),
			reviewer_model: Type.Optional(Type.Union([Type.String(), Type.Null()], { description: "reviewer_model: reviewer model for plan gates and diff reviews, named in data/routing.json; null clears. Eligible mandate preference takes precedence; unusable models refuse; one off the gate-reviewer default in any scope/risk cell needs operator_quote." })),
			operator_quote: Type.Optional(Type.String({ description: "reviewer_model: the operator's verbatim sentence naming a model off the gate-reviewer default in any scope/risk cell" })),
			policy: Type.Optional(StringEnum(["repo", "human_handoff"], { description: "merge_policy, or add's policy (wins over detection): human_handoff (a reviewed, green PR is handed to a human on GitHub and never merged by the command post) or repo (cp_integrate merges when the repository permits). add without it detects: a solo GitHub repo gets repo, anything else human_handoff" })),
			clone_url: Type.Optional(Type.String({ description: "git remote to clone/fetch from; required for add" })),
			delivery: Type.Optional(
				StringEnum(["pr", "local"], { description: "Default delivery for jobs in this repo (default: pr)" }),
			),
			base_branch: Type.Optional(Type.String({ description: "Default base branch; resolved from the clone when absent" })),
			notes: Type.Optional(Type.String({ description: "One line for the operator's own benefit" })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const tc = toolContext(ctx);
			tc.setLive();
			const post = commandPost(tc.registry);
			const registry = post.registry;
			// The addendum: a stored reviewer_model off the reviews rule says so; no routing.json, no rule to override.
			const outranks = (project: Project) => { try {
				return project.reviewer_model ? reviewsOverride(loadRoutingConfig(post.home), project.reviewer_model, [project.name]) : undefined;
			} catch { return undefined; } };
			if (params.action === "list") {
				const projects = registry.list();
				return {
					content: [
						{
							type: "text",
							text: formatProjects(projects, { cloneExists: (project) => existsSync(registry.pathOf(project.name)), pathOf: (project) => registry.pathOf(project.name), outranks }),
						},
					],
					details: { projects } as unknown as Record<string, unknown>,
				};
			}
			if (!params.name) throw new Error(`cp_project ${params.action} needs a name`);
			if (params.action === "show") {
				const project = registry.require(params.name);
				return {
					content: [
						{
							type: "text",
							text: formatProjects([project], { cloneExists: () => existsSync(registry.pathOf(project.name)), pathOf: () => registry.pathOf(project.name), outranks }),
						},
					],
					details: { project } as unknown as Record<string, unknown>,
				};
			}
			if (params.action === "archive" || params.action === "unarchive") {
				const project = await registry.setArchived(params.name, params.action === "archive");
				return {
					content: [{ type: "text", text: `${project.name} ${project.archived ? "archived" : "unarchived"}` }],
					details: { project } as unknown as Record<string, unknown>,
				};
			}
			if (params.action === "forge") {
				if (params.forge === undefined) throw new Error("cp_project forge needs forge ({kind, web_base_url?, api_base_url?, token_env?} or null)");
				// kind is re-validated by the registry; the schema's StringEnum types it as string.
				const project = await registry.setForge(params.name, params.forge as ForgeConfig | null);
				return { content: [{ type: "text", text: `${project.name} forge: ${project.forge ? formatForge(project.forge) : "unset (detected from the remote)"}` }], details: { project } as unknown as Record<string, unknown> };
			}
			if (params.action === "after_merge_deploy") {
				if (params.deploy === undefined) throw new Error("cp_project after_merge_deploy needs deploy ({branch?, task, resources} or null)");
				const project = await registry.setAfterMergeDeploy(params.name, params.deploy);
				return { content: [{ type: "text", text: `${project.name} after-merge deploy: ${project.after_merge_deploy ? formatAfterMergeDeploy(project.after_merge_deploy) : "off"}` }], details: { project } as unknown as Record<string, unknown> };
			}
			if (params.action === "reviewer_model") {
				if (params.reviewer_model === undefined) throw new Error("cp_project reviewer_model needs reviewer_model (provider/model or null)");
				// Routing PR-3: the quote is read only for a model off this project's gate-reviewer default in some cell.
				if (params.reviewer_model !== null) requireRoutedPreference(() => loadRoutingConfig(post.home), params.reviewer_model, "cp_project reviewer_model", () => params.operator_quote === undefined
					? undefined : requireOperatorQuote(params.operator_quote, { operatorTexts: tc.operatorTexts() }).stored.operator_quote, [params.name]);
				const project = await registry.setReviewerModel(params.name, params.reviewer_model);
				return { content: [{ type: "text", text: `${project.name} reviewer model: ${project.reviewer_model ?? "unset"}` }], details: { project } as unknown as Record<string, unknown> };
			}
			if (params.action === "merge_policy") {
				if (!params.policy) throw new Error("cp_project merge_policy needs a policy: repo or human_handoff");
				const project = await registry.setMergePolicy(params.name, params.policy as "repo" | "human_handoff");
				return {
					content: [{ type: "text", text: `${project.name} merge_policy: ${project.merge_policy ?? "repo"}` }],
					details: { project } as unknown as Record<string, unknown>,
				};
			}
			if (!params.clone_url) throw new Error("cp_project add needs a clone_url");
			const existed = registry.get(params.name) !== undefined;
			// ensureProject is register-if-absent plus clone-on-demand, so adding a
			// project twice is a no-op that says so rather than a second clone.
			let result = await registry.ensureProject({
				name: params.name,
				clone_url: params.clone_url,
				delivery: (params.delivery ?? "pr") as "pr" | "local",
				merge_policy: (params.policy ?? "human_handoff") as MergePolicy,
				...(params.base_branch ? { base_branch: params.base_branch } : {}),
				...(params.notes ? { notes: params.notes } : {}),
				...(params.forge ? { forge: params.forge as ForgeConfig } : {}),
			});
			let mergeNote = existed ? "existing project, unchanged" : params.policy ? "set explicitly" : "default for new projects";
			if (!existed && !params.policy && result.project.delivery === "pr") {
				const forge = resolveForgeRepository(result.project.clone_url, result.project.forge);
				if (forge.ok && forge.repository.kind === "github") {
					const decision = await detectMergePolicy(probe, { cwd: result.path, repo: forge.repository.path, ...(result.project.base_branch ? { base: result.project.base_branch } : {}) });
					if (decision.policy === "repo") result = { ...result, project: await registry.setMergePolicy(result.project.name, "repo") };
					mergeNote = decision.note;
				} else mergeNote += "; not a GitHub remote, so no detection";
			}
			let readiness: string;
			try {
				readiness = formatReadiness(registry.home, result.project, ciRun, piReadiness(PACKAGE_ROOT, (command) => whichAll(command), (pi) => probePiSync(pi, PACKAGE_ROOT)));
			} catch (error) {
				readiness = `  readiness: unknown (${(error as Error).message}); add itself succeeded`;
			}
			return {
				content: [{ type: "text", text: `${formatEnsured(result, mergeNote)}\n${readiness}` }],
				details: result as unknown as Record<string, unknown>,
			};
		},
	});

	// The tool-level form of /memory (cp-kzu). Capture's only trigger used to be
	// a slash command, which a human types in the TUI; the parent session itself
	// had no way to call it, so a job's lesson survived only as long as this
	// session's own transcript memory. `data/candidates.md`'s own header names
	// the parent as the writer "at job completion or failure" — this is that path.
	// Same underlying capture as /memory: append-only, one dated line, never
	// touches learnings.md. This is an addition, not a replacement — /memory keeps
	// working unchanged for the operator.
	pi.registerTool({
		name: "cp_memory",
		label: "Memory",
		description:
			"Parent-only session memory and curation. `capture` appends one dated one-line lesson to " +
			"data/candidates.md (capture is not promotion); `status` reports budget, tiers, decay and candidates; " +
			"`curate` returns the pass's worklist (pending candidates, stale learnings, today's remaining bounds); " +
			"`promote` appends one evidenced, dated, decaying line to data/learnings.md; `reject` records that a " +
			"candidate is superseded/disproven/generalizes/noise and can never be promoted; `retire` moves a learning " +
			"to data/archive.md with provenance; `audit` reads data/curation.jsonl (with `line`, traces one entry). " +
			"Curation is this session's own job — the bounds are code, not a human approval step.",
		promptSnippet: "Capture, promote, retire and audit session memory (cp_memory)",
		promptGuidelines: [
			"Call cp_memory capture when a job's failure or recovery taught this home something it will hit again (a machine-local fact, or a workaround until a named fix lands), and for every `capture:` line in a main-session send — one line with evidence; a rule every clone needs is a contract edit, not a capture.",
			"Run cp_memory curate only when the digest or a capture result reports pending candidates or stale learnings; then decide every pending candidate. Do not ask the operator to approve a promotion.",
			"Promotion needs evidence that names a checkable source (job id, PR, commit, path or date) and is bounded per day and by the learnings budget; a pinned line is not autonomously writable.",
			"A lesson made false by merged code leaves through cp_memory retire (reason + evidence); the archive keeps it, so retiring is recoverable and deleting is not offered.",
		],
		parameters: Type.Object({
			action: StringEnum(["status", "capture", "curate", "promote", "reject", "retire", "audit"], {
				description:
					"status: budget/tiers/candidates; capture: append one dated lesson; curate: the pass's worklist; " +
					"promote/reject: decide one candidate; retire: archive one learning; audit: the curation journal",
			}),
			project: Type.Optional(Type.String({description: "Registered project. Omit for private home memory. Only relevant, promoted, unexpired project lessons enter worker briefs."})),
			lesson: Type.Optional(
				Type.String({ description: "capture: the one-line lesson. promote: the lesson as it should read in learnings" }),
			),
			candidate: Type.Optional(
				Type.String({ description: "promote/reject: the exact data/candidates.md line (`YYYY-MM-DD <lesson>`)" }),
			),
			line: Type.Optional(Type.String({ description: "retire: the exact learnings line. audit: trace just this line" })),
			evidence: Type.Optional(
				Type.String({ description: "promote/retire (and superseded/disproven rejections): a checkable source — job id, PR, commit, path or date" }),
			),
			tier: Type.Optional(
				StringEnum([...PROMOTABLE_TIERS], { description: "promote: aging (default, stale at 30d) or perishable (7d). Pinned is not autonomously writable" }),
			),
			expires: Type.Optional(
				Type.String({ description: "promote, required for perishable: the checkable expiry condition (job id, version, date)" }),
			),
			cause: Type.Optional(
				StringEnum([...REJECT_CAUSES], { description: "reject: why this candidate will never be promoted" }),
			),
			reason: Type.Optional(Type.String({ description: "reject/retire: one line, why" })),
			now: Type.Optional(Type.String({ description: "retire: where the knowledge lives instead (AGENTS.md §X, docs/foo.md)" })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const tc = toolContext(ctx);
			tc.setLive();
			const post = commandPost(tc.registry);
			if (params.action === "status") {
				const status = post.memory(params.project);
				const plan = post.curationPlan(params.project);
				return {
					content: [{ type: "text", text: formatMemoryReport(formatMemoryStatus(status), plan) }],
					details: status as unknown as Record<string, unknown>,
				};
			}
			if (params.action === "curate") {
				const plan = post.curationPlan(params.project);
				return {
					content: [{ type: "text", text: formatCurationPlan(plan) }],
					details: {
						date: plan.date,
						pending: plan.pending,
						stale: plan.stale.map((entry) => entry.line),
						budget_remaining: plan.budget_remaining,
						promotions_remaining: plan.promotions_remaining,
						retirements_remaining: plan.retirements_remaining,
					},
				};
			}
			if (params.action === "audit") {
				const records = post.curationAudit(params.line?.trim() || undefined, params.project);
				return {
					content: [{ type: "text", text: formatCurationAudit(records) }],
					details: { records } as unknown as Record<string, unknown>,
				};
			}
			if (params.action === "promote") {
				const result = post.promote({
					candidate: params.candidate ?? "",
					lesson: params.lesson ?? "",
					evidence: params.evidence ?? "",
					...(params.tier ? { tier: params.tier } : {}),
					...(params.expires ? { expires: params.expires } : {}),
				}, params.project);
				return {
					content: [
						{
							type: "text",
							text:
								`promoted (${result.id}) into ${params.project ? params.project + " learnings" : "data/learnings.md"} — ${result.entries}/${result.budget} lines, ` +
								`${result.promotions_remaining} promotion(s) left today:\n${result.line}`,
						},
					],
					details: result as unknown as Record<string, unknown>,
				};
			}
			if (params.action === "reject") {
				if (!params.cause) {
					throw new Error(`cp_memory reject needs a cause — one of ${REJECT_CAUSES.join(", ")}`);
				}
				const result = post.reject({
					candidate: params.candidate ?? "",
					cause: params.cause,
					reason: params.reason ?? "",
					...(params.evidence ? { evidence: params.evidence } : {}),
				}, params.project);
				return {
					content: [
						{ type: "text", text: `rejected as ${result.cause} (${result.id}); it can never be promoted: ${result.candidate}` },
					],
					details: result as unknown as Record<string, unknown>,
				};
			}
			if (params.action === "retire") {
				const result = post.retire({
					line: params.line ?? "",
					reason: params.reason ?? "",
					evidence: params.evidence ?? "",
					...(params.now ? { now: params.now } : {}),
				}, params.project);
				return {
					content: [
						{
							type: "text",
							text:
								`retired (${result.id}) to ${params.project ? params.project + " archive" : "data/archive.md"} — ${result.remaining} learning line(s) left, ` +
								`${result.retirements_remaining} retirement(s) left today:\n${result.archived}`,
						},
					],
					details: result as unknown as Record<string, unknown>,
				};
			}
			if (!params.lesson || params.lesson.trim().length === 0) {
				throw new Error("cp_memory capture needs a one-line lesson — usage: cp_memory {action: \"capture\", lesson: \"<one-line lesson>\"}");
			}
			const result = post.capture(params.lesson, params.project);
			return {
				content: [
					{ type: "text", text: `captured in ${result.file} (${result.candidates} candidate(s)): ${result.line} — ${post.curationPlan(params.project).pending.length} pending; curate when done capturing` },
				],
				details: result as unknown as Record<string, unknown>,
			};
		},
	});
}
