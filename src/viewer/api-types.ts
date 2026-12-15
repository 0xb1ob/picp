import type { Listing, Root } from "./explorer.ts";
import type { SessionRow } from "./sessions.ts";
import type { Schedule } from "./schedule-core.ts";
import type { SchedulePolicy } from "./schedule-policy.ts";
import type { ScheduleRun } from "./schedule-run-core.ts";
import type { SettingField, SettingKey, SettingsSnapshot, SettingValue } from "../contracts.ts";
import type { DeviceLevel, DeviceView, PairingEvent } from "./device-files.ts";
import type { EvidenceReference } from "../evidence-reference.ts";
/** One identifiable finding of a review row: its list and zero-based ordinal in the verdict, the text redacted. */
export interface TimelineFinding {list: "reasons" | "revisions" | "flags"; ordinal: number; text: string}

export type SessionTier = "you" | "parent" | "workers";
/**
 * Context-window usage (src/viewer/context-usage.ts): tokens in context against the model's
 * window, pi's footer number — never spend. Unknown is a null with `reason`, never 0.
 */
export interface ContextUsage {
 tokens: number | null; window: number | null; percent: number | null;
 /** ok < 70% ≤ warn < 90% ≤ high; null when the percent is unknown. */
 level: "ok" | "warn" | "high" | null; reason: string | null;
 model: string | null; last_compact_at: string | null;
 /** The session's latest `thinking_level_change`; null (never rendered) when the file records none. */
 thinking: string | null;
 /** The session's effective compaction threshold in tokens (operator and parent); absent where none is known. */
 compact_at?: number | null;
}
export interface SessionEntry {
 id: string; at: string; kind: "say" | "tool" | "via" | "decision" | "ask" | "system";
 who: string; text: string; name: string | null; send_id: string | null;
 tag: string | null; failed: boolean; summary?: string;
 trace: {id: string; label: string; at: string | null; detail: string}[];
 /** Full transcript: a message the dashboard injected (its `dc-…` id), the ask a card or click is about, and the card itself. */
 dashboard_id?: string; ask_id?: string; ask?: TranscriptAsk;
 /** Full transcript: a dashboard message from a paired remote device — its sender (null: a local message a device edited) and remote editors. */
 remote?: {sender: {device_id: string; name: string} | null; editors: {device_id: string; name: string}[]};
 /** Full transcript: a message the channel gateway delivered — the chat sender's and channel's Slack ids. */
 channel?: {kind: "slack"; user: string; channel: string};
 /** Full transcript: the upload ids a dashboard message's marker names (`; images=`), shown as thumbnails from `/api/operator/uploads/<id>`. */
 images?: string[];
 /** Text upload ids and display metadata from the upload journal; links serve text/plain only. */
 files?: string[];
 /** The skill names a dashboard message's code-written `[cp-skill …]` lines carry (stripped from `text`), shown as chips. */
 skills?: string[];
 file_metadata?: Record<string, { name: string; bytes: number }>;
 /** A cp-bridge notice's own `paths:` block (src/cp-bridge.ts formatBridgeRelay), each already a viewer link. */
 paths?: { path: string; href: string | null; read: string | null }[];
 /** Each bare `.pi-command-post` path in `text` the viewer can open (src/viewer/linkify.ts), path → href. */
 links?: Record<string, string>;
 /** Say-entry project chip: a `projects/*` name stripped from a leading `[name]` (slice F), or resolved from its ids. */
 project?: string | null;
 /** Operator tier: every project the reply's sections (or own `[name]` header) name, exact; absent is untagged. */
 projects?: string[];
 /** Operator tier, a reply with two or more `[project]` sections (issue 589); `text` stays the unsplit original. */
 segments?: {text: string; projects: string[]; source: "header" | "id" | "reply" | "general"}[];
 /** Operator tier: a reply the header guard folded (issue 589), `superseded` by a re-send or `NO-PROJECT` `hidden`. */
 collapsed?: "superseded" | "hidden";
 /** A cp-bridge notice parsed off its first line (slice F). */
 bridge?: {kind:string; job:string|null; id:string|null; receipt:string|null} | null;
 /** The assistant message's recorded `usage.cost.total`, on its first entry (Stats Parent panel). */
 cost_usd?: number;
 /** A successful `cp_image` call: its job's verified PNG (the side run's receipt), served by the report files route. */
 generated_image?: {src: string; alt: string; width: number; height: number};
}
/** An operator ask as its card renders inline in the Full transcript; state comes from the ask journal only. */
export interface TranscriptAsk {
 id: string; question: string; options: {label: string; consequence: string; reply: string}[]; recommendation: string;
 state: "open" | "answered" | "withdrawn"; answer: string | null; answered_at: string | null; reason: string | null;
}
/** Composer request and its durable status projection; attachment ids stay on the original body for retry. */
export type ControlMessageBody = {kind: "message"; text: string; deliver?: "followUp" | "steer"; images?: string[]; files?: string[]; client_id?: string};
/** Full match S6: one bounded dashboard command, idempotent by `client_id`; the bridge turns it into one message. */
export type ControlCommandBody = {kind: "command"; command: "status" | "stop"; job_id?: string; client_id: string};
export interface ControlPendingSend { id: string; at: string; state: "queued" | "held" | "delivered" | "failed" | "dropped"; reason: string | null; ask_id: string | null; body: ControlMessageBody; /** cp-y43c: queued by the dashboard, not yet handed to the session: Edit and Cancel apply. */ editable?: boolean; /** picp-96n: basename of the listed operator session a Not confirmed send was handed to; never the current one. */ target_session?: string; /** Full match S6: the dashboard command this message carries (`/stop cp-abcd`), as journaled. */ command?: string }
/** `POST /api/operator/queue` (cp-y43c): 200 with the queued message's committed text, or `cancelled`. A refusal for a message already handed over carries `state: "sent"` and the `text` the session was given. */
export type OperatorQueueResponse = { id: string; state: "queued"; text: string; editable: true } | { id: string; state: "cancelled" };
/** `GET /api/operator/control`: can this page steer the operator session, and the session's CSRF token when it can. */
export interface ControlStatusResponse {
 generated_at: string; enabled: boolean; running: boolean; reason: string | null; token: string | null;
 busy: boolean | null; pending: boolean | null; session_file: string | null;
 recent: {id: string; kind: string; state: string; at: string; reason: string | null; ask_id: string | null}[];
 /** Journal-backed sends for reload recovery; recent delivered rows update known bubbles until the transcript arrives. */
 sends?: ControlPendingSend[]; sends_error?: string | null;
 /** cp-daemon P3: no operator session runs; a send is held (`held` waiting) with this viewer's `inbox_token`. */
 offline: boolean; held: number; inbox_token: string | null;
 /** Why Start session cannot work here (no tmux start from this viewer and no running herdr); null when it can. */
 start_unavailable: string | null;
 /** What Start session can use: tmux = cp-daemon runs this viewer, tmux on PATH, the wrapper installed; herdr = its binary and server running (checked ≤ 30 s ago). */
 launchers: {tmux: boolean; herdr: boolean};
 /** What Resume last session can use: as launchers (the wrapper with the fixed `-c`). */
 resume: {tmux: boolean; herdr: boolean};
 /** Restart session (running only): whether this session can restart now, its blockers and the one reason it cannot. */
 restart?: RestartStatus;
 /** The running session's dashboard record `started_at`: a new value after a restart is the relaunched session. */
 session_started_at?: string | null;
 /** Running only: true when this session's cp-bridge takes image attachments (`send_images`); absent otherwise. */
 images?: boolean;
 /** Running only: text attachments via send_files (also accepts images). */
 files?: boolean;
 /** Running only: the CP parent's restart gate (advisory; the parent host re-checks) and its last outcome line. */
 parent_restart?: ParentRestartStatus;
 /** Running only, full match S6: true when this session's cp-bridge takes dashboard commands; absent otherwise. */
 commands?: boolean;
 /** Running only: the tool call the busy session runs now and since when; absent while idle or from an older bridge. */
 activity?: {tool: string; action?: string; since: string};
 /** Running, non-`?sends=0` reads only: the busy operator's assistant text so far (last 16,000 chars) and since when. */
 reply?: {text: string; since: string};
 /** Running and busy only: when the current turn started (first pi `agent_start` since the last settle). */
 turn_since?: string;
 /** Running only: how a busy-time Enter goes (data/operator.json `busy_delivery`); an older bridge omits it (queue). */
 busy_delivery?: "steer" | "queue";
}
/** `POST /api/operator/upload` stored an attachment: 201 with its upload id (the composer sends ids, never bytes). */
export interface OperatorUploadResponse { id: string; mime: string; bytes: number; expires_at: string; url: string; name?: string }
export interface RestartStatus { supported: boolean; blockers: string[]; reason: string | null }
/**
 * `POST /api/operator/restart` `{"restart": true}` accepted: the session journaled it, wrote its marker and stops; its
 * launcher resumes `session_file`. With `"fresh": true` (Restart clean) it starts a new session instead, and `handoff`
 * is the newest handoff's basename that session is pointed at, or null. */
