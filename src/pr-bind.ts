/**
 * `cp_dispatch pr` (picp-d0p): bind a ship/delivery:pr job to an existing PR.
 *
 * Dispatch normally cuts `<job-id>` from `origin/<base>`. A bound job instead checks out
 * the PR's head branch, so every reader keyed on `FleetRecord.branch` (intake, CI watch,
 * review, cp_integrate, cp_merged) follows the PR. Everything here refuses before a lease
 * except `checkoutBoundBranch`, which runs in the leased worktree and never deletes a ref:
 * a diverged local branch is kept on a `refs/cp-salvage/` ref before it is reset.
 */
import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type FleetRecord, isoTimestamp, paths, SALVAGE_REF_PREFIX } from "./contracts.ts";
import { parsePrUrl } from "./ci-watch.ts";
import { DispatchError, type GitRunner } from "./dispatch.ts";
import { recordedPr } from "./drivers/native-gh-read.ts";
import { projectForge } from "./forge-runtime.ts";
import type { ForgeRepository } from "./forge-url.ts";
import type { ForgeObserver } from "./forges/adapter.ts";
import { gitlabBranchProtected, gitlabObserver } from "./forges/gitlab.ts";
import { lastLine } from "./job-branch-cleanup.ts";
import { type Job, parseJobLabels } from "./ledger.ts";
import { githubRepoFromCloneUrl } from "./mandate.ts";
import { type CommandRunner, MERGE_ASK_QUERY_TIMEOUT_MS, runCommand } from "./merge-ask.ts";
import { readFiledEnvelope } from "./teardown-head.ts";

/** What dispatch needs to know about the bound PR, read from gh, never from the caller. */
export interface BoundPrFacts {
	repo: string;
	number: number;
	url: string;
	draft: boolean;
	/** The PR's head branch: becomes the job's branch. */
	head: string;
	/** `headRefOid`: the worktree must land exactly here. */
	headSha: string;
	base: string;
	/** Set for a GitLab MR bind; `repo` is then the GitLab project path. */
	forge?: "gitlab";
}

/** The one input a binder gets: the operator's ref, and where/against what to read it. */
export interface BindPrInput {
	ref: string;
	project: string;
	/** gh's cwd: the canonical clone. */
	clone: string;
	/** The project's default base; a PR on any other base is refused. */
	base: string;
}

export const GH_PR_BIND_FIELDS = ["number", "url", "state", "isDraft", "isCrossRepository", "headRefName", "headRefOid", "baseRefName"] as const;

/** `169`, `#169`, or a PR url of `ownerRepo` (case-insensitive). */
export function parsePrRef(input: string, ownerRepo: string): { number: number } | { error: string } {
	const text = input.trim();
	const bare = /^#?(\d+)$/.exec(text);
	if (bare) return Number(bare[1]) > 0 ? { number: Number(bare[1]) } : { error: `pr ${input} is not a PR number` };
	const url = parsePrUrl(text);
	if (!url) return { error: `pr ${input} is neither a PR number nor a GitHub pull request url` };
	if (`${url.owner}/${url.repo}`.toLowerCase() !== ownerRepo.toLowerCase()) {
		return { error: `pr ${input} names ${url.owner}/${url.repo}, but the project's origin remote is ${ownerRepo} — bind a PR of this project` };
	}
	return { number: url.number };
}

/**
 * Read the PR from gh and refuse every case a bound job cannot finish safely. Fails closed:
 * no GitHub origin, an unreadable gh, or an unparseable answer is a refusal, never a guess.
 */
