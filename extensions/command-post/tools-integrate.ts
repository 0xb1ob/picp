/**
 * cp_teardown, cp_merged, cp_integrate and cp_artifact.
 * Moved from index.ts as is, except that index.ts's closure state is read through `deps` (./shared.ts).
 */
import { StringEnum } from "../../src/contracts/string-enum.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { formatMerge } from "../../src/merges.ts";
import { formatIntegration } from "../../src/integrate.ts";
import { IntegrationHolds } from "../../src/integration-hold.ts";
import { type FleetRecord, isoTimestamp, type MergeStrategy } from "../../src/contracts.ts";
import { requireOperatorQuote } from "../../src/decide.ts";
import { FORWARDED_RESULTS, type ForwardedResult, recordForwardedCi } from "../../src/ci-evidence.ts";
import { parsePrUrl, prReceiptOf } from "../../src/ci-watch.ts";
import { projectForge } from "../../src/forge-runtime.ts";
import { changeRequestBelongsTo, parseChangeRequestUrl } from "../../src/forge-url.ts";
import { MainCiStore, resolveMainCiScope } from "../../src/main-ci.ts";
import { pendingStackActions, StackFollowups } from "../../src/stack-followups.ts";
import { formatTeardown } from "../../src/teardown.ts";
import { type ExtensionDeps, toolContextOf } from "./shared.ts";