export interface OperatorRestartResponse { state: "restarting"; id: string; session_file: string | null; fresh?: true; handoff?: string | null }
/** `last`: `restarted clean|resumed pid=… session=…`, `refused: …` or `failed: …`; null before any restart. */
export interface ParentRestartStatus { safe: boolean; reason: string; last: string | null }
/** `POST /api/parent/restart` accepted: the host restart runs; its outcome lands in `parent_restart.last`. */
export interface ParentRestartResponse { state: "restarting"; id: string; mode: "resume" | "clean" }
/** One `data/settings-audit.jsonl` line as the operator session returns it (src/settings-write.ts `SettingsAuditLine`). */
export interface SettingsAuditRow { v: 1; type: "intent" | "applied" | "failed" | "recovered" | "refused"; id: string | null; at: string; [field: string]: unknown }
/** `GET /api/settings`: read through the operator session; offline or unsupported is `snapshot: null`, never a projection. */
export interface SettingsResponse {
	generated_at: string;
	enabled: boolean;
	running: boolean;
	supported: boolean;
	writable: boolean;
	reason: string | null;
	snapshot: SettingsSnapshot | null;
	catalog: SettingField[] | null;
	audit: SettingsAuditRow[];
	/** The last rows of `state/model-apply.jsonl`, oldest first: how a model/thinking change reached each live session. */
	model_apply?: ModelApplyRow[];
	/** The CLI pickers' choices (src/settings-control.ts `DRIVER_CHOICES`); null from an older session. */
	drivers?: SettingsDriverChoices | null;
	/** This viewer's boards-only listener as it runs now; null when the viewer has no listener controller. */
	boards_listener?: BoardsListenerState | null;
	/** Project and mandate reviewer_model values that outrank the reviews rule's default (src/reviewer-model.ts). */
	reviewer_overrides?: Array<{ scope: "project" | "mandate"; id: string; model: string; outranks: string }>;
}
/** The boards-only listener (src/viewer/boards-server.ts): off, listening on host:port, or failed with the error. */
export interface BoardsListenerState {
	state: "off" | "listening" | "failed";
	host?: string;
	port?: number;
	index?: boolean;
	error?: string;
}
/** Effort levels per CLI, the model rules (RegExp sources over `provider/id`) and each role's Codex switch; codex fields are absent from an older session. */
export interface SettingsDriverChoices {
	efforts: { pi: string[]; claude: string[]; codex?: string[] }; claude_model: string; codex_model?: string; codex_class?: Record<string, string>;
	/** Each worker CLI in Auto's order with its label, model rule (null: pi, any model) and efforts; absent from an older session. */
	clis?: Array<{ cli: string; label: string; model: string | null; efforts: string[] }>;
}
/** pi's `provider/id` models; `loading` while a `pi --list-models` run is going; `listed_at` is when it last landed. */
export interface ModelList { models: string[] | null; error: string | null; loading: boolean; listed_at: string | null }
/** `GET /api/settings/models`: the picker list per CLI, pi's whole list and its anthropic/claude-* part. */
export interface SettingsModelsResponse { generated_at: string; pi: ModelList; claude: ModelList }
/** One `state/model-apply.jsonl` row (src/session-model-apply.ts `ModelApplyLine`). */
export interface ModelApplyRow { v: 1; type: "model_apply"; at: string; session: "parent" | "operator"; state: "queued" | "applied" | "cancelled" | "failed"; model: string | null; thinking: string | null; reason?: string }
/** `POST /api/settings/apply|restore`: the owner transaction's result, passed through with its status. */
export interface SettingsWriteResponse {
	status: number;
	state: "planned" | "unchanged" | "applied" | "stale" | "refused" | "failed";
	error?: string;
	errors?: string[];
	revision?: string;
	snapshot?: SettingsSnapshot;
	changes?: Array<{ key: SettingKey; file_key: string; action: "set" | "delete"; old: SettingValue; old_source: string; new: SettingValue }>;
	audit_warning?: string;
	audit?: string;
	/** A Parent CLI or Operator CLI change: it applies only when that session restarts. */
	restart?: "parent" | "operator";
	/** An applied boards port, host or index change: where the boards listener is after this viewer followed it. */
	boards?: BoardsListenerState;
}
/** `POST /api/operator/message` accepted: 202 (`held` while the operator session is offline). */
export interface ControlSendResponse {
	id: string; state: "queued" | "delivered" | "held"; deliver: "prompt" | "followUp" | "steer" | "abort";
	/** cp-y43c: the session was busy, so the dashboard queued it (editable until the session settles and takes it). */
	editable?: true;
}
/**
 * `POST /api/operator/start` `{"via": "herdr" | "tmux", "resume"?: true}`: a herdr workspace, or `<tmux> new-session -d -s
 * cp-operator <wrapper>` (resume: `<wrapper> -c`); fixed argv. Resume runs `cp-operator -c`: pi continues
 * this home's most recent session, or starts a fresh one when there is none.
 */
