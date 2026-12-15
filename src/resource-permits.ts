/** One parent owns the home. Each queue transition is synchronous through its durable rename. */
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { LAYOUT, type Job } from "./contracts.ts";
import { DispatchError } from "./dispatch-error.ts";
import { FleetStore, isLockHolderAlive } from "./fleet.ts";
import { atomicWriteJson } from "./json-store.ts";
import { readJobsDocument } from "./ledger.ts";
import { readParentLock } from "./parent-lock.ts";
import { assertResourcesFree } from "./ops-jobs.ts";

const Name = Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$" });
const Capacity = Type.Integer({ minimum: 1, maximum: 64 });
const Pid = Type.Integer({ minimum: 1 });
const Entry = Type.Object({
	id: Type.String(), job: Type.String(), parent: Pid, queued_at: Type.String(),
	request: Type.Array(Type.Object({ name: Name, capacity: Capacity }), { minItems: 1 }),
	granted_at: Type.Optional(Type.String()), group: Type.Optional(Pid),
});
const State = Type.Object({
	queue: Type.Array(Entry),
	interrupted: Type.Array(Type.Object({ ...Entry.properties, observed_at: Type.String() })),
});
type Queue = Static<typeof State>;
type Permit = Static<typeof Entry>;
type JobClaim = Pick<Job, "id" | "labels">;

export class PermitError extends Error {}

function read(file: string, fallback: unknown): unknown {
	try { return JSON.parse(readFileSync(file, "utf8")); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback;
		throw new PermitError(`cannot read ${file}`);
	}
}

const ledger = (home: string) => join(home, LAYOUT.state, "resource-permits.json");
const save = (home: string, state: Queue) => atomicWriteJson(ledger(home), state, { syncDir: true });

function groupExited(group: number): boolean {
	try { process.kill(-group, 0); }
	catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
	// A container's PID 1 can leave an exited group visible to kill(0) forever.
	if (process.platform !== "linux") return false;
	let zombies = false;
	try {
		for (const pid of readdirSync("/proc")) {
			if (!/^\d+$/.test(pid)) continue;
			let stat: string;
			try { stat = readFileSync("/proc/" + pid + "/stat", "utf8"); }
			catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
				return false;
			}
			const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
			if (Number(fields[2]) !== group) continue;
			if (fields[0] !== "Z" || fields[17] !== "1") return false;
			zombies = true;
		}
	} catch { return false; } // An unreadable process table proves no exit.
	return zombies;
}

const now = () => new Date().toISOString();

function load(home: string): Queue {
	const state = read(ledger(home), { queue: [], interrupted: [] });
	if (!Value.Check(State, state)) throw new PermitError("invalid resource-permits.json");
	const before = state.queue.length;
	state.queue = state.queue.filter((row) => {
		if (isLockHolderAlive(row.parent, row.queued_at) || (row.group && !groupExited(row.group))) return true;
		state.interrupted.push({ ...row, observed_at: now() });
		return false;
	});
	if (state.queue.length !== before) {
		state.interrupted = state.interrupted.slice(-100);
		save(home, state);
	}
	return state;
}

export function recoverPermits(home: string): void {
	const state = load(home);
	if (state.queue.some((row) => !isLockHolderAlive(row.parent, row.queued_at))) {
		setTimeout(() => {
			try {
				const lock = readParentLock(home);
				if (lock.state === "held" && lock.record.pid === process.pid) recoverPermits(home);
			}
			catch (error) { process.stderr.write(`resource permit recovery: ${String(error)}\n`); }
		}, 1000).unref();
	}
}

const reserving = new Map<string, Set<JobClaim>>();
const labels = (job: JobClaim) => (job.labels ?? []).filter((s) => s.startsWith("resource:"));

function checkJobs(home: string, job: JobClaim): void {
	const lock = readParentLock(home);
	if (lock.state !== "absent" && (lock.state !== "held" || lock.record.pid !== process.pid)) {
		throw new PermitError("resource permits require the parent that holds this home");
	}
	assertResourcesFree(job, new FleetStore({ home }).read().jobs, readJobsDocument(home).jobs);
	for (const other of reserving.get(home) ?? []) {
		const held = labels(job).find((key) => labels(other).includes(key));
		if (held && other.id !== job.id) throw new DispatchError(`${held} is reserved for dispatch of ${other.id}`);
	}
}

