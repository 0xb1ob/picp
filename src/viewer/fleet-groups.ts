/**
 * The Chats sidebar's fleet groups (cp-4qfg), derived read-only from fleet, run, integration, review, wait-queue and
 * escalation records. Stuck is a display label only: never a fleet state, a wake or an action (docs/viewer-app.md).
 */
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { headCi, jobHead, mergeReceipt, quiescent, recordedReview, withTeam } from "./overview-jobs.ts";
import { SHA } from "./git-read.ts";
import { strings, timestamp } from "./overview-read.ts";
import { fleetJobs, isLiveWorker, isSafeId, num, obj, readObject, readStatus, str, type Json, type SessionRow, type ViewerState } from "./sessions.ts";
import { lastPurpose, PENDING_REVIEW_FILE } from "./worker-role.ts";

export type FleetGroupId = "in_progress" | "automated_review" | "waiting_for_team" | "stuck" | "done";
export const FLEET_GROUP_ORDER: readonly FleetGroupId[] = ["in_progress", "automated_review", "waiting_for_team", "stuck", "done"];
export interface FleetGroup { group: FleetGroupId; reason: string }

// Mirrors WEDGED_TOOL_CALL_SECONDS (src/contracts/limits.ts): a live worker or open tool call this silent is Stuck.
export const STUCK_SILENT_SECONDS = 1800;
/** A step picp owns (review owed or running, CI wait, integrate, parked event) with no recorded progress this long. */
export const STUCK_PICP_STEP_HOURS = 6;
/** An open escalation or integration hold with no owner action this long. */
export const STUCK_HOLD_HOURS = 24;
// Mirrors REVIEW_MAX_ATTEMPTS (src/contracts/reviews.ts).
export const REVIEW_CAP = 5;
// Mirrors the `unreported_settles` doc (src/contracts/fleet.ts): 2+ means the nudge did not produce a report.
export const UNREPORTED_SETTLE_CAP = 2;
// The integration reason token src/merge-permission.ts writes when GitHub blocks a merge on team review.
export const REVIEW_WAIT = /reviewDecision=(?:REVIEW_REQUIRED|CHANGES_REQUESTED)/;

const REVIEW_DIRS = /^(?:review-[1-9]\d*|quality-panel|gate-[1-9]\d*)$/;
const QUEUED = new Set(["review", "gate", "quality"]);
const PICP_NEXT = new Set(["advance", "retry", "wait"]);
const SPENT = new Set(["loop_exhausted", "budget_exhausted"]);

/** `47m`, `7h 3m`, past 48 h `2d`: the viewer-app `elapsed` wording. */
function age(seconds: number): string {
 const s = Math.max(0, Math.floor(seconds));
 return s < 3600 ? `${Math.floor(s / 60)}m` : s < 48 * 3600 ? `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m` : `${Math.floor(s / 86400)}d`;
}
const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const words = (kind: unknown): string => (str(kind) ?? "escalation").replaceAll("_", " ");

/** The newest running review's `pending.json` mtime (the worker-role.ts patterns); undefined when none is on disk. */
function pendingReview(state: ViewerState, id: string): number | undefined {
 const dir = join(state.stateDir, "runs", id);
 let names: string[];
 try { names = readdirSync(dir); } catch { return undefined; }
 const times = names.filter((n) => REVIEW_DIRS.test(n)).flatMap((n) => {
  try { return [statSync(join(dir, n, PENDING_REVIEW_FILE)).mtimeMs]; } catch { return []; }
 });
 return times.length ? Math.max(...times) : undefined;
}

interface Shared { escalations: Json[]; waits: Json[]; ciRows: Json[]; team: Map<string, ReturnType<typeof withTeam>[number]> }

