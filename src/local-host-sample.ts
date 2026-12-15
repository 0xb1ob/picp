/**
 * Host counters read at both edges of a timed command (local timing, slice A): bounded Linux /proc reads, no
 * subprocess, no periodic sampler. Every value is host-wide; a missing or reset counter is null, never zero.
 */
import { closeSync, openSync, readSync } from "node:fs";

/** Raw text of one /proc file, or undefined when it cannot be read. */
export type ProcReader = (path: string) => string | undefined;

const PROC_READ_MAX = 256 * 1024;

export const readProc: ProcReader = (path) => {
	let fd: number | undefined;
	try {
		fd = openSync(path, "r");
		const buf = Buffer.alloc(PROC_READ_MAX);
		let used = 0;
		for (let n = -1; n !== 0 && used < buf.length; used += n) n = readSync(fd, buf, used, buf.length - used, null);
		return buf.toString("utf8", 0, used);
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
};

interface Psi { avg10: number; totalUs: number }

export interface HostSnapshot {
	/** Aggregate CPU jiffies over user..steal; guest and guest_nice are already inside user and nice. */
	cpu?: { total: number; idle: number; iowait: number; steal: number; fields: number[] };
	cpus?: number;
	load?: [number, number, number];
	memAvailableKib?: number;
	swapUsedKib?: number;
	swap?: { in: number; out: number };
	psi: { cpu?: Psi; memory?: Psi; io?: Psi };
	disk?: { readSectors: number; writeSectors: number; ioMs: number };
}

const num = (text: string | undefined): number | undefined => {
	const value = text === undefined ? Number.NaN : Number(text);
	return Number.isFinite(value) ? value : undefined;
};
const field = (text: string | undefined, name: string): number | undefined =>
	num(new RegExp(`^${name}:?\\s+(\\d+)`, "m").exec(text ?? "")?.[1]);

function cpuOf(text: string | undefined): Pick<HostSnapshot, "cpu" | "cpus"> {
	const lines = (text ?? "").split("\n");
	const fields = lines.find((line) => /^cpu\s/.test(line))?.trim().split(/\s+/).slice(1, 9).map(Number) ?? [];
	const cpus = lines.filter((line) => /^cpu\d+\s/.test(line)).length;
	const cpu = fields.length === 8 && fields.every(Number.isFinite)
		? { total: fields.reduce((a, b) => a + b, 0), idle: fields[3]!, iowait: fields[4]!, steal: fields[7]!, fields } : undefined;
	return { ...(cpu ? { cpu } : {}), ...(cpus > 0 ? { cpus } : {}) };
}

function psiOf(text: string | undefined): Psi | undefined {
	const match = /^some avg10=([\d.]+)\s.*\btotal=(\d+)/m.exec(text ?? "");
	const avg10 = num(match?.[1]), totalUs = num(match?.[2]);
	return avg10 === undefined || totalUs === undefined ? undefined : { avg10, totalUs };
}

function diskOf(text: string | undefined, device: string | undefined): HostSnapshot["disk"] {
	if (!device) return undefined;
	const row = (text ?? "").split("\n").map((line) => line.trim().split(/\s+/)).find((cols) => cols[2] === device);
	const [readSectors, writeSectors, ioMs] = [num(row?.[5]), num(row?.[9]), num(row?.[12])];
	return readSectors === undefined || writeSectors === undefined || ioMs === undefined ? undefined : { readSectors, writeSectors, ioMs };
}

/** One snapshot; `device` is the single explicitly selected block device (no partitions, no LVM sums). */
export function sampleHost(read: ProcReader, device: string | undefined): HostSnapshot {
	const loadavg = (read("/proc/loadavg") ?? "").trim().split(/\s+/).slice(0, 3).map(num);
	const meminfo = read("/proc/meminfo"), vmstat = read("/proc/vmstat");
	const memAvailableKib = field(meminfo, "MemAvailable"), swapTotal = field(meminfo, "SwapTotal"), swapFree = field(meminfo, "SwapFree");
	const swapIn = field(vmstat, "pswpin"), swapOut = field(vmstat, "pswpout");
	const cpu = psiOf(read("/proc/pressure/cpu")), memory = psiOf(read("/proc/pressure/memory")), io = psiOf(read("/proc/pressure/io"));
	const disk = diskOf(read("/proc/diskstats"), device);
	return {
		...cpuOf(read("/proc/stat")),
		...(loadavg.length === 3 && loadavg.every((v) => v !== undefined) ? { load: loadavg as [number, number, number] } : {}),
		...(memAvailableKib !== undefined ? { memAvailableKib } : {}),
		...(swapTotal !== undefined && swapFree !== undefined ? { swapUsedKib: swapTotal - swapFree } : {}),
		...(swapIn !== undefined && swapOut !== undefined ? { swap: { in: swapIn, out: swapOut } } : {}),
		psi: { ...(cpu ? { cpu } : {}), ...(memory ? { memory } : {}), ...(io ? { io } : {}) },
		...(disk ? { disk } : {}),
	};
}

const KIB_PER_GIB = 1024 * 1024;
const MIB = 1024 * 1024;
const SECTOR_BYTES = 512;
const round = (value: number): number => Math.round(value * 1e4) / 1e4;

/** Derived host fields for one call; rates divide by the monotonic call interval. */
export interface HostFields {
	cpus: number | null;
	cpu_busy_pct: number | null; cpu_idle_pct: number | null; cpu_iowait_pct: number | null; cpu_steal_pct: number | null;
	cpu_psi_pct: number | null; mem_psi_pct: number | null; io_psi_pct: number | null;
	cpu_psi_avg10_start: number | null;
	pressure_band: "<10" | "10-<30" | ">=30" | null;
	load_start: [number, number, number] | null; load_end: [number, number, number] | null;
	mem_available_gib_start: number | null; mem_available_gib_end: number | null;
	swap_used_gib_start: number | null; swap_used_gib_end: number | null;
	swap_in_per_s: number | null; swap_out_per_s: number | null; swap_pages_per_s: number | null;
	disk_read_mib_s: number | null; disk_write_mib_s: number | null; disk_mib_s: number | null; disk_busy_pct: number | null;
	/** Counter groups that were unavailable, reset or zero-length at either edge. */
	missing: string[];
}

/** Host fields between two snapshots `elapsedMs` apart; `end` absent (incomplete call) keeps start readings only. */
export function hostFields(start: HostSnapshot, end: HostSnapshot | undefined, elapsedMs: number | null): HostFields {
	const missing = new Set<string>();
	const seconds = elapsedMs !== null && elapsedMs > 0 ? elapsedMs / 1000 : undefined;
	const delta = (group: string, a: number | undefined, b: number | undefined): number | undefined => {
		const d = a === undefined || b === undefined ? undefined : b - a;
		if (d === undefined || d < 0 || seconds === undefined) missing.add(group);
		return d === undefined || d < 0 || seconds === undefined ? undefined : d;
	};
	const rate = (group: string, a: number | undefined, b: number | undefined, scale = 1): number | null => {
		const d = delta(group, a, b);
		return d === undefined ? null : round(d * scale / (seconds as number));
	};
	// Any one counter going backwards is a reset: a rising total could still hide it and yield shares beyond 0..100.
	const cpuReset = end?.cpu?.fields.some((value, i) => value < (start.cpu?.fields[i] ?? 0)) === true;
	if (cpuReset) missing.add("cpu");
	const total = cpuReset ? undefined : delta("cpu", start.cpu?.total, end?.cpu?.total);
	const share = (key: "idle" | "iowait" | "steal"): number | null => {
		const d = total ? delta("cpu", start.cpu?.[key], end?.cpu?.[key]) : undefined;
		return total && d !== undefined ? round((d * 100) / total) : null;
	};
	if (total === 0) missing.add("cpu");
	const [idle, iowait, steal] = [share("idle"), share("iowait"), share("steal")];
	const psi = (key: "cpu" | "memory" | "io"): number | null =>
		rate(`${key}_psi`, start.psi[key]?.totalUs, end?.psi[key]?.totalUs, 100 / 1_000_000);
	const cpuPsi = psi("cpu");
	const gib = (group: string, kib: number | undefined): number | null => {
		if (kib === undefined) missing.add(group);
		return kib === undefined ? null : round(kib / KIB_PER_GIB);
	};
	const swapIn = rate("swap_pages", start.swap?.in, end?.swap?.in), swapOut = rate("swap_pages", start.swap?.out, end?.swap?.out);
	const read = rate("disk", start.disk?.readSectors, end?.disk?.readSectors, SECTOR_BYTES / MIB);
	const write = rate("disk", start.disk?.writeSectors, end?.disk?.writeSectors, SECTOR_BYTES / MIB);
	if (!start.cpus) missing.add("cpus");
	if (!start.load || !end?.load) missing.add("load");
	if (!start.psi.cpu) missing.add("cpu_psi");
	return {
		cpus: start.cpus ?? null,
		cpu_busy_pct: idle !== null && iowait !== null && steal !== null ? round(100 - idle - iowait - steal) : null,
		cpu_idle_pct: idle, cpu_iowait_pct: iowait, cpu_steal_pct: steal,
		cpu_psi_pct: cpuPsi, mem_psi_pct: psi("memory"), io_psi_pct: psi("io"),
		cpu_psi_avg10_start: start.psi.cpu?.avg10 ?? null,
		pressure_band: cpuPsi === null ? null : cpuPsi < 10 ? "<10" : cpuPsi < 30 ? "10-<30" : ">=30",
		load_start: start.load ?? null, load_end: end?.load ?? null,
		mem_available_gib_start: gib("memory", start.memAvailableKib), mem_available_gib_end: gib("memory", end?.memAvailableKib),
		swap_used_gib_start: gib("swap", start.swapUsedKib), swap_used_gib_end: gib("swap", end?.swapUsedKib),
		swap_in_per_s: swapIn, swap_out_per_s: swapOut,
		swap_pages_per_s: swapIn !== null && swapOut !== null ? round(swapIn + swapOut) : null,
		disk_read_mib_s: read, disk_write_mib_s: write,
		disk_mib_s: read !== null && write !== null ? round(read + write) : null,
		disk_busy_pct: rate("disk", start.disk?.ioMs, end?.disk?.ioMs, 100 / 1000),
		missing: [...missing].sort(),
	};
}
