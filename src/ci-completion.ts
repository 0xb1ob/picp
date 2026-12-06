import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { normalizeBaseUrl, parseChangeRequestUrl } from "./forge-url.ts";
import { atomicWriteJson } from "./json-store.ts";

const file = (run: string) => join(run, "ci-completion.json");
const states = ["green", "failed", "pending", "no workflow run", "forge unreadable"] as const;

type State = typeof states[number];
interface Row { pr: string; head: string | null; state: State; identity: string }

function read(run: string): Row & { completed?: Row[] } {
	return JSON.parse(readFileSync(file(run), "utf8"));
}

export function publishCiCompletion(run: string, pr: string, head: string | null, state: State, identity = ""): void {
	const row = { pr, head, state, identity };
	let completed: Row[] = [];
	try {
		const prior = read(run);
		const rows = prior.completed ?? [prior];
		if (Array.isArray(rows)) completed = rows.filter(r => r && ["green", "failed"].includes(r.state) && typeof r.pr === "string" && typeof r.head === "string" && typeof r.identity === "string").slice(-32);
	} catch {
		// A missing or damaged cache has no history; the current observation still stands.
	}
	const history = state === "green" || state === "failed"
		? [...completed.filter(r => r.pr !== pr || r.head !== head || r.identity !== identity), row].slice(-32) : completed;
	try {
		atomicWriteJson(file(run), { ...row, completed: history });
	} catch (error) {
		console.warn(`ci-watch: receipt not persisted (${(error as NodeJS.ErrnoException).code ?? "write failed"}); continuing watch`);
	}
}

export function ciCompletion(run: string, pr: string | undefined, head: string): string | undefined {
	if (!pr || !/^[a-f0-9]{40}$/.test(head) || !existsSync(file(run))) return;
	if (!parseChangeRequestUrl(pr) && !(normalizeBaseUrl(pr) === pr && /^\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*$/.test(new URL(pr).pathname))) return;
	try {
		const row = read(run);
		const matches = (r: Row) => r.pr === pr && r.head === head && states.includes(r.state) && /^(?:[a-f0-9]{12})?$/.test(r.identity);
		const describe = (r: Row) => `${pr} on ${head}: ${r.state}${r.identity ? ` (run set ${r.identity})` : ""}.`;
		const lines = matches(row) ? [`CI observation: ${describe(row)}`] : [];
		if (row.pr === pr && row.head === null && row.state === "forge unreadable") lines.push(`CI refresh for ${pr}: forge unreadable; head not verified.`);
		for (const r of row.completed ?? []) {
			if (matches(r) && !(matches(row) && row.identity === r.identity && row.state === r.state)) lines.push(`Earlier completion: ${describe(r)}`);
		}
		return lines.join("\n") || undefined;
	} catch {
		return "CI observation unreadable.";
	}
}