/** One job's group: the ordered predicates of docs/viewer-app.md "Fleet groups", first match wins; none: undefined. */
function classify(state: ViewerState, id: string, J: Json, shared: Shared, now: number): FleetGroup | undefined {
 const run = join(state.stateDir, "runs", id), S = readStatus(state, id);
 if (J.phase === "done") return { group: "done", reason: mergeReceipt(state, id) ? "merged" : "closed" };
 const stuck = (reason: string): FleetGroup => ({ group: "stuck", reason });
 const since = (at: unknown) => (timestamp(at) ? (now - Date.parse(at)) / 1000 : undefined);
 const I = readObject(join(run, "integration.json")), H = readObject(join(run, "integration-hold.json"));
 const E = shared.escalations.filter((e) => strings(e.job_ids).includes(id));
 const Q = shared.waits.find((e) => e.job_id === id);
 const P = pendingReview(state, id);
 const live = isLiveWorker(str(S?.phase), str(J.phase));
 const parked = obj(J.awaiting_merge), pending = obj(parked?.pending);
 const next = str(I?.next), reason = str(I?.reason) ?? "";
 const ciRow = shared.ciRows.find((r) => r.job_id === id);
 // No parked, CI or envelope head: the integration record's, else the newest review's (the head last reviewed).
 const reviewed = recordedReview(state, id, null).attempts.sort((a, b) => parseInt(a.slice(7)) - parseInt(b.slice(7))).at(-1);
 const recorded = [I?.head_sha, reviewed && readObject(join(run, reviewed))?.head_sha].find((v): v is string => typeof v === "string" && SHA.test(v));
 const head = jobHead(state, J, ciRow) ?? recorded ?? null, short = head ? head.slice(0, 12) : "unknown head";

 if (J.phase === "failed") {
  const message = (str(obj(S?.failure)?.message) ?? str(obj(J.failure)?.message) ?? str(obj(J.failure)?.class))?.split("\n").find((l) => l.trim())?.trim();
  return stuck(message ? `failed: ${clip(message, 80)}` : "failed");
 }
 const spent = E.find((e) => SPENT.has(String(e.kind)));
 if (spent) return stuck(`${words(spent.kind)} (${spent.id})`);
 if (pending?.kind === "closed_unmerged") return stuck("PR closed without merge");
 if (next === "surface" && !REVIEW_WAIT.test(reason)) return stuck(`merge refused: ${clip(reason.startsWith(`${id}: `) ? reason.slice(id.length + 2) : reason, 80)}`);
 const { review, attempts } = recordedReview(state, id, head);
 // A capped job parked on the operator (merge, delta read, hold) waits on a person: never Stuck for its reviews.
 const onOperator = H !== undefined || quiescent(J) || E.length > 0;
 if (attempts.length >= REVIEW_CAP && review?.verdict !== "pass" && !onOperator) return stuck(`${attempts.length} reviews, no pass on ${short}`);
 if (!live && headCi(state, id, ciRow, head) === "failed") {
  let purpose: string | null = null;
  try { purpose = lastPurpose(join(run, "events.jsonl")); } catch { /* No run log: no repair recorded. */ }
  if ((num(I?.resolve_attempts) ?? 0) >= 1 || purpose === "repair") return stuck(`CI red on ${short} after a repair`);
 }
 if (J.phase === "waiting" && S?.phase === "exited" && !str(J.reported_at)) return stuck("worker exited with no report");
 const settles = num(J.unreported_settles) ?? 0;
 if (settles >= UNREPORTED_SETTLE_CAP) {
  const dirty = ["dirty", "unpushed"].includes(String(obj(J.unreported_work)?.state));
  return stuck(`settled ${settles}× without a report${dirty ? ", uncommitted work on disk" : ""}`);
 }
 if (live && S?.retrying !== true) {
  const tool = obj(S?.current_tool);
  const marks = [S?.last_activity_at, [tool?.last_update_at].find(timestamp) ?? tool?.started_at].filter(timestamp).map((t) => Date.parse(t));
  const silent = marks.length ? (now - Math.max(...marks)) / 1000 : undefined;
  if (silent !== undefined && silent >= STUCK_SILENT_SECONDS) return stuck(tool ? `tool ${str(tool.name) ?? "?"} silent ${age(silent)}` : `no activity for ${age(silent)}`);
 }
 const hold = STUCK_HOLD_HOURS * 3600, oldest = E[0], asked = oldest ? since(oldest.created_at) : undefined;
 if (oldest && asked !== undefined && asked >= hold) return stuck(`${oldest.id} ${words(oldest.kind)} unanswered ${age(asked)}`);
 const held = since(H?.held_at);
 if (H && held !== undefined && held >= hold) return stuck(`integration held ${age(held)}: ${clip(str(H.reason) ?? "", 60)}`);

 if (live || J.phase === "launching" || J.phase === "waiting") return { group: "in_progress", reason: str(S?.phase) ?? "no run status" };
 // Team-parked and operator-held jobs wait on people, whatever their integration record says: never picp's step.
 if (quiescent(J)) {
  const t = shared.team.get(id), handed = since(parked?.handed_at);
  return { group: "waiting_for_team", reason: `with team ${handed !== undefined ? age(handed) : "?"} · ${t?.approvals ?? "?"}/${t?.approvals_required ?? "?"} approvals` };
 }
 if (H) return { group: "waiting_for_team", reason: `held by operator: ${clip(str(H.reason) ?? "", 60)}` };
 // A parked job's integration record is `next: wait` until the awaiting-merge watch acts: the team's step, not picp's.
 const step = J.phase === "awaiting_merge" ? undefined : I, stepNext = step ? next : undefined;
 const auto = P !== undefined ? "review running"
  : Q ? str(Q.text) ?? "queued for a reviewer"
  : stepNext === "review" ? `review owed on ${short}`
  : stepNext === "wait" && step?.step === "ci" ? `CI running on ${short}`
  : stepNext && PICP_NEXT.has(stepNext) ? `integrating: ${str(step?.step) ?? "?"}`
  : stepNext === "resolve" ? "repair handed to implementer"
  : pending ? `team event: ${words(pending.kind)}`
  : J.phase === "held" && !I && J.kind !== "research" ? "review not started" : undefined;
 if (auto) {
  const at = [step?.updated_at, pending?.observed_at].find(timestamp);
  const from = at ? Date.parse(at) : P ?? [Q?.queued_at, J.reported_at].filter(timestamp).map((t) => Date.parse(t))[0];
  const owed = from !== undefined ? (now - from) / 1000 : undefined;
  if (owed !== undefined && owed >= STUCK_PICP_STEP_HOURS * 3600) return stuck(`${auto} for ${age(owed)}`);
  return { group: "automated_review", reason: auto };
 }
 if (next === "surface" && REVIEW_WAIT.test(reason)) return { group: "waiting_for_team", reason: "merge waits on team review" };
 if (oldest) return { group: "waiting_for_team", reason: `awaiting operator: ${words(oldest.kind)} (${oldest.id})` };
 // A reported research or plan job has no PR to review: only the parent's cp_teardown is left.
 if (J.phase === "held" && J.kind === "research" && str(J.reported_at)) return { group: "waiting_for_team", reason: "reported, awaiting close" };
 return undefined;
}

