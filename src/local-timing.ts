/** Local command timing (slices A and B), opt-in and parent-only: pairs live shell start/end per attachment, classifies
 * the command into a constant family and appends one row with host snapshots to `state/local-timing/commands.jsonl`,
 * plus one `setup` row per dispatch. No argv, target, path, output or environment value ever reaches disk. */
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, existsSync, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, writeSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { boundedText } from "./approved-inputs.ts";
import { LAYOUT } from "./contracts.ts";
import { extract, lexCommands } from "./drivers/claude-bash-lex.ts";
import { type HostSnapshot, hostFields, type ProcReader, readProc, sampleHost } from "./local-host-sample.ts";
import { rotateLog } from "./service/daemon-files.ts";
import type { WorkerEvent } from "./worker-process.ts";
import type { DepsOutcome } from "./worktree-deps.ts";

export const LOCAL_TIMING_CONFIG = "local-timing.json";
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const WARN_INTERVAL_MS = 10 * 60_000;
const MAX_WORKLOADS_PER_JOB = 1000;
const MAX_JOB_HISTORIES = 256;
const ALIAS = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const TOKEN = /^[a-z][a-z0-9-]{0,31}$/;

/** External OS inputs, injectable for tests only; defaults are the real /proc, `performance.now()` and wall clock. */
export interface TimingPorts {
	readProc?: ProcReader;
	monotonic?: () => number;
	now?: () => number;
	warn?: (line: string) => void;
}

export interface TimingConfig {
	/** Approved project name -> alias written on rows; any other project writes nothing. A Map: no inherited names. */
	projects: ReadonlyMap<string, string>;
	device?: string;
	max_bytes?: number;
}

/** What an attachment is; a missing project authorizes no row, but the worker still counts as active. */
export interface TimingScope {
	surface: "worker" | "gate" | "review" | "quality";
	project?: string;
	role?: string;
	driver?: string;
}

export interface TimingObserver {
	event(event: WorkerEvent, seq: number | undefined): void;
	close(): void;
}

export type SetupStage = "lease" | "checkout" | "deps";

/** One dispatch's setup (slice B): timed stages, then one `setup` row at spawn (`end()`) or failure (`end(true)`). */
export interface SetupTimer {
	readonly clock: () => number;
	/** Times `run`; a throw writes the failed row naming this stage and is rethrown unchanged. */
	stage<T>(name: SetupStage, run: () => Promise<T>): Promise<T>;
	deps(outcome: DepsOutcome): DepsOutcome;
	end(failed?: boolean): void;
}

const NO_SETUP: SetupTimer = { clock: () => performance.now(), stage: (_name, run) => run(), deps: (outcome) => outcome, end: () => {} };

/** The dispatch's setup timer; a no-op without opted-in timing or for an unlisted project. */
export const setupTimer = (timing: LocalTiming | undefined, jobId: string, project: string): SetupTimer => timing?.setup(jobId, project) ?? NO_SETUP;

/** `current`, `skipped`, `failed`, or why an install ran (`missing`/`stale`); reuse of a lease is never a cache hit. */
const depsState = (deps: DepsOutcome | undefined): string | null => (!deps ? null : deps.outcome === "installed" ? deps.reason ?? null : deps.outcome);
const jobKey = (jobId: string): string => createHash("sha256").update(jobId).digest("hex").slice(0, 16);

function parseConfig(raw: unknown): (TimingConfig & { enabled: boolean }) {
	const value = raw as { enabled?: unknown; projects?: unknown; device?: unknown; max_bytes?: unknown } | null;
	if (typeof value !== "object" || value === null) throw new Error("not an object");
	if (typeof value.enabled !== "boolean") throw new Error("enabled must be true or false");
	const projects = value.projects as Record<string, unknown> | undefined;
	if (typeof projects !== "object" || projects === null || Array.isArray(projects)) throw new Error("projects must map project names to aliases");
	for (const [name, alias] of Object.entries(projects)) if (typeof alias !== "string" || !ALIAS.test(alias)) throw new Error(`alias for ${name} must match ${ALIAS}`);
	if (value.device !== undefined && (typeof value.device !== "string" || !/^[\w-]{1,32}$/.test(value.device))) throw new Error("device must be one block device name");
	if (value.max_bytes !== undefined && (!Number.isInteger(value.max_bytes) || (value.max_bytes as number) < 4096)) throw new Error("max_bytes must be an integer >= 4096");
	return { enabled: value.enabled, projects: new Map(Object.entries(projects as Record<string, string>)),
		...(value.device ? { device: value.device as string } : {}), ...(value.max_bytes ? { max_bytes: value.max_bytes as number } : {}) };
}

