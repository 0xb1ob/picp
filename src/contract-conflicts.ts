/**
 * A ship job is one branch and at most one PR; a frozen contract declaring more is one operator decision before lease,
 * keyed by job and contract digest, so a replay re-raises nothing and an approval admits only that job's exact bytes.
 */
import { createHash } from "node:crypto";
import type { Escalation } from "./contracts.ts";
import { EscalationStore } from "./escalation.ts";

const WORDS: Record<string, number> = { two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
const PR_COUNT = /\b(\d+|two|three|four|five|six|seven|eight|nine|ten)\s+(?:separate\s+|draft\s+|independent\s+|stacked\s+)?(?:PRs|pull requests)\b/gi;

export function contractConflicts(text: string): string[] {
	const counts = [...text.matchAll(PR_COUNT)].map((m) => Number(m[1]) || WORDS[m[1]!.toLowerCase()]!).filter((n) => n > 1);
	return counts.length ? [`the frozen contract declares ${Math.max(...counts)} PRs; one ship job delivers one branch and at most one PR`] : [];
}

const approved = (item: Escalation) => item.status === "answered" && item.basis !== undefined && "operator_quote" in item.basis &&
	!(item.answered_by ?? "").startsWith("mandate:") && /^(?:approve|approved|yes)$/i.test(item.answer?.trim() ?? "");

/** Undefined admits; otherwise the refusal naming the one decision (raised here, duplicate-safe) or the split. */
export async function contractRefusal(home: string, jobId: string, text: string): Promise<string | undefined> {
	const conflicts = contractConflicts(text);
	if (!conflicts.length) return undefined;
	const digest = createHash("sha256").update(text).digest("hex");
	const store = new EscalationStore({ home });
	const mine = store.list({ jobId, kind: "conflicting_acceptance" }).filter((item) => item.question.includes(`contract ${digest}`));
	if (mine.some(approved)) return undefined;
	const split = "split the work into one job per PR";
	const answered = mine.find((item) => item.status === "answered");
	if (answered) return `${jobId}: ${conflicts.join("; ")}. ${answered.id} answered "${answered.answer ?? "?"}"; ${split}. Nothing was leased.`;
	const open = mine.find((item) => item.status === "open") ?? await store.raise({
		job_ids: [jobId],
		kind: "conflicting_acceptance",
		question: `${jobId}: contract ${digest}: ${conflicts.join("; ")}. Approve this exact contract as one PR, or split it?`,
		options: [
			{ id: "approve", label: "approve this contract", consequence: `${jobId} dispatches on these exact bytes as one PR`, cost: "the remaining slices need their own jobs" },
			{ id: "split", label: "split", consequence: "nothing dispatches; file one job per PR", cost: "another planning round" },
		],
		recommended: "split",
	});
	return `${jobId}: ${conflicts.join("; ")}. Refused before lease; ${split}, or relay ${open.id} and cp_decide it with an operator quote to approve this exact contract.`;
}
