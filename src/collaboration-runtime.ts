import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { atomicWriteJson } from "./json-store.ts";

const format = 1;
const marker = "collaboration-version.json";
const archive = "before-collaboration-v1";

function version(root: string) {
	const file = join(root, marker);
	if (!existsSync(file)) return undefined;
	const record = JSON.parse(readFileSync(file, "utf8"));
	if (record.format !== format || record.archive !== archive) throw new Error("unsupported collaboration runtime version");
	if (!existsSync(join(root, archive, "snapshot.json"))) throw new Error("pre-upgrade runtime snapshot is missing");
	return record;
}

/** Run under the exclusive parent lock before migrations or new worker admission. */
export function prepareCollaborationRuntime(root: string) {
	if (version(root)) return;
	const destination = join(root, archive);
	if (!existsSync(destination)) {
		const tmp = mkdtempSync(join(root, ".collaboration-backup-"));
		const skipped: string[] = [];
		try {
			const snapshot = join(tmp, "runtime");
			mkdirSync(snapshot, { mode: 0o700 });
			for (const entry of readdirSync(root)) {
				// Leave clones, leases and the installed application in place. Never follow links outside the runtime.
				if (entry.startsWith(".collaboration-backup-") || entry === "projects" || entry === "app" || entry === "node_modules" || entry === ".git") continue;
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
			atomicWriteJson(join(tmp, "snapshot.json"), { format, at: new Date().toISOString(), skipped }, { syncDir: true });
			renameSync(tmp, destination);
		} finally {
			rmSync(tmp, { force: true, recursive: true });
		}
	}
	const manifest = join(destination, "snapshot.json");
	if (lstatSync(destination).isSymbolicLink() || JSON.parse(readFileSync(manifest, "utf8")).format !== format) {
		throw new Error("invalid pre-upgrade runtime snapshot");
	}
	atomicWriteJson(join(root, marker), { format, archive }, { syncDir: true });
}

/** A legacy reader cannot safely rewrite even a drained feature ledger. Never reset live data for it. */
export function runtimeTransitionRefusal(stateDir: string, candidate: string, git: (...args: string[]) => { status: number | null; stdout: string }) {
	const root = dirname(stateDir);
	try {
		if (!version(root)) return;
		const supported = git("show", candidate + ":src/collaboration-format");
		if (supported.status === 0 && supported.stdout.trim() === String(format)) return;
		const ledger = join(root, "jobs.json");
		const doc = existsSync(ledger) ? JSON.parse(readFileSync(ledger, "utf8")) : {};
		const ids = new Set((doc.features ?? []).flatMap((f: { members: {job_id:string}[] }) => f.members.map(m => m.job_id)));
		const active = (doc.jobs ?? []).filter((j: {id:string;status:string}) => ids.has(j.id) && j.status !== "closed");
		const why = active.length ? "drain " + active.length + " active feature jobs first" : "a compatible runtime or verified restore is required";
		return "Incompatible collaboration runtime. " + why + ". Keep the current build and inspect " + join(root, archive);
	} catch (error) {
		return "Cannot verify collaboration runtime. " + (error as Error).message;
	}
}