export interface OperatorStartResponse { state: "starting" | "already_running" | "unavailable"; via?: "herdr" | "tmux"; resume?: true; reason?: string }
export interface SessionsResponse {
 generated_at: string; selected: SessionTier; session_id: string | null;
 parent: SessionRow; workers: SessionRow[]; entries: SessionEntry[];
 /** Recent done workers (≤ RECENT_LIMIT), newest first; their rows link to the job page. */
 done_workers?: SessionRow[];
 title: string; subtitle: string; warnings: string[]; truncated: boolean;
 /** Operator tier's Full transcript only: the recorded session files, newest first, and the one shown. */
 transcript?: boolean; operator_sessions?: {id: string; at: string}[]; operator_session?: string | null;
 /** The operator session's context; `parent.context` and each `workers[].context` carry theirs. */
 operator_context?: ContextUsage;
 /** The shown operator session file's recorded CLI (the newest outside Full transcript); null when none records it. */
 operator_driver?: string | null;
 /** Full transcript only: every open ask, oldest first, for the block pinned above the composer — never windowed. */
 open_asks?: AwaitingDetail[];
 /** Live PR and issue chips by URL (src/viewer/pr-chips.ts), from files the viewer already reads; no GitHub call. */
 pr_chips?: Record<string, PrChip>;
 /** Operator Full transcript only: registered names (`data/projects.json`) a loaded entry is attributed to, sorted. */
 projects?: string[];
}
/** One PR or issue as a Sessions chip; every null field is unknown on disk and never rendered. */
export interface PrChip {
 kind: "pr" | "issue"; url: string; number: number; repo: string;
 job_id: string | null; head_sha: string | null;
 state: "draft" | "open" | "merged" | "closed" | "unknown" | null; merge_sha: string | null;
 closed_by: { url: string; number: number } | null; job_status: "open" | "in_progress" | "closed" | null;
 ci: "pending" | "green" | "red" | "unreadable" | null;
 /** `running` while a diff review is pending, else the recorded verdict for the head (pass, revise, …). */
 review: string | null;
}
export interface FileRoot extends Root { phase: string | null; head: string | null; pr_url: string | null; paused: boolean }
export interface FilesResponse {
 generated_at: string; roots: FileRoot[]; selected: string | null; path: string; listing: Listing | null;
}

export type JobPhase = "queued" | "launching" | "working" | "held" | "awaiting_merge" | "done" | "failed" | "waiting" | "idle";
export interface ViewerRoutingFacts {
 scope: string | null; risk: string | null;
 provenance: {scope: string | null; risk: string | null};
 rule: string | null; reasons: string[];
 /** cp-nxpu: the routed model, its CLI and why it was chosen; absent on legacy records. */
 model?: string; driver?: string; chosen_as?: "default" | "failover" | "human_request" | "configured"; chosen_reason?: string;
}
export interface ViewerJob extends FlightJob {
 board_lane_id?: string;
 phase: JobPhase; ledger_status: string | null; ledger_disagrees: boolean; mandate_id: string | null;
 cost_usd: number | null; pr_url: string | null; pr_status: string | null; finished_at: string | null;
 /** S3: "claude, effort high" or "pi (preferred claude: <bounded reason>)"; null when claude was never asked for. */
 driver_note?: string | null;
 finished_today: boolean; merge_sha: string | null; failure: string | null; blockers: string[];
 /** The envelope headline, one line of at most 80 chars; null until the run reports. */
 summary: string | null;
 /** The live or last worker's context; null when the job never had a worker session. */
 context?: ContextUsage | null;
 /** Selected recorded routing fields; absent on older payloads, null when nothing was recorded. */
 routing_facts?: ViewerRoutingFacts | null;
 /** Operator-named skills the fleet record carries (`cp_dispatch skills`); absent when none. */
 skills?: string[];
 /** A parked job's hand-off time (team age counts from it); absent otherwise. */
 handed_at?: string | null;
 /** Why a queued or waiting job has not started (src/viewer/queue-wait.ts); null once it runs. */
 queue_wait?: QueueWait | null;
 /** A started job's wait from its recorded park stamp to dispatch; null when no stamp was recorded. */
 waited?: QueueWaited | null;
 /** Job detail only: the Claude CLI worker's last task list; absent when it kept none. */
 todos?: JobTodo[];
 peer_questions?: Array<{id:string;sender:string;to:string;question:string}>;
 collaboration?: string[];
 pending_messages?: Array<{id:string;state:string}>;
}
export interface JobTodo { content: string; status: "pending" | "in_progress" | "completed"; active_form: string }
export type QueueWaitKind = "dependency" | "cli_slot" | "worker_slot" | "grant_slot" | "no_grant" | "grant_paused"
 | "grant_expired" | "backlog" | "anchor" | "ready" | "unknown";
export type QueuedAtSource = "dispatch_queue" | "native_wait" | "refused_dispatch" | "unblocked" | "created";
/** Which stamp a queued-at time is, in the words every surface shows. */
export const QUEUED_AT_LABELS: Record<QueuedAtSource, string> = {dispatch_queue: "entered the dispatch queue",
 native_wait: "entered the native wait queue", refused_dispatch: "first dispatch refused",
 unblocked: "last blocker closed", created: "job created"};