/** The parent's timing context, or undefined when `data/local-timing.json` is absent, disabled or invalid. */
export function localTimingFor(home: string, ports: TimingPorts = {}): LocalTiming | undefined {
	const file = join(home, LAYOUT.data, LOCAL_TIMING_CONFIG);
	if (!existsSync(file)) return undefined;
	try {
		// The check arms O_NOFOLLOW; O_NONBLOCK and the regular-file and byte-cap checks keep a FIFO from stalling start.
		const config = parseConfig(JSON.parse(boundedText(file, () => {})));
		return config.enabled ? new LocalTiming(home, config, ports) : undefined;
	} catch (error) {
		(ports.warn ?? defaultWarn)(`[local-timing] disabled: ${file}: ${(error as Error).message}`);
		return undefined;
	}
}

const defaultWarn = (line: string): void => void process.stderr.write(`${line}\n`);

const DISPLAY_ONLY = new Set(["head", "tail", "grep", "tee", "cat", "less", "sort", "wc", "cut", "uniq"]);
const UNRESOLVED_WORDS = new Set(["cd", "pushd", "popd", "for", "while", "until", "if", "case", "select", "function", "do", "done", "{", "}", "eval", "exec", "source", "."]);
const NPM_SCRIPTS = new Set(["test", "test:one", "test:e2e", "test:unit", "build", "build:viewer", "lint", "typecheck"]);
const NPX_TOOLS = new Set(["tsc", "eslint", "vitest", "jest"]);

function npmScript(name: string): string | undefined {
	if (NPM_SCRIPTS.has(name)) return name;
	return /^test[\w:-]+$/.test(name) ? "test:other" : /^build[\w:-]+$/.test(name) ? "build:other" : /^lint[\w:-]+$/.test(name) ? "lint:other" : undefined;
}

/** A measured command: its written family, and in memory only its npm script and remaining argument words. */
interface Measured { family: string; script: string; rest: string[] }

/** The constant family of one simple command after literal prefixes (env assignments, `time`, `timeout N`). */
function familyOf(words: readonly string[]): Measured | undefined {
	let i = 0;
	while (i < words.length) {
		const word = words[i] as string;
		if (/^[A-Za-z_]\w*=/.test(word) || word === "time" || word === "env") i++;
		else if (word === "timeout" && /^\d+(?:\.\d+)?[smhd]?$/.test(words[i + 1] ?? "")) i += 2;
		else break;
	}
	const [a, b, c] = [words[i], words[i + 1], words[i + 2]];
	const take = (family: string | undefined, used: number, script = "") => (family ? { family, script, rest: words.slice(i + used) } : undefined);
	if (a === "npm") {
		// `script` is the canonical npm script apart from its arguments: `npm t` = `npm test` = `npm run test`, while
		// test:api and test:ui share the family test:other but never the workload identity.
		if (b === "test" || b === "t") return take("test", 2, "test");
		if (b === "ci") return take("npm-ci", 2);
		if (b === "install" || b === "i") return take("npm-install", 2);
		if ((b === "run" || b === "run-script") && c) return take(npmScript(c), 3, c);
	}
	if (a === "npx" && b && NPX_TOOLS.has(b)) return take(b, 2);
	if (a === "npx" && b === "playwright" && c === "test") return take("playwright", 3);
	if (a === "node" && b === "--test") return take("node-test", 2);
	if (a === "docker" && b === "build") return take("docker-build", 2);
	if (a === "docker" && b === "compose" && c === "build") return take("docker-build", 3);
	return undefined;
}

export interface Classified {
	family: string;
	/** In-memory workload identity (family + target + flags); never written. Absent for batches and unresolved. */
	key?: string;
}

/**
 * A measured family, `batch` (several measured commands, one duration) or `unresolved` (a measured command inside
 * a compound, loop, substitution, directory change or background launch); undefined when nothing is measured.
 */
