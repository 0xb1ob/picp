/** `cp_parent model_pick` (R1 D2): issue a one-job model pick proof from the operator's own session entry. */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { configureLayout, type Mode, type RoutingConfig } from "../../src/contracts.ts";
import { CpBridgeError } from "../../src/cp-bridge.ts";
import { nativeDriverSpec, providerCli } from "../../src/drivers/registry.ts";
import { effortInWords, modelInWords, pickCatalog } from "../../src/model-words.ts";
import { issueOperatorPick } from "../../src/operator-model-pick.ts";
import { loadRoutingConfig } from "../../src/routing.ts";

interface ModelPickParams { model?: string; quote?: string; source_entry_id?: string; control_id?: string; job_id?: string; driver?: string }

/** The tool text and details; refusals throw, so the bridge returns them as errors. cp-22tk: `model` may be any
 * unambiguous name, or omitted for the one the quote names; the CLI follows the model's provider. */
export function modelPick(params: ModelPickParams, ctx: ExtensionContext, target: { home: string; mode: Mode }): [string, Record<string, unknown>] {
	if (!params.quote) throw new CpBridgeError("cp_parent model_pick needs quote (the human's own words naming the model); model is optional");
	configureLayout(target.mode, target.home);
	let config: RoutingConfig | undefined;
	try { config = loadRoutingConfig(target.home); } catch { /* the registry snapshot still names models */ }
	const catalog = pickCatalog(target.home, config);
	const named = params.model?.includes("/") ? { model: params.model } : modelInWords(params.model ?? params.quote, catalog);
	if (!("model" in named)) throw new CpBridgeError(`cp_parent model_pick: ${params.model ? `"${params.model}"` : "the quote"} ${named.refusal}; no proof was written`);
	const { model } = named;
	const effort = effortInWords(params.quote, model);
	if (effort.refusal) throw new CpBridgeError(`cp_parent model_pick: the quote ${effort.refusal}; no proof was written`);
	const { reference } = issueOperatorPick({
		home: target.home, sessionFile: ctx.sessionManager.getSessionFile(), entries: ctx.sessionManager.getBranch(),
		model, quote: params.quote, catalog,
		...(params.source_entry_id ? { entryId: params.source_entry_id } : {}),
		...(params.job_id ? { jobId: params.job_id } : {}), ...(params.control_id ? { controlId: params.control_id } : {}),
		...(params.driver ? { driver: params.driver as "pi" | "claude" | "codex" } : {}),
	});
	const relay = [`model ${model}`, ...(effort.thinking ? [`thinking ${effort.thinking}`] : []), ...(params.driver ? [`driver ${params.driver}`] : [])].join(", ");
	const cli = providerCli(model);
	return [
		`operator_quote: ${JSON.stringify(reference)}\n` +
			`Relay it verbatim with ${relay} on the parent's cp_dispatch (cp_parent send); ` +
			(cli && !params.driver ? `it runs on the ${nativeDriverSpec(cli).label} (the model's provider decides; no driver needed). ` : "") +
			"It is honoured once, for one job only, and never becomes a routing default.",
		{ operator_quote: reference, model, ...(effort.thinking ? { thinking: effort.thinking } : {}), ...(params.driver ? { driver: params.driver } : {}) },
	];
}
