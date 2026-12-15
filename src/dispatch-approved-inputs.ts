import { memberScope } from "./feature-admission.ts";
import { featureForJob } from "./feature-plan.ts";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { paths } from "./contracts.ts";
import { bindGeneration, binding, generationDir, publishGeneration, requestKey, verifyGeneration } from "./approved-inputs.ts";
import { captureAttachments } from "./task-references.ts";
import { readTaskAddenda, taskAddendaText } from "./task-addenda.ts";
import { CheckpointStore } from "./checkpoint.ts";
import { frameImplementerTask } from "./pipeline.ts";
import type { DispatchRequest, ResolvedTask } from "./dispatch.ts";
import { assertBriefIsSafe } from "./worker-manager.ts";
import { type Contract, digestOf, handoffContract, withGoverning } from "./contract-conflicts.ts";

export function dispatchInputs(home: string, clone: string, request: DispatchRequest, load: () => ResolvedTask, live: boolean, scope: string) {
	const run = join(home, paths.runDir(request.jobId));
	const feature = featureForJob(home, request.jobId);
	if (feature) scope = memberScope(feature.manifest, feature.member);
	const ask = join(run, "ask-question");
	if (request.askQuestion) {
		mkdirSync(run, { recursive: true });
		writeFileSync(ask, requestKey(request.task), { mode: 0o600 });
	}
	if (request.askQuestion || (request.queuedAt && existsSync(ask) && readFileSync(ask, "utf8") === requestKey(request.task, request.taskFile, request.attachments))) {
		return { task: load(), ask: true, note: "", addenda: taskAddendaText(readTaskAddenda(home, request.jobId)) };
	}
	const key = requestKey(request.task, request.taskFile && resolve(request.taskFile), request.attachments);
	const bound = binding(run), gate = request.approvedGate;
	if (!bound && !gate && !request.expectedGeneration && !request.taskFile && !request.attachments?.length && !existsSync(join(home, paths.taskAddendaFile(request.jobId)))) {
		// The queue already retains inline task bytes; no file generation is needed for an inline-only request.
		const task = load();
		assertBriefIsSafe(task.forBrief, `task for ${request.jobId}`);
		return { task, note: "", addenda: "" };
	}
	if (gate && request.attachments?.length) throw new Error(`${request.jobId}: a checkpoint handoff dispatches only its approved inputs; drop the extra attachments or gate them for a fresh decision`);
	if (bound && (bound.gate?.jobId !== gate?.jobId || bound.gate?.digest !== gate?.digest)) throw new Error(`${request.jobId}: checkpoint source or digest differs from the bound gate`);
	if (bound && bound.request !== key) {
		if (live) return { task: load(), note: "", addenda: "", commit: () => { throw new Error(`${request.jobId}: stale dispatch input binding`); } };
		throw new Error(`${request.jobId}: task or attachments differ from the bound dispatch generation`);
	}
	const replay = request.expectedGeneration;
	if (replay && bound && bound.digest !== replay) throw new Error(`${request.jobId}: replay generation mismatch`);
	const digest = bound?.digest ?? replay;
	const capture = () => {
		let gateFiles: ReturnType<typeof verifyGeneration> = [];
		let task: ResolvedTask;
		if (gate) {
			const checkpoint = new CheckpointStore(home).get(feature?.manifest.owner_id ?? request.jobId);
			if (checkpoint?.decision !== "approved" || checkpoint.research_id !== gate.jobId || checkpoint.evidence?.[0] !== `approved inputs: ${gate.digest}`) throw new Error(`${request.jobId}: handoff differs from approved checkpoint`);
			gateFiles = verifyGeneration(join(home, paths.runDir(gate.jobId)), gate.digest);
			const plan = gateFiles.find(file => file.name === "plan.md");
			if (!plan) throw new Error(`${gate.jobId}: missing approved plan.md`);
			task = { forBrief: "", forInference: frameImplementerTask({ researchId: gate.jobId, shipId: request.jobId, scope, body: plan.text }) };
		} else task = load();
		const addenda = taskAddendaText(readTaskAddenda(home, request.jobId));
		if (!request.taskFile) assertBriefIsSafe(task.forBrief, `task for ${request.jobId}`);
		return [{ name: "task.md", text: task.forInference }, ...(addenda ? [{ name: "addenda.md", text: addenda }] : []),
			...captureAttachments(home, clone, request.attachments ?? []), ...gateFiles];
	};
	const files = digest ? verifyGeneration(run, digest) : capture();
	const body = files.find(f => f.name === "task.md");
	if (!body) throw new Error("missing approved input task.md");
	let staged = digest;
	const addenda = files.find(f => f.name === "addenda.md")?.text ?? "";
	const stage = () => staged ??= publishGeneration(run, files);
	const commit = () => {
		const id = stage();
		verifyGeneration(run, id);
		const current = binding(run);
		if (!current && !bound) bindGeneration(run, { request: key, digest: id, ...(gate ? { gate } : {}) });
		else if (current?.digest !== id || current.request !== key || current.gate?.jobId !== gate?.jobId || current.gate?.digest !== gate?.digest) throw new Error(`${request.jobId}: approved inputs changed during admission; retry`);
	};
	request.deferInputs?.(stage);
	const contract: Contract = gate ? handoffContract(home, gate, `${scope}\n${addenda}`)
		: { slice: withGoverning(`${body.text}\n${addenda}`, files), identity: digestOf([request.jobId, files.map(f => [f.name, f.text])]) };
	const note = () => `\n\nApproved inputs (${stage()}). Read each file in full with your file-read tool (Codex: read_input by logical name):\n${files.map(f => `- ${join(generationDir(run, stage()), f.name)}`).join("\n")}`;
	return { task: { forBrief: request.taskFile ? `Task source: ${resolve(request.taskFile)} (provenance only). Read the frozen task.md.` : body.text, forInference: body.text }, get note() { return note(); }, commit, addenda, contract };
}
