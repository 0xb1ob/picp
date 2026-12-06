/**
 * The job ledger (spec 2026-09-04): the parent's memory of *work* — what is
 * in flight, what is blocked on what, and, once closed, what happened.
 *
 * One JSON document per home at `<home>/.pi-command-post/jobs.json`, written
 * with the same discipline as `state/fleet.json`: every mutation runs inside
 * pi's per-path mutation queue, reads the file, validates, mutates, validates
 * again and lands with tmp → fsync → rename. Every read re-reads the file; the
 * only memory is the last validated document per exact text (`LEDGER_READS`),
 * so an unchanged ledger is not parsed and schema-checked again. The parent
 * lock already guarantees one writer process per home.
 *
 * The contract it enforces is the one ported from command-post AGENTS.md §Jobs:
 *
 *  - Every job carries `project:<name>` and `delivery:<mode>` labels, plus
 *    `kind:<ship|research>` when it helps. A job without them is not
 *    dispatchable, and that is checked here rather than hoped for.
 *  - Real dependencies only: A is blocked by B when A *cannot start* until B
 *    closes. `ready` and `blocked` are computed from `blocked_by`, never
 *    stored, and never paged — the fail-open page that cp-i2s found cannot
 *    recur because there is no page.
 *  - Closed is a transition, not an edit: `update()` refuses `closed`,
 *    `close()` always carries a reason, and a second close with a different
 *    reason is refused (a close is a fact). Dropped work is closed, never
 *    deleted.
 *
 * A live worker does not stop the class from closing a job (the pipeline
 * closes a research job after a gate pass while its planner is still up); the
 * `cp_job` tool is where that refusal lives, because the model is the only
 * caller that could do it by accident.
 */

import { randomInt } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
	collectLegacyJobFields,
	type Delivery,
	DELIVERIES,
	findDependencyCycle,
	isoTimestamp,
	isSafeJobId,
	isSafeScriptPath,
	isSafeLedgerPrefix,
	type Job,
	jobLabelErrors,
	JOB_ID_MINT_RETRIES,
	JOB_ID_SUFFIX_LENGTH,
	JOB_KINDS,
	JOB_SLUG_PATTERN,
	type JobKind,
	type JobsDocument,
	type JobStatus,
	LAYOUT,
	OPEN_JOB_STATUSES,
	type Risk,
	RISKS,
	SCHEMA_VERSION,
	stripLegacyJobFields,
	validateJobsDocument,
} from "./contracts.ts";
import { atomicWriteJson, canonicalDir, durableAppend, queued } from "./json-store.ts";
import { filterJobs, LABEL_PREFIX, type ListFilter, TORN_DOWN_LABELS } from "./ledger-filter.ts";
import { deepFreeze, FileReadCache } from "./validated-text.ts";
export { LABEL_PREFIX, type ListFilter } from "./ledger-filter.ts";

// Callers (dispatch.ts, status.ts, tests) import the job type from here, not
// from contracts.ts directly — this is the ledger's own public surface.
export type { Job } from "./contracts.ts";

export class LedgerError extends Error {}
/** S10: a guarded write found the row changed after its caller read it, so it refused to override that edit. */
export class LedgerStaleError extends LedgerError {}

// ---------------------------------------------------------------------------
// Job labels — the dispatchability contract (unchanged)
// ---------------------------------------------------------------------------

/** Label values are branch- and CLI-safe: alphanumerics, hyphen, underscore. */
const LABEL_VALUE_RE = /^[A-Za-z0-9_-]+$/;

export interface JobLabels {
	project: string;
	delivery: Delivery;
	kind?: JobKind;
	risk?: Risk;
}

export function formatJobLabels(job: JobLabels): string[] {
	const labels = [`${LABEL_PREFIX.project}${job.project}`, `${LABEL_PREFIX.delivery}${job.delivery}`];
	if (job.kind) labels.push(`${LABEL_PREFIX.kind}${job.kind}`);
	if (job.risk) labels.push(`${LABEL_PREFIX.risk}${job.risk}`);
	return labels;
}

function labelValue(labels: readonly string[], prefix: string, strict = true): string | undefined {
	const found = labels.filter((label) => label.startsWith(prefix)).map((label) => label.slice(prefix.length));
	if (found.length > 1) {
		if (!strict) return undefined;
		throw new LedgerError(`job carries ${found.length} ${prefix} labels (${found.join(", ")}); exactly one is allowed`);
	}
	return found[0];
}


/** Intake dedupe key: trim, collapse whitespace, case-fold. */
export function normalizeJobTitle(title: string): string {
	return title.trim().replace(/\s+/g, " ").toLowerCase();
}

