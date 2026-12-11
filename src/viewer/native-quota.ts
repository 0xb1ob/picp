/** The chat footer's separate Claude (S3) and Codex (C3) items: read-only, never merged into gateway quota. */
import { readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { WorkspaceStatusResponse } from "./api-types.ts";
import { num, obj, type Json } from "./sessions.ts";

/** Viewer copies of `NATIVE_WINDOWS`, `NATIVE_AUTH_CODES` and `WINDOW_STATUSES` (`drivers/claude-observation.ts`);
 * tests pin list parity and that this parse accepts exactly what S2's `SnapshotSchema` accepts. */
export const QUOTA_WINDOWS = ["five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet", "seven_day_overage_included", "unspecified"] as const;
export const QUOTA_AUTH_CODES = ["authentication_failed", "oauth_org_not_allowed", "account_on_hold"] as const;
export const QUOTA_STATUSES = ["allowed", "allowed_warning", "rejected"] as const;

type ClaudeItem = NonNullable<WorkspaceStatusResponse["claude"]>;
type CodexItem = NonNullable<WorkspaceStatusResponse["codex"]>;
type Entry = { observed_at: number; status?: string; resets_at?: number; code?: string };
const iso = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const readJson = (file: string): Json | undefined => {
	try { return obj(JSON.parse(readFileSync(file, "utf8"))); } catch { return undefined; }
};
const only = (value: Json, keys: readonly string[]) => Object.keys(value).every((key) => keys.includes(key));
/** Viewer copy of `NATIVE_CLASSES` and `CODEX_CLASSES` (`worker-driver.ts`): valid like `loadNativeConfig`, and some
 * Claude class switch on (the item is Claude's). */
const SWITCHES = ["claude_research", "claude_ship", "claude_review"] as const;
const CODEX_SWITCHES = ["codex_research", "codex_ship", "codex_review"] as const;
const count = (value: unknown) => value === undefined || (Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 4);
const compactAt = (value: unknown) => value === undefined || (Number.isInteger(value) && (value as number) >= 67_000 && (value as number) <= 967_000);
const validSwitches = (config: Json): boolean => only(config, [...SWITCHES, "max_concurrent", ...CODEX_SWITCHES, "codex_max_concurrent", "pi_workers", "compact_at_tokens"])
	&& [...SWITCHES, ...CODEX_SWITCHES, "pi_workers"].every((key) => config[key] === undefined || typeof config[key] === "boolean")
	&& count(config.max_concurrent) && count(config.codex_max_concurrent) && compactAt(config.compact_at_tokens);
/** The validated `max_concurrent`/`codex_max_concurrent` in `data/native.json`; undefined when absent or invalid. */
export function nativeLimit(stateDir: string, driver: string): number | undefined {
	const config = readJson(join(dirname(stateDir), "data", "native.json"));
	const value = config && validSwitches(config) ? config[driver === "codex" ? "codex_max_concurrent" : "max_concurrent"] : undefined;
	return typeof value === "number" ? value : undefined;
}
const nativeSwitchOn = (config: Json): boolean => validSwitches(config) && SWITCHES.some((key) => config[key] === true);
const at = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined);
const version = (value: unknown) => value === undefined || (typeof value === "string" && value.length >= 1 && value.length <= 40);
/** S2's entry schemas (no extra keys): a window entry, or a sticky auth/lockdown entry when `codes` is set. */
const entry = (value: unknown, codes?: readonly string[]): Entry | undefined => {
	const e = obj(value);
	if (!e || at(e.observed_at) === undefined || !version(e.claude_version)) return undefined;
	if (codes) return only(e, ["code", "observed_at", "claude_version"]) && codes.includes(e.code as string) ? { observed_at: at(e.observed_at)!, code: e.code as string } : undefined;
	const shaped = only(e, ["status", "observed_at", "resets_at", "utilization", "claude_version"]) && (QUOTA_STATUSES as readonly unknown[]).includes(e.status)
		&& (e.resets_at === undefined || at(e.resets_at) !== undefined) && (e.utilization === undefined || num(e.utilization) !== undefined);
	return shaped ? { observed_at: at(e.observed_at)!, status: e.status as string, resets_at: at(e.resets_at) } : undefined;
};

/** The snapshot, or undefined when S2 would reject it (read as unknown); like S2, unknown window names are ignored. */
function parse(raw: Json | undefined) {
	const windows = obj(raw?.windows), seen = raw?.seen;
	if (!raw || raw.version !== 1 || !windows || !only(raw, ["version", "windows", "auth", "lockdown", "seen"])) return undefined;
	if (!Array.isArray(seen) || seen.length > 256 || seen.some((s) => typeof s !== "string" || s.length > 64)) return undefined;
	const parsed = QUOTA_WINDOWS.flatMap((window) => (windows[window] === undefined ? [] : [{ window, entry: entry(windows[window]) }]));
	const auth = raw.auth === undefined ? undefined : entry(raw.auth, QUOTA_AUTH_CODES);
	const lockdown = raw.lockdown === undefined ? undefined : entry(raw.lockdown, ["lockdown"]);
	if (parsed.some((p) => !p.entry) || (raw.auth !== undefined && !auth) || (raw.lockdown !== undefined && !lockdown)) return undefined;
	return { windows: parsed as { window: string; entry: Entry }[], auth, lockdown };
}