export interface QueueWait {
 kind: QueueWaitKind; reason: string; queued_at: string; queued_at_source: QueuedAtSource; waiting_seconds: number;
}
export interface QueueWaited { queued_at: string; queued_at_source: QueuedAtSource; seconds: number }
export interface JobsResponse {
 generated_at: string; awaiting_count: number | null;
 jobs: ViewerJob[]; projects: {name:string; paused:boolean}[]; warnings: {section:string;message:string}[];
}
/** `GET /api/jobs/history` (docs/viewer-app.md): closed ledger jobs, filtered and sorted before the page is cut. */
export interface JobsHistoryResponse {
 generated_at: string; total: number; offset: number; limit: number; next_offset: number | null;
 query: {project: string | null; q: string | null; since: string | null; until: string | null; date_field: string};
 rows: {id: string; title: string; project: string | null; status: string; created_at: string; updated_at: string; closed_at: string | null; close_reason: string | null; dropped: boolean; report_status: "done" | "blocked" | "failed" | null; headline: string | null}[];
 projects: string[]; warnings: {section: string; message: string}[];
}
export interface JobResponse {
 generated_at: string; awaiting_count: number | null; job: ViewerJob;
 /** `reference`: the row's identifiers for a question; `findings`: that exact verdict's, redacted and clipped. */
 timeline: {at:string;label:string;meta:string;tone:string;reference?:EvidenceReference;findings?:TimelineFinding[];findings_elided?:number}[]; timeline_truncated: boolean;
 /** The job's own reference; null when the ledger names no project for `cp_parent jobs show` to check. */
 ask_reference: EvidenceReference | null;
 /** Set on every `GET /api/job/<id>` (version-view.ts `evidenceLookup`); an unreadable commit is `supported: false`. */
 evidence_lookup?: {supported: boolean; why: string};
 files_href: string | null; artifact_href: string | null; artifact_name: string | null; run_href: string | null;
 /** `#report/<id>` when the job has a report.md; absent or null otherwise. */
 report_href?: string | null;
 /** Published reports, newest revision per job set, matching this job. */
 reports: ReportItem[];
 asks: Ask[]; questions: Question[]; warnings: {section:string;message:string}[];
 /** The ledger job's description; null when the ledger has none. */
 description: string | null;
 /** The mandate this job runs under; null when none is recorded or readable. */
 mandate: JobMandateSnippet | null;
 /** Merged jobs only, `GET /api/job/<id>`: is the merge in this home's checkout and running processes. */
 running?: JobRunning;
 /** Merged jobs with an after-merge record (#326): the deploy that follows the merge. */
 deploy?: JobDeploy;
 /** Parked or merged jobs (P2): the read-only review guide; null or absent when the job was never handed off. */
 review_guide?: ReviewGuide | null;
 /** P3 quota continuation (state/quota-continuation.json): optional so an older server's response still renders. */
 quota_continuation?: JobQuotaContinuation;
}
/** `supported`: production capability, false ("none") until a verified adapter ships; null `policy`: unreadable. */
export interface JobQuotaContinuation {
 supported: boolean; capability_version: string;
 policy: {enabled: boolean; source: "job" | "home" | "default"} | null;
 /** The job's latest intent; `overdue`: still waiting after its reset. */
 intent: {continuation_id: string; generation: number; state: string; delivery: string; resets_at: string; overdue: boolean; reason: string | null; capability_version: string} | null;
}
/** One reading stop: a recorded revision request or reviewer reason, redacted; `historical` is an earlier attempt's. */
export interface ReviewGuideStop { text: string; list: "revisions" | "reasons"; attempt: number; head: string; verdict: string; historical: boolean }
/**
 * P2 review guide (src/viewer/review-guide.ts). Heads are full SHAs; `freshness` is `current` only when the reviewed
 * head is the handed-off head and this cycle's latest observation; `incomplete` names every gap in the records.
 */
export interface ReviewGuide {
 key: string; project: string; job_id: string; pr_url: string | null; task: string | null;
 reviewed_head: string | null; attempt: number | null; verdict: string | null; reviewed_at: string | null; model: string | null;
 kind: "full" | "delta" | "equivalent" | null; source_head: string | null; source_attempt: number | null;
 delta_from: string | null; compare_href: string | null; files_href: string | null; file_count: number | null; truncated: boolean; flags: string[];
 observed_head: string | null; observed_at: string | null; observed_source: "pending" | "watch" | "ci_watch" | null;
 freshness: "current" | "historical" | "unknown"; cycle: number | null; handed_head: string | null;
 stops: ReviewGuideStop[]; omitted_count: number;
 ci: {head: string | null; state: string; source: "watch" | "event" | null; at: string | null; read_failure: boolean; forwarded: ForwardedCi | null};
 handoff: {state: "with_team" | "pending" | "closed" | "merged" | "not_parked"; pending: string | null; pending_at: string | null; handed_at: string | null;
  approvals: number | null; approvals_required: number | null; last_human_activity_at: string | null; watched_at: string | null; merged_at: string | null; merge_sha: string | null};
 incomplete: string[];
}
/** After-merge deploy (#326): `deployed` is the deploy job's own `done` report; `at` is set only then. */
export interface JobDeploy {
 state: "queued" | "deploying" | "deployed" | "blocked" | "failed" | "skipped";
 merge_sha: string; branch: string | null; deploy_job_id: string | null; reason: string | null; at: string | null;
 coverage: "enrolled" | "project_wide" | "none" | null; mandate_id: string | null;
}
/** The mandate a job runs under, as the job page shows it. */
export interface JobMandateSnippet {id: string; status: string; objective: string; spend_usd: number | null; cap_usd: number | null; jobs: number}
/** `GET /api/job/:id/transcript`: the worker's session, read-only; `warning` names why `entries` is empty. */
export interface JobTranscriptResponse {entries: SessionEntry[]; truncated: boolean; warning: string | null; from: string | null; to: string | null}
export interface BoardResponse extends JobsResponse {
 columns: {key:JobPhase;name:string;hint:string}[];
 lanes: {id:string;status:string;active:boolean;objective:string;expiry:string | null;ask_on:string[];spend:number | null;cap:number | null;note:string | null}[];
 revoked_hidden: number; hidden_mandates: {id: string; status: string; objective: string}[]; stranded_count: number | null;
}
/** `GET /api/stats` (docs/viewer-app.md, Stats definitions). Instants are UTC ISO; null is unknown, never 0. */
export interface StatsBucket { start: string; end: string }
export interface StatsMandateRow {
 /** A grant id, or `unassigned` for finished jobs no grant covers. */
 id: string; objective: string | null; status: string | null; jobs: number;
 spend_usd: number | null; spend_cap_usd: number | null; tokens: number | null; token_cap: number | null; time_left_seconds: number | null;
}
export interface StatsResponse {
 generated_at: string;
 /** `tz` is the IANA zone the day buckets follow ("UTC" when the request sent none); `bucket_seconds` is nominal for day buckets (DST days are 23h/25h; use start/end). */
 range: { from: string; to: string; key: "1h" | "24h" | "7d" | "custom"; bucket_seconds: number; tz: string };
 availability: SourceAvailability; warnings: {section:string;message:string}[];
 filters: { projects: string[]; mandates: {id:string;objective:string}[]; project: string | null; mandate: string | null };
 kpis: {
  spend_usd: number | null; /** Whole percent vs the equal window ending at `from`; null when the prior is 0 or unknown. */ spend_delta_pct: number | null;
  merge_rate: number | null; ci_green_first_try: number | null; median_queue_wait_seconds: number | null; median_wall_clock_seconds: number | null;
  decisions: number | null; /** input + output. */ tokens: number | null; tokens_input: number | null; tokens_output: number | null;
 };
 jobs_finished: { merged: number | null; closed: number | null; buckets: (StatsBucket & { merged: number; closed: number })[] };
 phases: { queued_seconds: number | null; working_seconds: number | null; held_seconds: number | null; review_seconds: number | null };
 tokens_by_model: { models: string[]; buckets: (StatsBucket & { tokens: Record<string, number> })[] };
 spend_by_model: { model: string; usd: number }[];
 decisions: { for_you: number | null; by_you: number | null; worth: number | null };
 mandates: StatsMandateRow[];
 /** Parent turns in the 7 and 30 days ending at `generated_at`, unfiltered; null when no parent session file reads. */
 parent: StatsParentWindow[] | null;
}
/** One window of parent turns: definitions and denominators in docs/viewer-app.md (Stats API, Parent). */
export interface StatsParentWindow {
 days: number; turns: number; wasted_turns: number; reply_p50_seconds: number | null; reply_p90_seconds: number | null;
 spend_usd: number; wasted_usd: number;
}
/** A published web board as the Reports page lists it (`href` is the served path, not an absolute URL). */
export interface ReportItem {
	slug: string;
	title: string;
	description: string;
	created_at: string;
	job_ids: string[];
	href: string;
	/** Generated response reports only (src/response-reports.ts). */
	project?: string | null;
	source?: string;
	content_sha256?: string;
	/** `[project]` when board.json records one (null: none), else the projects its job ids resolve to. */
	projects?: string[];
}
export interface ReportsResponse {
	generated_at: string;
	reports: ReportItem[];
	/** Job reports (`state/artifacts/<id>/report.md`), newest first, capped at 50. */
	job_reports?: JobReportItem[];
}
/** One job report as the Reports page lists it: `href` is its `#report/<id>` page; `projects` its job's, if known. */
export interface JobReportItem { job_id: string; title: string; modified_at: string; href: string; projects?: string[] }
/** `GET /api/report/<id>`: the job's report.md text, capped; the app renders it (never as raw HTML). */
export interface JobReportResponse { generated_at: string; job_id: string; title: string; text: string; bytes: number; truncated: boolean; modified_at: string }
/**
 * `GET /api/diff?id=<job>` (src/viewer/job-diff.ts): `git diff base...head` of the recorded shas, historical evidence,
 * never the live worktree or PR. `unavailable` says why nothing was read; `available` is its negation for old readers.
 */
