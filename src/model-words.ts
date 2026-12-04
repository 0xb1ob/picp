/**
 * cp-22tk: the model a human names in plain words ("astra", "sonnet 5.5", "openai/gpt-6.2-astra") and the effort
 * words beside it ("extra high" is xhigh). Catalog: data/routing.json's models, then pi's OpenAI and Anthropic ones.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { layoutForHome, type RoutingConfig, type ThinkingLevel } from "./contracts.ts";
import { routedModels } from "./routed-models.ts";
import { MODEL_WINDOWS_FILE } from "./viewer/context-usage.ts";

export interface PickCatalog { routed: readonly string[]; known: readonly string[] }

/** Vendor, CLI and effort words never single out a model: the CLI follows the provider, "max" is a thinking level. */
const GENERIC = new Set(["openai", "anthropic", "gpt", "claude", "codex", "cli", "pi", "model",
	"xhigh", "extra", "high", "medium", "low", "minimal", "max", "maximum", "thinking", "off"]);
const words = (text: string): string[] => text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
/** The quote's words, and which start or end a whitespace-separated term ("mock/x-2" is one term of three words). */
interface Quote { words: string[]; first: boolean[]; last: boolean[] }
function quoteOf(text: string): Quote {
	const quote: Quote = { words: [], first: [], last: [] };
	for (const term of text.split(/\s+/)) {
		const each = words(term);
		each.forEach((word, at) => { quote.words.push(word); quote.first.push(at === 0); quote.last.push(at === each.length - 1); });
	}
	return quote;
}