/** Best-effort parse; missing pieces come back undefined. */
export function parseJobLabels(labels: readonly string[] = []): Partial<JobLabels> {
	const project = labelValue(labels, LABEL_PREFIX.project);
	const delivery = labelValue(labels, LABEL_PREFIX.delivery);
	const kind = labelValue(labels, LABEL_PREFIX.kind);
	const risk = labelValue(labels, LABEL_PREFIX.risk);
	const parsed: Partial<JobLabels> = {};
	if (project) parsed.project = project;
	if (delivery && (DELIVERIES as readonly string[]).includes(delivery)) parsed.delivery = delivery as Delivery;
	if (kind && (JOB_KINDS as readonly string[]).includes(kind)) parsed.kind = kind as JobKind;
	if (risk && (RISKS as readonly string[]).includes(risk)) parsed.risk = risk as Risk;
	return parsed;
}

/** The one refusal for a deferred job: dispatch gives it before any lease, `claim` for one deferred mid-dispatch. */
export function deferredRefusal(id: string): string {
	return `${id} is deferred; review its task and authority, then use cp_job update status=open when authorized`;
}

/**
 * Fail-closed read of a job's labels. Dispatch calls this before anything is
 * leased: a job that does not say which project and which delivery it is, is
 * not a job. `update()` calls it after a label edit for the same reason.
 */
export function requireJobLabels(job: Pick<Job, "id" | "labels">): JobLabels {
	const labels = job.labels ?? [];
	const parsed = parseJobLabels(labels);
	const problems: string[] = [];
	if (!parsed.project) problems.push(`missing ${LABEL_PREFIX.project}<name>`);
	const rawDelivery = labelValue(labels, LABEL_PREFIX.delivery);
	if (!parsed.delivery) {
		problems.push(
			rawDelivery
				? `${LABEL_PREFIX.delivery}${rawDelivery} is not one of ${DELIVERIES.join("|")}`
				: `missing ${LABEL_PREFIX.delivery}<${DELIVERIES.join("|")}>`,
		);
	}
	const rawKind = labelValue(labels, LABEL_PREFIX.kind);
	if (rawKind && !parsed.kind) problems.push(`${LABEL_PREFIX.kind}${rawKind} is not one of ${JOB_KINDS.join("|")}`);
	const rawRisk = labelValue(labels, LABEL_PREFIX.risk);
	if (rawRisk && !parsed.risk) problems.push(`${LABEL_PREFIX.risk}${rawRisk} is not one of ${RISKS.join("|")}`);
	if (problems.length > 0) throw new LedgerError(`${job.id} is not dispatchable: ${problems.join("; ")}`);
	const errors = jobLabelErrors(labels);
	if (errors.length > 0) throw new LedgerError(`${job.id} is not dispatchable: ${errors.join("; ")}`);
	return {
		project: parsed.project as string,
		delivery: parsed.delivery as Delivery,
		...(parsed.kind ? { kind: parsed.kind } : {}),
		...(parsed.risk ? { risk: parsed.risk } : {}),
	};
}

// ---------------------------------------------------------------------------
// The document on disk
// ---------------------------------------------------------------------------

export function jobsFile(home: string): string {
	return join(home, LAYOUT.jobsFile);
}

/**
 * Create the document when there is none. Never rewrites an existing one —
 * the prefix recorded on disk wins over the one asked for, which is how a home
 * cannot silently switch id namespaces (doctor reports the mismatch instead).
 */
export function initJobsDocument(home: string, prefix: string): { document: JobsDocument; created: boolean } {
	const file = jobsFile(home);
	if (existsSync(file)) return { document: readJobsDocument(home), created: false };
	if (!isSafeLedgerPrefix(prefix)) {
		throw new LedgerError(`${JSON.stringify(prefix)} is not a usable ledger prefix: lowercase, starts with a letter, at most 8 chars`);
	}
	const document: JobsDocument = { schema_version: SCHEMA_VERSION, prefix, jobs: [] };
	atomicWriteJson(file, document);
	return { document, created: true };
}

/**
 * Read and validate a document at an already-resolved file path, or throw a
 * `LedgerError` that names the file and the fault. Shared by `readJobsDocument`
 * (a fresh, uncontended read given a home) and `Ledger.read()` (which must read
 * the exact path its mutation queue is keyed on — see `Ledger.file`).
 */
function readJobsDocumentAt(file: string): JobsDocument {
	// Callers own what they get back (some sort or edit it), so the shared validated document is never handed out.
	return structuredClone(validatedJobsDocumentAt(file));
}

