/**
 * worker-clis-v1, once per home: Auto rows now resolve their CLI from the model, so every row that ran on pi before
 * is pinned to pi, and a legacy all-claude home (the old "Workers CLI = claude") unchecks pi. Journaled and lossless.
 */
import { chmodSync, copyFileSync, existsSync, readFileSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { LAYOUT, type RoutingRule } from "./contracts.ts";
import { rowCli } from "./drivers/registry.ts";
import { atomicWriteJson, durableAppend } from "./json-store.ts";
import { loadRoutingConfig } from "./routing.ts";
import type { ScaffoldStep } from "./scaffold.ts";
import { acquireSettingsLock } from "./settings-lock.ts";
import { enabledClis, loadNativeConfig, type NativeConfig, nativeConfigFile } from "./worker-driver.ts";

export const WORKER_CLIS_MIGRATION = "worker-clis-v1";
const STEP = "routing.worker_clis";

/** One `state/routing-migrations.jsonl` line of worker-clis-v1. */
export interface WorkerClisJournalLine {
	migration: string;
	at: string;
	outcome: "intent" | "done" | "covered" | "failed";
	pinned?: string[];
	pi_workers?: false;
	backup?: string;
}

type Row = Record<string, unknown>;

export function readWorkerClisJournal(home: string): WorkerClisJournalLine[] {
	const file = join(home, LAYOUT.routingMigrationsFile);
	if (!existsSync(file)) return [];
	return readFileSync(file, "utf8").split("\n").flatMap((line) => {
		try {
			const parsed = JSON.parse(line) as WorkerClisJournalLine;
			return parsed?.migration === WORKER_CLIS_MIGRATION ? [parsed] : [];
		} catch {
			return [];
		}
	});
}

/** The rows to pin to pi (no driver, Auto CLI under the derived set not pi), and whether pi gets unchecked. */
function plan(rows: readonly Row[], native: NativeConfig): Pick<WorkerClisJournalLine, "pinned" | "pi_workers"> {
	const enabled = enabledClis(native);
	const pinned = rows.filter((row) => row.driver === undefined && rowCli(row as RoutingRule, enabled).cli !== "pi").map((row) => String(row.id));
	const legacy = rows.filter((row) => row.driver !== "codex");
	const claudeOnly = native.pi_workers && enabled.includes("claude") && legacy.length > 0 && legacy.every((row) => row.driver === "claude");
	return { ...(pinned.length ? { pinned } : {}), ...(claudeOnly ? { pi_workers: false as const } : {}) };
}

/** Scaffold step `routing.worker_clis`: intent → backup → atomic writes → done; an unreadable owner skips, unjournaled. */
export function workerClisStep(home: string): ScaffoldStep {
	const journal = readWorkerClisJournal(home);
	if (journal.some((line) => line.outcome === "done" || line.outcome === "covered")) return { step: STEP, action: "present" };
	const file = join(home, LAYOUT.routingFile), nativeFile = nativeConfigFile(home);
	if (!existsSync(file)) return { step: STEP, action: "skipped", detail: `no ${LAYOUT.routingFile}` };
	const record = (line: Omit<WorkerClisJournalLine, "migration" | "at">): void => durableAppend(join(home, LAYOUT.routingMigrationsFile),
		`${JSON.stringify({ migration: WORKER_CLIS_MIGRATION, at: new Date().toISOString(), ...line })}\n`);
	const lock = acquireSettingsLock(home);
	if (!lock.ok) return { step: STEP, action: "skipped", detail: `${lock.reason}; retried at the next session start` };
	try {
		let doc: { rubric: Row[] }, native: NativeConfig;
		try {
			loadRoutingConfig(home);
			doc = JSON.parse(readFileSync(file, "utf8")) as { rubric: Row[] };
			native = loadNativeConfig(nativeFile);
		} catch (error) {
			const why = (error as Error).message.split("\n")[0];
			return { step: STEP, action: "skipped", detail: `${why} (config.routing or codex-doctor reports it); retried at the next session start` };
		}
		let intent = journal.filter((line) => line.outcome === "intent").at(-1);
		if (!intent) {
			const next = plan(doc.rubric, native);
			if (!next.pinned && next.pi_workers === undefined) {
				record({ outcome: "covered" });
				return { step: STEP, action: "present" };
			}
			const backup = next.pinned ? `${file}.bak-${WORKER_CLIS_MIGRATION}-${new Date().toISOString().replace(/[-:]|\.\d{3}/g, "")}` : undefined;
			intent = { migration: WORKER_CLIS_MIGRATION, at: "", outcome: "intent", ...next, ...(backup ? { backup } : {}) };
			record({ outcome: "intent", ...next, ...(backup ? { backup } : {}) });
		}
		// A replayed intent re-applies only what is still missing, so a crash between the writes is safe.
		const todo = doc.rubric.filter((row) => intent.pinned?.includes(String(row.id)) && row.driver === undefined);
		if (todo.length && intent.backup) {
			if (!existsSync(intent.backup)) {
				const tmp = `${intent.backup}.${process.pid}.tmp`;
				copyFileSync(file, tmp);
				chmodSync(tmp, statSync(file).mode & 0o777);
				renameSync(tmp, intent.backup);
			}
			for (const row of todo) row.driver = "pi";
			atomicWriteJson(file, doc, { mode: statSync(file).mode & 0o777, syncDir: true });
		}
		if (intent.pi_workers === false && native.pi_workers) {
			const raw = existsSync(nativeFile) ? (JSON.parse(readFileSync(nativeFile, "utf8")) as Row) : {};
			atomicWriteJson(nativeFile, { ...raw, pi_workers: false }, { syncDir: true });
		}
		const done = { ...(intent.pinned ? { pinned: intent.pinned } : {}), ...(intent.pi_workers === false ? { pi_workers: false as const } : {}), ...(intent.backup ? { backup: intent.backup } : {}) };
		record({ outcome: "done", ...done });
		const what = [intent.pinned && `pinned ${intent.pinned.join(", ")} to pi (backup ${intent.backup})`, intent.pi_workers === false && "unchecked pi (every non-codex rule names claude)"];
		return { step: STEP, action: "created", detail: `${WORKER_CLIS_MIGRATION}: ${what.filter(Boolean).join("; ")}` };
	} catch (error) {
		return { step: STEP, action: "failed", detail: (error as Error).message };
	} finally {
		lock.release();
	}
}