/** Each row's group by id; shared files are read once, the rest only under `runs/<id>/`. No match: absent. */
export function fleetGroups(state: ViewerState, rows: readonly SessionRow[], now: number): Map<string, FleetGroup> {
 const jobs = fleetJobs(state), byId = new Map<string, Json>();
 for (const job of jobs) { const id = str(job.job_id); if (id && !byId.has(id)) byId.set(id, job); }
 const list = (file: string, key: string): Json[] => {
  const value = readObject(join(state.stateDir, file))?.[key];
  return Array.isArray(value) ? value.map(obj).filter((e): e is Json => e !== undefined) : [];
 };
 const shared: Shared = {
  escalations: list("escalations.json", "items").filter((e) => e.status === "open" && str(e.id) && timestamp(e.created_at))
   .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at))),
  waits: list("native-wait.json", "entries").filter((e) => QUEUED.has(String(e.kind))),
  ciRows: list("ci-watch.json", "jobs"),
  team: new Map(withTeam(state, jobs, now, []).map((t) => [t.id, t])),
 };
 const out = new Map<string, FleetGroup>();
 for (const row of rows) {
  const job = byId.get(row.id);
  const group = job && isSafeId(row.id) ? classify(state, row.id, job, shared, now) : undefined;
  if (group) out.set(row.id, group);
 }
 return out;
}
