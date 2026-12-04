/**
 * cp-22tk: the model's provider decides the worker CLI, never pi as a fallback; plain words pick a model. Real
 * `cp_dispatch` of a pi parent (mock model); fake codex and claude at the boundary. */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { saveOperatorTarget } from "../../extensions/cp-bridge/index.ts";
import { isoTimestamp, LAYOUT, type OperatorModelPickReference, paths } from "../../src/contracts.ts";
import { REPORT_TOOL } from "../../src/drivers/claude-spike.ts";
import { CODEX_BOARD_ADDENDUM } from "../../src/drivers/codex.ts";
import { FAKE_NATIVE_MODEL } from "../harness/claude-mock-provider.ts";
import { codexWorkerHome, FAKE_CODEX_REF } from "../harness/codex-worker.ts";
import { CP_BRIDGE_EXTENSION, readRunEvents, routeNamed, startPiChild, treehouseAvailable, waitFor } from "../harness/index.ts";
import { nativeWorkerHome } from "../harness/native-worker.ts";

const skip = treehouseAvailable() ? false : "needs treehouse on PATH";
type End = { toolName?: string; toolCallId?: string; isError?: boolean; result: { details?: Record<string, unknown>; content?: unknown } };
const text = (end: End | undefined) => JSON.stringify(end?.result.content ?? "");
const step = (name: string, args: Record<string, unknown>) => ({ kind: "tool_calls" as const, calls: [{ name, args }] });
/** Both native CLIs checked, pi unchecked: the target Worker CLIs of this order. */
const NATIVE = { claude_research: true, claude_ship: true, codex_research: true, codex_ship: true, pi_workers: false };
/** Stands in for a home that ran worker-clis-v1, which would otherwise pin an Auto row to pi at parent start. */
function covered(home: string): void {
	mkdirSync(join(home, LAYOUT.state), { recursive: true });
	writeFileSync(join(home, LAYOUT.routingMigrationsFile), `${JSON.stringify({ migration: "worker-clis-v1", at: isoTimestamp(), outcome: "covered" })}\n`);
}