export function classifyCommand(command: unknown): Classified | undefined {
	if (typeof command !== "string" || command.length > 16_384) return undefined;
	const nested: string[] = [];
	const cmds = lexCommands(extract(command, nested)).filter((cmd) => cmd.words.length > 0);
	const measured: Measured[] = [];
	let unresolved = nested.length > 0, other = false;
	cmds.forEach((cmd, k) => {
		const words = cmd.words.map((word) => word.text);
		const hit = familyOf(words);
		if (cmd.depth > 0 || cmd.sep === "&" || UNRESOLVED_WORDS.has(words[0] as string)) unresolved = true;
		if (hit) measured.push(hit);
		else if (!(k > 0 && cmds[k - 1]?.sep === "|" && DISPLAY_ONLY.has(words[0] as string))) other = true;
	});
	if (measured.length === 0) return undefined;
	if (unresolved || other) return { family: "unresolved" };
	if (measured.length > 1) return { family: "batch" };
	const only = measured[0] as Measured;
	return { family: only.family, key: [only.family, only.script, ...only.rest].join("\u0000") };
}

interface Identity { epoch: string; ordinals: Map<string, number>; resumed: boolean }

interface Inflight {
	attach: number;
	jobId: string;
	scope: TimingScope;
	generation: number;
	family: string;
	ordinal: number | null;
	workload: "first" | "repeat" | "unknown";
	epoch: string;
	background: boolean;
	seq: number | null;
	startMs: number;
	mono: number;
	snapshot: HostSnapshot;
	workers: number;
	commands: number;
	setup: Setup | undefined;
}

/** The job's last spawned setup in this parent; absent after a restart or for a revived-only run. */
interface Setup { id: string; state: string | null }

const bounded = (value: unknown): string | null => (typeof value === "string" && TOKEN.test(value) ? value : null);

export class LocalTiming {
	readonly #home: string;
	readonly #config: TimingConfig;
	readonly #read: ProcReader;
	readonly #monotonic: () => number;
	readonly #now: () => number;
	readonly #warn: (line: string) => void;
	readonly #active = new Set<number>();
	readonly #inflight = new Map<string, Inflight>();
	readonly #jobs = new Map<string, Identity>();
	readonly #evicted = new Set<string>();
	readonly #setups = new Map<string, Setup>();
	#attachments = 0;
	#warnedAt = Number.NEGATIVE_INFINITY;

	constructor(home: string, config: TimingConfig, ports: TimingPorts = {}) {
		this.#home = home;
		this.#config = config;
		this.#read = ports.readProc ?? readProc;
		this.#monotonic = ports.monotonic ?? (() => performance.now());
		this.#now = ports.now ?? Date.now;
		this.#warn = ports.warn ?? defaultWarn;
	}

