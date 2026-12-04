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

/** The one catalog model `text` names, or why not (none, a tie, or two models named apart). */
export function modelInWords(text: string, catalog: PickCatalog): { model: string } | { refusal: string } {
	const quote = quoteOf(text);
	const hits = [...new Set([...catalog.routed, ...catalog.known])]
		.flatMap((model) => hitOf(quote, model) ?? []).sort((a, b) => rank(b) - rank(a));
	const list = (each: readonly Hit[]) => each.map((hit) => hit.model).join(", ");
	const best = hits[0];
	if (!best) return { refusal: `names no model picp knows; name one of: ${catalog.routed.join(", ") || "(no routed model)"}` };
	const tied = hits.filter((hit) => rank(hit) === rank(best));
	if (tied.length > 1) return { refusal: `is ambiguous: it fits ${list(tied)}; name one of them` };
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
