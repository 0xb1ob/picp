/**
 * Watch `origin/main`'s own CI; a red main pauses `cp_integrate` (pi-command-post-k52).
 *
 * #325 merged and main went red with nobody told: the CI watch (`src/ci-watch.ts`)
 * covers held PR heads only. This module is the missing half, per the settled spec
 * (operator/tasks/k52-main-ci-watch.md):
 *
 * - **Set** on the first red CI conclusion for the current tip, where the tip is
 *   `git rev-parse origin/main` after `git fetch origin main` — never `runs[0]`.
 * - **Clear** only on a green conclusion for that same tip; green on an older sha
 *   never clears.
 * - **Exception while red:** only the PR the parent designated (`state/main-ci-fix.json`), with a pushed
 *   head containing `origin/main` and green CI on that head, still merges (the fix-forward).
 * - **Per project; fail open, but log.** A missing or unreadable `state/main-ci.json`
 *   never blocks a merge, and the tick never overwrites an unreadable file.
 *
 * cp-oc0m: only **this machine's own runs in mandated projects** count —
 * - the tick watches only projects an **active** mandate names (`isActive`:
 *   status active, unexpired); any other project gets no git/gh command at all;
 * - a run counts only when its `triggering_actor` is this machine's gh login
 *   (`gh api user --jq .login`, once per process); `event: dynamic` runs
 *   (Dependabot Updates) and every other user's or bot's run are ignored;
 * - a row records the `login` it was latched for; `cp_integrate` enforces only an
 *   own row in a mandated project, and an unreadable login fails open (logged).
 *
 * A row in `state/main-ci.json` exists iff that project's main is latched red. The
 * CI-watch tick (`surfaceCi`) writes the latch; `cp_integrate designate_main_fix` writes only `main-ci-fix.json`. Wakes
 * are transition-only: one on red, one on green again, one when a foreign or
 * pre-cp-oc0m row is released. Plus one green wake per sha this machine merged, tip or not, deduped in
 * `state/main-ci.json` `green_woken` and naming its workflow.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Static, Type } from "typebox";
import { IsoTimestampSchema, isoTimestamp, LAYOUT, type Mandate, SCHEMA_VERSION, validate } from "./contracts.ts";
import { atomicWriteJson, canonicalDir } from "./json-store.ts";
import { isActive } from "./mandate-accounting.ts";
import { ACTIONS_CI_TIMEOUT_MS, type ActionsRun, readActionsCi, retryTransientRead } from "./actions-ci.ts";
import { type CiRun, type CommandRunner, evaluateMergeAskCi, MERGE_ASK_QUERY_TIMEOUT_MS, readCiForHead, runCommand, shaMatches } from "./merge-ask.ts";
import type { CommandRunner as StatusRunner } from "./merges.ts";
import { CiRerunStore, maybeRerunInfra } from "./ci-infra-rerun.ts";
import { ghCiUnwatched } from "./forge-runtime.ts";
import { parseChangeRequestUrl } from "./forge-url.ts";

const MainCiEntrySchema = Type.Object(
	{
		project: Type.String({ minLength: 1, maxLength: 200 }),
		red_since_sha: Type.String({ pattern: "^[0-9a-f]{7,64}$" }),
		red_since_at: IsoTimestampSchema,
		workflow: Type.Optional(Type.String({ maxLength: 200 })),
		failing: Type.Optional(Type.String({ maxLength: 300 })),
		/** cp-oc0m: the gh login whose own run latched this row; absent on rows written before. */
		login: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
	},
	{ additionalProperties: false },
);
export type MainCiEntry = Static<typeof MainCiEntrySchema>;
/** `state/main-ci-fix.json` row: the parent's fix PR, bound to its latch; old binaries never read it. */
const MainCiFixSchema = Type.Object(
	{
		project: Type.String({ minLength: 1, maxLength: 200 }),
		login: Type.String({ minLength: 1, maxLength: 100 }),
		red_since_sha: Type.String({ pattern: "^[0-9a-f]{7,64}$" }),
		red_since_at: IsoTimestampSchema,
		fix_pr_url: Type.String({ minLength: 1, maxLength: 500 }),
	},
	{ additionalProperties: false },
);
type MainCiFix = Static<typeof MainCiFixSchema>;
const MainCiFixFileSchema = Type.Object({ schema_version: Type.Integer({ minimum: 1 }), updated_at: IsoTimestampSchema, fixes: Type.Array(MainCiFixSchema) }, { additionalProperties: false });
type MainCiFixFile = Static<typeof MainCiFixFileSchema>;
/** A merged sha whose green main CI already woke the operator: the one-wake-per-sha dedupe. */
const GreenWokenSchema = Type.Object({ project: Type.String({ minLength: 1, maxLength: 200 }), sha: Type.String({ pattern: "^[0-9a-f]{7,64}$" }) }, { additionalProperties: false });
const GREEN_WOKEN_KEEP = 100;
/** The newest merged shas a tick re-reads for a green wake; an older unwoken one is dropped, never chased. */
const MERGED_LOOKBACK = 5;
const MainCiFileSchema = Type.Object(
	{ schema_version: Type.Integer({ minimum: 1 }), updated_at: IsoTimestampSchema, projects: Type.Array(MainCiEntrySchema), green_woken: Type.Optional(Type.Array(GreenWokenSchema)), green_seeded: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 200 }))) },
	{ additionalProperties: false },
);
export type MainCiFile = Static<typeof MainCiFileSchema>;

