/** The revive ref is temporary. These immutable pins keep accepted generations readable after teardown. */
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { paths, type FleetRecord } from "./contracts.ts";
import { atomicWriteJson } from "./json-store.ts";
import { ProjectRegistry } from "./projects.ts";
import type { CodeCheckpoint } from "./viewer/api-types.ts";

type Stage = CodeCheckpoint["stage"];
interface History {
	job: string;
	project: string;
	dispatch: string;
	entries: CodeCheckpoint[];
	pending?: { generation: number; stage: Stage };
}
const file = (home: string, job: string) => join(home, paths.runDir(job), "checkpoints.json");
const exec = promisify(execFile);
const git = (cwd: string, args: string[]) => exec("git", ["-c", "core.hooksPath=/dev/null", ...args], {
	cwd, timeout: 5000, env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
});
const unavailable = (error: unknown) => ({ error: `checkpoint history unavailable: ${(error as Error).message}` });

function history(home: string, record: FleetRecord): History {
	const { job_id: job, project, dispatched_at: dispatch } = record;
	try {
		const stored = JSON.parse(readFileSync(file(home, job), "utf8")) as History;
		if (stored.job !== job || stored.project !== project || !Array.isArray(stored.entries)) throw new Error("invalid checkpoint history");
		if (stored.dispatch === dispatch) return stored;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	return { job, project, dispatch, entries: [] };
}

/** Persist before delivery so even an immediate report has a cause. No classification from worker prose. */
export function noteNextGeneration(home: string, record: FleetRecord, generation: number, repair?: "review" | "ci" | "conflict"): void {
	const data = history(home, record);
	const stage = repair === "ci" ? "ci_fix" : repair === "conflict" ? "conflict_fix" : repair ? "review_repair" : "follow_up";
	data.pending = { generation, stage };
	atomicWriteJson(file(home, record.job_id), data);
}

/** Pin while the lease is held. Publish to readers only after the corresponding fleet mutation succeeds. */
export async function pinGeneration(home: string, record: FleetRecord, generation: number, reported?: string) {
	try {
		const data = history(home, record);
		const previous = data.entries.find((entry) => entry.generation === generation);
		if (previous) return () => previous;
		const stage = generation === 0 ? "dispatch" : data.pending?.generation === generation ? data.pending.stage
			: generation === 1 ? "implementation" : "follow_up";
		const ref = `refs/cp-history/${record.job_id}/${Date.parse(data.dispatch)}/g${generation}`;
		const entry: CodeCheckpoint = { generation, stage, sha: null, ref, unavailable: null };
		try {
			const clone = new ProjectRegistry({ home }).assertCanonicalClone(record.project);
			const { stdout } = await git(record.worktree, ["rev-parse", "--verify", "HEAD^{commit}"]);
			const sha = stdout.trim();
			if (!/^[a-f0-9]{40}$/.test(sha) || (reported !== undefined && reported !== sha)) {
				entry.unavailable = "recorded commit differs from checkout HEAD";
			} else {
				try { await git(clone, ["update-ref", ref, sha, "0".repeat(40)]); }
				catch (error) {
					// A crash can leave an unpublished pin. Reuse it only for the very same commit.
					if ((await git(clone, ["show-ref", "--verify", "--hash", ref])).stdout.trim() !== sha) throw error;
				}
				entry.sha = sha;
			}
		} catch {
			entry.unavailable = "could not pin commit in the registered clone";
		}
		data.entries.push(entry);
		delete data.pending;
		return () => {
			try {
				atomicWriteJson(file(home, record.job_id), data);
				return entry;
			} catch (error) {
				return unavailable(error);
			}
		};
	} catch (error) {
		return () => unavailable(error);
	}
}