/** routing.json's models, plus the OpenAI and Anthropic models of pi's registry snapshot the parent records. */
export function pickCatalog(home: string, config: RoutingConfig | undefined): PickCatalog {
	let known: string[] = [];
	try {
		const file = join(home, layoutForHome("multi", home).state, MODEL_WINDOWS_FILE);
		known = Object.keys((JSON.parse(readFileSync(file, "utf8")) as { windows?: object }).windows ?? {}).filter((model) => /^(openai|anthropic)\//.test(model));
	} catch { /* no snapshot yet: routing.json's models only */ }
	return { routed: config ? routedModels(config) : [], known };
}

/** `whole`: the run starts at or before the id and ends at its last word; `tail`: it only ends there. */
interface Hit { model: string; start: number; end: number; whole: boolean; tail: boolean }
/** The whole id first, then a run ending the id, then the longest run; equal ranks are ambiguous. */
const rank = (hit: Hit): number => (hit.whole ? 2000 : hit.tail ? 1000 : 0) + (hit.end - hit.start);

/**
 * `model`'s best run of consecutive words in `quote`, spanning whole terms ("mock/x-2" never names mock/x): one
 * distinctive word, or its whole id.
 */
function hitOf(quote: Quote, model: string): Hit | undefined {
	const tokens = words(model);
	const vendor = words(model.slice(0, Math.max(0, model.indexOf("/")))).length;
	let best: Hit | undefined;
	for (let q = 0; q < quote.words.length; q++) {
		if (!quote.first[q]) continue;
		for (let m = 0; m < tokens.length; m++) {
			for (let n = 1; q + n <= quote.words.length && quote.words[q + n - 1] === tokens[m + n - 1]; n++) {
				const named = tokens.slice(Math.max(m, vendor), m + n).some((word) => !GENERIC.has(word) && !/^\d+$/.test(word));
				const whole = m <= vendor && m + n === tokens.length;
				if (!quote.last[q + n - 1] || (!named && !whole)) continue;
				const hit = { model, start: q, end: q + n, whole, tail: m + n === tokens.length };
				if (!best || rank(hit) > rank(best)) best = hit;
			}
		}
	}
	return best;
}

/** Whether `text` names `model` by some run of its words; the uniqueness check is `modelInWords`, at issue. */
export const wordsFitModel = (text: string, model: string): boolean => hitOf(quoteOf(text), model) !== undefined;

/** A CLI word narrows the candidates to the provider whose models that CLI runs. */
const CLI_PROVIDER: Readonly<Record<string, string>> = { codex: "openai", claude: "anthropic" };
const idWords = (model: string): string[] => words(model.slice(model.indexOf("/") + 1));
const isNumber = (word: string): boolean => /^\d+$/.test(word);
/** A model's family: its provider and the id's words that are not numbers (gpt-6-astra and gpt-6.2-astra are one). */
const familyOf = (model: string): string => `${model.slice(0, model.indexOf("/"))}/${idWords(model).filter((word) => !isNumber(word)).join("-")}`;
const versionOf = (model: string): number[] => idWords(model).filter(isNumber).map(Number);
const newer = (a: number[], b: number[]): number => {
	for (let at = 0; at < Math.max(a.length, b.length); at++) if ((a[at] ?? -1) !== (b[at] ?? -1)) return (a[at] ?? -1) - (b[at] ?? -1);
	return 0;
};
/** The version quoted right before or after `hit`'s words ("astra 6.2", "6.2 astra", "gpt-6 astra"), or "". */
function versionBeside(quote: Quote, hit: Hit): string {
	const run = (from: number, step: number): string[] => {
		const found: string[] = [];
		for (let at = from; at >= 0 && at < quote.words.length && isNumber(quote.words[at]!); at += step) found.push(quote.words[at]!);
		return step < 0 ? found.reverse() : found;
	};
	const before = run(hit.start - 1, -1);
	return (before.length ? before : run(hit.end, 1)).join(".");
}
/** Id words a quote leaves unnamed: not quoted, not a number, not a vendor word (astra-mini has "mini" for "astra"). */
const extraWords = (quote: Quote, model: string): number =>
	idWords(model).filter((word) => !isNumber(word) && !GENERIC.has(word) && !quote.words.includes(word)).length;

/**
 * The one catalog model `text` names, or why not. A CLI word narrows to its provider; a version beside the name narrows
 * to it, and refuses when no candidate has it. Within one provider the id with no extra words wins, then the newest
 * version of one family. Any other tie, a second provider or family, or two models named apart refuses.
 */
export function modelInWords(text: string, catalog: PickCatalog): { model: string } | { refusal: string } {
	const quote = quoteOf(text);
	const providers = [...new Set(quote.words.flatMap((word) => CLI_PROVIDER[word] ?? []))];
	const provided = [...new Set([...catalog.routed, ...catalog.known])].flatMap((model) => hitOf(quote, model) ?? [])
		.filter((hit) => providers.length !== 1 || hit.model.startsWith(`${providers[0]}/`));
	const list = (each: readonly Hit[]) => each.map((hit) => hit.model).join(", ");
	const claims = provided.filter((hit) => versionBeside(quote, hit) !== "");
	const fits = (hit: Hit) => [versionOf(hit.model).join("."), ""].includes(versionBeside(quote, hit));
	// A version beside the name is a claim: one no candidate has refuses, never the newest instead.
	if (claims.length && !provided.some(fits)) return { refusal: `names version ${versionBeside(quote, claims[0]!)}, which no candidate has: it fits ${list(claims)}; name one of them` };
	const hits = provided.filter(fits).sort((a, b) => rank(b) - rank(a));
	if (!hits[0]) return { refusal: `names no model picp knows${providers.length === 1 ? ` from provider ${providers[0]}` : ""}; name one of: ${catalog.routed.join(", ") || "(no routed model)"}` };
	const top = hits.filter((hit) => rank(hit) === rank(hits[0]!));
	const providerOf = (hit: Hit) => hit.model.slice(0, hit.model.indexOf("/"));
	const fewest = (hit: Hit) => Math.min(...top.filter((each) => providerOf(each) === providerOf(hit)).map((each) => extraWords(quote, each.model)));
	const tied = top.filter((hit) => extraWords(quote, hit.model) === fewest(hit));
	if (new Set(tied.map((hit) => familyOf(hit.model))).size > 1) return { refusal: `is ambiguous: it fits ${list(tied)}; name one of them` };
	const best = tied.reduce((pick, hit) => (newer(versionOf(hit.model), versionOf(pick.model)) > 0 ? hit : pick));
	const apart = hits.filter((hit) => hit.end <= best.start || hit.start >= best.end);
	if (apart.length) return { refusal: `names more than one model (${list([best, ...apart])}); quote only the one to use` };
	return { model: best.model };
}

/** The thinking level `text` names beside `model` ("extra high" or "xhigh" is xhigh), none, or why not. */
export function effortInWords(text: string, model: string): { thinking?: ThinkingLevel; refusal?: string } {
	const own = new Set(words(model));
	const quote = words(text);
	const found = new Set<ThinkingLevel>();
	quote.forEach((word, at) => {
		const prev = quote[at - 1], next = quote[at + 1];
		if (own.has(word)) return;
		if (word === "xhigh" || (word === "high" && (prev === "extra" || prev === "x"))) found.add("xhigh");
		else if (word === "max" || word === "maximum") found.add("max");
		else if (word === "high" || word === "medium" || word === "low" || word === "minimal") found.add(word);
		else if ((word === "off" && (prev === "thinking" || next === "thinking")) || (word === "thinking" && prev === "no")) found.add("off");
	});
	if (found.size > 1) return { refusal: `names more than one thinking level (${[...found].join(", ")})` };
	const [thinking] = found;
	return thinking ? { thinking } : {};
}