function validatedJobsDocumentAt(file: string): JobsDocument {
	let read: { value: JobsDocument } | undefined;
	try {
		read = LEDGER_READS.read(file, (text) => parseJobsText(file, text));
	} catch (error) {
		if (error instanceof LedgerError) throw error;
		throw new LedgerError(`${file} is not JSON: ${(error as Error).message}`);
	}
	if (!read) throw new LedgerError(`no ledger at ${file} — start a session (the scaffold creates it), or run /doctor`);
	return read.value;
}

function parseJobsText(file: string, text: string): JobsDocument {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		throw new LedgerError(`${file} is not JSON: ${(error as Error).message}`);
	}
	ledgerReadStats.validations++;
	const result = validateJobsDocument(stripLegacyJobFields(parsed), { tolerateLegacyLabels: true });
	if (!result.ok) throw new LedgerError(`${file} violates the jobs contract:\n  ${result.errors.join("\n  ")}`);
	return deepFreeze(result.value);
}

/**
 * Validated ledger documents (see `FileReadCache`). A full read used to parse and schema-check the whole ledger (2,000+
 * jobs, megabytes: ~200 ms), and the authority paths read it once per job and once per grant, so a parent with a few
 * PRs open spent minutes per tick blocked. The cached document is deep-frozen and only `ledgerJobsView` hands it out;
 * `readJobsDocument` clones it.
 */
const LEDGER_READS = new FileReadCache<JobsDocument>();

/** Count of full parse-and-validate passes (cache misses); tests read it to prove an unchanged ledger is not re-checked. */
export const ledgerReadStats = { validations: 0 };

/** Read and validate, or throw a `LedgerError` that names the file and the fault. */
export function readJobsDocument(home: string): JobsDocument {
	return readJobsDocumentAt(jobsFile(home));
}

/**
 * The ledger's jobs for lookups on hot paths (authority, continuation proofs): the same fresh, validated read as
 * `readJobsDocument`, without the copy. Deep-frozen and shared, so a caller must never change it; clone a job before
 * handing it to code that might. Throws like `readJobsDocument`.
 */
export function ledgerJobsView(home: string): readonly Job[] {
	return validatedJobsDocumentAt(jobsFile(home)).jobs;
}

/** Where the retired `type`/`priority` values are kept once a mutation drops them. */
export function legacyArchiveFile(home: string): string {
	return join(canonicalDir(home), LAYOUT.jobsLegacyArchive);
}

/**
 * Preserve the retired `type`/`priority` values a document on disk still
 * carries, before the write that removes them.
 *
 * Failure-closed on purpose: the caller runs this *before* `atomicWriteJson`
 * and lets a throw abort the mutation, so a document is never rewritten
 * without its retired values landing durably first (`durableAppend` is
 * `O_APPEND` + `fsync`). A document with nothing retired — every document
 * written after 2026-09-05 — costs one parse and writes nothing.
 */
function archiveLegacyJobFields(file: string, archive: string, at: string): void {
	let parsed: unknown;
	try {
		if (!existsSync(file)) return;
		parsed = JSON.parse(readFileSync(file, "utf8"));
	} catch (error) {
		throw new LedgerError(`refusing to write ${file}: could not re-read it to archive the retired job fields: ${(error as Error).message}`);
	}
	const jobs = collectLegacyJobFields(parsed);
	if (jobs.length === 0) return;
	try {
		durableAppend(archive, `${JSON.stringify({ at, source: file, jobs })}\n`);
	} catch (error) {
		throw new LedgerError(
			`refusing to write ${file}: the retired job fields (${jobs.map((job) => job.id).join(", ")}) could not be archived to ${archive}: ${(error as Error).message}`,
		);
	}
}

// ---------------------------------------------------------------------------
// Ids
// ---------------------------------------------------------------------------

const SUFFIX_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
const SLUG_RE = new RegExp(JOB_SLUG_PATTERN);

/**
 * `<prefix>-<suffix>` or `<prefix>-<slug>-<suffix>`. Four characters of
 * `[a-z0-9]`, redrawn on collision; after `JOB_ID_MINT_RETRIES` collisions the
 * suffix grows to five. `random(max)` is injectable so tests can force both.
 */
