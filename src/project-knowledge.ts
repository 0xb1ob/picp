import { AGING_STALE_DAYS, PERISHABLE_STALE_DAYS, captureCandidate, daysBetween, parseLearnings, readMemoryFile, today } from "./memory.ts";
import { readCurationLog } from "./curation.ts";
import { contextTerms } from "./repo-map.ts";
import { SECRET_PATTERNS } from "./secret-patterns.ts";

const safe = (line: string) => !SECRET_PATTERNS.some(pattern => pattern.re.test(line)) && !/[\r\n\u2028\u2029]/.test(line);

/** Persist the source identity in the same atomic append as the candidate, including on replay after a crash. */
export function captureProposal(home: string, project: string, job: string, generation: number, lesson: string): string {
	const scope = {home, project};
	const prefix = `[${job}#${generation}] `;
	if (!safe(lesson) || !lesson.trim()) return "Project candidate declined (empty or sensitive)";
	try {
		const candidates = readMemoryFile(scope, "candidates") ?? "";
		if (!candidates.split("\n").some(row => row.slice(11).startsWith(prefix))) captureCandidate(scope, prefix + lesson.trim());
		return `Project candidate pending parent curation (cp_memory curate project=${project})`;
	} catch (error) {
		return `Project candidate unavailable (${(error as Error).name})`;
	}
}

/** Select only journaled promotions still present in this project's active file. */
export function projectHints(home: string, project: string, task: string): string {
	const scope = {home, project};
	try {
		const text = readMemoryFile(scope, "learnings");
		if (!text) return "";
		const promoted = new Set<string>();
		for (const event of readCurationLog(scope)) {
			if (event.action === "promote" && event.line && event.evidence) promoted.add(event.line);
			if (event.action === "retire" && event.line) promoted.delete(event.line);
		}
		const terms = contextTerms(task);
		const now = today();
		const lessons = [];
		for (const entry of parseLearnings(text)) {
			if (!promoted.has(entry.line) || !entry.since || !safe(entry.line)) continue;
			const age = daysBetween(entry.since, now);
			if (age === undefined || age < 0 || age >= (entry.tier === "perishable" ? PERISHABLE_STALE_DAYS : AGING_STALE_DAYS)) continue;
			const expiry = /; expires: ([^;]+)/.exec(entry.line)?.[1];
			if (expiry && (!/^\d{4}-\d{2}-\d{2}$/.test(expiry) || expiry <= now)) continue;
			const line = entry.line.split(" <!--")[0]!;
			const words = contextTerms(line.split("; evidence:")[0]!);
			const score = [...words].filter(term => terms.has(term)).length;
			if (score) lessons.push({score, line});
		}
		let result = "";
		for (const {line} of lessons.sort((a,b) => b.score - a.score).slice(0,3)) {
			if (Buffer.byteLength(result + line) < 1024) result += "\n" + line;
		}
		return result ? "\n\n## Project observations (advisory, verify against the checkout)" + result : "";
	} catch (error) {
		return `\n\nProject observations unavailable (${(error as Error).name}).`;
	}
}
