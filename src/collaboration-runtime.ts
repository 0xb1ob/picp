import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { layoutFor } from "./contracts.ts";
import { atomicWriteJson } from "./json-store.ts";

const runtimeLayout = layoutFor("multi", "");
const format = 1;
const marker = "collaboration-version.json";
const archive = "before-collaboration-v1";
export const collaborationRuntimeEntries = [marker, archive] as const;

const inspect = (path: string) => lstatSync(path, { throwIfNoEntry: false });

function verifySnapshot(root: string) {
	const backup = join(root, archive);
	const manifest = join(backup, "snapshot.json");
	const runtime = join(backup, "runtime");
	if (!inspect(backup)?.isDirectory() || !inspect(manifest)?.isFile() || !inspect(runtime)?.isDirectory() ||
		!inspect(join(runtime, runtimeLayout.state))?.isDirectory()) throw new Error("missing or unsafe pre-upgrade runtime snapshot");
	const data = JSON.parse(readFileSync(manifest, "utf8"));
	if (data?.format !== format || typeof data.at !== "string" || !Number.isFinite(Date.parse(data.at)) ||
		!Array.isArray(data.skipped) || data.skipped.some((item: unknown) => typeof item !== "string")) {
		throw new Error("invalid pre-upgrade runtime snapshot");
	}
	if (data.entries !== undefined && JSON.stringify(data.entries) !== JSON.stringify(entries(runtime))) {
		throw new Error("incomplete pre-upgrade runtime snapshot");
	}
}

// Recheck top-level files, configuration and state without walking every historical run on each startup.
function entries(runtime: string) {
	return ["", runtimeLayout.state, runtimeLayout.data].flatMap(directory => {
		const path = join(runtime, directory);
		const parent = inspect(path);
		if (!parent) return [];
		if (!parent.isDirectory()) throw new Error("unsafe snapshot directory");
		return readdirSync(path).sort().map(name => {
			const file = lstatSync(join(path, name));
			if (!file.isFile() && !file.isDirectory()) throw new Error("unsafe snapshot entry");
			return [join(directory, name), file.isDirectory() ? "directory" : file.size];
		});
	});
}

function version(root: string) {
	const file = join(root, marker);
	const stat = inspect(file);
	if (!stat) return undefined;
	if (!stat.isFile()) throw new Error("unsafe collaboration runtime marker");
	const record = JSON.parse(readFileSync(file, "utf8"));
	if (record?.format !== format || record.archive !== archive) throw new Error("unsupported collaboration runtime version");
	verifySnapshot(root);
	return record;
}

/** Run under the exclusive parent lock before migrations or new worker admission. */
export function prepareCollaborationRuntime(root: string) {
	if (version(root)) return;
	const destination = join(root, archive);
	if (!inspect(destination)) {
		const tmp = mkdtempSync(join(root, ".collaboration-backup-"));
		const skipped: string[] = [];
		try {
			const snapshot = join(tmp, "runtime");
			mkdirSync(snapshot, { mode: 0o700 });
			for (const entry of readdirSync(root)) {
				// Leave clones, leases and the installed application in place. Never follow links outside the runtime.
				if (entry.startsWith(".collaboration-backup-") || entry === runtimeLayout.projects || entry === "app" || entry === "node_modules" || entry === ".git") continue;
				cpSync(join(root, entry), join(snapshot, entry), {
					recursive: true, preserveTimestamps: true,
					filter(src) {
						const stat = lstatSync(src);
						if (basename(src) !== "parent.lock" && (stat.isDirectory() || stat.isFile())) return true;
						skipped.push(src.slice(root.length + 1));
						return false;
					},
				});
			}
			atomicWriteJson(join(tmp, "snapshot.json"), { format, at: new Date().toISOString(), skipped, entries: entries(snapshot) }, { syncDir: true });
			renameSync(tmp, destination);
		} finally {
			rmSync(tmp, { force: true, recursive: true });
		}
	}
	// A crash after the atomic rename leaves a snapshot without a marker. Reuse only a complete backup.
	verifySnapshot(root);
	atomicWriteJson(join(root, marker), { format, archive }, { syncDir: true });
}

/** A legacy reader cannot safely rewrite even a drained feature ledger. Never reset live data for it. */
export function runtimeTransitionRefusal(stateDir: string, candidate: string, git: (...args: string[]) => { status: number | null; stdout: string }) {
	const root = dirname(stateDir);
	try {
		const marked = version(root);
		if (!marked && inspect(join(root, archive))) throw new Error("missing collaboration runtime marker, restart a compatible parent");
		const ledger = join(root, runtimeLayout.jobsFile);
		const jobs = () => existsSync(ledger) ? JSON.parse(readFileSync(ledger, "utf8")) : {};
		const legacy = marked ? undefined : jobs();
		if (!marked && legacy?.features === undefined) return;
		const supported = git("show", candidate + ":src/collaboration-format");
		if (supported.status === 0 && supported.stdout.trim() === String(format)) return;
		const doc = legacy ?? jobs();
		const ids = new Set((doc.features ?? []).flatMap((f: { members: {job_id:string}[] }) => f.members.map(m => m.job_id)));
		const active = (doc.jobs ?? []).filter((j: {id:string;status:string}) => ids.has(j.id) && j.status !== "closed");
		const why = active.length ? "drain " + active.length + " active feature jobs first" : "a compatible runtime or verified restore is required";
		return "Incompatible collaboration runtime. " + why + ". Keep the current build and inspect " + join(root, archive);
	} catch (error) {
		return "Cannot verify collaboration runtime. " + (error as Error).message;
	}
}
