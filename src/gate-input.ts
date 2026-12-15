import { featureForPlanner } from "./feature-plan.ts";
import { createHash } from "node:crypto";
import { basename, join } from "node:path";
import { paths } from "./contracts.ts";
import { binding, boundedText, publishGeneration, verifyGeneration } from "./approved-inputs.ts";
import type { ArtifactStore } from "./artifacts.ts";
import type { MandateStore } from "./mandate.ts";
import { plannerInputFiles } from "./planner-inputs.ts";
import { contractRefusal, gateContract } from "./contract-conflicts.ts";

export function gateInputs(home: string, jobId: string, artifacts: ArtifactStore, mandates?: MandateStore) {
	const grants = mandates?.list() ?? [];
	const aliases = grants.flatMap((grant) => grant.same_work_replacements ?? []).filter((entry) => entry.replacement_job_id === jobId);
	const governing = grants.flatMap((grant) => grant.continuity?.admissions.some((entry) => entry.continuation_work !== false && (entry.job_id === jobId || aliases.some((alias) => alias.source_grant_id === grant.id && alias.work_id === entry.job_id))) ? grant.continuity.governing_input_refs : []);
	const files = [...new Set([artifacts.file(jobId), ...plannerInputFiles(home, jobId), ...governing, ...aliases.flatMap((entry) => entry.prior_findings_refs)])].sort();
	const entries = files.map(file => [file, boundedText(file)] as const);
	const run = join(home, paths.runDir(jobId)), ref = binding(run);
	const attachments = ref ? verifyGeneration(run, ref.digest).filter(file => file.name.startsWith("attachment-")) : [];
	const manifest = featureForPlanner(home, jobId);
	if (manifest) attachments.push({ name: "feature.json", text: JSON.stringify(manifest) });
	const inputs = [...entries.map(([file, text], index) => ({
		name: file === artifacts.file(jobId) ? "plan.md" : `gate-${index}-${basename(file).replace(/[^\w.-]/g, "_")}`, text,
	})), ...attachments];
	return { digest: createHash("sha256").update(JSON.stringify([...entries, ...attachments.map(f => [f.name, f.text])])).digest("hex"),
		inputs, freeze: async (check = true) => {
			const digest = publishGeneration(run, inputs);
			const refusal = check ? await contractRefusal(home, jobId, gateContract(inputs, { jobId, digest })) : undefined;
			if (refusal) throw new Error(refusal);
			return digest;
		} };
}
export function gateInputDigest(home: string, jobId: string, artifacts: ArtifactStore, mandates?: MandateStore): string {
	return gateInputs(home, jobId, artifacts, mandates).digest;
}