export function registerIntegrateTools(pi: ExtensionAPI, deps: ExtensionDeps): void {
	const { commandPost } = deps;
	const toolContext = (ctx: ExtensionContext) => toolContextOf(deps, ctx);

	pi.registerTool({
		name: "cp_teardown",
		label: "Teardown",
		description:
			"Finish a job: verify the kind-aware gates (ship: clean and pushed; research: clean and no local commits), " +
			"return the lease, shut the worker down with an observed close, mark the job done, and close a research or Q&A job in the ledger. " +
			"Refuses and keeps everything when a gate fails.",
		promptSnippet: "Finish a job and return its worktree (cp_teardown)",
		promptGuidelines: [
			"Use cp_teardown once a job's envelope is in and its delivery has landed; never delete a worktree by hand.",
			"cp_teardown refusing is the correct outcome for a dirty or unpushed tree: fix the cause, then retry.",
			"Research and Q&A jobs close in the ledger here; do not follow with cp_job close. Dropped work is still cp_job drop.",
			"cp_teardown refusing unreported_live_worker means the worker is alive and has not reported: wait for its envelope or cp_send it to report, and relay \"no report\" for it. Force past it only with operator_quote taken verbatim from an operator message; it ends as killed_unreported.",
		],
		parameters: Type.Object({
			job_id: Type.String({ description: "The job to tear down" }),
			force: Type.Optional(
				Type.Boolean({
					description: "Operator authorization to skip the gates (e.g. the worktree is gone). Recorded in the run log. Forcing past unreported_live_worker (a live worker that never reported) also needs operator_quote and ends as killed_unreported.",
				}),
			),
			operator_quote: Type.Optional(Type.String({ description: "With force: one complete sentence, verbatim from an operator message in this session, authorizing this forced teardown; recorded with it." })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const tc = toolContext(ctx);
			tc.setLive();
			if (params.operator_quote !== undefined && !params.force) throw new Error("cp_teardown: operator_quote authorizes force; pass force: true with it, or neither");
			// issue #2: verified before anything runs; Teardown decides whether force needs it (unreported_live_worker).
			const verified = params.force && params.operator_quote !== undefined
				? requireOperatorQuote(params.operator_quote, { operatorTexts: tc.operatorTexts() })
				: undefined;
			const result = await commandPost(tc.registry).tearDown(params.job_id, {
				...(params.force ? { force: true, requireAuthorization: true } : {}),
				...(verified ? { authorization: { by: verified.decidedBy, quote: verified.stored.operator_quote } } : {}),
			});
			tc.refresh();
			return {
				content: [{ type: "text", text: formatTeardown(result) }],
				details: result,
			};
		},
	});

	pi.registerTool({
		name: "cp_merged",
		label: "Merged",
		description:
			"Record that a job's PR landed, from what its forge reports (`gh pr view`, or the GitLab MR API for a GitLab project): " +
			"state merged, the merge commit and the head oid. Writes state/runs/<job-id>/merge.json and moves the job's pr receipt to `merged`. " +
			"This is the mechanism behind 'confirm the PR merged': the teardown gate reads the receipt, so a " +
			"squash- or rebase-merged PR with a deleted head branch tears down without force. " +
			"Refuses (and writes nothing) unless the forge itself says the PR or MR is merged.",
		promptSnippet: "Record an observed PR merge so teardown can confirm it (cp_merged)",
		promptGuidelines: [
			"After merging a delivery:pr job's PR, run cp_merged <job-id> before cp_teardown: it is what lets the gate confirm a squash merge.",
			"Never reach for cp_teardown force on a merged PR — force records that nothing was proven, and cp_merged proves it.",
		],
		parameters: Type.Object({
			job_id: Type.String({ description: "The job whose PR merged" }),
			pr: Type.Optional(Type.String({ description: "PR url or number; defaults to the job's own pr receipt" })),
			strategy: Type.Optional(
				StringEnum(["squash", "rebase", "merge", "unknown"], { description: "How it was merged, for the record" }),
			),
		}),
		// A refusal throws, like every other tool here: MergeError's message names
		// what was not observed, and nothing is ever half-written on that path.
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const tc = toolContext(ctx);
			tc.setLive();
			const result = await commandPost(tc.registry).recordMerge({
				jobId: params.job_id,
				...(params.pr ? { pr: params.pr } : {}),
				...(params.strategy ? { strategy: params.strategy as MergeStrategy } : {}),
			});
			tc.refresh();
			return {
				content: [{ type: "text", text: formatMerge(result) }],
				details: result,
			};
		},
	});

	// cp-uug: the merge sequence, as one resumable step per call. It runs in the
	// parent process on purpose — `src/ci-wait.ts`'s prohibition is a *worker*
	// hook and is untouched here, and the branch's only writer is still the job's
	// own implementer, promoted with cp_send when something needs resolving.
	pi.registerTool({
		name: "cp_integrate",
		label: "Integrate",
		description:
			"Advance one delivery:pr job's merge by exactly one step, and verify that step's postcondition: read CI " +
			"for the pushed head, read whether the repository itself permits the merge unforced (mergeStateStatus, " +
			"cp-x7i), update the branch server-side only when GitHub says BEHIND or a readable rule requires it, " +
			"merge, record the receipt, tear down and close the job. " +
			"Idempotent and resumable — it recomputes which step is due from git and gh every call, so a restarted " +
			"parent picks up where it stopped. Branch on `next`, never on the prose: advance | wait | review | resolve | retry | " +
			"surface | done. next: review means no passing cp_review on this head — run cp_review on that head, never re-review an unchanged one. " +
			"It never forces a merge the repository refuses (no --admin, no bypass): where GitHub " +
			"permits it, it merges with no checkpoint; where GitHub refuses, a merge-pending reminder appears in " +
			"Awaiting-you and nothing is retried automatically; where this home cannot read the verdict at all, the " +
			"fallback is a human answering state/checkpoints/<job-id>.merge-<head>.json, per PR and per head sha. There " +
			"is no standing or blanket merge authority a human can grant anywhere in this tool. " +
			"hold records a durable per-job integration pause with a reason; release removes it without bypassing any merge gate. " +
			"A GitLab MR (v1) is only observed: a merged MR records, tears down and closes; open, closed or unreadable surfaces — no CI read, no merge.",
		promptSnippet: "Advance one PR's merge by one verified step (cp_integrate)",
		promptGuidelines: [
			"Call cp_integrate advance for the next PR to merge; it does one step and returns `next`. Call it again while next is `advance`.",
			"next: `surface` means a human decision, or a merge the repository refuses (merge pending) — relay it, do not retry it.",
			"next: `wait` means CI, a hold, or the fixed 30-second window after a complete review pass is pending. review_resume_at names its deadline; the held-PR continuation resumes once then, without another CI event. To pause longer, write a hold; release it explicitly, then advance with all gates rechecked.",
			"A HELD PR WAITING notice already names the deadline and the sampled hold: do not call cp_integrate advance or status again just to check that wait — the continuation owns it. Hold, release and advance after a release stay explicit.",
			"next: `review` means no passing cp_review on this head. Run cp_review on the named head; do not re-review an unchanged one.",
			"next: `resolve` means the job's own implementer is still working or being promoted to fix a conflict or a red suite. Wait for its envelope.",
			"A stale base alone is never rebased: only BEHIND, or a readable up-to-date rule, updates the branch, and the moved head needs CI and cp_review again.",
			"While a project's main CI is latched red, every PR in it waits. Call designate_main_fix only for the job the operator or its task explicitly identifies as the fix, then advance it; never infer the fix from a title, branch, CI or ancestry. With none identified, wait.",
		],
		parameters: Type.Object({
			job_id: Type.String({ description: "The delivery:pr ship job whose PR is being merged" }),
			action: Type.Optional(
				StringEnum(["advance", "status", "hold", "release", "record_ci", "stack_ack", "designate_main_fix"], {
					description:
						"advance (default): do the next step. status: read only. hold: pause with reason. release: allow the next advance. " +
						"designate_main_fix: while this project's main is red, name this job's PR as the one fix that may merge (replaces any earlier one); never merges. " +
						"record_ci: store CI the operator forwarded for head_sha, for display only; it never satisfies a CI gate. " +
						"stack_ack: settle a queued stacked merge-and-retarget action (stack_action, disposition) once the child's own ship loop did it.",
				}),
			),
			pr: Type.Optional(Type.String({ description: "PR url or number; defaults to the job's own pr receipt" })),
			strategy: Type.Optional(
				StringEnum(["squash", "rebase", "merge"], { description: "Merge strategy. This repo squash-merges everything." }),
			),
			reason: Type.Optional(Type.String({ description: "hold: required reason for pausing integration", minLength: 1, maxLength: 2000 })),
			base: Type.Optional(Type.String({ description: "The PR's base branch (default: the PR's own, then main)" })),
			head_sha: Type.Optional(Type.String({ description: "record_ci: the full 40-hex head sha the forwarded result is for" })),
			result: Type.Optional(StringEnum([...FORWARDED_RESULTS], { description: "record_ci: the forwarded CI outcome" })),
			operator_quote: Type.Optional(Type.String({ description: "record_ci: the operator's sentence forwarding the result, verbatim from an operator message" })),
			url: Type.Optional(Type.String({ description: "record_ci: optional https link to the CI run the operator cited" })),
			stack_action: Type.Optional(Type.String({ description: "stack_ack: the stack action id (<parent>:<child>:<merge sha>) from cp_integrate status" })),
			disposition: Type.Optional(StringEnum(["done", "disposed"], { description: "stack_ack: done (merged and retargeted) or disposed (not needed)" })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const tc = toolContext(ctx);
			tc.setLive();
			const post = commandPost(tc.registry);
			const holds = new IntegrationHolds(post.home);
			if (params.action === "hold" || params.action === "release") {
				const hold = params.action === "hold" ? holds.hold(params.job_id, params.reason ?? "") : (holds.release(params.job_id), null);
				tc.refresh();
				return {
					content: [{ type: "text", text: hold ? `${params.job_id}: integration held: ${hold.reason}` : `${params.job_id}: integration hold released; call cp_integrate advance to resume with all gates rechecked.` }],
					details: { job_id: params.job_id, hold },
				};
			}
			if (params.action === "record_ci") {
				if (!params.head_sha || !params.result || !params.operator_quote) throw new Error("cp_integrate record_ci needs head_sha, result and operator_quote");
				const verified = requireOperatorQuote(params.operator_quote, { operatorTexts: tc.operatorTexts() });
				const record = post.fleet.require(params.job_id);
				const prUrl = record.awaiting_merge?.pr_url ?? record.receipts?.find((receipt) => receipt.kind === "pr" && receipt.url)?.url;
				const pr = prUrl ? parsePrUrl(prUrl) : undefined;
				if (!pr) throw new Error(`cp_integrate record_ci: ${params.job_id} has no GitHub PR to attach CI to`);
				const currentHead = record.awaiting_merge?.head_sha ?? post.ciWatch.store.job(params.job_id)?.head_sha;
				// Without a known head, a forward could describe any sha, superseded ones included.
				if (!currentHead) throw new Error(`cp_integrate record_ci: ${params.job_id} has no known current head; wait for the CI watch to observe one`);
				const observation = recordForwardedCi({
					home: post.home,
					jobId: params.job_id,
					repo: `${pr.owner}/${pr.repo}`,
					headSha: params.head_sha,
					result: params.result as ForwardedResult,
					operatorQuote: verified.stored.operator_quote,
					currentHead,
					url: params.url,
				});
				tc.refresh();
				const text = `${params.job_id}: forwarded CI ${observation.result} recorded on ${observation.head_sha.slice(0, 12)}; display only, native CI still gates the handoff`;
				return { content: [{ type: "text", text }], details: { job_id: params.job_id, observation } };
			}
			if (params.action === "designate_main_fix") {
				if (params.pr) throw new Error("cp_integrate designate_main_fix takes no pr override: the job's own PR receipt names the fix");
				const record = post.fleet.require(params.job_id);
				if (record.kind !== "ship" || record.delivery !== "pr" || record.phase !== "held" || !record.reported_at) throw new Error(`cp_integrate designate_main_fix: ${params.job_id} is not a reported, held delivery:pr ship job`);
				const prUrl = prReceiptOf(record)?.url ?? "";
				const ref = parseChangeRequestUrl(prUrl);
				const forge = projectForge(post.home, record.project);
				if (ref?.kind !== "github" || !forge?.ok || !changeRequestBelongsTo(ref, forge.repository)) throw new Error(`cp_integrate designate_main_fix: ${params.job_id}'s PR receipt is not a GitHub PR of the registered ${record.project} repository`);
				const scope = await resolveMainCiScope({ project: record.project, mandates: () => post.mandates.list(), now: isoTimestamp(), login: () => post.ghLogin() });
				if (!scope.enforce) throw new Error(`cp_integrate designate_main_fix: main CI of ${record.project} is not enforced (${scope.reason}); nothing to designate`);
				const row = new MainCiStore({ home: post.home }).designateFix(record.project, scope.login, prUrl);
				tc.refresh();
				const text = `${record.project}: main is red since ${row.red_since_sha.slice(0, 12)}; ${prUrl} (${params.job_id}) is now the only PR that may merge. Call cp_integrate advance ${params.job_id} to land it: ancestry, CI, review and permission still gate it.`;
				return { content: [{ type: "text", text }], details: { job_id: params.job_id, project: record.project, red_since_sha: row.red_since_sha, fix_pr_url: prUrl } };
			}
			if (params.action === "stack_ack") {
				if (!params.stack_action || !params.disposition) throw new Error("cp_integrate stack_ack needs stack_action and disposition");
				const action = new StackFollowups({ home: post.home }).settle(params.stack_action, params.disposition as "done" | "disposed");
				return { content: [{ type: "text", text: `${action.id}: stack action ${action.status} at ${action.settled_at}` }], details: { job_id: params.job_id, action } };
			}
			if (params.action === "status") {
				// A pure read: what the record says and what the end-state facts say.
				// Never a step, so it can be called at any time without consequence.
				const record = post.integrator.get(params.job_id);
				const endState = post.integrator.endState(params.job_id);
				const hold = holds.get(params.job_id) ?? null;
				// picp-wzq: the record's facts (CI included, even while held) and the watcher's last CI read; never a gh call.
				let ciWatch: ReturnType<typeof post.ciWatch.store.job> | null = null;
				let watchLine: string;
				try {
					ciWatch = post.ciWatch.store.job(params.job_id) ?? null;
					watchLine = ciWatch
						? `last_ci=${ciWatch.last_ci ?? "unknown"} on ${ciWatch.head_sha?.slice(0, 12) ?? "no head"} observed ${ciWatch.head_observed_at ?? "never"}`
						: "not watched (only held PRs with a live report are)";
				} catch (error) {
					watchLine = `unavailable (${(error as Error).message})`;
				}
				const parkedLine = awaitingMergeLine(post.home, () => post.fleet.get(params.job_id), params.job_id);
				const details = { job_id: params.job_id, record: record ?? null, end_state: endState, hold, ci_watch: ciWatch };
				const text = record
					? [`${record.job_id} integrate: ${record.step} -> ${record.next}`, `  ${record.reason}`, ...record.facts.map((fact) => `  - ${fact}`)].join("\n")
					: `${params.job_id}: no integration has been attempted yet`;
				return {
					content: [{ type: "text", text: `${text}\n  ci-watch: ${watchLine}\n  hold: ${hold?.reason ?? "none"}\n  end state: ${JSON.stringify(endState)}${parkedLine}` }],
					details,
				};
			}
			const result = await post.integrate({
				jobId: params.job_id,
				...(params.pr ? { pr: params.pr } : {}),
				...(params.strategy ? { strategy: params.strategy as MergeStrategy } : {}),
				...(params.base ? { base: params.base } : {}),
			});
			tc.refresh();
			// The parent kept re-calling cp_review on a head already under review and ate the refusal: say so here (text only; `details` stays the step result).
			const inFlight = result.next === "review" ? post.reviewRuns.pending(params.job_id, "review") : undefined;
			if (inFlight) {
				const head = (inFlight.subject?.head_sha ?? result.head_sha)?.slice(0, 12) ?? "the pushed head";
				const text = `${formatIntegration(result)}\n  review already in flight on ${head} (attempt ${inFlight.attempt}, started ${inFlight.started_at}); wait for its cp-verdict and do not call cp_review`;
				return { content: [{ type: "text", text }], details: result };
			}
			return {
				content: [{ type: "text", text: formatIntegration(result) }],
				details: result,
			};
		},
	});

	pi.registerTool({
		name: "cp_artifact",
		label: "Artifact",
		description:
			"Manage a job's research artifact (state/artifacts/<job-id>/report.md) by reference only. " +
			"path: the predeclared file a planner must write. add: file an existing file into the store. " +
			"get: copy the body to a file you name, for a worker to read. Bodies are never returned inline — " +
			"this session must not contain findings.",
		promptSnippet: "Locate, file or export a job's research artifact without reading it (cp_artifact)",
		promptGuidelines: [
			"Use cp_artifact get with an out file to hand a research artifact to an implementer; never read the artifact yourself.",
			"Use cp_artifact path to tell a planner where its report must be written.",
		],
		parameters: Type.Object({
			action: StringEnum(["path", "add", "get"], {
				description: "path: predeclared location | add: file into the store | get: copy out to a file",
			}),
			job_id: Type.String({ description: "The job that owns the artifact" }),
			file: Type.Optional(Type.String({ description: "add: the file to store" })),
			out: Type.Optional(
				Type.String({ description: "get: destination file for the body (required; the body never travels inline)" }),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const tc = toolContext(ctx);
			const store = commandPost(tc.registry).artifacts;
			const cwd = tc.cwd;
			if (params.action === "path") {
				const path = store.path(params.job_id);
				return {
					content: [{ type: "text", text: JSON.stringify({ job_id: params.job_id, path }) }],
					details: { job_id: params.job_id, path },
				};
			}
			if (params.action === "add") {
				if (!params.file) throw new Error("cp_artifact add needs `file`: the file to store");
				const result = store.add(params.job_id, params.file, { cwd });
				return {
					content: [{ type: "text", text: JSON.stringify(result) }],
					details: result,
				};
			}
			if (!params.out) {
				throw new Error(
					"cp_artifact get needs `out`: the file to copy the body into. An artifact body is never returned inline — " +
						"pass the out path to a worker instead.",
				);
			}
			const result = store.get(params.job_id, params.out, { cwd });
			return {
				content: [{ type: "text", text: JSON.stringify(result) }],
				details: result,
			};
		},
	});
}

/** cp_integrate status: the parked PR (awaiting_merge) and the stack actions the job owes or is owed; files only. */
function awaitingMergeLine(home: string, read: () => FleetRecord | undefined, jobId: string): string {
	const lines: string[] = [];
	let record: FleetRecord | undefined;
	try {
		record = read();
	} catch (error) {
		lines.push(`  fleet unreadable: ${(error as Error).message.split("\n")[0]}`);
	}
	const parked = record?.phase === "awaiting_merge" ? record.awaiting_merge : undefined;
	if (parked) {
		const pending = parked.pending ? `; pending ${parked.pending.kind} (cp_send ${jobId} resumes it on a fresh lease)` : "; quiescent";
		lines.push(`  awaiting_merge: cycle ${parked.cycle}, ${parked.pr_url} at ${parked.head_sha.slice(0, 12)} onto ${parked.base}, handed ${parked.handed_at}${pending}`);
	}
	try {
		for (const action of pendingStackActions(home).filter((candidate) => candidate.parent_job === jobId || candidate.child_job === jobId)) {
			lines.push(`  stack action ${action.id}: merge ${action.target_base} into ${action.child_branch} (plain merge, no force push), retarget its PR from ${action.previous_base} to ${action.target_base}; then cp_integrate stack_ack`);
		}
	} catch (error) {
		lines.push(`  stack actions unreadable: ${(error as Error).message.split("\n")[0]}`);
	}
	return lines.length ? `\n${lines.join("\n")}` : "";
}