// PC-1: Given pi unchecked and an Auto planner row on an openai model with a pi-model fallback, When local and board
// research are dispatched with no model or driver, Then both run on the Codex CLI (board: refused as ineligible before
// cp-22tk) and the board job's report publishes its board; a job on the full CLI refuses by name, never pi.
test("PC-1: with pi unchecked an openai Auto row runs on the Codex CLI (board research reports and publishes); a full Codex CLI refuses by name, never pi", { skip, timeout: 300_000 }, async (t) => {
	const h = await codexWorkerHome(t, { native: { ...NATIVE, codex_max_concurrent: 2 } });
	const script = `pc1-pi-${Math.random().toString(36).slice(2, 8)}`;
	const piModel = h.b.provider.addScript(script, [{ kind: "text", text: "idle" }]);
	writeFileSync(join(h.b.home, LAYOUT.routingFile), JSON.stringify({ schema_version: 1, allow: ["mock/*", FAKE_CODEX_REF],
		rubric: [{ id: "openai-research", role: "planner", model: FAKE_CODEX_REF, fallbacks: [piModel] }] }));
	covered(h.b.home);
	const [local, board, third] = [await h.job(), await h.job("board"), await h.job()];
	const dir = join(h.b.home, paths.artifactDir(board.id));
	const meta = JSON.stringify({ title: "Codex board", description: "Codex board.", job_ids: [board.id], created_at: "2026-12-04T00:00:00Z" });
	h.setScript({ turns: [[{ kind: "hold", marker: "held", forMs: 30_000 }], [
		{ kind: "shell", command: `mkdir -p ${dir}/site` },
		{ kind: "shell", command: `printf '%s' '${meta}' > ${dir}/board.json` },
		{ kind: "shell", command: `printf 'codex board\\n' > ${dir}/site/index.html` },
		{ kind: "shell", command: `printf '# codex board\\n' > ${dir}/report.md` },
		{ kind: "tool", tool: "report_result", arguments: h.report(board.id, { artifact_path: join(dir, "board.json") }) },
		{ kind: "message", text: "Reported." },
	]] });
	const plain = (id: string) => step("cp_dispatch", { job_id: id, task: "Report what README.md says.", queue: false, when_ready: false });
	const lower = step("bash", { command: `printf '%s' '${JSON.stringify({ ...NATIVE, codex_max_concurrent: 1 })}' > ${h.nativeFile}` });
	const ends = (await h.run([plain(local.id), h.awaitFile(join(h.state, "held")), plain(board.id), h.awaitEnvelope(board.id), lower, plain(third.id)]))
		.filter((end) => end.toolName === "cp_dispatch");
	for (const [end, job] of [[ends[0], local], [ends[1], board]] as const) {
		assert.notEqual(end?.isError, true, text(end));
		assert.deepEqual([h.record(job.id)?.worker.driver, h.record(job.id)?.routing?.driver], ["codex", "codex"], text(end));
		assert.match(h.record(job.id)?.routing?.driver_reason ?? "", /^auto: openai-research resolves to codex; effort /);
	}
	assert.ok(readFileSync(join(h.b.home, paths.runDir(board.id), "codex-system-prompt.md"), "utf8").endsWith(`\n\n${CODEX_BOARD_ADDENDUM}\n`), "the whole board addendum");
	await waitFor(() => existsSync(join(h.b.home, LAYOUT.state, "boards", board.id, "board.json")), Boolean, { timeoutMs: 60_000, what: "the published board" });
	assert.match(readFileSync(join(h.b.home, LAYOUT.state, "boards", board.id, "site", "index.html"), "utf8"), /codex board/);
	assert.equal(ends[2]?.isError, true, text(ends[2]));
	assert.match(text(ends[2]), /cannot run on the Codex CLI driver: codex concurrency is 1 and /);
	assert.equal(existsSync(join(h.b.home, paths.runDir(third.id))), false, "the refused job has a run");
	assert.equal(h.b.provider.requests(script).length, 0, "a job reached the pi model");
});

// PC-2: Given pi unchecked and an Auto planner row on an anthropic model whose fallbacks are an openai and a pi model,
// When research is dispatched with no model or driver, Then it runs and reports on the Claude CLI; the pi model is
// never called. The openai fallback stays Codex's: only a blocked primary would reach it there.
test("PC-2: with pi unchecked an anthropic Auto row runs on the Claude CLI, never pi", { skip, timeout: 300_000 }, async (t) => {
	let id = "";
	const h = await nativeWorkerHome(t, [
		{ kind: "tool_use", calls: [{ name: "Write", input: () => ({ file_path: join(h.b.home, paths.artifactFile(id)), content: "# claude\n" }) }] },
		{ kind: "tool_use", calls: [{ name: REPORT_TOOL, input: () => ({ job_id: id, kind: "research", status: "done", summary: "Claude research filed.",
			artifact_path: join(h.b.home, paths.artifactFile(id)), plan_summary: { goal: "g", approach: ["a"], acceptance: ["x"], risk: "r", touched: ["t"] } }) }] },
		{ kind: "text", text: "Reported." },
	]);
	const script = `pc2-pi-${Math.random().toString(36).slice(2, 8)}`;
	const piModel = h.b.provider.addScript(script, [{ kind: "text", text: "idle" }]);
	writeFileSync(join(h.b.home, LAYOUT.data, "native.json"), JSON.stringify(NATIVE));
	writeFileSync(join(h.b.home, LAYOUT.routingFile), JSON.stringify({ schema_version: 1, allow: ["mock/*", FAKE_NATIVE_MODEL, FAKE_CODEX_REF],
		rubric: [{ id: "anthropic-research", role: "planner", model: FAKE_NATIVE_MODEL, fallbacks: [FAKE_CODEX_REF, piModel] }] }));
	covered(h.b.home);
	id = (await h.job("research")).id;
	mkdirSync(join(h.b.home, paths.artifactDir(id)), { recursive: true });
	const ends = await h.run([step("cp_dispatch", { job_id: id, task: "Report what README.md says.", queue: false, when_ready: false }), h.awaitEnvelope(id)]);
	const end = ends.find((each) => each.toolName === "cp_dispatch");
	assert.notEqual(end?.isError, true, text(end));
	const record = h.record(id);
	assert.deepEqual([record?.worker.driver, record?.worker.model, record?.routing?.driver], ["claude", FAKE_NATIVE_MODEL, "claude"], JSON.stringify(record?.routing));
	assert.match(record?.routing?.driver_reason ?? "", /^auto: anthropic-research resolves to claude; effort /);
	assert.equal(existsSync(join(h.b.home, paths.envelopeFile(id))), true, "the Claude CLI job reported");
	assert.equal(h.b.provider.requests(script).length, 0, "a job reached the pi model");
});

