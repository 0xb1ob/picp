/**
 * jje.5 / option B: the one `gh pr ready` on a reviewed draft head. It confirms the same open draft (head, branch,
 * no armed auto-merge) and no hold right before the transition, re-reads, and undoes an unconfirmed head.
 */
import type { IntegrationNext } from "./contracts.ts";
import { shaMatches } from "./merge-ask.ts";

type View = { ok: true; value: { state?: string; baseRefName?: string; headRefName?: string; headRefOid?: string; isDraft?: boolean; mergeStateStatus?: string; autoMergeRequest?: unknown } } | { ok: false; next: IntegrationNext; detail: string };
type Gh = (args: string[]) => Promise<{ status: number | null; stdout: string; stderr: string }>;
export type ReadyOutcome<H> = { hold: H } | { next: IntegrationNext; fact: string; headSha?: string; ready?: { undone: boolean } };

/** A git object name, normalised, or `undefined` if it is not one. */
export function hexSha(value: string | undefined): string | undefined {
	const sha = (value ?? "").trim().toLowerCase();
	return /^[0-9a-f]{7,64}$/.test(sha) ? sha : undefined;
}

export function firstLine(result: { stdout: string; stderr: string }): string {
	return ((result.stderr || result.stdout).trim().split("\n")[0] ?? "no output").slice(0, 300);
}

/** Either GitHub draft signal: `isDraft`, or a `mergeStateStatus` of `DRAFT` when `isDraft` is absent or stale. */
export function readsDraft(view: { isDraft?: boolean; mergeStateStatus?: string }): boolean {
	return view.isDraft === true || (view.mergeStateStatus ?? "").trim().toUpperCase() === "DRAFT";
}

export async function readyOnce<H>(input: { prUrl: string; head: string; branch: string; target?: string }, ports: { gh: Gh; view: () => Promise<View>; held: () => H | undefined }): Promise<ReadyOutcome<H>> {
	const { prUrl, head } = input;
	const seen = await ports.view();
	if (!seen.ok) return { next: seen.next, fact: `PR unreadable before gh pr ready (${seen.detail})` };
	const now = hexSha(seen.value.headRefOid);
	if (input.target && input.target !== seen.value.baseRefName) return { next: "surface", fact: "PR target changed before ready" };
	// The branch must be read back, never assumed: a view without it cannot confirm identity.
	if ((seen.value.state ?? "").toUpperCase() !== "OPEN" || seen.value.headRefName !== input.branch || !shaMatches(now, head)) {
		return { next: "wait", fact: `PR state, branch or head unconfirmed before gh pr ready (now ${now?.slice(0, 12) ?? "unresolvable"})`, ...(now ? { headSha: now } : {}) };
	}
	if (seen.value.autoMergeRequest) return { next: "surface", fact: "auto-merge is armed on this PR; disable it (gh pr merge --disable-auto) before it is marked ready" };
	// A competing ready transition re-enters the normal CI and permission checks; never a second ready.
	if (!readsDraft(seen.value)) return { next: "advance", fact: `${prUrl} already reads ready at ${head.slice(0, 12)}` };
	const hold = ports.held();
	if (hold) return { hold };
	const ready = await ports.gh(["pr", "ready", prUrl]);
	if (ready.status !== 0) return { next: "surface", fact: `gh pr ready refused: ${firstLine(ready)}` };
	const view = await ports.view();
	const after = view.ok ? hexSha(view.value.headRefOid) : undefined;
	const retargeted = view.ok && input.target && view.value.baseRefName !== input.target;
	const undo = retargeted || !(after && shaMatches(after, head)) ? await ports.gh(["pr", "ready", "--undo", prUrl]) : undefined;
	const moved = retargeted ? "target changed after gh pr ready" : view.ok ? `head moved to ${after ?? "an unresolvable commit"} after gh pr ready` : `head unconfirmed after gh pr ready (${view.detail})`;
	const base = { headSha: after ?? head, ready: { undone: undo?.status === 0 } };
	if (undo || !view.ok) {
		if (undo?.status === 0) return { ...base, next: view.ok ? "wait" : view.next, fact: `${moved}; returned to draft` };
		return { ...base, next: "surface", fact: `${moved}; gh pr ready --undo refused (${undo ? firstLine(undo) : "not run"}), so an unreviewed head reads ready` };
	}
	if (readsDraft(view.value)) return { ...base, next: "surface", fact: "gh pr ready succeeded but the PR still reads as a draft" };
	return { ...base, next: "advance", fact: `marked ${prUrl} ready for review at ${head.slice(0, 12)}` };
}
