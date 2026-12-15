import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LAYOUT, paths, type MergeReceipt } from "./contracts.ts";
import { featureDigest, type FeatureManifest } from "./contracts/feature.ts";
import { featureForJob } from "./feature-plan.ts";
import { atomicWriteJson } from "./json-store.ts";
import { readCombinedValidation, type CombinedValidationReceipt } from "./viewer/combined-validation.ts";

export const receiptFile = (home: string, id: string) => join(home, paths.runDir(id), "combined-validation.json");

export function validPass(home: string, manifest: FeatureManifest, digest: string): boolean {
	try {
		const { seal, ...prior } = JSON.parse(readFileSync(receiptFile(home, manifest.owner_id), "utf8"));
		return prior.status === "passed" && prior.owner_id === manifest.owner_id && prior.feature_digest === manifest.digest
			&& prior.digest === digest && seal === featureDigest(prior);
	} catch {
		// No receipt, or a torn one, requires a fresh execution.
		return false;
	}
}

export function publishCombined(home: string, receipt: CombinedValidationReceipt) {
	const sealed = { ...receipt, seal: featureDigest(receipt) };
	for (const member of receipt.members) {
		if (member.job_id !== receipt.owner_id) atomicWriteJson(receiptFile(home, member.job_id), sealed);
	}
	atomicWriteJson(receiptFile(home, receipt.owner_id), sealed);
}

function recorded(home: string, id: string) {
	const receipt = readCombinedValidation(join(home, LAYOUT.state), id);
	if (!receipt) return undefined;
	const manifest = featureForJob(home, id)?.manifest;
	if (!manifest || receipt.feature_digest !== manifest.digest || receipt.owner_id !== manifest.owner_id
		|| receipt.members.length !== manifest.members.length
		|| !receipt.members.every((member, i) => member.job_id === manifest.members[i]?.job_id)) return undefined;
	return receipt;
}

/** An observed landing invalidates a pre-merge combination even when the forge deleted its head. */
export function noteCombinedLanding(home: string, merge: MergeReceipt) {
	try {
		const receipt = recorded(home, merge.job_id);
		if (!receipt || receipt.status === "unconfigured") return;
		const members = receipt.members.map(row => row.job_id === merge.job_id
			? { ...row, delivery: "merged" as const, head: merge.head_sha } : row);
		const all = members.every(row => row.delivery === "merged");
		const prior = receipt.members.find(row => row.job_id === merge.job_id);
		const matched = prior?.head === merge.head_sha && prior.target === merge.base_branch;
		const reason = all ? "All deliveries observed. Checks describe the pre-merge candidate."
			: `Partial delivery: ${merge.job_id} landed. Validate the landed commit with remaining heads before the next delivery.`;
		publishCombined(home, { ...receipt, members, reason,
			status: all && matched && receipt.status === "passed" ? "passed" : "invalidated" });
	} catch {
		// The merge receipt is authoritative. Integration independently re-reads it before another delivery.
		process.stderr.write(`${merge.job_id}: could not update combined validation after merge\n`);
	}
}

export function combinedPeers(home: string, jobId: string) {
	try {
		const receipt = recorded(home, jobId);
		if (!receipt || receipt.status === "unconfigured") return [];
		return receipt.members.filter(member => member.job_id !== jobId && member.delivery !== "merged").map(member => member.job_id);
	} catch {
		process.stderr.write(`${jobId}: combined validation peers unavailable\n`);
		return [];
	}
}

/** Even when CI stops integration early, an observed move must not leave a visible passing check on the new head. */
export function noteCombinedMove(home: string, id: string, head?: string, base?: string) {
	try {
		const receipt = recorded(home, id);
		if (receipt?.status !== "passed") return;
		const row = receipt.members.find(member => member.job_id === id);
		if (!row || row.delivery !== "open" || ((!head || head === row.head) && (!base || base === row.target))) return;
		publishCombined(home, { ...receipt, status: "invalidated", reason: `${id}: head or target changed. Check the updated candidate before delivery.` });
	} catch {
		process.stderr.write(`${id}: could not invalidate combined validation after a move\n`);
	}
}
