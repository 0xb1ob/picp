/** Display names for known model ids (provider stripped); any other id shows as recorded. */
const MODEL_NAMES: Record<string, string> = { "claude-opus-5-5": "Opus 5.5", "claude-sonnet-5-5": "Sonnet 5.5" };

/**
 * `Opus 5.5 · high`: the display name, `model unknown` when unrecorded, and the thinking level only when known.
 * Pure: the server subtitle and the client cards share it.
 */
export function modelText(usage: { model?: string | null | undefined; thinking?: string | null | undefined }): string {
	const id = usage.model ? usage.model.slice(usage.model.indexOf("/") + 1) : null;
	return [id ? MODEL_NAMES[id] ?? id : "model unknown", usage.thinking].filter(Boolean).join(" · ");
}