	get file(): string {
		return join(this.#home, LAYOUT.state, "local-timing", "commands.jsonl");
	}

	/** One live attachment; `generation` is the worker ordinal (spawned/revived markers) at attach time. */
	observe(jobId: string, scope: TimingScope, generation: number): TimingObserver {
		const id = ++this.#attachments;
		let closed = false;
		return {
			event: (event, seq) => {
				if (!closed) this.#guard(() => this.#event(id, jobId, scope, generation, event, seq));
			},
			close: () => {
				if (closed) return;
				closed = true;
				this.#guard(() => this.#close(id));
			},
		};
	}

	/** Stages are timed on this parent's monotonic clock from lease start; only `npm ci` has its own nested timer. */
	setup(jobId: string, project: string): SetupTimer {
		const alias = this.#config.projects.get(project);
		if (alias === undefined) return NO_SETUP;
		const id = randomBytes(8).toString("hex"), startMs = this.#now(), mono = this.#monotonic();
		const ms: Partial<Record<SetupStage, number>> = {};
		let current: SetupStage | undefined, deps: DepsOutcome | undefined, done = false;
		const timer: SetupTimer = {
			clock: this.#monotonic,
			stage: async (name, run) => {
				let at = 0;
				this.#guard(() => void (at = this.#monotonic(), current = name));
				const settle = () => this.#guard(() => void (ms[name] = Math.max(0, Math.round(this.#monotonic() - at))));
				try {
					const value = await run();
					settle();
					current = undefined;
					return value;
				} catch (error) {
					settle();
					timer.end(true);
					throw error;
				}
			},
			deps: (outcome) => (deps = outcome),
			end: (failed = false) => {
				if (done) return;
				done = true;
				this.#guard(() => {
					const state = depsState(deps);
					if (!failed) {
						this.#setups.delete(jobId);
						this.#setups.set(jobId, { id, state });
						const [oldest] = this.#setups.keys();
						if (this.#setups.size > MAX_JOB_HISTORIES && oldest !== undefined) this.#setups.delete(oldest);
					}
					// A failure inside a stage names it; one between stages (preflight, brief, spawn) is `other`.
					this.#append(`${JSON.stringify({
						v: 1, kind: "setup", start: new Date(startMs).toISOString(), end: new Date(this.#now()).toISOString(),
						project_alias: alias, job_key: jobKey(jobId), setup_id: id, outcome: failed ? "failed" : "spawned", failed_stage: failed ? (current ?? "other") : null,
						lease_ms: ms.lease ?? null, checkout_ms: ms.checkout ?? null, deps_ms: ms.deps ?? null, install_ms: deps?.install_ms ?? null,
						total_ms: Math.max(0, Math.round(this.#monotonic() - mono)), deps_state: state, deps_reason: deps?.reason ?? null,
					})}\n`);
				});
			},
		};
		return timer;
	}

	#event(id: number, jobId: string, scope: TimingScope, generation: number, event: WorkerEvent, seq: number | undefined): void {
		if (event.type === "agent_start") this.#active.add(id);
		else if (event.type === "agent_end" || event.type === "agent_settled") this.#active.delete(id);
		else if (event.type === "tool_execution_start" && String(event.toolName).toLowerCase() === "bash") {
			const args = (event.args ?? {}) as { command?: unknown; run_in_background?: unknown };
			const classified = classifyCommand(args.command);
			const key = `${id}\u0000${String(event.toolCallId)}`;
			if (!classified || this.#inflight.has(key)) return;
			this.#active.add(id);
			// An unlisted project's call still counts as load; it keeps no workload history and writes no row.
			const identity = scope.project !== undefined && this.#config.projects.has(scope.project) ? this.#identity(jobId, generation) : undefined;
			const known = classified.key === undefined ? undefined : identity?.ordinals.get(classified.key);
			let ordinal: number | null = known ?? null;
			if (identity && classified.key !== undefined && known === undefined && identity.ordinals.size < MAX_WORKLOADS_PER_JOB) {
				ordinal = identity.ordinals.size + 1;
				identity.ordinals.set(classified.key, ordinal);
			}
			const workload = known !== undefined ? "repeat" : ordinal !== null && identity?.resumed === false ? "first" : "unknown";
			const entry: Inflight = { attach: id, jobId, scope, generation, family: classified.family, ordinal, workload, epoch: identity?.epoch ?? "",
				background: args.run_in_background === true, seq: seq ?? null, startMs: 0, mono: 0, snapshot: { psi: {} }, workers: 0, commands: 0, setup: this.#setups.get(jobId) };
			this.#inflight.set(key, entry);
			entry.workers = this.#active.size;
			entry.commands = this.#inflight.size;
			entry.mono = this.#monotonic();
			entry.startMs = this.#now();
			entry.snapshot = sampleHost(this.#read, this.#config.device);
		} else if (event.type === "tool_execution_end") {
			const key = `${id}\u0000${String(event.toolCallId)}`;
			const entry = this.#inflight.get(key);
			if (!entry) return;
			const [workers, commands] = [this.#active.size, this.#inflight.size];
			const mono = this.#monotonic(), endMs = this.#now(), snapshot = sampleHost(this.#read, this.#config.device);
			this.#inflight.delete(key);
			const outcome = entry.background || event.background === true ? "background" : event.isError === true ? "tool_error" : "returned";
			this.#write(entry, { endMs, elapsedMs: Math.round(mono - entry.mono), seq: seq ?? null, workers, commands, snapshot, outcome,
				exitCode: typeof event.exitCode === "number" && Number.isInteger(event.exitCode) ? event.exitCode : null });
		}
	}

	/** Exit or detach: the worker stops counting and its open calls become incomplete rows, never durations. */
	#close(id: number): void {
		this.#active.delete(id);
		// Every open call leaves the counts before any write, so one failed write never strands a phantom command.
		const open = [...this.#inflight].filter(([, entry]) => entry.attach === id);
		for (const [key] of open) this.#inflight.delete(key);
		for (const [, entry] of open) {
			this.#guard(() => this.#write(entry, { endMs: null, elapsedMs: null, seq: null, workers: null, commands: null, snapshot: undefined, outcome: "incomplete", exitCode: null }));
		}
	}

	#identity(jobId: string, generation: number): Identity {
		let identity = this.#jobs.get(jobId);
		if (identity) this.#jobs.delete(jobId);
		else {
			// A map that starts after an earlier worker generation, or after this job's history was evicted, has no cache
			// history: its first sightings are unknown.
			identity = { epoch: randomBytes(8).toString("hex"), ordinals: new Map(), resumed: this.#evicted.delete(jobId) || generation > 1 };
		}
		this.#jobs.set(jobId, identity);
		const [oldest] = this.#jobs.keys();
		if (this.#jobs.size > MAX_JOB_HISTORIES && oldest !== undefined) {
			this.#jobs.delete(oldest);
			// shortcut: evicted job ids (not their workloads) stay for this parent's life; bound them if parents run for years.
			this.#evicted.add(oldest);
		}
		return identity;
	}

	#write(entry: Inflight, end: { endMs: number | null; elapsedMs: number | null; seq: number | null; workers: number | null; commands: number | null;
		snapshot: HostSnapshot | undefined; outcome: string; exitCode: number | null }): void {
		const alias = entry.scope.project === undefined ? undefined : this.#config.projects.get(entry.scope.project);
		if (alias === undefined) return;
		const row = {
			v: 1, kind: "command",
			start: new Date(entry.startMs).toISOString(), end: end.endMs === null ? null : new Date(end.endMs).toISOString(),
			elapsed_ms: end.elapsedMs,
			project_alias: alias,
			job_key: jobKey(entry.jobId), setup_id: entry.setup?.id ?? null, deps_state: entry.setup?.state ?? null,
			observation_epoch: entry.epoch, workload_ordinal: entry.ordinal, workload: entry.workload,
			generation: entry.generation, surface: entry.scope.surface, role: bounded(entry.scope.role), driver: bounded(entry.scope.driver),
			seq_start: entry.seq, seq_end: end.seq,
			family: entry.family, outcome: end.outcome, exit_code: end.exitCode,
			workers_start: entry.workers, commands_start: entry.commands, workers_end: end.workers, commands_end: end.commands,
			sample_scope: "host", device: this.#config.device ?? null,
			...hostFields(entry.snapshot, end.snapshot, end.elapsedMs),
		};
		this.#append(`${JSON.stringify(row)}\n`);
	}

	#append(line: string): void {
		const dir = join(this.#home, LAYOUT.state, "local-timing"), prev = `${this.file}.1`;
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		// Creation modes do not apply to existing paths: each must be ours, of its type and (a file) singly linked, so a
		// chmod, rotation or append can never reach another file; then it is made private.
		const uid = process.getuid?.();
		const unsafe = (path: string, stat: { isDirectory(): boolean; isFile(): boolean; uid: number; nlink: number }, isDir: boolean) =>
			!(isDir ? stat.isDirectory() : stat.isFile() && stat.nlink === 1) || (uid !== undefined && stat.uid !== uid)
				? new Error(`${path} is not a ${isDir ? "directory" : "singly linked regular file"} owned by this user; refusing to write`) : undefined;
		for (const path of [dir, this.file, prev]) {
			const stat = lstatSync(path, { throwIfNoEntry: false });
			if (!stat) continue;
			const error = unsafe(path, stat, path === dir);
			if (error) throw error;
			if ((stat.mode & 0o077) !== 0) chmodSync(path, path === dir ? 0o700 : 0o600);
		}
		rotateLog(this.file, prev, this.#config.max_bytes ?? DEFAULT_MAX_BYTES);
		const fd = openSync(this.file, constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
		try {
			const stat = fstatSync(fd);
			const error = unsafe(this.file, stat, false);
			if (error) throw error;
			if ((stat.mode & 0o077) !== 0) fchmodSync(fd, 0o600);
			// A tail left by an earlier failed write is closed off first, so it stays one bad line, never two.
			const last = Buffer.alloc(1);
			const torn = stat.size > 0 && readSync(fd, last, 0, 1, stat.size - 1) === 1 && last[0] !== 0x0a;
			const bytes = Buffer.from(torn ? `\n${line}` : line);
			for (let off = 0; off < bytes.length;) {
				const n = writeSync(fd, bytes, off);
				if (n <= 0) throw new Error(`${this.file}: short write`);
				off += n;
			}
		} finally {
			closeSync(fd);
		}
	}

	/** Timing never breaks recording, intake or usage; a failure is one rate-limited line, not a silent zero. */
	#guard(run: () => void): void {
		try {
			run();
		} catch (error) {
			const at = this.#now();
			if (at - this.#warnedAt < WARN_INTERVAL_MS) return;
			this.#warnedAt = at;
			this.#warn(`[local-timing] row not written: ${String((error as Error).message).slice(0, 200)}`);
		}
	}
}