export function mintJobId(
	prefix: string,
	existing: ReadonlySet<string>,
	options: { slug?: string; random?: (max: number) => number } = {},
): string {
	const random = options.random ?? ((max: number) => randomInt(max));
	if (options.slug !== undefined && !SLUG_RE.test(options.slug)) {
		throw new LedgerError(`slug ${JSON.stringify(options.slug)} must match ${JOB_SLUG_PATTERN}`);
	}
	const stem = options.slug ? `${prefix}-${options.slug}` : prefix;
	const attempts = JOB_ID_MINT_RETRIES * 2;
	for (let attempt = 0; attempt < attempts; attempt += 1) {
		const length = attempt < JOB_ID_MINT_RETRIES ? JOB_ID_SUFFIX_LENGTH : JOB_ID_SUFFIX_LENGTH + 1;
		let suffix = "";
		for (let i = 0; i < length; i += 1) suffix += SUFFIX_ALPHABET[random(SUFFIX_ALPHABET.length)] ?? "0";
		const id = `${stem}-${suffix}`;
		if (!existing.has(id) && isSafeJobId(id)) return id;
	}
	throw new LedgerError(`could not mint a unique id under ${stem}- after ${attempts} attempts`);
}

// ---------------------------------------------------------------------------
// Pure queries over a document
// ---------------------------------------------------------------------------

/** A dropped close records abandonment, not a delivered dependency. */
export function wasDropped(job: Job): boolean {
	return job.status === "closed" && (job.close_reason ?? "").startsWith("dropped:");
}

/** Unresolved blockers, including dropped closes. Unknown dependency ids fail closed. */
export function openBlockersOf(doc: JobsDocument, id: string): string[] {
	const byId = new Map(doc.jobs.map((job) => [job.id, job]));
	const job = byId.get(id);
	if (!job) return [];
	return job.blocked_by.filter((id) => {
		const blocker = byId.get(id);
		return !blocker || blocker.status !== "closed" || wasDropped(blocker);
	});
}

export function isReady(doc: JobsDocument, job: Job): boolean {
	return job.status === "open" && openBlockersOf(doc, job.id).length === 0;
}

// ---------------------------------------------------------------------------
// Ledger
// ---------------------------------------------------------------------------

export interface LedgerOptions {
	/** Command post home; the document is `<home>/.pi-command-post/jobs.json`. */
	home: string;
	/** Recorded as the author of comments. Defaults to the OS user name. */
	actor?: string;
	now?: () => Date;
	/**
	 * Project names allowed on `project:` labels (the registry). When present,
	 * intake refuses a project the registry does not know.
	 */
	knownProjects?: readonly string[];
	/** Registered but archived projects: known, yet refused for new jobs. */
	archivedProjects?: readonly string[];
	/** Injected in tests to force id collisions. */
	random?: (max: number) => number;
}

export interface IntakeInput {
	title: string;
	project: string;
	delivery: Delivery;
	kind?: JobKind;
	/** Recorded as a `risk:<low|high>` label; the risk:high gate reads it, a low never routes (riskkw-f10). */
	risk?: Risk;
	description?: string;
	/**
	 * Where the issue lives: a url, a file path, or a command that shows it.
	 * One opaque line, stored verbatim and never run.
	 */
	externalRef?: string;
	/** Checked-in POSIX repository-relative script; only ship/local jobs. */
	scriptPath?: string;
	slug?: string;
	assignee?: string;
	/** Extra labels beyond the job contract. */
	labels?: readonly string[];
}

export interface UpdatePatch {
	status?: JobStatus;
	assignee?: string;
	notes?: string;
	addLabels?: readonly string[];
	removeLabels?: readonly string[];
	/** Appended in the same write, so a status change and its reason land together or not at all. */
	comment?: string;
	/** Checked inside the serialized write: LedgerStaleError unless the row keeps a listed status and this updated_at. */
	guard?: RowGuard;
}
export interface RowGuard { status: readonly JobStatus[]; updated_at: string }
function assertFresh(job: Job, guard?: RowGuard): void {
	if (guard && (!guard.status.includes(job.status) || job.updated_at !== guard.updated_at)) throw new LedgerStaleError(`${job.id} changed since it was read (now ${job.status}, updated ${job.updated_at})`);
}

function assertLabelValue(value: string, what: string): void {
	if (!LABEL_VALUE_RE.test(value)) {
		throw new LedgerError(
			`${what} ${JSON.stringify(value)} is not a valid label value — use alphanumerics, hyphen or underscore`,
		);
	}
}

function safeUsername(): string {
	try {
		return userInfo().username || "operator";
	} catch {
		return "operator";
	}
}

export function assertScriptIntake(input: Pick<IntakeInput, "scriptPath" | "kind" | "delivery">): void {
	if (input.scriptPath === undefined) return;
	if (input.kind !== "ship" || input.delivery !== "local") throw new LedgerError("script requires kind:ship and delivery:local");
	if (!isSafeScriptPath(input.scriptPath)) throw new LedgerError(`unsafe script path ${JSON.stringify(input.scriptPath)}: use a repository-relative path without traversal or control characters`);
}