// PC-3: Given pi's snapshot holds two OpenAI astras, two mini variants and an Anthropic astra, When the operator
// calls model_pick with only the human's quote, Then the newest bare OpenAI astra wins ("codex astra extra high", stray
// numbers ignored), versions beside the name narrow ("astra 7" fits none: refused), "astra mini" picks the mini, "use
// astra" (two providers) refuses; effort words name no model; with the Anthropic astra gone, "PR 910 on astra" picks.
test("PC-3: model_pick of \"codex astra extra high\" picks the newest astra at xhigh and runs on the Codex CLI; versions beside the name narrow, bare names beat variants, cross-provider names refuse, effort words never pick a model", { skip, timeout: 300_000 }, async (t) => {
	const h = await codexWorkerHome(t, { native: NATIVE });
	const ASTRA = "openai/gpt-6.2-astra", OLD_ASTRA = "openai/gpt-6-astra", MINI = "openai/gpt-6.2-astra-mini", OTHER_ASTRA = "anthropic/claude-5-astra";
	// Ties the bare astra on rank (both end in "astra"): only the fewer-extra-words preference picks the bare one.
	const MINI_FIRST = "openai/gpt-6.2-mini-astra";
	const OPUS = "anthropic/claude-opus-5-5";
	writeFileSync(join(h.b.home, LAYOUT.routingFile), JSON.stringify({ schema_version: 1, allow: ["mock/*", "openai/*", "anthropic/*"],
		rubric: [{ id: "openai-research", role: "planner", model: FAKE_CODEX_REF }] }));
	routeNamed(h.b.home, ["openai/gpt-6.1-sol", "openai/gpt-5.1-codex-max", OPUS]);
	covered(h.b.home);
	const snapshot = (models: string[]) => writeFileSync(join(h.b.home, LAYOUT.state, "model-windows.json"),
		JSON.stringify({ recorded_at: isoTimestamp(), windows: Object.fromEntries(models.map((model) => [model, 200_000])) }));
	snapshot([OLD_ASTRA, ASTRA, MINI, MINI_FIRST, OTHER_ASTRA]);
	const pick = (id: string, quote: string) => ({ kind: "tool_calls" as const, calls: [{ id, name: "cp_parent", args: { action: "model_pick", quote } }] });
	const said = ["codex astra extra high", "codex astra extra high for 2 jobs", "astra 6.2", "6.2 astra", "gpt-6 astra", "astra mini", "use astra",
		"opus max", "max", "astra 7", "PR 910 on astra"];
	const operatorModel = h.b.provider.addScript("pc3-operator", said.flatMap((quote, at) => [pick(`q${at}`, quote), { kind: "text" as const, text: "done" }]));
	h.b.agent.writeModels(h.b.provider);
	saveOperatorTarget({ home: h.b.home, mode: "multi", hostPid: 0, parentPid: 0 }, { PI_HOME: h.b.home });
	const op = startPiChild({ cwd: h.b.home, model: operatorModel, extensions: [CP_BRIDGE_EXTENSION], sessionDir: join(h.b.home, "operator-sessions"),
		env: { ...h.b.agent.env, PI_HOME: h.b.home, CP_HOME: h.b.home } });
	t.after(() => op.close());
	for (const [n, message] of said.entries()) {
		if (message === "PR 910 on astra") snapshot([OLD_ASTRA, ASTRA, MINI, MINI_FIRST]);
		await op.prompt(message);
		await waitFor(() => op.eventsOfType("agent_settled").length, (count) => count > n, { timeoutMs: 60_000, what: `operator turn ${n}` });
	}
	const picks = op.eventsOfType("tool_execution_end") as unknown as End[];
	const [astra, forJobs, after, before, oldVersion, mini, crossProvider, opusMax, max, unknownVersion, stray] = said.map((_, at) => picks.find((each) => each.toolCallId === `q${at}`));
	await op.close();
	for (const end of [astra, forJobs, after, before, oldVersion, mini, opusMax, stray]) assert.notEqual(end?.isError, true, text(end));
	for (const end of [astra, forJobs]) {
		assert.deepEqual([end?.result.details?.model, end?.result.details?.thinking, end?.result.details?.driver], [ASTRA, "xhigh", undefined]);
		assert.match(text(end), /runs on the Codex CLI \(the model's provider decides; no driver needed\)/);
	}
	assert.deepEqual([after, before, oldVersion, mini, stray].map((end) => end?.result.details?.model), [ASTRA, ASTRA, OLD_ASTRA, MINI, ASTRA]);
	assert.equal(crossProvider?.isError, true, text(crossProvider));
	assert.match(text(crossProvider), /is ambiguous: it fits /);
	for (const model of [OLD_ASTRA, ASTRA, OTHER_ASTRA]) assert.ok(text(crossProvider).includes(model), `${model} listed: ${text(crossProvider)}`);
	assert.deepEqual([opusMax?.result.details?.model, opusMax?.result.details?.thinking], [OPUS, "max"]);
	assert.equal(max?.isError, true, text(max));
	assert.match(text(max), /the quote names no model picp knows/);
	assert.equal(unknownVersion?.isError, true, text(unknownVersion));
	assert.match(text(unknownVersion), /the quote names version 7, which no candidate has: it fits /);
	for (const model of [OLD_ASTRA, ASTRA]) assert.ok(text(unknownVersion).includes(model), `${model} listed: ${text(unknownVersion)}`);
	const quotes = [astra, forJobs].map((end) => end?.result.details?.operator_quote as OperatorModelPickReference);
	assert.deepEqual(quotes.map((quote) => quote.version), [1, 1], "no driver: v1 proofs");
	const [first, second] = [await h.job(), await h.job()];
	h.setScript({ turns: [h.reporting(first.id), h.reporting(second.id)] });
	const dispatch = (id: string, quote: OperatorModelPickReference) => step("cp_dispatch", { job_id: id, task: "Report what README.md says.", model: ASTRA,
		thinking: "xhigh", operator_quote: quote, queue: false, when_ready: false });
	const ends = (await h.run([dispatch(first.id, quotes[0]!), h.awaitEnvelope(first.id), h.pause(2), step("cp_teardown", { job_id: first.id }),
		dispatch(second.id, quotes[1]!), h.awaitEnvelope(second.id)])).filter((end) => end.toolName === "cp_dispatch");
	for (const [end, job, quote] of [[ends[0], first, said[0]], [ends[1], second, said[1]]] as const) {
		assert.notEqual(end?.isError, true, text(end));
		const record = h.record(job.id);
		assert.deepEqual([record?.worker.driver, record?.worker.model, record?.routing?.driver, record?.routing?.thinking], ["codex", ASTRA, "codex", "xhigh"], JSON.stringify(record?.routing));
		assert.match(record?.routing?.driver_reason ?? "", /^auto: openai-research resolves to codex; override openai\/gpt-6\.2-astra; effort xhigh/);
		assert.equal(record?.routing?.operator_pick?.quote, quote);
	}
});
