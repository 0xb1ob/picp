/**
 * Ponytail (vendor/ponytail, pinned in its pin.json) at level full for every worker; docs/native-drivers.md.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const PONYTAIL_LEVEL = "full";
/** Upstream's own default-level variable, so any Ponytail code the CLI child meets resolves the same level. */
export const PONYTAIL_ENV = { PONYTAIL_DEFAULT_MODE: PONYTAIL_LEVEL } as const;
const VENDOR = new URL("../../vendor/ponytail/", import.meta.url);
const OTHER_LEVEL = /^(?:\|\s*\*\*(lite|full|ultra)\*\*\s*\||-\s*(lite|full|ultra):\s*")/i;

/**
 * The ruleset upstream's SessionStart hook injects at `full`: SKILL.md without frontmatter and other levels' rows.
 * Throws when the vendored SKILL.md no longer matches its pinned sha256, so no worker runs an unreviewed copy.
 */
export function ponytailRuleset(): string {
	const pin = JSON.parse(readFileSync(new URL("pin.json", VENDOR), "utf8")) as { commit: string; files: Array<{ local: string; sha256: string }> };
	const file = new URL("SKILL.md", VENDOR);
	const body = readFileSync(file, "utf8");
	const pinned = pin.files.find((entry) => entry.local === "vendor/ponytail/SKILL.md")?.sha256;
	if (createHash("sha256").update(body).digest("hex") !== pinned) {
		throw new Error(`${fileURLToPath(file)} does not match its sha256 in vendor/ponytail/pin.json; re-vendor it (docs/native-drivers.md, Ponytail)`);
	}
	const rules = body
		.replace(/^---[\s\S]*?---\s*/, "")
		.split(/\r?\n/)
		.filter((line) => {
			const level = line.match(OTHER_LEVEL);
			return level === null || (level[1] ?? level[2])?.toLowerCase() === PONYTAIL_LEVEL;
		});
	return [
		`PONYTAIL MODE ACTIVE — level: ${PONYTAIL_LEVEL}`,
		`picp loads Ponytail (DietrichGebert/ponytail@${pin.commit}) for every worker; where it conflicts with your role contract or brief, the contract wins.`,
		"",
		rules.join("\n").trimEnd(),
	].join("\n");
}

/** A role contract with the ruleset appended; throws on a pin mismatch, so the worker never starts. */
export const withPonytail = (contract: string): string => `${contract.trimEnd()}\n\n${ponytailRuleset()}\n`;