export interface JobDiffResponse {
 job_id: string; available: boolean; unavailable: string | null;
 base: string | null; head: string | null; branch: string | null;
 provenance: {base: "envelope" | null; head: "ci_watch" | "envelope" | null; root: string | null; command: string};
 root: string | null; truncated: boolean; text: string; files_href: string | null;
}
export interface CodeCheckpoint {
 generation: number; sha: string | null; ref: string; unavailable: string | null;
 stage: "dispatch" | "implementation" | "review_repair" | "ci_fix" | "conflict_fix" | "follow_up";
}
export interface CheckpointDiffResponse {
 job_id: string; checkpoints: CodeCheckpoint[]; generation: number | null;
 base: string | null; head: string | null; truncated: boolean; text: string; unavailable: string | null;
}
/** Why a handoff belongs to a project: an exact ledger job id, a registered project name or repository URL. */
export interface HandoffEvidence { kind: "job" | "project" | "repo"; value: string; project: string | null }
/** One handoff note as a pointer (never its body); `href` is the gated detail route. */
export interface HandoffPointer {
 root: "handoffs" | "compact" | "configured"; name: string; path: string; href: string; modified_at: string; bytes: number; truncated: boolean;
 evidence: HandoffEvidence[]; evidence_omitted: number;
 reports: {job_id: string; href: string}[];
}
/** `GET /api/handoffs[?project=]` (docs/viewer-app.md): handoffs grouped by project at read time, newest first. */
export interface HandoffsResponse {
 generated_at: string; project: string | null; projects: string[];
 groups: {project: string; handoffs: HandoffPointer[]}[];
 /** Notes naming no known job, project or repository; listed only without a project filter. */
 unassociated: HandoffPointer[];
 sources: {root: HandoffPointer["root"]; path: string; state: "ok" | "missing" | "unavailable" | "refused"}[];
 /** False when a file or request bound cut the scan (see the counts). */
 complete: boolean; scanned: number; skipped: number; truncated: number; escaped: number;
 warnings: {section: string; message: string}[];
}
/** One run of a schedule: an anchor job (a fire or Run now) plus the jobs it fanned out to. */
export interface ScheduleRunView {
	run_id: string; anchor_id: string; via: "slot" | "dashboard" | "cp_schedule"; at: string; missed: boolean;
	status: "open" | "closed"; jobs_open: number; jobs_total: number; job_ids: string[];
	result: { kind: "board" | "pull_request" | "answer" | "report" | "branch" | "job"; job_id: string; href: string } | null;
	/** A durable run's result card: pending with its last error, or delivered inline (headline) or as a report (href). */
	card?: { state: "posted" | "pending"; report_href: string | null; headline: string; error: string | null };
}
/** One ledger job a schedule fired (labelled `schedule:<id>`), newest first. */
export interface ScheduleHistoryJob {
	id: string; title: string | null; status: string; close_reason: string | null; created_at: string | null; pr_url: string | null; board_href: string | null;
	/** The envelope headline and when it was reported; null until the run reports. */
	summary: string | null; reported_at: string | null;
	/** `delivery:answer` only: the answer from `state/artifacts/<id>/`, capped at 8 KiB. */
	answer: { text: string; bytes: number; truncated: boolean } | null;
	/** The run (anchor id) this job belongs to; null when no run claims it. */
	run_id: string | null;
}
/** A saved schedule as the Schedules page shows it; `next_at` is the next cron slot, or a watch's next check. */
export type ScheduleItem = Omit<Schedule, "last_output_sha"> & {
	next_at: string | null; next_note: string | null;
	mandate_status: "active" | "paused" | "expired" | "revoked" | "missing";
	/** The grant's `pause_reason` while paused, else null: a schedule's pointer re-mints past a cap pause, never an operator one. */
	mandate_pause_reason: string | null;
	/** Whether the pointer carries an operator stop (`operatorStop`) that the native migration preserves. */
	grant_stopped: boolean;
	/** cp-org-pr-review only (else null): what one Run now fans out to, from the description config; `error` names a bad config. */
	fan_out: { reviewers: number; org: string | null; user: string | null; teams: string[]; holds: number; error: string | null } | null;
	/** cp-org-pr-review only: the seed's standing operator risk:high pre-approval a Run now click carries — its quote's sha12, never the quote. */
	run_now_clearance: { quote_sha: string; granted_at: string } | null;
	history: ScheduleHistoryJob[];
	/** The newest runs (at most 5), newest first; totals are over the whole ledger. */
	runs: ScheduleRunView[];
	last_run: { job_id: string; at: string; via: ScheduleRunView["via"]; missed: boolean } | null;
	run_count: number; job_count: number;
	lands: "board" | "report" | "branch" | "pull_request" | "plan" | "answer";
	/** `native`: the saved revision is the authorization (no grant, quote or risk ask per run); Run now takes overrides. */
	policy?: { active_revision: number; activated_at: string; limits: SchedulePolicy["limits"]; model: SchedulePolicy["model_policy"]; native: boolean } | null;
	active_run?: ScheduleRun | null;
};
/** `/api/schedules`: `error` names an unreadable or invalid `state/schedules.json`; it is never silently empty. */
export interface SchedulesResponse { generated_at: string; error: string | null; schedules: ScheduleItem[] }
/** cp-hhuf P6: one Schedules page request and its latest state in `state/schedule-control.jsonl`. */
export interface ScheduleControlRequestView {
	id: string; at: string; op: "enable" | "disable" | "run_now" | "remove" | "save_policy" | "adopt" | "deactivate"; schedule_id: string;
	revision?: number; client_id?: string;
	state: "queued" | "applying" | "done" | "refused" | "expired" | "interrupted"; reason: string | null; job_id: string | null;
}
/** `GET /api/schedules/control` (--require-tailnet only): the CSRF token only while control is on. */
export interface ScheduleControlStatusResponse {
	generated_at: string; enabled: boolean; reason: string | null; token: string | null;
	parent: { running: boolean; pid: number | null; reason: string };
	requests: ScheduleControlRequestView[]; error: string | null;
}
export interface SchedulePolicyResponse {
 policy: SchedulePolicy | null; active_revision: number | null; legacy: SchedulePolicy | null;
 effective: {limits:SchedulePolicy["limits"];exclusions:SchedulePolicy["exclusions"];notes:string[]} | null;
 blocking: string[];
}
/** `POST /api/schedules/request` accepted: 202 once its `request` line is on disk. */
export interface ScheduleControlSendResponse { id: string; state: "queued" }
export type SourceAvailability = "ok" | "missing" | "unavailable";
export interface Ask {
 id: string; project: string; question: string; created_at: string;
 options: {label: string; consequence: string; reply: string}[];
 recommendation: string; source_escalation: string | null; job_ids: string[];
 /** The ask's optional plain-text background (≤ 2,000 chars) and its evidence paths, as recorded. */
 context: string | null; evidence_paths: string[];
}
export interface Question {
 id: string; question: string; kind: string; created_at: string; job_ids: string[]; age_seconds: number;
 /** Decisions only: the projects its job ids resolve to (fleet, ledger label); empty is untagged. */
 projects?: string[];
}
export interface Decision { id: string; question: string; answer: string; answered_at: string; job_ids: string[] }
export interface DecisionDetail extends Decision {
 /** Decisions only: `[project]` when recorded, else the projects its job ids resolve to; empty is untagged. */
 projects?: string[];
 source: "operator-delegated" | "you" | "schedule-run"; project: string | null; source_escalation: string | null;
 quote: string | null; rule: string | null; worth: ("risk" | "scope" | "override" | "judgement")[]; today: boolean;
 /** The escalation kind behind it (`mission_end`, `scope_expansion`, …); null when none is recorded. */
 kind: string | null;
 /** How the delegation was authorized, from the recorded rule only. */
 basis?: {kind:"words"|"standing"|"judgement"|"run"; ref:string|null};
}
export interface AwaitingDetail extends Ask {
 reason: string | null; source_created_at: string | null; mandate_id: string | null;
 mandate_status: string | null; spend: number | null; spend_cap: number | null;
 mandate_objective: string | null;
 /** Each `job_ids` entry as the jobs view builds it; `title` null when the ledger and fleet never recorded it. */
 jobs: {id: string; title: string | null; phase: string | null; model: string | null; cost_usd: number | null; pr_url: string | null; ci: string | null; review: string | null}[];
 /** The parent's own escalation: `recommended` is its option label; `differs` when it is not the operator session's recommendation. */
 escalation: {id: string; kind: string | null; question: string; recommended: string | null; differs: boolean} | null;
 /** Each evidence path: `href` opens it in the viewer (Files, a job, a report), `read` is the body when it is an artifact or report. */
 evidence: {path: string; href: string | null; read: string | null}[];
}
export interface DecisionScreenResponse {
 generated_at: string;
 availability: Record<"asks" | "escalations", SourceAvailability>;
 awaiting_count: number | null; parent_questions: Question[];
 decided_today: {count: number | null; worth_count: number | null; by_you?: number | null};
}
export interface AwaitingResponse extends DecisionScreenResponse { items: AwaitingDetail[] }
export interface DecidedResponse extends DecisionScreenResponse { items: DecisionDetail[] }
/** `GET /api/skills` (--require-tailnet only): installed pi skills by name; never a SKILL.md body or a directory path. */
export interface SkillsResponse { generated_at: string; skills: { name: string; description: string; source: "agent" | "home" }[]; skipped: { name: string; reason: string }[]; omitted: number }
/** The one Decisions page (dashboard audit P4 #24): Awaiting's asks as `items`, then the Decided log. */
export interface DecisionsResponse extends AwaitingResponse { decided: DecisionDetail[] }
/** `ci` in the native vocabulary (green, failed, in_progress); `url` only a plain https link. */
export interface ForwardedCi { ci: string; observed_at: string; url: string | null }
/** A worker's role (src/viewer/worker-role.ts): `label` in full, `short` for a dense cell; "—" is unrecorded. */
export interface WorkerRole { label: string; short: string }
export interface FlightJob {
 id: string; project: string; title: string | null; phase: string; model: string | null; script_path: string | null;
 /** The process running now (a reviewer, a repair), else the recorded profile; absent on older payloads. */
 worker_role?: WorkerRole;
 /** The recorded CLI its worker spawned on (`pi`, `claude`, `codex`); null is unknown (no worker recorded) or a script.
  * `reviewer_driver`: the latest review or gate attempt's routed CLI, null when none is recorded.
  * `usage_unavailable`: its usage was not measured, not zero. `cost_unknown`: its USD cost is unknown, not $0 (C1b). */
 driver?: string | null; reviewer_driver?: string | null; usage_unavailable?: boolean; cost_unknown?: boolean;
 elapsed_seconds: number | null; limit_seconds: number | null;
 head: string | null; ci: string | null; review: string | null; review_attempts: number;
 /** Operator-forwarded CI for `head`: shown only where native CI is absent, unknown or unreadable; never a gate. */
 ci_forwarded?: ForwardedCi | null;
 /** A parked job's pending CP step (`changes_requested`, `head_moved`, ...); null or absent otherwise. */
 parked_pending?: string | null;
 routing: string | null; note: string | null; pr_url?: string | null;
 /** The live worker's context, when a screen has it. Overview fills this; absent on older payloads. */
 context?: ContextUsage | null;
 cost_usd?: number | null;
}
export interface ShippedJob { id: string; project?: string | null; title: string | null; merged_at: string; merge_sha: string; pr_url: string; cost_usd: number | null }
/**
 * A parked PR waiting on a human merge. `age_seconds` grows; `frozen_seconds` is execution time, stopped at handoff.
 * Null: unknown.
 */