/** Cover the gap between preflight and fleet registration. A whole-job label is exclusive at any capacity. */
export function reserveJobResources(dir: string, job: JobClaim): () => void {
	const wanted = labels(job);
	if (!wanted.length) return () => {};
	const home = realpathSync(dir);
	checkJobs(home, job);
	for (const row of load(home).queue) {
		const held = row.request.find(({ name }) => wanted.includes(`resource:${name}`));
		if (held) throw new DispatchError(`resource:${held.name} is queued or in use by a workspace command for ${row.job}`);
	}
	const pending = reserving.get(home) ?? new Set<JobClaim>();
	pending.add(job);
	reserving.set(home, pending);
	return () => {
		pending.delete(job);
		if (!pending.size) reserving.delete(home);
	};
}

function canGrant(queue: Permit[], row: Permit): boolean {
	for (const { name, capacity } of row.request) {
		let used = 0;
		let limit = capacity;
		for (const other of queue) {
			if (row === other) break;
			const match = other.request.find((r) => r.name === name);
			if (!match) continue;
			// Earlier waiters keep their place even when blocked on a different resource.
			if (!other.granted_at) return false;
			limit = Math.min(limit, match.capacity);
			if (++used >= limit) return false;
		}
	}
	return true;
}

const waiting = new Map<string, () => void>();
function changed(id: string): Promise<void> {
	return new Promise((resolve) => {
		const wake = () => {
			clearTimeout(timer);
			waiting.delete(id);
			resolve();
		};
		// A dead parent's orphan group can disappear without a child exit on this parent.
		const timer = setTimeout(wake, 1000);
		waiting.set(id, wake);
	});
}

function update(home: string, id: string, change: (row: Permit, state: Queue) => boolean): boolean {
	const state = load(home);
	const row = state.queue.find((item) => item.id === id);
	if (!row) throw new PermitError("workspace permit disappeared");
	if (!change(row, state)) return false;
	save(home, state);
	for (const wake of waiting.values()) wake();
	return true;
}

export interface PermitHandle {
	id: string;
	starting: (group: number) => void;
}

export async function withPermit<T>(dir: string, job: string, names: string[], run: (permit?: PermitHandle) => Promise<T>): Promise<T> {
	if (!names.length) return run();
	const home = realpathSync(dir);
	const limits = read(join(home, LAYOUT.data, "resource-capacities.json"), {});
	if (!limits || typeof limits !== "object" || Array.isArray(limits)
		|| Object.entries(limits).some(([name, value]) => !Value.Check(Name, name) || !Value.Check(Capacity, value))) {
		throw new PermitError("invalid resource-capacities.json (expected resource names and capacities 1–64)");
	}
	const capacity = new Map<string, number>(Object.entries(limits));
	const request = names.map((name) => ({ name, capacity: capacity.get(name) ?? 1 }));
	const id = randomUUID();
	const claim = { id: job, labels: names.map((name) => `resource:${name}`) };
	checkJobs(home, claim);
	const state = load(home);
	state.queue.push({ id, job, parent: process.pid, queued_at: now(), request });
	save(home, state);
	let group: number | undefined;
	try {
		while (!update(home, id, (row, { queue }) => {
			if (!canGrant(queue, row)) return false;
			checkJobs(home, claim);
			row.granted_at = now();
			return true;
		})) await changed(id);
		return await run({ id, starting(pid) {
			group = pid;
			update(home, id, (row) => { row.group = pid; return true; });
		} });
	} finally {
		// A supervisor can exit before its descendants. Neither elapsed time nor a kill request proves exit.
		while (group && !groupExited(group)) await delay(100);
		update(home, id, (row, state) => {
			state.queue.splice(state.queue.indexOf(row), 1);
			return true;
		});
	}
}