export class MainCiError extends Error {}

export function mainCiFile(home: string): string {
	return join(canonicalDir(home), LAYOUT.state, "main-ci.json");
}

/** `state/main-ci.json`: one row per project whose main is latched red, plus the merged shas already woken green. */
export class MainCiStore {
	readonly file: string;
	readonly fixFile: string;
	readonly #now: () => Date;

	constructor(options: { home: string; now?: () => Date }) {
		this.file = mainCiFile(options.home);
		this.fixFile = join(canonicalDir(options.home), LAYOUT.state, "main-ci-fix.json");
		this.#now = options.now ?? (() => new Date());
	}

	/** A missing file is ok and empty; anything unparsable or off-schema is `ok: false`. */
	read(): { ok: true; file: MainCiFile } | { ok: false; error: string } {
		if (!existsSync(this.file)) return { ok: true, file: { schema_version: SCHEMA_VERSION, updated_at: isoTimestamp(this.#now()), projects: [] } };
		let raw: unknown;
		try {
			raw = JSON.parse(readFileSync(this.file, "utf8"));
		} catch (error) {
			return { ok: false, error: `state/main-ci.json unreadable (${(error as Error).message.slice(0, 200)})` };
		}
		const parsed = validate<MainCiFile>(MainCiFileSchema, raw);
		if (!parsed.ok) return { ok: false, error: `state/main-ci.json unreadable (schema: ${parsed.errors.join("; ").slice(0, 200)})` };
		return { ok: true, file: parsed.value };
	}

	/** The latch row, or `undefined` when not latched or the file is unreadable. */
	entry(project: string): MainCiEntry | undefined {
		const read = this.read();
		return read.ok ? read.file.projects.find((row) => row.project === project) : undefined;
	}

	/** Set the latch. A no-op when already set for the same login: `red_since_*` never resets. A row for another (or no) login is replaced. */
	setRed(project: string, sha: string, extra: { workflow?: string; failing?: string; login?: string } = {}): void {
		const { projects: rows, woken, seeded } = this.#state();
		const existing = rows.find((row) => row.project === project);
		if (existing && sameLogin(existing.login, extra.login)) return;
		const row: MainCiEntry = {
			project,
			red_since_sha: sha.trim().toLowerCase(),
			red_since_at: isoTimestamp(this.#now()),
			...(extra.workflow ? { workflow: extra.workflow.slice(0, 200) } : {}),
			...(extra.failing ? { failing: extra.failing.slice(0, 300) } : {}),
			...(extra.login ? { login: extra.login } : {}),
		};
		this.#write([...rows.filter((entry) => entry.project !== project), row], woken, seeded);
	}

	/** `state/main-ci-fix.json`; a missing file is no designation, anything off-schema is `ok: false`. */
	readFixes(): { ok: true; fixes: MainCiFix[] } | { ok: false; error: string } {
		if (!existsSync(this.fixFile)) return { ok: true, fixes: [] };
		try {
			const parsed = validate<MainCiFixFile>(MainCiFixFileSchema, JSON.parse(readFileSync(this.fixFile, "utf8")));
			return parsed.ok ? { ok: true, fixes: parsed.value.fixes } : { ok: false, error: `state/main-ci-fix.json unreadable (schema: ${parsed.errors.join("; ").slice(0, 200)})` };
		} catch (error) {
			return { ok: false, error: `state/main-ci-fix.json unreadable (${(error as Error).message.slice(0, 200)})` };
		}
	}

	/** Parent-only: select the own red row's one fix PR, replacing any earlier one. Throws when there is no such row. */
	designateFix(project: string, login: string, prUrl: string): MainCiEntry {
		const url = prUrl.trim();
		if (parseChangeRequestUrl(url)?.kind !== "github") throw new MainCiError(`${url.slice(0, 200)} is not a GitHub pull request url`);
		const row = this.#state().projects.find((entry) => entry.project === project);
		if (!row) throw new MainCiError(`main of ${project} is not latched red; there is nothing to designate a fix for`);
		if (row.login === undefined || !sameLogin(row.login, login)) throw new MainCiError(`main of ${project} is latched ${row.login ? `for ${row.login}` : "before own-run filtering"}, not ${login}; no fix designated`);
		const read = this.readFixes();
		if (!read.ok) throw new MainCiError(`${read.error}; not overwritten — fix or delete ${this.fixFile}`);
		if (fixOf(row, read.fixes) === url) return row;
		const fix: MainCiFix = { project, login: row.login, red_since_sha: row.red_since_sha, red_since_at: row.red_since_at, fix_pr_url: url };
		const file = { schema_version: SCHEMA_VERSION, updated_at: isoTimestamp(this.#now()), fixes: [...read.fixes.filter((entry) => entry.project !== project), fix] };
		const parsed = validate<MainCiFixFile>(MainCiFixFileSchema, file);
		if (!parsed.ok) throw new MainCiError(`refusing to write an invalid main-ci-fix.json: ${parsed.errors.join("; ")}`);
		atomicWriteJson(this.fixFile, parsed.value);
		return row;
	}

	/** The designated fix url of `project`'s current latch row, if any. */
	fixFor(project: string): string | undefined {
		const row = this.entry(project);
		const read = this.readFixes();
		return row && read.ok ? fixOf(row, read.fixes) : undefined;
	}

	/** Clear the latch. A no-op when it was not set. */
	clear(project: string): void {
		const { projects: rows, woken, seeded } = this.#state();
		if (!rows.some((row) => row.project === project)) return;
		this.#write(rows.filter((row) => row.project !== project), woken, seeded);
	}

	/** Whether `sha`'s green main CI already woke the operator for `project`. */
	greenWoken(project: string, sha: string): boolean {
		const read = this.read();
		return !read.ok || (read.file.green_woken ?? []).some((row) => row.project === project && row.sha === sha.toLowerCase());
	}

	/** Record the green wake; the newest `GREEN_WOKEN_KEEP` shas are kept. */
	markGreenWoken(project: string, sha: string): void {
		const { projects, woken, seeded } = this.#state();
		this.#write(projects, [...woken, { project, sha: sha.toLowerCase() }].slice(-GREEN_WOKEN_KEEP), seeded);
	}

	/** Once per project: shas merged before the green wake existed count as woken, so an upgrade sends no burst. */
	seedGreenWoken(project: string, shas: readonly string[]): void {
		const { projects, woken, seeded } = this.#state();
		if (seeded.includes(project)) return;
		const old = shas.map((sha) => ({ project, sha: sha.toLowerCase() })).filter((row) => !woken.some((w) => w.project === project && w.sha === row.sha));
		this.#write(projects, [...old, ...woken].slice(-GREEN_WOKEN_KEEP), [...seeded, project]);
	}

	/** Never overwrite an unreadable file: that would drop other projects' rows and re-fire their wakes. */
	#state(): { projects: MainCiEntry[]; woken: Array<{ project: string; sha: string }>; seeded: string[] } {
		const read = this.read();
		if (!read.ok) throw new MainCiError(`${read.error}; not overwritten — fix or delete ${this.file}`);
		return { projects: read.file.projects, woken: read.file.green_woken ?? [], seeded: read.file.green_seeded ?? [] };
	}

	#write(projects: MainCiEntry[], woken: Array<{ project: string; sha: string }>, seeded: string[]): void {
		const file = { schema_version: SCHEMA_VERSION, updated_at: isoTimestamp(this.#now()), projects, ...(woken.length ? { green_woken: woken } : {}), ...(seeded.length ? { green_seeded: seeded } : {}) };
		const parsed = validate<MainCiFile>(MainCiFileSchema, file);
		if (!parsed.ok) throw new MainCiError(`refusing to write an invalid main-ci.json: ${parsed.errors.join("; ")}`);
		atomicWriteJson(this.file, parsed.value);
	}
}

/** One red or green transition for one project. */
export interface MainCiObservation {
	project: string;
	event: "main_ci_failed" | "main_ci_green" | "main_ci_merged_green" | "main_ci_released" | "main_ci_rerun";
	sha: string;
	reason: string;
	workflow?: string;
	failing?: string;
}

/** Case-insensitive; two absent logins are the same (a pre-cp-oc0m row set twice). */
function sameLogin(a: string | undefined, b: string | undefined): boolean {
	return (a ?? "").toLowerCase() === (b ?? "").toLowerCase();
}

/** A fix counts only for the latch it was set on: a cleared, replaced or other-login row starts unselected. */
function fixOf(row: MainCiEntry, fixes: readonly MainCiFix[]): string | undefined {
	return fixes.find((fix) => fix.project === row.project && row.login !== undefined && sameLogin(fix.login, row.login) && fix.red_since_sha === row.red_since_sha && fix.red_since_at === row.red_since_at)?.fix_pr_url;
}

/** A main-branch run: an Actions run with what decides whether it counts (`event`, `triggeringActor`). */
export type MainRun = ActionsRun;

/** The runs that count: not `dynamic` (Dependabot Updates), triggered by this login (case-insensitive). */
export function countedMainRuns(runs: readonly MainRun[], login: string): MainRun[] {
	return runs.filter((run) => run.event !== "dynamic" && run.triggeringActor !== undefined && sameLogin(run.triggeringActor, login));
}

/** The projects some active mandate (`isActive`: status active, unexpired) names. Paused, revoked or expired grants watch nothing. */
export function mandatedProjects(projects: Iterable<string>, mandates: readonly Mandate[], now: string): string[] {
	const covered = new Set(mandates.filter((mandate) => isActive(mandate, now)).flatMap((mandate) => mandate.projects));
	return [...projects].filter((project) => covered.has(project));
}

const LOGIN_RE = /^[A-Za-z0-9][A-Za-z0-9-]*(\[bot\])?$/;

/** `gh api user --jq .login`, once: cached on success, retried on the next call after a failure. */
export function memoLogin(exec: CommandRunner, cwd: string, timeoutMs = MERGE_ASK_QUERY_TIMEOUT_MS): () => Promise<string> {
	let cached: Promise<string> | undefined;
	const read = async (): Promise<string> => {
		let out: string;
		try {
			out = (await exec("gh", ["api", "user", "--jq", ".login"], { cwd, timeoutMs })).trim();
		} catch (error) {
			throw new MainCiError(`gh api user --jq .login unreadable: ${(error as Error).message.slice(0, 200)}`);
		}
		if (!LOGIN_RE.test(out)) throw new MainCiError(`gh api user --jq .login unreadable: answered ${JSON.stringify(out.slice(0, 80))}, not a login`);
		return out;
	};
	return () => {
		cached ??= read().catch((error: unknown) => {
			cached = undefined;
			throw error;
		});
		return cached;
	};
}

/** Whether a project's latch is enforced: an active mandate names it and the login is readable. */
export type MainCiScope = { enforce: true; login: string } | { enforce: false; reason: string };

/** Fails open: an unreadable mandate store or login is `enforce: false` with the reason. */
export async function resolveMainCiScope(options: { project: string; mandates: () => readonly Mandate[]; now: string; login: () => Promise<string> }): Promise<MainCiScope> {
	try {
		if (mandatedProjects([options.project], options.mandates(), options.now).length === 0) return { enforce: false, reason: `no active mandate covers ${options.project}` };
		return { enforce: true, login: await options.login() };
	} catch (error) {
		return { enforce: false, reason: error instanceof Error ? error.message : String(error) };
	}
}

/**
 * Classify CI for the fetched tip only. Red fires on the first completed non-green
 * run on the tip, even while another workflow on it still runs; green needs every
 * run on the tip completed green. Runs on any other sha are ignored.
 */
export function classifyMainTip(tip: string, runs: readonly CiRun[]): { status: "red" | "green" | "unknown"; reason: string; workflow?: string; failingRunId?: number } {
	const head = { sha: tip };
	const tipRuns = runs.filter((run) => shaMatches(run.headSha, tip));
	const completed = tipRuns.filter((run) => run.status === "completed");
	const red = evaluateMergeAskCi({ branch: "main", head, runs: completed });
	if (red.ci === "failed") {
		const failing = completed.find((run) => evaluateMergeAskCi({ branch: "main", head, runs: [run] }).ci === "failed");
		return {
			status: "red",
			reason: red.reason,
			...(failing?.workflowName ? { workflow: failing.workflowName } : {}),
			...(failing?.databaseId !== undefined ? { failingRunId: failing.databaseId } : {}),
		};
	}
	const all = evaluateMergeAskCi({ branch: "main", head, runs: tipRuns });
	return { status: all.ci === "green" ? "green" : "unknown", reason: all.reason };
}

/** `git fetch origin main`, then `git rev-parse origin/main`; throws a named message on any failure. */
export async function readMainTip(cwd: string, exec: CommandRunner, timeoutMs: number): Promise<string> {
	await exec("git", ["fetch", "origin", "main"], { cwd, timeoutMs });
	const tip = (await exec("git", ["rev-parse", "origin/main"], { cwd, timeoutMs })).trim().toLowerCase();
	if (!/^[0-9a-f]{7,64}$/.test(tip)) throw new MainCiError(`git rev-parse origin/main answered ${JSON.stringify(tip.slice(0, 80))}, not a sha`);
	return tip;
}

/** The fetched `origin/main` head with its Actions runs, for `cp_integrate`'s stale-latch check. */
export async function readMainTipRuns(cwd: string, exec: CommandRunner): Promise<{ sha: string; runs: MainRun[] }> {
	const sha = await readMainTip(cwd, exec, MERGE_ASK_QUERY_TIMEOUT_MS);
	return { sha, runs: await retryTransientRead((timeoutMs) => readActionsCi({ cwd, exec, sha, branch: "main", timeoutMs })) };
}

/** The failing job's name, from the attempt jobs the observation already read. */
function failingJobName(run: MainRun | undefined): string | undefined {
	return run?.jobs.find((job) => job.conclusion && job.conclusion.toLowerCase() !== "success")?.name.trim() || undefined;
}

/** `gh run view <id> --log-failed`: the first FAIL line, else the first failing-test line. A best-effort heuristic. */
const FAILING_LINE_RE = /(AssertionError|FAIL\b|not ok\b|✖|Error:)/i;
async function failingTestLine(cwd: string, runId: number, exec: CommandRunner, timeoutMs: number): Promise<string | undefined> {
	try {
		const rows = (await exec("gh", ["run", "view", String(runId), "--log-failed"], { cwd, timeoutMs })).split("\n").filter((row) => FAILING_LINE_RE.test(row));
		// gh's log-failed lines are `<job>\t<step>\t<timestamp> <message>`; keep the message. A FAIL beats an earlier WARN.
		const messages = rows.map((line) => (line.split("\t").pop() ?? line).replace(/^\S+\s+/, "").trim());
		const message = messages.find((text) => /\bFAIL\b/.test(text) && !/^WARN\b/.test(text)) ?? messages[0];
		return message ? message.slice(0, 200) : undefined;
	} catch {
		return undefined; // Falls back to the job name.
	}
}

/**
 * One reading for one project, counting only `countedMainRuns` for `login`.
 * Returns an observation only on a transition (absent or foreign → own red,
 * own red → green on the tip, a foreign or login-less row → released, an attempt-1 infra-only red → rerun
 * unlatched, a green sha this machine merged, tip or one of the newest `MERGED_LOOKBACK`, → one
 * `main_ci_merged_green` per sha); every other reading leaves the latch untouched.
 * Unreadable state, git or gh throws — the caller logs it.
 */
export async function checkMainCi(options: { project: string; cwd: string; home: string; store: MainCiStore; login: string; merged?: readonly string[]; exec?: CommandRunner; timeoutMs?: number }): Promise<MainCiObservation | undefined> {
	const { project, cwd, store, login } = options;
	const exec = options.exec ?? runCommand;
	const timeoutMs = options.timeoutMs ?? MERGE_ASK_QUERY_TIMEOUT_MS;
	const read = store.read();
	if (!read.ok) throw new MainCiError(`${read.error}; not overwritten`);
	const row = read.file.projects.find((entry) => entry.project === project);
	const own = row !== undefined && row.login !== undefined && sameLogin(row.login, login);
	if (options.merged) store.seedGreenWoken(project, options.merged);
	const tip = await readMainTip(cwd, exec, timeoutMs);
	const readRuns = async (sha: string): Promise<MainRun[]> => {
		try {
			return await readActionsCi({ cwd, exec, sha, branch: "main", timeoutMs: options.timeoutMs ?? ACTIONS_CI_TIMEOUT_MS });
		} catch (error) {
			throw new MainCiError(`gh api …/actions/runs unreadable: ${(error as Error).message.slice(0, 400)}`);
		}
	};
	const workflowsOf = (sha: string, counted: readonly MainRun[]): string =>
		[...new Set(counted.filter((run) => shaMatches(run.headSha, sha)).map((run) => run.workflowName).filter(Boolean))].join(", ");
	const runs = await readRuns(tip);
	const counted = countedMainRuns(runs, login);
	const classified = classifyMainTip(tip, counted);
	const mergedHere = (options.merged ?? []).some((sha) => shaMatches(sha, tip));
	if (classified.status === "red" && !own) {
		// One infra-only rerun per tip (claim `main-<project>`), never latched; attempt 2 or any refusal latches below.
		const statusRun: StatusRunner = (dir, bin, args, opts) =>
			exec(bin, args, { cwd: dir, timeoutMs: opts?.timeoutMs ?? timeoutMs }).then((stdout) => ({ status: 0, stdout, stderr: "" }), (error: Error) => ({ status: 1, stdout: "", stderr: error.message }));
		const rerun = await maybeRerunInfra({ jobId: `main-${project}`, head: tip, runs: counted, cwd, run: statusRun, home: options.home, store: new CiRerunStore(options.home) });
		if (rerun?.rerun) return { project, event: "main_ci_rerun", sha: tip, reason: rerun.fact };
		const id = classified.failingRunId;
		const failing = id === undefined ? undefined : ((await failingTestLine(cwd, id, exec, timeoutMs)) ?? failingJobName(runs.find((run) => run.databaseId === id)));
		const extra = { ...(classified.workflow ? { workflow: classified.workflow } : {}), ...(failing ? { failing } : {}) };
		store.setRed(project, tip, { ...extra, login });
		return { project, event: "main_ci_failed", sha: tip, reason: rerun ? `${classified.reason}; ${rerun.fact}` : classified.reason, ...extra };
	}
	if (classified.status === "green" && own) {
		store.clear(project);
		if (!mergedHere) return { project, event: "main_ci_green", sha: tip, reason: classified.reason };
		store.markGreenWoken(project, tip); // this wake already covers the merged sha, so it names the workflow
		const workflow = workflowsOf(tip, counted);
		return { project, event: "main_ci_green", sha: tip, reason: classified.reason, ...(workflow ? { workflow } : {}) };
	}
	if (row && !own) {
		store.clear(project);
		const reason = row.login ? `latched for ${row.login}, this machine is ${login}` : "latched before main CI counted only this machine's own runs";
		return { project, event: "main_ci_released", sha: row.red_since_sha, reason };
	}
	if (classified.status === "green" && mergedHere && !store.greenWoken(project, tip)) {
		store.markGreenWoken(project, tip);
		const workflow = workflowsOf(tip, counted);
		return { project, event: "main_ci_merged_green", sha: tip, reason: classified.reason, ...(workflow ? { workflow } : {}) };
	}
	// A merged sha that is no longer the tip still wakes once when its own CI goes green, unless a newer merge already
	// woke: "deploy it" for an older sha would be stale advice, so it is marked woken silently. Never latches.
	const recent = (options.merged ?? []).slice(-MERGED_LOOKBACK);
	const newestWoken = recent.findLastIndex((sha) => store.greenWoken(project, sha));
	for (const [index, sha] of [...recent.entries()].reverse()) {
		if (shaMatches(sha, tip) || store.greenWoken(project, sha)) continue;
		if (index < newestWoken) {
			store.markGreenWoken(project, sha);
			continue;
		}
		const older = countedMainRuns(await readRuns(sha), login);
		const verdict = classifyMainTip(sha, older);
		if (verdict.status !== "green") continue;
		store.markGreenWoken(project, sha);
		const workflow = workflowsOf(sha, older);
		return { project, event: "main_ci_merged_green", sha, reason: verdict.reason, ...(workflow ? { workflow } : {}) };
	}
	return undefined;
}

/** The operator-facing notice for a main-branch transition. */
export function formatMainCiNotice(observation: MainCiObservation): string {
	const sha = observation.sha.slice(0, 12);
	if (observation.event === "main_ci_green") {
		return `MAIN IS GREEN AGAIN — ${observation.project}: CI passed on ${sha}${observation.workflow ? ` (${observation.workflow})` : ""}. Call cp_integrate for held ${observation.project} PRs.`;
	}
	if (observation.event === "main_ci_merged_green") {
		return `MAIN CI GREEN — ${observation.project}: the merge ${sha} passed main CI${observation.workflow ? ` (${observation.workflow})` : ""}; deploy it.`;
	}
	if (observation.event === "main_ci_released") {
		return `MAIN CI LATCH RELEASED — ${observation.project}: red since ${sha} no longer counts (${observation.reason}). Call cp_integrate for held ${observation.project} PRs.`;
	}
	if (observation.event === "main_ci_rerun") {
		return `MAIN CI RERUN — ${observation.project}: infra-only failure on ${sha}, rerun once; no action (${observation.reason}).`;
	}
	return (
		`MAIN IS RED — ${observation.project}: CI failed on ${sha}${observation.workflow ? ` (${observation.workflow})` : ""}` +
		`${observation.failing ? ` — failing: ${observation.failing}` : ""} — ${observation.reason}\n` +
		`  cp_integrate returns wait for every ${observation.project} PR. Designate the one fix with cp_integrate action:designate_main_fix, ` +
		"then advance it: only that PR merges, once it contains the current main and its CI is green."
	);
}

/**
 * The main half of the CI-watch tick: every project an active mandate names, with a
 * clone, in sequence. No mandated project → no command at all (not even the login).
 * An unreadable login skips the whole half: one `onError(undefined, …)`, nothing
 * written, nothing enforced. A failure for one project never stops the rest and is
 * never dropped: it goes to `onError`. `send` returning false (a wake not sent) is logged too.
 */
export async function runMainCiTick(options: {
	home: string;
	projects: Iterable<string>;
	pathOf: (project: string) => string;
	mandates: () => readonly Mandate[];
	login: () => Promise<string>;
	/** The merge commits this machine recorded for `project`, oldest first; each wakes once when its main CI is green. */
	merged?: (project: string) => readonly string[];
	now?: () => string;
	exec?: CommandRunner;
	onError: (project: string | undefined, message: string) => void;
	notify: (observation: MainCiObservation, text: string) => void;
	send: (observation: MainCiObservation, text: string) => boolean;
}): Promise<MainCiObservation[]> {
	let projects: string[];
	let login: string;
	try {
		projects = mandatedProjects(options.projects, options.mandates(), (options.now ?? isoTimestamp)()).filter((project) => !ghCiUnwatched(options.home, project));
		if (projects.length === 0) return [];
		login = await options.login();
	} catch (error) {
		options.onError(undefined, `${error instanceof Error ? error.message : String(error)}; main CI watch skipped, latches not enforced`);
		return [];
	}
	const store = new MainCiStore({ home: options.home });
	const observations: MainCiObservation[] = [];
	for (const project of projects) {
		try {
			const cwd = options.pathOf(project);
			if (!existsSync(cwd)) continue;
			const observation = await checkMainCi({ project, cwd, home: options.home, store, login, ...(options.merged ? { merged: options.merged(project) } : {}), ...(options.exec ? { exec: options.exec } : {}) });
			if (!observation) continue;
			observations.push(observation);
			const text = formatMainCiNotice(observation);
			options.notify(observation, text);
			if (!options.send(observation, text)) options.onError(project, `main CI wake not sent: ${observation.event} on ${observation.sha.slice(0, 12)}`);
		} catch (error) {
			options.onError(project, error instanceof Error ? error.message : String(error));
		}
	}
	return observations;
}

/** The wait `cp_integrate` returns when `changed()` turns true between the gate and a merge command. */
export const MAIN_RED_MOVED = "main-ci: the main CI latch changed during this step (a new red or a new designated fix); nothing was merged — call cp_integrate again";

/** Same GitHub PR: repository path (case-insensitive) and number. A missing or unparsable url never matches. */
function samePr(a: string | undefined, b: string | undefined): boolean {
	const left = a ? parseChangeRequestUrl(a) : undefined;
	const right = b ? parseChangeRequestUrl(b) : undefined;
	return left?.kind === "github" && right?.kind === "github" && left.path.toLowerCase() === right.path.toLowerCase() && left.number === right.number;
}

type MainRedOptions = {
	home: string;
	project: string;
	branch: string;
	head: string;
	/** The PR url `gh pr view` reported; only the designated fix may pass a red latch. */
	prUrl: string | undefined;
	ancestry: () => Promise<boolean | undefined>;
	runs: () => Promise<readonly CiRun[]>;
	scope: () => Promise<MainCiScope>;
	/** The fetched `origin/main` head and its Actions runs; rejects or `undefined` keeps the latch's hold. */
	tip: () => Promise<{ sha: string; runs: readonly MainRun[] } | undefined>;
};

/**
 * `cp_integrate`'s gate: `hold` → wait, `fact` → record. Red holds every PR but the designated fix, and that one
 * until it contains `origin/main` with green CI. Pre-merge `changed()`: `moved` if the row is new or differs, `fact`
 * if unreadable.
 */
export async function mainRedHold(options: MainRedOptions): Promise<{ hold?: string; fact?: string; changed: () => { moved: boolean; fact?: string } }> {
	const store = new MainCiStore({ home: options.home });
	const rowOf = (read: ReturnType<MainCiStore["read"]>) => (read.ok ? read.file.projects.find((entry) => entry.project === options.project) : undefined);
	const key = (row: MainCiEntry | undefined, fixes: ReturnType<MainCiStore["readFixes"]>) =>
		row ? JSON.stringify([row.red_since_sha, row.red_since_at, row.login ?? "", fixes.ok ? (fixOf(row, fixes.fixes) ?? "") : "unreadable"]) : "";
	// One snapshot of latch and selection, taken before any await, both admits and is compared by `changed()`.
	const read = store.read();
	const fixes = store.readFixes();
	const judged = key(rowOf(read), fixes);
	const changed = () => {
		const latch = store.read();
		const now = key(rowOf(latch), store.readFixes());
		// Still fail open on an unreadable latch, but never silently: the caller records the fact before issuance.
		return { moved: now !== "" && now !== judged, ...(latch.ok ? {} : { fact: `main-ci: ${latch.error} at the pre-merge check — not blocking` }) };
	};
	return { ...(await decideMainRed(read, fixes, options)), changed };
}

async function decideMainRed(read: ReturnType<MainCiStore["read"]>, fixes: ReturnType<MainCiStore["readFixes"]>, options: MainRedOptions): Promise<{ hold?: string; fact?: string }> {
	if (!read.ok) return { fact: `main-ci: ${read.error} — not blocking` };
	const row = read.file.projects.find((entry) => entry.project === options.project);
	if (!row) return {};
	const sha = row.red_since_sha.slice(0, 12);
	const scope = await options.scope();
	if (!scope.enforce) return { fact: `main-ci: red since ${sha} not enforced — ${scope.reason}; not blocking` };
	if (row.login === undefined || !sameLogin(row.login, scope.login)) return { fact: `main-ci: red since ${sha} latched ${row.login ? `for ${row.login}` : "before own-run filtering"}, not ${scope.login}; not blocking` };
	const red = `main is red since ${sha}: ${(row.failing ?? row.workflow ?? "CI failed").slice(0, 200)}`;
	// A latch from an older commit is stale once the current origin/main head is green (the tick clears it later).
	const current = await options.tip().catch(() => undefined);
	if (current && !shaMatches(current.sha, row.red_since_sha) && classifyMainTip(current.sha, countedMainRuns(current.runs, scope.login)).status === "green") {
		return { fact: `main-ci: red since ${sha} but origin/main ${current.sha.slice(0, 12)} is green; not blocking` };
	}
	if (!fixes.ok) return { hold: `${red}; ${fixes.error} — no designated fix can merge` }; // fail closed: red is confirmed
	const fixUrl = fixOf(row, fixes.fixes);
	const designated = fixUrl ? parseChangeRequestUrl(fixUrl) : undefined;
	if (!samePr(fixUrl, options.prUrl)) {
		return { hold: designated ? `${red}; only the designated fix #${designated.number} may merge` : `${red}; no fix is designated — the parent names one with cp_integrate action:designate_main_fix` };
	}
	const hold = { hold: `${red}; designated fix: rebase onto origin/main and pass CI to merge` };
	if ((await options.ancestry()) !== true) return hold;
	let runs: readonly CiRun[];
	try {
		runs = await options.runs();
	} catch {
		return hold; // an unreadable observation never clears the fix-forward hold
	}
	if (readCiForHead({ branch: options.branch, headSha: options.head, runs }).ci !== "green") return hold;
	return { fact: `main red since ${sha}; fix-forward: head contains origin/main and CI green (designated fix ${fixUrl?.slice(0, 200)})` };
}