export interface TeamJob {
 id: string; project: string; title: string | null; pr_url: string; head: string; base: string; handed_at: string;
 age_seconds: number; frozen_seconds: number; approvals: number | null; approvals_required: number | null;
 ci: string | null; ci_forwarded?: ForwardedCi | null; last_human_activity_at: string | null;
}
/** A fleet job in phase `failed`; `failure` is its headline, one line of at most 80 chars. */
export interface FailedJob { id: string; project: string; title: string | null; failure: string | null }
/** One `state/main-ci.json` row: that project's main is latched red (src/main-ci.ts). No row is no latch, never proof of green. */
export interface MainCiRed { project: string; red_since_sha: string; red_since_at: string; workflow: string | null; failing: string | null }
export interface BlockedJob { id: string; project?: string | null; title: string | null; blockers: {id: string; phase: string | null; grant_status: string | null; mandate_id: string | null; stranded: boolean}[] }
export interface OverviewMandate {
 id: string; status: string; projects: string[]; objective: string; expiry: string; pause_reason: string | null;
 ask_on: string[]; spend_cap: {usd: number | null; tokens: number | null}; job_cap: number | null; dispatch_parallelism: number | null;
 spend: {usd: number; tokens: number; jobs: number; inFlight: number} | null;
}
export interface MandateItem extends OverviewMandate { job_ids: string[]; closed_at?: string }
export interface MandatesResponse {
 generated_at: string;
 availability: Record<"mandates" | "fleet" | "ledger" | "escalations", SourceAvailability>;
 items: MandateItem[]; active_count: number | null; paused_count: number | null; revoked_count: number | null;
}
export interface MapNode {
 id: string; title: string; project: string; mandate_id: string | null;
 phase: string; ledger_status: string | null; model: string | null; cost_usd: number | null;
 pr_url: string | null; ci: string | null; pr_status?: string;
 context?: ContextUsage | null;
}
export interface MapEdge { from: string; to: string; kind: "open" | "satisfied" | "stranded" | "unknown" }
export interface MapResponse extends MandatesResponse { nodes: MapNode[]; edges: MapEdge[]; stranded_count: number | null }
export interface ParentHealth {
 model: string | null; pid: number | null; activity: "recent" | "idle" | "unknown";
 /** The recorded lock holder is probed, never assumed: a lock a crashed parent left behind is not alive. */
 alive: boolean;
 /** The stale lock's `started_at`, set only when the recorded pid is not alive. */
 stale_since: string | null;
 context_tokens: number | null; compact_at_tokens: number | null; last_turn_cost_usd: number | null;
 last_activity: string | null; last_compact_at: string | null;
}
/** The operator (main) session: its dashboard record probed, and the inbox messages held for it. `held` null: unreadable. */
export interface OperatorHealth { running: boolean; pid: number | null; since: string | null; held: number | null }
export interface QuotaObservation {
 observed_at: string; source_job_id: string; historical: true;
 providers: {provider: string; five_hour: number | null; seven_day: number | null; tight: boolean; free_slots: number | null}[];
}
/**
 * `GET /api/workspace/status?from&to&tz` (full match S5): the chat footer for one local calendar day in `tz`. Spend
 * and done are Stats' worker+reviewer figures; null is unknown, never 0; `observed_at`: quota's record or this read.
 */
