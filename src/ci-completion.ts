import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteJson } from "./json-store.ts";

const file = (run: string) => join(run, "ci-completion.json");
const states = ["green", "failed", "pending", "no workflow run", "forge unreadable"] as const;

export function publishCiCompletion(run: string, pr: string, head: string, state: typeof states[number], identity = ""): void {
	atomicWriteJson(file(run), { pr, head, state, identity });
}

export function ciCompletion(run: string, pr: string | undefined, head: string): string | undefined {
	if (!pr || !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(pr) || !/^[a-f0-9]{40}$/.test(head) || !existsSync(file(run))) return;
	try {
		const row = JSON.parse(readFileSync(file(run), "utf8"));
		if (row.pr === pr && row.head === head && states.includes(row.state) && /^(?:[a-f0-9]{12})?$/.test(row.identity)) {
			return `CI observation: ${pr} on ${head}: ${row.state}${row.identity ? ` (run set ${row.identity})` : ""}.`;
		}
	} catch {
		return "CI observation unreadable.";
	}
}