export async function readBoundPr(input: BindPrInput & { ownerRepo: string | undefined; exec?: CommandRunner; timeoutMs?: number }): Promise<BoundPrFacts> {
	const refuse = (why: string, fix: string): never => {
		throw new DispatchError(`cannot bind pr ${input.ref}: ${why} — ${fix}`);
	};
	if (!input.ownerRepo) return refuse(`project ${input.project} has no GitHub origin remote, so the PR cannot be read`, "dispatch without pr");
	const parsed = parsePrRef(input.ref, input.ownerRepo);
	if ("error" in parsed) return refuse(parsed.error, "pass the PR number or its url in this repo");
	let stdout: string;
	try {
		stdout = await (input.exec ?? runCommand)("gh", ["pr", "view", String(parsed.number), "--repo", input.ownerRepo, "--json", GH_PR_BIND_FIELDS.join(",")], {
			cwd: input.clone,
			timeoutMs: input.timeoutMs ?? MERGE_ASK_QUERY_TIMEOUT_MS,
		});
	} catch (error) {
		return refuse(`gh could not read ${input.ownerRepo}#${parsed.number} (${lastLine(error instanceof Error ? error.message : String(error))})`, "fix gh access and dispatch again");
	}
	let row: Record<string, unknown> = {};
	try {
		const value: unknown = JSON.parse(stdout);
		if (value && typeof value === "object" && !Array.isArray(value)) row = value as Record<string, unknown>;
	} catch {
		// an unparseable answer is refused below
	}
	const str = (key: string): string => (typeof row[key] === "string" ? (row[key] as string).trim() : "");
	const [url, state, head, headSha, base] = [str("url"), str("state"), str("headRefName"), str("headRefOid"), str("baseRefName")];
	if (!url || !state || !head || !headSha || !base) return refuse(`gh's answer for ${input.ownerRepo}#${parsed.number} is not a readable PR`, "check `gh pr view` and dispatch again");
	if (row.number !== parsed.number || url.toLowerCase() !== `https://github.com/${input.ownerRepo}/pull/${parsed.number}`.toLowerCase() || !/^[a-f0-9]{40}$/.test(headSha)) {
		return refuse("forge identity or head did not match the requested PR", "hand off to the operator");
	}
	if (state !== "OPEN") return refuse(`${url} is ${state}`, "a merged or closed PR is not finishable; open a new job without pr");
	if (row.isCrossRepository !== false) {
		return refuse(`${url} comes from a fork (isCrossRepository)`, "push the fork branch to origin under a new name and dispatch without pr, or have a human finish it");
	}
	if (base !== input.base) return refuse(`${url} targets ${base}, not the project's default base ${input.base}`, "stacked PRs are not bound; retarget it to the default base or have a human finish it");
	if (["main", input.base].includes(head)) return refuse(`protected head ${head}`, "hand off to the operator");
	// The same protection read native verifyRepair uses; anything but `false` refuses.
	const isProtected = await (input.exec ?? runCommand)("gh", ["api", `repos/${input.ownerRepo}/branches/${encodeURIComponent(head)}`, "--jq", ".protected"], {
		cwd: input.clone,
		timeoutMs: input.timeoutMs ?? MERGE_ASK_QUERY_TIMEOUT_MS,
	}).then((out) => out.trim() !== "false", () => true);
	if (isProtected) return refuse(`protected head ${head} (or protection unknown)`, "hand off to the operator");
	return { repo: input.ownerRepo, number: parsed.number, url, draft: row.isDraft === true, head, headSha, base };
}

/**
 * A GitLab MR bind (S10/S11): read through the project's GitLab observer, refused unless open, same-project, on the
 * default base, with a head that is neither main, the base nor a protected branch (404 = unprotected; else refused).
 */