export class Ledger {
	readonly home: string;
	readonly file: string;
	readonly #options: LedgerOptions;
	readonly #now: () => Date;
	readonly #actor: string;

	constructor(options: LedgerOptions) {
		this.home = options.home;
		this.file = join(canonicalDir(options.home), LAYOUT.jobsFile);
		this.#options = options;
		this.#now = options.now ?? (() => new Date());
		this.#actor = options.actor ?? safeUsername();
	}

	get knownProjects(): readonly string[] | undefined {
		return this.#options.knownProjects;
	}

	/**
	 * The document as it is on disk. Throws `LedgerError` when missing or
	 * invalid. Reads `this.file`, not `jobsFile(this.home)` again — the same
	 * canonicalized path `#mutate` writes and queues on, so a home reached
	 * through a symlink never gets two identities for one document.
	 */
	read(): JobsDocument {
		return readJobsDocumentAt(this.file);
	}

	// -- intake -------------------------------------------------------------

	async create(input: IntakeInput): Promise<Job> {
		const prepared = this.#prepare(input);
		const { title, externalRef } = prepared;
		return this.#mutate((doc) => {
			const duplicate = doc.jobs.find((job) => job.status !== "closed" && (
				(externalRef !== undefined && job.external_ref === externalRef) ||
				(labelValue(job.labels, LABEL_PREFIX.project, false) === input.project && normalizeJobTitle(job.title) === normalizeJobTitle(title))
			));
			if (duplicate && duplicate.script?.path !== input.scriptPath) {
				throw new LedgerError(`${duplicate.id}: action mismatch for duplicate title/ref (existing ${duplicate.script?.path ?? "model"}, requested ${input.scriptPath ?? "model"})`);
			}
			return this.#build(doc, prepared, input);
		});
	}

	/** Intake validation shared by every create path. */
	#prepare(input: IntakeInput): { title: string; labels: string[]; externalRef: string | undefined } {
		const title = input.title.trim();
		if (title.length === 0) throw new LedgerError("intake needs a title");
		assertLabelValue(input.project, "project");
		if (!(DELIVERIES as readonly string[]).includes(input.delivery)) {
			throw new LedgerError(`delivery ${JSON.stringify(input.delivery)} must be one of ${DELIVERIES.join("|")}`);
		}
		if (input.kind && !(JOB_KINDS as readonly string[]).includes(input.kind)) {
			throw new LedgerError(`kind ${JSON.stringify(input.kind)} must be one of ${JOB_KINDS.join("|")}`);
		}
		if (input.risk && !(RISKS as readonly string[]).includes(input.risk)) {
			throw new LedgerError(`risk ${JSON.stringify(input.risk)} must be one of ${RISKS.join("|")}`);
		}
		assertScriptIntake(input);
		const known = this.#options.knownProjects;
		if (known && !known.includes(input.project)) {
			throw new LedgerError(
				`unknown project ${JSON.stringify(input.project)} — register it first; known: ${known.join(", ") || "(none)"}`,
			);
		}
		if (this.#options.archivedProjects?.includes(input.project)) {
			throw new LedgerError(`project ${JSON.stringify(input.project)} is archived — unarchive it (cp_project unarchive) before creating jobs`);
		}
		const externalRef = input.externalRef?.trim();
		if (externalRef !== undefined && (externalRef.length === 0 || /[\r\n]/.test(externalRef) || externalRef.length > 1000)) {
			throw new LedgerError(
				`external ref must be one non-empty line (a url, a file path, or the command that shows the issue), got ${JSON.stringify(input.externalRef)}`,
			);
		}
		for (const label of input.labels ?? []) {
			if (label.includes(",") || label.trim().length === 0) throw new LedgerError(`label ${JSON.stringify(label)} may not contain a comma or be empty`);
		}
		const labels = [
			...formatJobLabels({ project: input.project, delivery: input.delivery, ...(input.kind ? { kind: input.kind } : {}), ...(input.risk ? { risk: input.risk } : {}) }),
			...(input.labels ?? []),
		];
		const errors = jobLabelErrors(labels);
		if (errors.length > 0) throw new LedgerError(errors.join("; "));
		return { title, labels, externalRef };
	}

	/** Mint an id and push the new open job; runs inside `#mutate`. */
	#build(doc: JobsDocument, prepared: { title: string; labels: string[]; externalRef: string | undefined }, input: IntakeInput): Job {
		const id = mintJobId(doc.prefix, new Set(doc.jobs.map((job) => job.id)), {
			...(input.slug !== undefined ? { slug: input.slug } : {}),
			...(this.#options.random ? { random: this.#options.random } : {}),
		});
		const at = isoTimestamp(this.#now());
		const job: Job = {
			id,
			title: prepared.title,
			status: "open",
			labels: prepared.labels,
			blocked_by: [],
			comments: [],
			created_at: at,
			updated_at: at,
			...(input.description !== undefined ? { description: input.description } : {}),
			...(input.scriptPath !== undefined ? { script: { path: input.scriptPath } } : {}),
			...(prepared.externalRef !== undefined ? { external_ref: prepared.externalRef } : {}),
			...(input.assignee !== undefined ? { assignee: input.assignee } : {}),
		};
		doc.jobs.push(job);
		return job;
	}

	/**
	 * Open job already recorded for this intake: the same trimmed `external_ref`,
	 * or same project + normalized title. Closed jobs do
	 * not match — finished work may be filed again. Used by `cp_job create` only;
	 * pipeline/`cp_ask` still mint.
	 */
	findDuplicate(input: Pick<IntakeInput, "title" | "project" | "externalRef">): Job | undefined {
		const titleKey = normalizeJobTitle(input.title);
		if (titleKey.length === 0) return undefined;
		const incomingRef = input.externalRef?.trim();
		for (const job of this.read().jobs) {
			if (job.status === "closed") continue;
			if (incomingRef && job.external_ref === incomingRef) return job;
			if (labelValue(job.labels, LABEL_PREFIX.project, false) === input.project && normalizeJobTitle(job.title) === titleKey) {
				return job;
			}
		}
		return undefined;
	}

	// -- queries ------------------------------------------------------------

	async show(id: string): Promise<Job> {
		return this.#require(this.read(), id);
	}

	async list(filter: ListFilter = {}): Promise<Job[]> {
		return filterJobs(this.read(), filter);
	}

	/** Open, unblocked, not deferred — the only queue dispatch may pull from. */
	async ready(filter: Omit<ListFilter, "status" | "all"> = {}): Promise<Job[]> {
		const doc = this.read();
		return filterJobs(doc, { ...filter, status: "open" })
			.filter((job) => isReady(doc, job));
	}

	/** Every non-closed job waiting on an unresolved (open or dropped) blocker. */
	async blocked(): Promise<Job[]> {
		const doc = this.read();
		return doc.jobs
			.filter((job) => job.status !== "closed" && openBlockersOf(doc, job.id).length > 0);
	}

	/** Closed jobs are the job history; newest close first, sorted before `limit` cuts. */
	async history(filter: Omit<ListFilter, "status" | "all"> = {}): Promise<Job[]> {
		const { limit, ...rest } = filter;
		const jobs = filterJobs(this.read(), { ...rest, status: "closed" })
			.sort((a, b) => (b.closed_at ?? "").localeCompare(a.closed_at ?? "") || a.id.localeCompare(b.id));
		return limit !== undefined && limit > 0 ? jobs.slice(0, limit) : jobs;
	}

	/** Unresolved blockers of one job. The fail-closed pre-dispatch check. */
	async blockersOf(id: string): Promise<string[]> {
		return openBlockersOf(this.read(), id);
	}

	/** Dependency records retain status and close reason, including landed history. */
	async dependenciesOf(id: string): Promise<Job[]> {
		const doc = this.read();
		return this.#require(doc, id).blocked_by.map((blocker) => this.#require(doc, blocker));
	}

	/** Apply a journaled dropped-dependency answer once, atomically with its audit comment. */
	async resolveDroppedDependency(id: string, blockerId: string, answer: "proceed" | "drop" | "reopen", decisionId: string, by: string): Promise<void> {
		await this.#mutate((doc) => {
			const job = this.#require(doc, id);
			const blocker = this.#require(doc, blockerId);
			const marker = `decision ${decisionId}:`;
			if (job.comments.some((comment) => comment.text.startsWith(marker))) return;
			const at = isoTimestamp(this.#now());
			const reason = `${marker} ${answer} ${id} dependency ${blockerId} (${blocker.close_reason ?? blocker.status})`;
			if (job.status !== "closed" && job.blocked_by.includes(blockerId) && wasDropped(blocker)) {
				if (answer === "proceed") job.blocked_by = job.blocked_by.filter((dep) => dep !== blockerId);
				else if (answer === "drop") {
					job.status = "closed";
					job.closed_at = at;
					job.close_reason = `dropped: ${reason}`.slice(0, 2000);
				} else {
					blocker.comments.push({ at, author: by, text: reason });
					blocker.status = "open";
					delete blocker.closed_at;
					delete blocker.close_reason;
					blocker.updated_at = at;
				}
			}
			job.comments.push({ at, author: by, text: reason });
			job.updated_at = at;
		});
	}

	// -- transitions --------------------------------------------------------

	async update(id: string, patch: UpdatePatch): Promise<Job> {
		if (patch.status === "closed") {
			throw new LedgerError(`refusing to set ${id} to closed through update — close it with a reason (close())`);
		}
		if (patch.status !== undefined && !OPEN_JOB_STATUSES.includes(patch.status)) {
			throw new LedgerError(`status ${JSON.stringify(patch.status)} must be one of ${OPEN_JOB_STATUSES.join("|")}`);
		}
		const touches =
			patch.status !== undefined ||
			patch.assignee !== undefined ||
			patch.notes !== undefined ||
			(patch.addLabels?.length ?? 0) > 0 ||
			(patch.removeLabels?.length ?? 0) > 0 ||
			patch.comment !== undefined;
		if (!touches) throw new LedgerError(`update ${id}: nothing to change`);
		const comment = patch.comment?.trim();
		if (comment === "") throw new LedgerError(`update ${id}: empty comment`);
		return this.#mutate((doc) => {
			const job = this.#require(doc, id);
			assertFresh(job, patch.guard);
			if (comment) job.comments.push({ at: isoTimestamp(this.#now()), author: this.#actor, text: comment });
			if (patch.status !== undefined) job.status = patch.status;
			if (patch.assignee !== undefined) job.assignee = patch.assignee;
			if (patch.notes !== undefined) job.notes = patch.notes;
			const removed = new Set(patch.removeLabels ?? []);
			job.labels = [...job.labels.filter((label) => !removed.has(label)), ...(patch.addLabels ?? []).filter((label) => !job.labels.includes(label))];
			requireJobLabels(job);
			job.updated_at = isoTimestamp(this.#now());
			return job;
		});
	}

	/** Claim: in_progress + the worker alias that holds it. Never a deferred job; a teardown reopen only by a dispatch. */
	async claim(id: string, assignee: string, options: { dispatch?: boolean } = {}): Promise<Job> {
		return this.#mutate((doc) => { // check and claim in one serialized write: a teardown reopen cannot land between them
			const job = this.#require(doc, id);
			const torn = job.labels.filter((label) => (TORN_DOWN_LABELS as readonly string[]).includes(label));
			if (job.status === "deferred" || (torn.length && !options.dispatch)) throw new LedgerError(job.status === "deferred" ? deferredRefusal(id) : `${id} waits on a decision after teardown (${torn.join(", ")}): re-enter it with cp_dispatch ${id}, or cp_job drop ${id}`);
			Object.assign(job, { status: "in_progress", assignee, labels: job.labels.filter((label) => !torn.includes(label)), updated_at: isoTimestamp(this.#now()) });
			return job;
		});
	}

	/**
	 * Close with a reason. Idempotent for the same reason; a different reason
	 * is refused, because a close is a fact and not an edit.
	 */
	async close(id: string, reason: string, guard?: RowGuard): Promise<Job> {
		const trimmed = reason.trim();
		if (trimmed.length === 0) throw new LedgerError(`close ${id}: a reason is required (PR url, artifact, or "dropped: …")`);
		return this.#mutate((doc) => {
			const job = this.#require(doc, id);
			assertFresh(job, guard);
			if (job.status === "closed") {
				if (job.close_reason === trimmed) return job;
				throw new LedgerError(`${id} is already closed (${job.close_reason}) — a close is a fact; reopen it deliberately before closing it for another reason`);
			}
			const at = isoTimestamp(this.#now());
			job.status = "closed";
			job.closed_at = at;
			job.close_reason = trimmed;
			job.updated_at = at;
			return job;
		});
	}

	/** Dropped work is closed with a reason, never deleted. */
	async drop(id: string, reason: string): Promise<Job> {
		const trimmed = reason.trim();
		if (trimmed.length === 0) throw new LedgerError(`drop ${id}: say why it was dropped`);
		return this.close(id, trimmed.startsWith("dropped:") ? trimmed : `dropped: ${trimmed}`);
	}

	/** Blockers and decisions are comments; the job's status does not change. */
	async comment(id: string, text: string): Promise<Job> {
		const trimmed = text.trim();
		if (trimmed.length === 0) throw new LedgerError(`comment ${id}: empty comment`);
		return this.#mutate((doc) => {
			const job = this.#require(doc, id);
			const at = isoTimestamp(this.#now());
			job.comments.push({ at, author: this.#actor, text: trimmed });
			job.updated_at = at;
			return job;
		});
	}

	// -- dependencies -------------------------------------------------------

	/** `blockedId` cannot start until `blockerId` closes. Refuses self, unknown ids and cycles. */
	async addDep(blockedId: string, blockerId: string): Promise<void> {
		if (blockedId === blockerId) throw new LedgerError(`${blockedId} cannot depend on itself`);
		await this.#mutate((doc) => {
			const blocked = this.#require(doc, blockedId);
			this.#require(doc, blockerId);
			if (blocked.blocked_by.includes(blockerId)) return;
			blocked.blocked_by.push(blockerId);
			const cycle = findDependencyCycle(doc.jobs);
			if (cycle) throw new LedgerError(`refusing dependency ${blockedId} -> ${blockerId}: dependency cycle ${cycle.join(" -> ")}`);
			blocked.updated_at = isoTimestamp(this.#now());
		});
	}

	async removeDep(blockedId: string, blockerId: string): Promise<void> {
		await this.#mutate((doc) => {
			const blocked = this.#require(doc, blockedId);
			if (!blocked.blocked_by.includes(blockerId)) return;
			blocked.blocked_by = blocked.blocked_by.filter((id) => id !== blockerId);
			blocked.updated_at = isoTimestamp(this.#now());
		});
	}

	/** Retarget only the named edges, atomically; a completed projection is safe to replay. */
	async retargetDeps(edges: readonly { dependent_job_id: string; original_blocker_id: string; replacement_blocker_id: string }[], assertCurrent?: () => void): Promise<void> {
		await this.#mutate((doc) => {
			assertCurrent?.();
			for (const edge of edges) {
				const job = this.#require(doc, edge.dependent_job_id);
				if (job.status !== "open") throw new LedgerError(`${job.id}: dependency projection requires an open job`);
				this.#require(doc, edge.replacement_blocker_id);
				if (!job.blocked_by.includes(edge.original_blocker_id)) {
					if (job.blocked_by.includes(edge.replacement_blocker_id)) continue;
					throw new LedgerError(`${job.id}: dependency ${edge.original_blocker_id} changed; no edge retargeted`);
				}
				job.blocked_by = [...new Set(job.blocked_by.map((id) => id === edge.original_blocker_id ? edge.replacement_blocker_id : id))];
				job.updated_at = isoTimestamp(this.#now());
			}
			const cycle = findDependencyCycle(doc.jobs);
			if (cycle) throw new LedgerError(`refusing dependency retarget: dependency cycle ${cycle.join(" -> ")}`);
		});
	}

	// -- import -------------------------------------------------------------

	/** Append pre-built records. A duplicate id refuses the whole batch. */
	async importJobs(jobs: readonly Job[]): Promise<void> {
		await this.#mutate((doc) => {
			const existing = new Set(doc.jobs.map((job) => job.id));
			const duplicates = jobs.filter((job) => existing.has(job.id)).map((job) => job.id);
			if (duplicates.length > 0) throw new LedgerError(`refusing import: already in the ledger: ${duplicates.join(", ")}`);
			doc.jobs.push(...jobs.map((job) => structuredClone(job)));
		});
	}

	// -- internals ----------------------------------------------------------

	#require(doc: JobsDocument, id: string): Job {
		const job = doc.jobs.find((candidate) => candidate.id === id);
		if (!job) throw new LedgerError(`${id}: no such job in ${this.file}`);
		return job;
	}

	/** Read → mutate a clone → validate → archive retired fields → atomic write, serialized per file. */
	#mutate<T>(fn: (doc: JobsDocument) => T): Promise<T> {
		return queued(this.file, async () => {
			const before = validatedJobsDocumentAt(this.file); // shared and frozen: read only, the draft is the copy
			const draft = structuredClone(before);
			const out = fn(draft);
			const result = validateJobsDocument(draft, { tolerateLegacyLabels: true });
			const previous = new Map(before.jobs.map((job) => [job.id, job]));
			const labelErrors = draft.jobs.flatMap((job) => isDeepStrictEqual(job, previous.get(job.id)) ? [] : jobLabelErrors(job.labels).map((error) => `${job.id}: ${error}`));
			if (!result.ok || labelErrors.length > 0) throw new LedgerError(`refusing to write an invalid jobs document:\n  ${[...(!result.ok ? result.errors : []), ...labelErrors].join("\n  ")}`);
			// Mandatory and before the write: `this.read()` already dropped the
			// retired fields, so this is the last moment they exist anywhere.
			archiveLegacyJobFields(this.file, legacyArchiveFile(this.home), isoTimestamp(this.#now()));
			try {
				atomicWriteJson(this.file, result.value);
			} catch (error) {
				throw new LedgerError(`could not write ${this.file}: ${(error as Error).message}`);
			}
			return out;
		});
	}
}
