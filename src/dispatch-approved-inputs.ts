import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { paths } from "./contracts.ts";
import { bindGeneration, binding, generationDir, publishGeneration, requestKey, verifyGeneration } from "./approved-inputs.ts";
import { captureAttachments } from "./task-references.ts";
import { readTaskAddenda, taskAddendaText } from "./task-addenda.ts";
import type { DispatchRequest, ResolvedTask } from "./dispatch.ts";
import { assertBriefIsSafe } from "./worker-manager.ts";

export function dispatchInputs(home: string, clone: string, request: DispatchRequest, load: () => ResolvedTask, live: boolean) {
	const run = join(home, paths.runDir(request.jobId));
	const ask = join(run, "ask-question");
	if (request.askQuestion) {
		mkdirSync(run, { recursive: true });
		writeFileSync(ask, requestKey(request.task), { mode: 0o600 });
	}
	if (request.askQuestion || (request.queuedAt && existsSync(ask) && readFileSync(ask, "utf8") === requestKey(request.task, request.taskFile, request.attachments))) {
		return { task: load(), ask: true, note: "", addenda: taskAddendaText(readTaskAddenda(home, request.jobId)) };
	}
	const key = requestKey(request.task, request.taskFile && resolve(request.taskFile), request.attachments);
	let ref = binding(run);
	if (ref && ref.request !== key) {
		if (live) return { task: load(), note: "", addenda: "", commit: () => { throw new Error(`${request.jobId}: stale dispatch input binding`); } };
		throw new Error(`${request.jobId}: task or attachments differ from the bound dispatch generation`);
	}
	if (!ref) {
		if (existsSync(join(run, "approved-inputs"))) throw new Error(`${request.jobId}: missing dispatch.json for existing approved inputs`);
		const task = load();
		const addenda = taskAddendaText(readTaskAddenda(home, request.jobId));
		if (!request.taskFile) assertBriefIsSafe(task.forBrief, `task for ${request.jobId}`);
		if (!request.taskFile && !request.attachments?.length && !addenda) {
			return { task, note: "", addenda, commit: () => bindGeneration(run, { request: key, digest: publishGeneration(run, [{ name: "task.md", text: task.forInference }]) }) };
		}
		const gate = request.approvedGate;
		const inputs = [{ name: "task.md", text: task.forInference }, ...(addenda ? [{ name: "addenda.md", text: addenda }] : []),
			...captureAttachments(home, clone, request.attachments ?? []), ...(gate ? verifyGeneration(join(home, paths.runDir(gate.jobId)), gate.digest) : [])];
		ref = { request: key, digest: publishGeneration(run, inputs) };
		bindGeneration(run, ref);
	}
	const files = verifyGeneration(run, ref.digest);
	const body = files.find(f => f.name === "task.md");
	if (!body) throw new Error("missing approved input task.md");
	const dir = generationDir(run, ref.digest);
	const note = (request.taskFile || request.attachments?.length) ? `\n\nApproved inputs (${ref.digest}): ${dir}\nRead these frozen files in full (Codex: use read_input by logical name): ${files.map(f => f.name).join(", ")}.` : "";
	const digest = ref.digest;
	const commit = () => {
		if (binding(run)?.digest !== digest) throw new Error(`${request.jobId}: approved inputs changed during admission; retry`);
		verifyGeneration(run, digest);
	};
	return { task: { forBrief: request.taskFile ? `Task source: ${resolve(request.taskFile)} (provenance only). Read the frozen task.md.` : body.text, forInference: body.text }, note, commit, addenda: files.find(f => f.name === "addenda.md")?.text ?? "" };
}