export async function readBoundMr(input: BindPrInput & { repository: ForgeRepository }): Promise<BoundPrFacts> {
	const refuse = (why: string, fix: string): never => {
		throw new DispatchError(`cannot bind pr ${input.ref}: ${why} — ${fix}`);
	};
	const read = await gitlabObserver(input.repository).readChangeRequest(input.ref.trim());
	if (!read.ok) return refuse(`${read.reason}: ${read.detail}`, "pass the MR IID or its url in this project and check GitLab access");
	const { url, state, number, head_sha: headSha, source_branch: head, target_branch: base } = read.observation;
	if (state !== "open") return refuse(`${url} is ${state}`, "a merged or closed MR is not finishable; open a new job without pr");
	if (!headSha || !head) return refuse(`GitLab's answer for ${url} names no head`, "hand off to the operator");
	if (base !== input.base) return refuse(`${url} targets ${base}, not the project's default base ${input.base}`, "retarget it to the default base or have a human finish it");
	if (["main", input.base].includes(head)) return refuse(`protected head ${head}`, "hand off to the operator");
	const guarded = await gitlabBranchProtected(input.repository, head);
	if (!guarded.ok || guarded.protected) return refuse(`protected head ${head} (or protection unknown${guarded.ok ? "" : `: ${guarded.detail}`})`, "hand off to the operator");
	return { forge: "gitlab", repo: input.repository.path, number, url, draft: false, head, headSha, base };
}

/** Intake: the bound MR is still open on `branch` at exactly the reported head. */
export async function checkBoundMr(observer: ForgeObserver, url: string, branch: string, headSha: string | undefined): Promise<void> {
	const read = await observer.readChangeRequest(url);
	if (!read.ok) throw new Error(`bound MR ${url} could not be read (${read.reason}: ${read.detail})`);
	const mr = read.observation;
	if (mr.state !== "open" || mr.source_branch !== branch) throw new Error(`bound MR ${url} is ${mr.state} on "${mr.source_branch}", not open on this job's branch "${branch}"`);
	if (!headSha || mr.head_sha !== headSha) throw new Error("reported SHA is not the verified pushed head of the bound MR");
}

/** The default binder: `readBoundMr` on a GitLab-forge project, else `readBoundPr` on origin's `owner/repo`. */
export function bindFromOrigin(originUrl: (project: string) => string | undefined, home?: string) {
	return (input: BindPrInput): Promise<BoundPrFacts> => {
		const forge = home ? projectForge(home, input.project) : undefined;
		if (forge?.ok && forge.repository.kind === "gitlab") return readBoundMr({ ...input, repository: forge.repository });
		const origin = originUrl(input.project);
		return readBoundPr({ ...input, ownerRepo: origin ? githubRepoFromCloneUrl(origin) : undefined });
	};
}

/**
 * A live job on `branch`: a launching, waiting, held or failed one.
 * A done or handed-off (awaiting_merge) job released it.
 */
export function branchHolder(jobs: readonly FleetRecord[], jobId: string, branch: string): FleetRecord | undefined {
	return jobs.find((job) => job.job_id !== jobId && job.phase !== "done" && job.phase !== "awaiting_merge" && job.branch === branch);
}

/** Only one live job may hold a branch. */
export function assertBranchFree(jobs: readonly FleetRecord[], jobId: string, head: string): void {
	const holder = branchHolder(jobs, jobId, head);
	if (holder) {
		throw new DispatchError(
			`cannot bind ${jobId} to branch ${head}: job ${holder.job_id} (${holder.phase}) holds it — promote that job (cp_send ${holder.job_id}) or cp_teardown it first`,
		);
	}
}

/**
 * Only a branch a same-project ledger ship job created (its id) binds.
 * Returns that job when it is another one (`continues`).
 */
export function boundSource(jobs: readonly Job[], project: string, head: string, jobId: string): string | undefined {
	const creator = jobs.find((job) => job.id === head && parseJobLabels(job.labels).project === project && (parseJobLabels(job.labels).kind ?? "ship") === "ship");
	if (!creator) {
		throw new DispatchError(`cannot bind ${jobId} to branch ${head}: no ${project} ledger job created it (a job's branch is its id) — only a ledger job's branch is continued; dispatch without pr`);
	}
	return creator.id === jobId ? undefined : creator.id;
}

