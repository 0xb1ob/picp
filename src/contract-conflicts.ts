/**
 * A ship job is one PR and its plan keeps what its frozen slice requires; a contradiction is one decision before lease,
 * keyed by job and approved-input identity, so a replay re-raises nothing and approval admits only those exact inputs.
 */
import { createHash } from "node:crypto";
import { join } from "node:path";
import { verifyGeneration } from "./approved-inputs.ts";
import { type Escalation, paths } from "./contracts.ts";
import { EscalationStore } from "./escalation.ts";
import { declaredTargets } from "./implementer-exclusions.ts";

/** The ship job's frozen slice, the gated plan when there is one, and the identity of the inputs both came from. */
export type Contract = { slice: string; plan?: string; identity: string };

const WORDS: Record<string, number> = { two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
const PR_COUNT = /\b(\d+|two|three|four|five|six|seven|eight|nine|ten)\s+(?:separate\s+|draft\s+|independent\s+|stacked\s+)?(?:PRs|pull requests)\b/gi;
const NEGATED = /\b(?:not|never|no|nor|instead of|rather than|than|without|avoid)\b[^.;,:!?\n]*$/i;
export const digestOf = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** The largest PR count the text affirmatively declares; "one PR, not three PRs" declares one. */
function prCount(text: string): number {
	let most = 1;
	for (const m of text.matchAll(PR_COUNT)) {
		if (NEGATED.test(text.slice(Math.max(0, m.index - 80), m.index))) continue;
		most = Math.max(most, Number(m[1]) || WORDS[m[1]!.toLowerCase()]!);
	}
	return most;
}

export function contractConflicts({ slice, plan }: Contract): string[] {
	const out = new Set<string>();
	const count = Math.max(prCount(slice), plan === undefined ? 1 : prCount(plan));
	if (count > 1) out.add(`the frozen contract declares ${count} PRs; one ship job delivers one branch and at most one PR`);
	if (plan !== undefined) {
		for (const { path, check } of declaredTargets(slice)) if (!plan.includes(path)) out.add(`the plan drops ${check ? "check" : "file"} ${path} that the frozen slice requires`);
	}
	return [...out];
}

/** A gated handoff's contract: the ship's own task against the approved plan, keyed by the approved gate generation. */
export function handoffContract(home: string, gate: { jobId: string; digest: string }, scope: string): Contract {
	const plan = verifyGeneration(join(home, paths.runDir(gate.jobId)), gate.digest).find((file) => file.name === "plan.md");
	if (!plan) throw new Error(`${gate.jobId}: missing approved plan.md`);
	return { slice: scope, plan: plan.text, identity: digestOf([gate.jobId, gate.digest, scope]) };
}

const approved = (item: Escalation) => item.status === "answered" && item.basis !== undefined && "operator_quote" in item.basis &&
	!(item.answered_by ?? "").startsWith("mandate:") && /^(?:approve|approved|yes)$/i.test(item.answer?.trim() ?? "");

/** Undefined admits; otherwise the refusal naming the one decision (raised here, duplicate-safe) or the split. */
export async function contractRefusal(home: string, jobId: string, contract: Contract): Promise<string | undefined> {
	const conflicts = contractConflicts(contract);
	if (!conflicts.length) return undefined;
	const store = new EscalationStore({ home });
	const mine = store.list({ jobId, kind: "conflicting_acceptance" }).filter((item) => item.question.includes(`contract ${contract.identity}`));
	if (mine.some(approved)) return undefined;
	const why = conflicts.join("; "), split = "split the work into one job per PR, or revise the plan to match its slice";
	const answered = mine.find((item) => item.status === "answered");
	if (answered) return `${jobId}: ${why}. ${answered.id} answered "${answered.answer ?? "?"}"; ${split}. Nothing was leased.`;
	const open = mine.find((item) => item.status === "open") ?? await store.raise({
		job_ids: [jobId],
		kind: "conflicting_acceptance",
		question: `${jobId}: contract ${contract.identity}: ${why}. Approve these exact inputs as one PR, or split?`.slice(0, 1000),
		options: [
			{ id: "approve", label: "approve this contract", consequence: `${jobId} dispatches on these exact inputs as one PR`, cost: "what it leaves out needs its own job" },
			{ id: "split", label: "split", consequence: "nothing dispatches; file one job per PR or revise the plan", cost: "another planning round" },
		],
		recommended: "split",
	});
	return `${jobId}: ${why}. Refused before lease; ${split}, or relay ${open.id} and cp_decide it with an operator quote to approve these exact inputs.`;
}
