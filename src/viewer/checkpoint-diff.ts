/** Read a job's accepted snapshots without interpreting caller-supplied paths or git revisions. */
import { join } from "node:path";
import type { CheckpointDiffResponse, CodeCheckpoint } from "./api-types.ts";
import { projectRoot, safePatch } from "./explorer.ts";
import { runGit, SHA } from "./git-read.ts";
import { DIFF_MAX_BYTES } from "./job-diff.ts";
import { fleetJobs, isSafeId, readObject, resolveStateDir, type ViewerState } from "./sessions.ts";

const stages = new Set(["dispatch", "implementation", "review_repair", "ci_fix", "conflict_fix", "follow_up"]);

function history(state: ViewerState, id: string, project: string, dispatch: string): CodeCheckpoint[] {
	const data = readObject(join(state.stateDir, "runs", id, "checkpoints.json"));
	if (!data || data.job !== id || data.project !== project || data.dispatch !== dispatch || !Array.isArray(data.entries)) return [];
	const entries: CodeCheckpoint[] = [];
	for (const row of data.entries) {
		const generation = row?.generation;
		if (!Number.isSafeInteger(generation) || generation < 0 || !stages.has(row.stage)) return [];
		const ref = `refs/cp-history/${id}/${Date.parse(dispatch)}/g${generation}`;
		if (row.ref !== ref || (row.sha !== null && (typeof row.sha !== "string" || !SHA.test(row.sha)))) return [];
		entries.push({ generation, stage: row.stage, ref, sha: row.sha, unavailable: row.sha ? null : "commit could not be pinned" });
	}
	return entries;
}

type Response = { status: number; body: CheckpointDiffResponse | { error: string } };

export async function checkpointDiff(state: ViewerState, query: URLSearchParams): Promise<Response> {
	const raw = query.get("generation");
	if ([...query.keys()].some((key) => key !== "id" && key !== "generation")
		|| query.getAll("id").length !== 1 || query.getAll("generation").length > 1 || (raw !== null && !/^[1-9]\d{0,8}$/.test(raw))) {
		return { status: 400, body: { error: "expected one job id and an optional positive generation number" } };
	}
	const id = query.get("id")!;
	const job = isSafeId(id) && fleetJobs(state).find((entry) => entry.job_id === id);
	if (!job || typeof job.project !== "string") return { status: 404, body: { error: "no such job" } };
	const generation = raw === null ? null : Number(raw);
	const checkpoints = history(state, id, job.project, String(job.dispatched_at));
	const body: CheckpointDiffResponse = {
		job_id: id, checkpoints, generation, base: null, head: null, unavailable: null, truncated: false, text: "",
	};
	if (generation === null) return { status: 200, body };
	const unavailable = (reason: string) => ({ status: 200, body: { ...body, unavailable: reason } });
	const before = checkpoints.find((row) => row.generation === generation - 1);
	const after = checkpoints.find((row) => row.generation === generation);
	if (!before || !after) return unavailable("missing checkpoint for this generation or its predecessor");
	body.base = before.sha;
	body.head = after.sha;
	if (!body.base || !body.head) return unavailable("a commit could not be pinned");
	const root = projectRoot(state, job.project);
	if (!root) return unavailable("project clone unavailable");
	const pins = await runGit(root, ["for-each-ref", "--format=%(refname) %(objectname)", before.ref, after.ref]);
	const refs = pins.stdout.split("\n");
	if (!pins.ok || pins.truncated || ![before, after].every((row) => refs.includes(`${row.ref} ${row.sha}`))) {
		return unavailable("checkpoint ref missing or changed");
	}
	const patch = await safePatch(root, "diff", `${body.base}..${body.head}`, { maxBytes: DIFF_MAX_BYTES });
	if (!patch.ok) return unavailable(`git could not read the pinned commits: ${patch.reason ?? "unknown"}`);
	return { status: 200, body: { ...body, truncated: patch.truncated, text: patch.stdout } };
}

export async function watchCheckpoints(home: string, id: string, generation: number | "list"): Promise<string> {
	const query = new URLSearchParams({ id });
	if (generation !== "list") query.set("generation", String(generation));
	const { body } = await checkpointDiff({ home, stateDir: resolveStateDir(home) }, query);
	if ("error" in body) throw new Error(body.error);
	if (generation === "list") {
		if (!body.checkpoints.length) return `${id} · no recorded code checkpoints`;
		return [`${id} · code checkpoints · /watch ${id} --diff N`, ...body.checkpoints.map((row) =>
			`${row.generation} · ${row.stage} · ${row.sha ?? row.unavailable}`)].join("\n");
	}
	if (body.unavailable) return `${id} · diff unavailable · ${body.unavailable}`;
	const patch = body.text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "�");
	return `${id} · generation ${generation} · ${body.base}..${body.head}${body.truncated ? " · truncated" : ""}\n${patch || "No changes"}`;
}