/** Intake backstop: a bound job's reported head must descend from its bind-time head. */
export async function assertFastForward(cwd: string, from: string, to: string, exec: CommandRunner = runCommand): Promise<void> {
	if (from === to) return;
	await exec("git", ["merge-base", "--is-ancestor", from, to], { cwd, timeoutMs: MERGE_ASK_QUERY_TIMEOUT_MS }).catch(() => {
		throw new Error(`reported head ${to.slice(0, 12)} does not descend from the bound head ${from.slice(0, 12)}: the bound branch was rewritten, never fast-forwarded`);
	});
}

/**
 * The pi push guard: `<runDir>/bound-hooks` (project hooks symlinked, plus src/bound-hooks/pre-push) as core.hooksPath
 * through GIT_CONFIG_* env for this worker only. A dispatch reseeds `bound-pushes`; a revive keeps what it pushed.
 * Fails closed when git ignores the env.
 */
export async function prepareBoundHooks(git: GitRunner, worktree: string, runDir: string, head: string, headSha: string, reseed: boolean): Promise<Record<string, string>> {
	const read = async (args: string[]) => {
		const result = await git(worktree, args);
		return result.status === 0 ? result.stdout.trim() : "";
	};
	const configured = await read(["config", "--get", "core.hooksPath"]);
	const orig = configured ? resolve(await read(["rev-parse", "--show-toplevel"]), configured) : resolve(worktree, await read(["rev-parse", "--git-common-dir"]), "hooks");
	const dir = join(runDir, "bound-hooks"), state = join(runDir, "bound-pushes");
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(dir, { recursive: true });
	for (const name of existsSync(orig) ? readdirSync(orig) : []) {
		if (name === "pre-push" || name.endsWith(".sample")) continue;
		const file = join(orig, name);
		try {
			if (!statSync(file).isFile()) continue;
			accessSync(file, constants.X_OK);
			symlinkSync(file, join(dir, name));
		} catch {} // git skips a missing or non-executable hook too
	}
	symlinkSync(fileURLToPath(new URL("./bound-hooks/pre-push", import.meta.url)), join(dir, "pre-push"));
	if (reseed || !existsSync(state)) writeFileSync(state, `${headSha}\n`);
	const n = Number(process.env.GIT_CONFIG_COUNT ?? 0) || 0;
	const env = { GIT_CONFIG_COUNT: String(n + 1), [`GIT_CONFIG_KEY_${n}`]: "core.hooksPath", [`GIT_CONFIG_VALUE_${n}`]: dir, CP_BOUND_REF: `refs/heads/${head}`, CP_BOUND_STATE: state, CP_BOUND_ORIG_HOOKS: orig };
	const seen = spawnSync("git", ["config", "--get", "core.hooksPath"], { cwd: worktree, env: { ...process.env, ...env }, encoding: "utf8" });
	if (seen.stdout?.trim() !== dir) throw new DispatchError(`git does not honour GIT_CONFIG_COUNT (needs git >= 2.31): bound branch ${head} cannot be push-guarded`);
	return env;
}

/**
 * Put the leased worktree on the PR head at exactly `headSha`, losing nothing: an absent
 * local branch is created tracking origin; a local branch behind origin is fast-forwarded;
 * a diverged one is kept at `refs/cp-salvage/<job>/<utc>` and then reset to origin.
 */
