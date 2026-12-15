/** Historical evidence for one exact cross-project candidate. The reader never grants merge authority. */
import { join } from "node:path";
import { isSafeId, readObject } from "./sessions.ts";

export interface CombinedMember {
	job_id: string;
	project: string;
	target: string;
	base: string;
	head: string | null;
	target_head: string | null;
	tested: string | null;
	delivery: "open" | "merged" | "waiting";
	checks: number;
}

export interface CombinedValidationReceipt {
	schema_version: 1;
	owner_id: string;
	feature_digest: string;
	digest: string;
	checked_at: string;
	status: "unconfigured" | "waiting" | "running" | "failed" | "invalidated" | "passed";
	reason: string;
	failed_job_ids: string[];
	members: CombinedMember[];
}

export function readCombinedValidation(stateDir: string, jobId: string): CombinedValidationReceipt | undefined {
	if (!isSafeId(jobId)) return undefined;
	const row = readObject(join(stateDir, "runs", jobId, "combined-validation.json"));
	if (!row || row.schema_version !== 1 || !Array.isArray(row.members) || !row.members.some(member => member?.job_id === jobId)
		|| !Array.isArray(row.failed_job_ids) || !row.failed_job_ids.every(id => typeof id === "string" && isSafeId(id))) return undefined;
	for (const member of row.members) {
		if (!member || ![member.job_id, member.project].every(id => typeof id === "string" && isSafeId(id))
			|| typeof member.target !== "string" || typeof member.base !== "string" || !Number.isInteger(member.checks)
			|| ![member.head, member.target_head, member.tested].every(sha => sha === null || typeof sha === "string")
			|| !["open", "merged", "waiting"].includes(member.delivery)) return undefined;
	}
	if (![row.owner_id, row.feature_digest, row.digest, row.reason, row.checked_at, row.status].every(value => typeof value === "string")
		|| !["unconfigured", "waiting", "running", "failed", "invalidated", "passed"].includes(String(row.status))) return undefined;
	const { seal: _seal, ...data } = row;
	return data as unknown as CombinedValidationReceipt;
}
