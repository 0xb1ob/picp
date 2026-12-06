/**
 * A ship job is one PR and its plan declares what its frozen slice requires; a contradiction is one decision before
 * any reviewer or lease, keyed by input identity, so a replay re-raises nothing and approval admits only those inputs.
 */
import { createHash } from "node:crypto";
import { join } from "node:path";
import { type ApprovedInput, verifyGeneration } from "./approved-inputs.ts";
import { type Escalation, paths } from "./contracts.ts";
import { EscalationStore } from "./escalation.ts";
import { declaredTargets } from "./implementer-exclusions.ts";
import { parseTaskAddenda, taskAddendaText } from "./task-addenda.ts";

/** The frozen slice (task and governing addenda), the gated plan when there is one, and the inputs' identity. */
export type Contract = { slice: string; plan?: string; identity: string };

const WORDS: Record<string, number> = { two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
const PR_COUNT = /\b(\d+|two|three|four|five|six|seven|eight|nine|ten)\s+(?:separate\s+|draft\s+|independent\s+|stacked\s+)?(?:PRs|pull requests)\b/gi;
// A negation governs a count only directly before it: "not three PRs", "never open three PRs".
const NEGATED = /\b(?:not|never|no|nor|instead of|rather than|than|without)\s+(?:(?:as|in|into|open|opening|ship|shipping|deliver|delivering)\s+)?$/i;
const SLICE_FILE = /^gate-\d+-(?:original-task|revision-task|task-addenda)\.(md|jsonl)$/;
export const digestOf = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function prCount(text: string): number {
	let most = 1;
	for (const m of text.matchAll(PR_COUNT)) {
		if (!NEGATED.test(text.slice(Math.max(0, m.index - 40), m.index))) most = Math.max(most, Number(m[1]) || WORDS[m[1]!.toLowerCase()]!);
	}
	return most;
}

export function contractConflicts({ slice, plan }: Contract): string[] {
	const out = new Set<string>();
	const count = Math.max(prCount(slice), plan === undefined ? 1 : prCount(plan));
	if (count > 1) out.add(`the frozen contract declares ${count} PRs; one ship job delivers one branch and at most one PR`);
	if (plan !== undefined) {
		const declared = new Set([...declaredTargets(plan)].map((target) => JSON.stringify(target)));
		for (const target of declaredTargets(slice)) {
			if (!declared.has(JSON.stringify(target))) out.add(`the plan does not declare the ${target.check ? "check" : "file"} ${target.path} that its frozen slice requires`);
		}
	}
	return [...out];
}

/** A gate generation's contract: its frozen task and addenda (plus the ship's own addenda) against plan.md. */
export function gateContract(files: readonly ApprovedInput[], gate: { jobId: string; digest: string }, addenda = ""): Contract {
	const plan = files.find((file) => file.name === "plan.md");
	if (!plan) throw new Error(`${gate.jobId}: missing approved plan.md`);
	const slice = files.flatMap((file) => {
		const kind = SLICE_FILE.exec(file.name)?.[1];
		return kind === "jsonl" ? [taskAddendaText(parseTaskAddenda(file.text, file.name))] : kind ? [file.text] : [];
	});
	return { slice: [...slice, addenda].join("\n"), plan: plan.text, identity: digestOf(addenda ? [gate.jobId, gate.digest, addenda] : [gate.jobId, gate.digest]) };
}
export const handoffContract = (home: string, gate: { jobId: string; digest: string }, addenda: string) =>
	gateContract(verifyGeneration(join(home, paths.runDir(gate.jobId)), gate.digest), gate, addenda);

const approved = (item: Escalation) => item.status === "answered" && item.basis !== undefined && "operator_quote" in item.basis &&
	!(item.answered_by ?? "").startsWith("mandate:") && /^(?:approve|approved|yes)$/i.test(item.answer?.trim() ?? "");

/** Undefined admits; otherwise the refusal naming the one decision for these inputs (raised here, duplicate-safe). */
export async function contractRefusal(home: string, jobId: string, contract: Contract): Promise<string | undefined> {
	const conflicts = contractConflicts(contract);
	if (!conflicts.length) return undefined;
	const store = new EscalationStore({ home });
	// Keyed by identity, not job: a gate's decision covers exactly the ship jobs handed that approved generation.
	const mine = store.list({ kind: "conflicting_acceptance" }).filter((item) => item.question.includes(`contract ${contract.identity}`));
	if (mine.some(approved)) return undefined;
	const why = conflicts.join("; "), split = "split the work into one job per PR, or revise the plan to match its slice";
	const answered = mine.find((item) => item.status === "answered");
	if (answered) return `${jobId}: ${why}. ${answered.id} answered "${answered.answer ?? "?"}"; ${split}. Nothing was started.`;
	const open = mine.find((item) => item.status === "open") ?? await store.raise({
		job_ids: [jobId],
		kind: "conflicting_acceptance",
		question: `${jobId}: contract ${contract.identity}: ${why}. Approve these exact inputs as one PR, or split?`.slice(0, 1000),
		options: [
			{ id: "approve", label: "approve this contract", consequence: "work on these exact inputs proceeds as one PR", cost: "what it leaves out needs its own job" },
			{ id: "split", label: "split", consequence: "nothing proceeds; file one job per PR or revise the plan", cost: "another planning round" },
		],
		recommended: "split",
	});
	return `${jobId}: ${why}. Refused before any reviewer or lease; ${split}, or relay ${open.id} and cp_decide it with an operator quote to approve these exact inputs.`;
}
