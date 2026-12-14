/**
 * GitHub observation through `gh pr view` (forge PR 1). Extracted from
 * MergeStore unchanged: the same command, the same fields, the same runner.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { redactSecrets } from "../redact-secrets.ts";
import { parseChangeRequestUrl } from "../forge-url.ts";
import type { CommandRunner } from "../merges.ts";
import type { ChangeRequestState, ForgeObserver } from "./adapter.ts";

/** The `gh pr view --json` fields this module asks for, and nothing else. */
export const GH_PR_FIELDS = ["number", "url", "state", "mergedAt", "mergeCommit", "headRefName", "headRefOid", "baseRefName"] as const;

export interface GhPrView {
	number?: number;
	url?: string;
	state?: string;
	mergedAt?: string;
	mergeCommit?: { oid?: string } | null;
	headRefName?: string;
	headRefOid?: string;
	baseRefName?: string;
}

export type GhPrRead = { ok: true; view: GhPrView } | { ok: false; reason: "command" | "json"; detail: string };

/** One `gh pr view`; a failed command carries its first output line, unparseable output says so. */
export async function readGhPr(run: CommandRunner, cwd: string, pr: string): Promise<GhPrRead> {
	const result = await run(cwd, "gh", ["pr", "view", pr, "--json", GH_PR_FIELDS.join(",")]);
	if (result.status !== 0) {
		return { ok: false, reason: "command", detail: (result.stderr || result.stdout).trim().split("\n")[0] ?? "no output" };
	}
	try {
		return { ok: true, view: JSON.parse(result.stdout) as GhPrView };
	} catch {
		return { ok: false, reason: "json", detail: "gh returned output that is not JSON" };
	}
}

const STATES: Readonly<Record<string, ChangeRequestState>> = { OPEN: "open", CLOSED: "closed", MERGED: "merged" };

/** PR identity and checks are separate `gh` reads: a token denied checks still yields the PR's base and head. */
export async function githubReviewEvidence(cwd: string, pr: string, head: string) {
	const view = (fields: string) => promisify(execFile)("gh", ["pr", "view", pr, "--json", fields],
		{ cwd, timeout: 15_000, maxBuffer: 512_000 }).then(({ stdout }) => JSON.parse(stdout));
	let pull;
	try {
		pull = await view("url,body,baseRefName,headRefOid,isDraft");
		if (!/^[a-f0-9]{40}$/.test(pull.headRefOid) || typeof pull.body !== "string") throw new Error("invalid PR evidence");
	} catch {
		return { observed_base: undefined, ci: "fetch failure" };
	}
	const body = redactSecrets(pull.body);
	const observed = { observed_base: typeof pull.baseRefName === "string" ? pull.baseRefName as string : null,
		observed_head: pull.headRefOid as string, untrusted_pr_body: body.slice(0, 16000), truncated: body.length > 16000 };
	if (head !== observed.observed_head) return { ...observed, ci: "stale SHA" };
	// Option B: a draft's PR jobs skip by design, so its rollup is not read.
	if (pull.isDraft === true) return { ...observed, ci: "CI deferred until ready" };
	try {
		const { headRefOid, statusCheckRollup: rollup } = await view("headRefOid,statusCheckRollup");
		// A push between the two reads would pair this rollup with a newer head.
		if (headRefOid !== head) return { ...observed, ci: "stale SHA" };
		if (!Array.isArray(rollup)) throw new Error("invalid PR checks");
		const repo = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/\d+$/.exec(pull.url)?.[1];
		const runs = new Map<string, Promise<string | null>>();
		const checks = await Promise.all(rollup.map(async (check: Record<string, string>) => {
			const link = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/actions\/runs\/(\d+)(?:\/job\/(\d+))?\/?$/.exec(check.detailsUrl ?? check.targetUrl ?? "");
			const id = link ? [link[2], link[3]].filter(Boolean).join("/job/") : null;
			let tested: string | null = null;
			let runFetchFailed = false;
			if (link && repo === link[1] && check.status === "COMPLETED") {
				const key = `${link[1]}/${link[2]}`;
				if (!runs.has(key) && runs.size < 8) {
					runs.set(key, promisify(execFile)("gh", ["run", "view", link[2]!, "--repo", link[1]!, "--json", "event,headSha"],
						{ cwd, timeout: 10_000, maxBuffer: 4096 }).then(({ stdout }) => {
						const run = JSON.parse(stdout);
						return run.event === "push" && /^[a-f0-9]{40}$/.test(run.headSha) ? run.headSha : null;
					}));
				}
				try {
					tested = await runs.get(key) ?? null;
				} catch {
					runFetchFailed = true;
				}
			}
			const state = check.status === "COMPLETED" ? check.conclusion || "unknown" : check.state || "pending";
			return { id, name: redactSecrets(check.name ?? check.context ?? "unnamed").slice(0, 200), tested_sha: tested,
				revision: runFetchFailed ? "fetch failure" : !tested ? "unknown" : tested === head ? "matching" : "different",
				state: state === "SUCCESS" && (!id || tested !== head) ? "unverifiable" : state };
		}));
		return { ...observed, ci: checks.length ? checks : "never-run" };
	} catch {
		return { ...observed, ci: "fetch failure" };
	}
}

export function githubObserver(run: CommandRunner, cwd: string): ForgeObserver {
	return {
		provider: "github",
		async readChangeRequest(ref) {
			const read = await readGhPr(run, cwd, ref);
			if (!read.ok) {
				return read.reason === "command"
					? { ok: false, reason: "unavailable", detail: `github: gh pr view failed (${read.detail.slice(0, 200)})` }
					: { ok: false, reason: "invalid", detail: `github: ${read.detail}` };
			}
			const view = read.view;
			// gh may leave out the url or number; the asked-for PR url supplies them, as MergeStore always allowed.
			const url = typeof view?.url === "string" ? view.url : parseChangeRequestUrl(ref)?.kind === "github" ? ref.trim() : undefined;
			const number = typeof view?.number === "number" ? view.number : url ? parseChangeRequestUrl(url)?.number : undefined;
			if (typeof view !== "object" || view === null || number === undefined || url === undefined) {
				return { ok: false, reason: "invalid", detail: "github: gh pr view named no PR number or url" };
			}
			const mergeCommit = view.mergeCommit?.oid?.trim();
			return {
				ok: true,
				observation: {
					provider: "github",
					url,
					number,
					state: STATES[view.state ?? ""] ?? "unknown",
					...(view.headRefName ? { source_branch: view.headRefName } : {}),
					...(view.baseRefName ? { target_branch: view.baseRefName } : {}),
					...(view.headRefOid ? { head_sha: view.headRefOid } : {}),
					...(view.mergedAt ? { merged_at: view.mergedAt } : {}),
					...(mergeCommit ? { merge_commit_sha: mergeCommit } : {}),
				},
			};
		},
	};
}