export async function checkoutBoundBranch(input: { git: GitRunner; worktree: string; jobId: string; head: string; headSha: string; now: Date }): Promise<{ salvaged?: string }> {
	const { git, worktree, head } = input;
	const run = async (args: string[], what: string) => {
		const result = await git(worktree, args);
		if (result.status !== 0) throw new DispatchError(`cannot check out bound branch ${head} in ${worktree}: ${what} failed (${lastLine(result.stderr)})`);
		return result.stdout.trim();
	};
	const self = await run(["rev-parse", "--show-toplevel"], "rev-parse --show-toplevel");
	let path = "";
	for (const line of (await run(["worktree", "list", "--porcelain"], "worktree list")).split("\n")) {
		if (line.startsWith("worktree ")) path = line.slice("worktree ".length);
		else if (line === `branch refs/heads/${head}` && path !== self) {
			throw new DispatchError(`cannot bind branch ${head}: it is checked out in another worktree (${path}) — finish or cp_teardown the job that leased it`);
		}
	}
	const originTip = await run(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${head}`], `origin/${head} lookup`);
	if (originTip !== input.headSha) {
		throw new DispatchError(`origin/${head} is at ${originTip.slice(0, 12)}, not the PR head ${input.headSha.slice(0, 12)}: PR moved while dispatching; hand off to the operator`);
	}
	const local = await git(worktree, ["rev-parse", "--verify", "--quiet", `refs/heads/${head}`]);
	let salvaged: string | undefined;
	if (local.status !== 0) {
		await run(["switch", "--track", "-c", head, `origin/${head}`], `switch --track -c ${head}`);
	} else if ((await git(worktree, ["merge-base", "--is-ancestor", `refs/heads/${head}`, `refs/remotes/origin/${head}`])).status === 0) {
		await run(["switch", head], `switch ${head}`);
		await run(["merge", "--ff-only", `origin/${head}`], `merge --ff-only origin/${head}`);
	} else {
		// `:` is not legal in a ref name, so the timestamp is dashed (as integrate's #salvageRef).
		salvaged = `${SALVAGE_REF_PREFIX}${input.jobId}/${isoTimestamp(input.now).replaceAll(":", "-")}`;
		await run(["update-ref", salvaged, local.stdout.trim()], `keeping the diverged local ${head} at ${salvaged}`);
		await run(["switch", "-C", head, `origin/${head}`], `switch -C ${head}`);
	}
	const at = await run(["rev-parse", "HEAD"], "rev-parse HEAD");
	if (at !== input.headSha) {
		throw new DispatchError(`bound branch ${head} is at ${at.slice(0, 12)}, not the PR head ${input.headSha.slice(0, 12)} — the PR moved while dispatching; dispatch again`);
	}
	return salvaged ? { salvaged } : {};
}

/** A job's recorded PR/MR url: the binding, the filed envelope, a fleet receipt, then the run's forge file. */
export function recordedPrUrl(home: string, record: FleetRecord): string | undefined {
	return record.bound_pr?.url ?? readFiledEnvelope(home, record.job_id)?.pr_url ?? record.receipts?.find((receipt) => receipt.kind === "pr")?.url ??
		recordedPr(join(home, paths.runDir(record.job_id)))?.url;
}

/** S3: a finished job's recorded PR names its re-entry, a same-id `cp_dispatch <id> pr <n>`; "" when none is recorded. */
export function recordedPrReentry(home: string, record: FleetRecord): string {
	const url = recordedPrUrl(home, record);
	const number = url ? parsePrUrl(url)?.number : undefined;
	return number ? `; its PR ${url} is recorded: cp_dispatch ${record.job_id} pr ${number} resumes it on the PR head` : "";
}

/** One brief/original-task paragraph; it overrides the ship checklist's rebase and lease-push steps. */
export function boundPrNote(facts: BoundPrFacts): string {
	return (
		`Bound to ${facts.url} (${facts.draft ? "draft" : "open"}), head ${facts.head} at ${facts.headSha.slice(0, 12)}, base ${facts.base}: ` +
		`push to ${facts.head}, do not open a PR, report ${facts.url} as pr_url; the reviewed diff is this whole PR vs ${facts.base}, commits made before this job included. ` +
		`This branch is not yours (another ledger job created it), so this overrides the checklist's rebase and --force-with-lease steps: ` +
		`update the branch by merging origin/${facts.base} into it, never by rebase; push fast-forward only (plain git push, never --force or --force-with-lease); ` +
		`never rewrite or drop existing commits. Any push that is not a fast-forward of the head this job last saw on origin is refused; ` +
		`if it says origin moved, report blocked rather than merging the outside push.`
	);
}