/**
 * `data/native.json` and `state/native-availability.json` beside `stateDir`, as the parent writes them. Undefined while
 * the switch is off or invalid. Precedence: blocked, limited, unknown (no readable snapshot), ok.
 */
export function nativeQuotaLine(stateDir: string, now: number): ClaudeItem | undefined {
	const switchFile = join(dirname(stateDir), "data", "native.json");
	const config = readJson(switchFile);
	if (!config || !nativeSwitchOn(config)) return undefined;
	const snapshot = parse(readJson(join(stateDir, "native-availability.json")));
	if (!snapshot) return { state: "unknown", label: "Claude unknown", detail: "no readable native-availability snapshot yet" };
	// shortcut: CLI-version invalidation (iii) is skipped (it spawns claude); add it if a CLI update leaves the line
	// stale. Entries older than the switch file were voided by turning it on (invalidation ii).
	let switched: number | undefined;
	try { switched = statSync(switchFile).mtimeMs; } catch { switched = undefined; }
	const live = (e: Entry | undefined) => (e && !(switched !== undefined && switched > e.observed_at) ? e : undefined);
	const auth = live(snapshot.auth), lockdown = live(snapshot.lockdown);
	if (auth) {
		return { state: "blocked", label: "Claude blocked (sign-in)",
			detail: `${auth.code} at ${iso(auth.observed_at)}; sign in to claude again, then turn the switch off and on` };
	}
	if (lockdown) return { state: "blocked", label: "Claude blocked (lockdown)", detail: `surface lockdown refused a run at ${iso(lockdown.observed_at)}` };
	const rejected = snapshot.windows.filter((w) => w.entry.status === "rejected");
	const sticky = rejected.filter((w) => w.entry.resets_at === undefined && live(w.entry));
	if (sticky.length) {
		return { state: "limited", label: "Claude limited (reset unknown)", detail: sticky.map((w) => `${w.window} rejected, reset unknown`).join("; ") };
	}
	const pending = rejected.flatMap((w) => (w.entry.resets_at !== undefined && now < w.entry.resets_at ? [{ window: w.window, resets: w.entry.resets_at }] : []));
	if (pending.length) {
		const until = Math.max(...pending.map((w) => w.resets));
		return { state: "limited", label: `Claude limited until ${iso(until).slice(11, 16)}Z`,
			detail: pending.map((w) => `${w.window} rejected until ${iso(w.resets)}`).join("; ") };
	}
	if (rejected.length) return { state: "unknown", label: "Claude unknown", detail: "a rejected window reset or was voided; unknown until the next native run" };
	return { state: "ok", label: "Claude ok", detail: "no spent window, sign-in or lockdown block recorded by native runs" };
}

/** C3's Codex snapshot as `CodexSnapshotSchema` accepts it (`native-availability.ts`), or undefined (unknown). */
function parseCodex(raw: Json | undefined): { limit?: { reached: string; observed_at: number; resets_at?: number } } | undefined {
	if (!raw || raw.version !== 1 || !only(raw, ["version", "limit"])) return undefined;
	if (raw.limit === undefined) return {};
	const l = obj(raw.limit), reached = l?.reached, observed = at(l?.observed_at), resets = at(l?.resets_at);
	if (!l || !only(l, ["reached", "observed_at", "resets_at"]) || typeof reached !== "string" || reached.length < 1 || reached.length > 64) return undefined;
	return observed === undefined || (l.resets_at !== undefined && resets === undefined) ? undefined
		: { limit: { reached, observed_at: observed, ...(resets === undefined ? {} : { resets_at: resets }) } };
}

/** The Codex item while any codex switch is on (C8): limited, unknown (no snapshot, a passed or voided limit) or ok. */
export function codexQuotaLine(stateDir: string, now: number): CodexItem | undefined {
	const switchFile = join(dirname(stateDir), "data", "native.json");
	const config = readJson(switchFile);
	if (!config || !validSwitches(config) || !CODEX_SWITCHES.some((key) => config[key] === true)) return undefined;
	const snapshot = parseCodex(readJson(join(stateDir, "native-availability-codex.json")));
	if (!snapshot) return { state: "unknown", label: "Codex unknown", detail: "no readable native-availability-codex snapshot yet" };
	const limit = snapshot.limit;
	if (!limit) return { state: "ok", label: "Codex ok", detail: "no usage limit recorded by codex runs" };
	if (limit.resets_at !== undefined) {
		return now < limit.resets_at ? { state: "limited", label: `Codex limited until ${iso(limit.resets_at).slice(11, 16)}Z`, detail: `usage limit reached until ${iso(limit.resets_at)}` }
			: { state: "unknown", label: "Codex unknown", detail: `usage limit unknown since its reset ${iso(limit.resets_at)}` };
	}
	let voided = false;
	try { voided = statSync(switchFile).mtimeMs > limit.observed_at; } catch { /* no switch file: nothing voided it */ }
	if (voided) return { state: "unknown", label: "Codex unknown", detail: "a usage limit was voided by the switch; unknown until the next codex run" };
	return { state: "limited", label: "Codex limited (reset unknown)", detail: `usage limit reached, reset unknown (observed ${iso(limit.observed_at)})` };
}