export interface WorkspaceStatusResponse {
 generated_at: string; day: {from: string; to: string; tz: string};
 quota: {availability: SourceAvailability; observed_at: string | null; observation: QuotaObservation | null};
 spend: {availability: SourceAvailability; observed_at: string; usd: number | null};
 working: {availability: SourceAvailability; observed_at: string; count: number | null};
 done: {availability: SourceAvailability; observed_at: string; count: number | null};
 /** S3: the Claude subscription item from native runs, never merged into `quota`; absent while the switch is off. */
 claude?: {state: "ok" | "limited" | "blocked" | "unknown"; label: string; detail: string};
 /** C3: the Codex usage-limit item from codex runs; absent while every codex switch is off (C8). */
 codex?: {state: "ok" | "limited" | "unknown"; label: string; detail: string};
}
/** One "Lined up" row: a ready, blocked or queued job with its cp_next verdict. */
export interface LinedUpItem {kind: "job"; id: string; project: string; title: string | null; verdict: string; reason: string}
export interface OverviewResponse {
 generated_at: string;
 availability: Record<"asks" | "escalations" | "fleet" | "ledger" | "mandates", SourceAvailability>;
 awaiting: {count: number | null; items: Ask[]}; parent_questions: Question[];
 decided_today: {count: number | null; items: Decision[]; worth_count: null; by_you?: number | null}; all_questions_delegated: boolean;
 in_flight: FlightJob[]; shipped_today: ShippedJob[];
 /**
  * Quiescent `awaiting_merge` jobs: handed to the team, no worker, lease or slot.
  * A pending resume is CP work and sits in `in_flight`, not here.
  */
 with_team: TeamJob[];
 /** Jobs done today without a merge receipt; with `shipped_today`, the Board's "Landed today". Null: fleet or ledger unreadable. */
 closed_today: number | null;
 blocked: {items: BlockedJob[]; stranded_count: number | null};
 /** Audit P3 #17: failed fleet jobs, listed under Blocked & failed. */
 failed: FailedJob[];
 /** Audit P3 #19: `state/main-ci.json`, re-read by the viewer; `missing` is no latch file, `unavailable` unreadable or off-schema. */
 main_ci: {availability: SourceAvailability; red: MainCiRed[]};
 /** Projects with a held job whose CI read the token was refused (ask-81b54d83f0b2), with those job ids. */
 ci_unreadable: {project: string; job_ids: string[]}[];
 mandates: {active_count: number | null; paused_count: number | null; paused_projects: string[]; revoked_hidden_count: number | null; items: OverviewMandate[]};
 fleet: {parent: ParentHealth; workers: {live: number | null; working: number | null; idle_held: number | null; unknown: number}; operator: OperatorHealth};
 /** cp-daemon P3: the watchdog's last run (`state/health.json`); null when it never ran. */
 services: {health: {last_run_at: string; failing: {check: string; detail: string; since: string}[]} | null};
 /** cp-6fyl PR2: did the operator session see what the parent sent (`state/operator/relay-{outbox.json,acks.jsonl}`)? Null counts: unreadable, never zero. */
 delivery: {availability: SourceAvailability; unseen: number | null; oldest_id: string | null; oldest_kind: string | null; oldest_age_seconds: number | null; consumer_seen_at: string | null; alarm: boolean};
 quota: QuotaObservation | null;
 /** #323: the parent's last `cp_next` answer (`state/next-snapshot.json`); `at` null when none was ever written. */
 lined_up: {availability: SourceAvailability; at: string | null; project: string | null; empty_since: string | null; items: LinedUpItem[]; unavailable: {project: string; error: string}[]};
 /** Today's housekeeping digest (`state/operator/housekeeping/<local day>.jsonl`): turns that relayed nothing. */
 housekeeping: {availability: SourceAvailability; today: {at: string; kind: string; job_ids: string[]; text: string}[]};
 navigation: {project_count: number; worktree_count: number};
 warnings: {section: string; message: string}[];
}
/** `/api/push`: public push setup and delivery health. Null is unreadable, never zero; never an endpoint or secret. */
export interface PushStatusResponse {
 generated_at: string; configured: boolean; origin: string | null; public_key: string | null;
 devices: number | null; last_sent_at: string | null; undelivered_24h: number | null; last_error: string | null;
}
/** `POST /api/push/test`: the push service's answer to one test send; `accepted` is its HTTP 2xx, never a display. */
export interface PushTestResponse {
 at: string; result: "accepted" | "gone" | "retry" | "rejected"; reason?: string;
 /** The last decision push this device's push service accepted, from the ledger. */
 last_accepted_at: string | null;
}
/** Decision es-6a78c3, verbatim: wherever devices are managed (Settings → Devices, `GET /api/devices`, the docs). */
export const DEVICE_TRUST = "A Full-control remote device is trusted like your terminal. The dashboard's pairing and device APIs prevent remote devices from creating additional devices; this does not prevent shell actions requested through the operator agent. Use View only for a less-trusted device.";
/** Remote dashboard PR 3, `GET /api/devices`: the list (no digest), committed pairings and the caller's management rights. `token` only for a caller that may revoke. */
export interface DevicesResponse {
 generated_at: string; origin: string | null; devices: DeviceView[]; events: PairingEvent[]; pending_codes: number;
 token: string | null; can_create: boolean; can_revoke: boolean; trust: string;
}
/** `POST /api/pair/create` (201): the one-use pairing link; its secret lives only in the fragment and in memory. */
export interface PairCodeResponse { level: DeviceLevel; expires_at: string; link: string }
/** Remote dashboard PR 1d, `/api/devices/notices`: one pairing-alert recipient. `unknown`: the delivery ledger is unreadable. */
export interface DeviceNoticeRecipient {
 device_id: string; name: string | null;
 state: "pending" | "unsubscribed" | "unavailable" | "retrying" | "delivered" | "failed" | "expired" | "revoked" | "unknown";
 attempts: number; updated_at: string | null; last_error: string | null;
}
/** A committed "new device paired" event, newest first; never a code, digest or secret. */
export interface DeviceNotice {
 id: string; at: string; device_id: string; name: string; level: "full" | "view"; route: "cli-up" | "cli-pair" | "loopback-dashboard" | "tailnet-dashboard";
 recipients: DeviceNoticeRecipient[];
}
export interface DeviceNoticesResponse { generated_at: string; delivery_error: string | null; notices: DeviceNotice[] }
/** The version badge (cp-kz20): ok green, warn amber, alert red, unknown grey. */
export type VersionLevel = "ok" | "warn" | "alert" | "unknown";
export type ProcessRole = "viewer" | "host" | "parent" | "operator";
/** One running process against the checkout: `current`/`stale` by its recorded commit; `down` when no record or a dead pid. */
export interface ProcessVersion {
 role: ProcessRole; state: "current" | "stale" | "unknown" | "down"; commit: string | null; started_at: string | null;
 pid_alive: boolean; why: string; fix: string | null;
}
/** The checkout against the local `origin/main` ref the updater fetches; `checked_at` only when that ref is known fresh. */
export interface UpstreamVersion {
 state: "current" | "behind" | "ahead" | "diverged" | "unknown"; behind: number | null; ahead: number | null; reason: string | null;
 checked_at: string | null;
 /**
  * `state/update.json` + `data/update.json`; null when the updater never ran. `progress`: the run's phase or result
  * as a sentence with its UTC clock and next step; `progress_short` fits the pill.
  */
 updater: {enabled: boolean; phase: string | null; result: string | null; since: string | null; last_run_at: string | null; detail: string | null; fetch_failures: number; progress: string | null; progress_short: string | null} | null;
}
/** `GET /api/version`: picked fields only, never a token, csrf or socket. */
export interface VersionResponse {
 generated_at: string;
 deployed: {sha: string; at: string} | null;
 upstream: UpstreamVersion;
 processes: ProcessVersion[];
 /** The app script this server serves; a page whose own script differs is outdated. */
 bundle: {script: string | null};
 /** `label` is pill-sized; `headline` is the same with the updater's full `progress` sentence (the popover's head). */
 overall: {level: VersionLevel; label: string; headline: string};
}
/**
 * A merged job against this home: `checkout` by ancestry of HEAD; `since` only from the recorded update that brought it
 * in (null = unknown). Each process is `loaded` when its started-on commit has the merge; its `since` is its start.
 */
export interface JobRunning {
 checkout: "included" | "not_included" | "unknown"; since: string | null; why: string;
 processes: {role: ProcessRole; state: "loaded" | "not_loaded" | "unknown" | "down"; since: string | null}[];
}
