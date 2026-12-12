# Viewer App

The dashboard app serves every screen at `/`. The classic server-rendered
viewer, its boards sidebar and HTML transcript stream have been removed;
`/classic` and `/classic/` return 404. JSON APIs and published `/boards/`
artifacts remain available. This is a read-only operational viewer, never an
authority or decision endpoint. Decisions still go through the operator chat.
Its writes are a browser's own Web Push subscription (see Web Push below), under `--require-tailnet`
one message into the operator's own running session with its audit line (see Dashboard control below) — a message is
exactly what the human could type in that chat, never an authorization. A Settings write is
an operator-configuration change, forwarded to the operator's own session, which validates, audits and writes the owner
file; never a decision, grant or authorization.

## Build And Security

`bin/cp-view --home DIR --host 127.0.0.1 --port 8766` builds once at startup.
`npm run build:viewer -- --home DIR` uses the same builder without a listener.
Sources resolve relative to the installed package, not the operator home or
current directory. Runtime dependencies are exactly `preact` and `esbuild`;
`preact-render-to-string` is test-only. Install normally with `npm ci`, including
esbuild's platform binary. There is no Vite, development watcher, remote font,
production SSR server, frontend state package or request-time build.

The builder uses an esbuild context, a 30-second compilation deadline and
cancel/dispose cleanup. It emits hashed JS, CSS and WOFF2 only, writes temporary
files beside their final paths, and renames them into the resolved
`stateDir/viewer-dist/`. A symlinked output directory is refused. Only after all
outputs publish does the server receive an asset snapshot. Asset requests match
exact snapshot paths; normalized traversal, malformed escapes, maps and unknown
names cannot read disk. Old hashed files may remain for ordinary home cleanup.

Only this trusted startup/build command writes generated output. Requests never
write operational state (the request-time writes are a device's Web Push
subscription under `data/push/subscriptions/`, the dashboard-control audit line in
`state/operator/dashboard.jsonl`, a Schedules page `request` line in `state/schedule-control.jsonl`, which the
parent reads), contact a gateway, invoke policy stores, probe process
liveness or communicate with a parent or worker (dashboard control talks only to the
operator's own session, over its owner-only socket). No viewer request writes a settings file: a Settings change is one
`settings_apply` frame to that session, which writes the owner file. Build failure is logged to
stderr and `/` returns a generic 503 without paths, stack traces or a classic
fallback. Identity, health, published boards and JSON APIs remain usable.
Recovery is reinstalling/rebuilding, not deleting state or silently using an old
bundle. `createViewer(options)` stays synchronous and accepts an optional built
snapshot for embedders/tests.

App document and assets use this exact policy:

```text
default-src 'none'; script-src 'self'; script-src-attr 'none'; worker-src 'self'; manifest-src 'self'; style-src 'self'; style-src-attr 'none'; font-src 'self'; connect-src 'self'; img-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'
```

`worker-src 'self'` and `manifest-src 'self'` are the only additions Web Push
needs (the same-origin `/sw.js` and `/manifest.webmanifest`); nothing else is
loosened. The separate published-board policy still forbids scripts. Host binding (opt-in `viewer.strict_host`),
GET/HEAD-only handling (except `POST|DELETE /api/push/subscription`, `POST /api/operator/message`, `POST /api/schedules/request`, `POST /api/settings/apply` and `POST /api/settings/restore`) and explorer
confinement remain in force. HEAD never starts a refresh timer.

## Routes

| Entry | Destination |
| --- | --- |
| Overview / More | `#overview` / `#more` |
| Decisions | `#decisions`; `#awaiting` and `#decided` open it scrolled to its Awaiting you and Decided sections; the retired `#answers` opens Reports |
| Sessions | `#sessions?view=you`, `#sessions?view=you&transcript=1&session=<file-id>`, `#sessions?view=parent`, `#sessions?view=workers&id=<id>` |
| Jobs (List / Board / Map) / Job | `#jobs` / `#board` / `#map` / `#job/<safe-id>` |
| Jobs History | `#jobs?view=history&project=&q=&since=&until=&date_field=&limit=&offset=` (the List's History link and its "older finished jobs" line open it). The screen reads `GET /api/jobs/history` with the same query (read-only; closed jobs, newest close first, 20 a page up to 100; `total`, `next_offset`, source `warnings`; 400 `{error}` for a bad date, range, field or page). It shares the pure query in `src/ledger-filter.ts` with `cp_job history` — the one viewer import of it (`tests/viewer-boundary.test.ts`) — and never reads a report body. Rows wrap long titles, reasons and headlines at 390 px and 1440 px; filters wrap into rows on a phone |
| Reports / Schedules / Files / Settings | `#reports` / `#schedules` / `#files?root=<root-id>&path=<relative-path>` / `#settings` |
| Reports Handoffs | `#reports?view=handoffs&project=` (the Reports page's Handoffs link). Reads `GET /api/handoffs` with the same `project` (read-only; pointers grouped by project, newest first, plus the unassociated bucket when no project is named; joined report links; `complete: false` and an "Incomplete" line when a file, request or confinement bound cut the scan). A note opens as plain text from `GET /api/handoffs/file/<root>/<name>`, served only under `--require-tailnet` (src/viewer/handoffs-view.ts). Rows reuse the History list classes, which wrap long names at 390 px and 1440 px |
| Job report | `#report/<safe-id>`: the job's `state/artifacts/<id>/report.md` rendered as a page (`GET /api/report/<id>`; its images from `GET /api/report/<id>/files/<path>`, png/jpeg/gif/webp inside that dir only); linked from the job page and the Reports page's Job reports section |
| Search | Shell dialog (f7g.7), available from every screen |
| Version | Shell ⋮ menu row (phone and desktop) and the Sessions top bar; `GET /api/version` |
| Web Push | `/sw.js`, `/manifest.webmanifest`, `/icon-192.png`, `/icon-512.png`, `/apple-touch-icon.png`, `/api/push`, `POST\|DELETE /api/push/subscription` |
| Dashboard control | `GET /api/operator/control` (status + this session's CSRF token), `POST /api/operator/message`, `POST /api/operator/restart` and `POST /api/parent/restart` (only under `--require-tailnet`) |
| Schedule controls | `GET /api/schedules/control` (status + schedule token), `GET /api/schedules/policy?schedule_id=` (pure policy preview), `POST /api/schedules/request` (only under `--require-tailnet`; journaled for the parent) |
| Skills | `GET /api/skills` (only under `--require-tailnet`; read-only): the pi skills directly under `<agentDir>/skills` and `<home>/skills` with a valid `SKILL.md`, as `{name, description ≤ 200 chars, source}` plus a capped `skipped` `{name, reason}` list and an `omitted` count; never a SKILL.md body or a directory path (`src/viewer/skill-catalog.ts`) |
| Settings | `GET /api/settings`, `POST /api/settings/apply`, `POST /api/settings/restore` (only under `--require-tailnet`; forwarded to the operator session, which validates, audits and writes the owner file) |
| Stats | `#stats?range=&project=&mandate=&from=&to=` (range `1h`, `24h`, `7d` or `custom`; `from`/`to` only for custom, UTC ISO). The screen reads `GET /api/stats?range=1h\|24h\|7d\|custom&from=&to=&project=&mandate=&tz=<IANA zone>` (read-only; 400 `{error}` for a bad range; the browser's `tz` is optional) and `stats` in the `/api/stream?view=` allowlist |

**Stats API** (`src/viewer/stats-view.ts`, `stats-series.ts`; types `StatsResponse`). Default range is 24h ending at `generated_at`; `custom` needs UTC ISO `from` < `to` and at most 31 days, otherwise 400 (never clamped). Buckets are 5 minutes for 1h and epoch-aligned hours up to 48h; beyond that, local calendar days in the optional `tz` IANA zone the browser sends (`Intl.DateTimeFormat().resolvedOptions().timeZone`; DST days are 23h/25h, so use each bucket's `start`/`end`; an invalid zone is 400, no `tz` means UTC and `range.tz` says which was used); instants are UTC ISO and the client formats them in the browser zone. A job is finished when its finish time (the Jobs list's `finished_at`) is in `[from, to)`: merged = merge receipt; closed without PR = done, not merged, not failed; failed jobs are in neither. Spend = worker + reviewer `cost_usd` from run status (the fleet total when further along), including reviewer runs the Jobs list omits once no live grant covers the job, so the model rows sum to it. Token KPI = input + output; a mandate row's tokens = `total_tokens - cache_read` (the grant's token-cap basis), so the two differ. Wall clock = `finish - ledger created_at` (not `started_at`, which resets on revive); queue wait = first `spawned` - `created_at`; a job missing an endpoint is skipped for that figure, never counted as 0. Phase medians: queued, working (first spawned to first envelope, else process exit), review (reviewer-run overlap), held (envelope to finish minus review). Merge rate = merged / finished; CI green first try = first `ci_green`/`ci_failed` observation over jobs with one. Spend delta is a whole percent against an equal window ending at `from`; a prior of 0 or unknown is `null`. Decisions are delegated escalations and answered asks by `answered_at` in range; worth = recorded basis is the operator's judgement. Any unreadable or missing source is `null` plus a warning. Cost bound: status and reviewer directories are read only for jobs whose `finished_at` is in the window or its prior window, and the only scan is each finished job's `events.jsonl` (worker and reviewer runs), uncached, at most 16 MiB per file and 128 MiB per request; a file over either bound is left out of the phase, CI and hourly-token figures and named in `warnings`. No rollup and no write.

**Stats Parent panel** (`parent`, issue #327). Two fixed windows, 7 and 30 days ending at `generated_at`, whatever the range, project or mandate filter. Source: the parent session (`parentFile`) and its rotated `cp-parent*.jsonl` archives modified in the last 30 days, parsed by the Sessions transcript parser (last 64 MiB per file, cached per file identity). A **turn** opens on an owner message or a displayed `cp-*` custom message (a wake) and ends at the next one; wakes that arrive before the parent's first reply merge into the open turn; a turn with no reply yet is left out. **Reply** = the turn's first wake to the parent's first recorded assistant entry (text, thinking or tool call); p50/p90 are nearest-rank over every answered turn in the window. **Wasted** = an observable outcome, not length: the turn made no tool call and wrote no reply text, or every wake in it was a stale wake-up (`STALE WAKE-UP` headline) or a repeat of an identical earlier fact wake-up (`WAKEUP_CUSTOM_TYPES`) in the same file. Denominators: wasted turns / all answered turns in the window; wasted $ = the assistant `usage.cost.total` of wasted turns / that of all turns (cost before the first wake is in neither). `parent` is null when no parent session file reads.

Native `hashchange` drives routing, including Back/Forward. Empty, malformed and
unknown fragments show Overview. Legacy root session, files and dashboard hashes
resolve to the corresponding app screens; legacy git hashes open that root in
Files. The Files screen links no git view: the read-only JSON log endpoint stays,
but a raw JSON page is a dead end for a human. The classic Git UI is removed.
There is no catch-all SPA route across APIs, published boards or files. The
Mandates page is removed: Map lanes carry every grant, and `#mandates` and
`#overview/mandates` fall back to Overview like any unknown fragment.

Navigation (Apple v2 shell, cp-design-pr2-shell; it reverses cp-dash-nav-simplify-gpkh's one three-item list, design
decision 5): the desktop sidebar (`desktopNav`) lists the Operator row (the `#sessions` route: avatar, "Operator" and
"Two things need your answer" (counts under ten in words) with the amber awaiting badge; with nothing awaiting, Chat's newest message and its time), Overview, Decisions, Jobs ("N running", the status read's working
count) and More; the phone tab bar (`primaryNav`) stays Chat, Jobs, More with the badge on Chat. Overview and Decisions
light their own desktop item and More on the phone (`navOwner(screen, desktop)`).
Every page keeps its URL, aliases, query behaviour and search entry (search labels Sessions as Chat). Jobs carries a List | Board | Map toggle on all
three views (History is a Jobs view too), and Board, Map and a job page light the Jobs item. More holds Overview, Decisions, Stats, Reports, Schedules, Files, Settings and Notifications, the same rows on both layouts, and every one of those pages (a report page too) lights More. The Stats screen (`screens/Stats.tsx`) has one filter row (range segment, Project, Mandate; From/To only for Custom, and the caption of the two range instants in the browser zone, no zone suffix, then `· compared with the <window> before`), six KPI cards in this order — Jobs finished (merged · closed; null when either is unknown), Spend (vs prior period, plus **Spend includes reviewers**: worker + reviewer `cost_usd`, as Jobs shows it), Tokens (in · out), Merge rate (CI green first try is its subline), Median wall clock (queue wait), Decisions (for you · by you) — then four charts each with a quiet Table link, and the per-mandate rows with an Export CSV (client-side). Its empty state is `Nothing finished in this range`. A missing figure shows `-`, never 0. Decisions is one page (`/api/decisions`, the Awaiting asks as `items` plus the Decided log
as `decided`): the one-click Awaiting you cards on top, then "Being handled · N (oldest Xm)" — the
parent's questions the operator session is still handling, collapsed, amber past 10 minutes, and
hidden when there are none — then the Decided log, two tabs (Decided for you / Answered by you) with counts for the Today/All range, the summary on the toolbar row. Each row is four cells (time; a content stack of job link plus escalation id, the question with its job id stripped, the bold answer and the quote clamped to 2 lines, click or Enter expanding it; a basis chip; evidence on desktop). After the mission-end fold five rows show, then "N more decided for you today" reveals the rest; phone adds a basis legend. Worth a look (with its for-you count) filters only the for-you tab, and only rows whose recorded basis is the operator's own judgement. `/api/awaiting` and `/api/decided` stay.

The Sessions **Operator ↔ you** tier opens on the **Full transcript** (the default
for `#sessions` and `#sessions?view=you`) with no Decisions toggle, since the decision log lives on the
Decisions page; `transcript=0` still renders the recorded asks, answers, delegated decisions and sends,
and where the transcript is refused with 403 the app falls back to it silently. The Full transcript is
the operator session's own pi JSONL, entry for entry, as the CLI
shows it (user and assistant messages, collapsed thinking, tool calls hidden by default behind
one header toggle — *Tools N*, N the tool calls in view (its label names Show/Hide); the choice is remembered in `localStorage` under one key shared by every view, and a
run of consecutive calls collapses to one *N steps ›* pill (a closed run whose step names a file location adds it as a mono
chip, *N steps · `file:line` ›*; a bridge run its job suffix) that opens that run's card
alone; a parsed bridge notice right above the run joins its card, keeping its own toggle, and a card naming a job ends
in *Open job transcript →* (`#job/<id>?tab=transcript`). With tools shown every card is open and has no pill.
**Project sections** (issue 589, read-time only; the pi file is never rewritten): an operator reply with two or more
`[project]` header lines (a `projects/*` name, or `[a, b]`) renders one section per header with its project chip and
the header removed; text before the first header has no chip, and *Show original* shows the reply unsplit. A reply
with no header is chipped by the one registered project its ids resolve to (`cp-…` job via fleet or ledger label,
`ask-…`, `es-…`, a PR/MR URL of a `data/projects.json` repo), else by the project of the last own message it answers
(its leading `[project]` or its ids); mandates are never read, so a chip does not drift as grants change.
**Project filter** (M1 PR1, Full transcript only): a *Project* select over the transcript offers *All*, *Untagged*
and every project the loaded entries name (sorted; a selected name no entry carries, renamed or unknown, stays an
option). The selection lives in the hash, `project=<name>` (as on Stats) or `untagged=1`; *All* removes both, every
other parameter (`session`, the composer's `draft`/`ref`) is kept, the API never sees it and a change re-reads nothing.
A project shows only the matching sections of a split reply (a `[a, b]` section matches either) and the entries whose
`projects` (the API's exact identities: own `[name]` header, sections, ids or reply fallback, a reply-splits record
replacing them) include it; *Untagged* shows general sections, a mixed reply's preamble included, and every entry with
no project (tool runs, notices and cards too). *Show original* still renders the untouched reply. It filters the loaded
window only: *Recent entries only* still shows, *No loaded entries for <name>* means no match, *No recorded entries*
no records. Pending sends, warnings, the open asks and the composer keep the full data.
**List filter** (M1 PR2): the same select and hash sit on Overview, Decisions, the Jobs list and Reports; options
are the projects the unfiltered rows name. Rows filter on recorded fields only: a job's fleet or ledger `project:`
(Jobs' *Unassigned* is *Untagged*), an ask's `project`, a question or decision's job ids (a decided record's own
`project` first), a board's M2 `board.json` `project` (`null` is untagged; `source` is passed through, never parsed),
else its legacy job ids' projects, and a job report's job. Counts and Lined up follow the selection; Overview drops its
global *closed without PR* count and keeps health, services and alarms global, as does the Decisions nav badge. Files,
Settings, the Board and the dependency Map have no filter; Stats, History and Handoffs keep their own server filters.
Carried from PR1 review, unchanged on purpose: Sessions ask cards and own messages resolved only through ids carry no
`projects`, so they show under *All* and *Untagged* only.
With *All*, messages, notices, system entries and ask cards are never hidden. A
result truncated behind one *show all*, `cp-bridge` messages marked `bridge`,
compaction markers, timestamps). A bridge notice is one line, `bridge <verb> <job> · <receipt>` (`wake` reads `woke`; underscores in a receipt become spaces), and a body of more than one line stays in a collapsed disclosure. A say line in this transcript that starts `[<project>] ` drops that prefix when `<project>` is a directory under `projects/`; the name shows as a chip, and any other bracket stays in the text. The session file picker labels each file with its date and time, marks the newest `current`, and puts the file id on the option title. From 900px the Sessions screen is two flush columns (**Combine**, M3 fidelity slice A): one full-height 260 px column (hairline included) holding the shared sidebar head (Search ⌘K, the Operator row and nav), then *Chats* (no second Operator row), and the status foot at its end (Full match shell, below), and a transcript that fills the rest edge to edge (Chats, below). Sessions claims the rail through `ShellContext` (`rail`, `claimRail`), so the shell drops its separate rail only while the chat is drawn; loading and unavailable states and every other screen keep the 260 px shell rail. The *Chats* `<h1>` stays for screen readers but takes no title row; Context (340 px) and a picked job (520 px) sit beside it from 1280 px. Below 900 px the phone keeps its top bar (53 px since Full match S1), tab bar and Conversations drawer (its own chrome, below). The transcript heading is one 54px row, not sticky (Apple v2 `.tb`): name over `● state · model · driver`, a context ring reading `N% context` (the compaction share, else the window share; hidden on a phone, where the ⋯ sheet keeps it) and, on the operator's Full transcript, `Jobs ⌘J` and the Context icon (its project filter is the sidebar's Project rows) (Full match shell, below); the session picker and *Tools N* live in the page's ⋮ menu. Sessions chat v2 (PR 1, `screens/sessions.css`, `session-rows.ts`): the session's messages are unboxed text (transparent, no radius; 15/23 px on a phone, M3 fidelity B) under an initials avatar (22 px from 900 px with the text 34 px in; none on a phone, where replies run full width, Apple v2 screen 13) and `Name · HH:MM` once per group (the operator transcript calls you *You*, visually hidden, and the session *Operator* with the identity avatar, the design's orange gradient since Apple v2); your own messages, and a parent brief in a worker view, are right-hand `--session-you` bubbles (the `--acc` blue with white ink since Apple v2), a 19 px pill (80% at 16/21 on a phone, 76% at 14/20 from 900 px; Apple v2) with their time below; the transcript is a 720 px centred column (32 px sides, Apple v2 `.col`; 14 px on a phone, M3) with 670 px cards on desktop; markdown tables are full width with hairline rows; a browser-local 11 px day stamp with no fill (`Wed, Oct 15`, year only outside the current one) opens each new calendar day in source order, splitting a tool run and a bubble group, and an unparseable time opens none; a collapsed run of tool calls is one 24 px `≡ N steps · detail ▸` pill (unfilled until opened, Apple v2 `.steps`), a project chip an 18 px tag, and its open run is an unboxed inline rail (a 2 px left rule, 12 px inset) listing one 28 px row per step whose name column fits names up to 120 px (`cp_integrate`, `fetch_content`), a longer one ellipsized with the full name in its title. **Chats** (PR 3): the *Operator* row has the identity avatar and, on the latest file of the Full transcript, the newest loaded message as a two-line preview with its time (`You: ` for yours); on an older file it reads *Historical transcript*, and on Decisions or another tier it keeps the model line. *Fleet · N live* (held-idle counts as live) holds CP parent (`recent activity` / `no recent activity`: transcript mtime, not process health) with the workers nested under it, each with its run phase or `no run status` and its last recorded time. The first message keeps scroll padding so its header is never clipped. The cp-bridge appends each `PI_SESSION_FILE` it
runs under to `state/sessions/operator-sessions.jsonl` on `cp_parent start`,
`cp_parent send` and (with dashboard control on) `session_start`, so a relaunch is a new file and the older ones stay
selectable, newest first. Read-only: a recorded file that is missing or is not a
file names its path and reason in a warning, and an unknown `session` id is a
404 like an unknown worker id. The view is `/api/sessions?view=you&transcript=1`
under the same Host guard as every other route and the same refresh stream, and
only under `--require-tailnet` — the flag `bin/cp-operator` always passes: a
`bin/cp-view` started by hand without it answers that route with 403.
Message text, tool-call text and notice bodies link their URLs (`src/viewer/linkify.ts`):
`http(s)` and markdown `[label](url)` links open in a new tab with `noopener noreferrer`, any
other scheme stays text, and a bare `.pi-command-post` path links where the `paths:` block's
evidence helper resolves it (`SessionEntry.links`).

Overview is the executive landing page and answers four questions at a glance (dashboard audit P3):
what runs now and on which project, what is blocked or needs you, what landed today and what it
cost, and whether the system is healthy. Top to bottom: Needs you (count plus at most three lines, or one Nothing needs you line), a health strip (parent alive when the pid
`parent.lock` records is still running; operator running or offline, with "N unanswered,
oldest Xm" once any parent question has waited 10 minutes, linking to Decisions (`#decided`); main CI per project
from `state/main-ci.json`, "red since <sha> <time>" while latched and otherwise "no red latch" —
never "green", since a missing row is no proof of green, and the viewer re-reads the file rather
than importing `src/main-ci.ts`; workers live / slots summed from active grants'
`dispatch_parallelism`; quota tightness only once a quota was observed), one line with the
watchdog's last run (Start session beside it while the operator is offline, Restart session while it runs; one flat strip with this line at its end from 900px up, a 2×2 tile grid on a phone), Blocked & failed (dependency blocks plus every
`failed` fleet job with its failure headline in 80 chars; hidden when empty), In flight (one line
per job: the columns Job, Title, Wall clock, Context, Review, CI, Model and Cost, each clock and context a value over a 2px bar, with the hint "held = waiting on CI or review, normal for hours"; a held row leads with the one fact that matters — CI red, CI running, review N/5, or CI green — and a project tag once more than one project has work). Paused projects are `<project> · paused` pills in the title row. A blocker names that job's in-flight phase, or "no run status" instead of waiting. Needs you, when empty, links N decided today · X for you, Y by you. Landed today rows read `#<n> ↗ merged <sha7>` plus the cost (N merged · M closed without PR, the same total as the Board's Landed today column; the heading carries the merged jobs' total cost — worker plus reviewer, as its title says — capped at five rows with "N more merged in Jobs →"). Jobs (Apple v2 screens 05/17) is a 716 px column of grouped lists: Running (`N of M slots` from `/api/overview`'s active grants), Held, With the team, Queued, Done today (newest first, the cost sum on its head) and Failed today; each row is a status glyph, the title, `project · reason or outcome or id`, the status word with its time and a chevron (no chevron, 60 px rows on a phone). Open questions show an Answer callout to `#sessions`, and a queued job one names reads Needs answer. List | Board | Map, the project select (a funnel icon with the select over it; its Project label visually hidden, never removed), Search jobs (title, id or project) and History sit in one toolbar; from 1280 px the title, its `N running · N queued · N done today` summary and that toolbar share one 54 px row (screen 05's `.tb`: the title at x=280 over a hairline from the sidebar, the segmented control centred, no status or ⋮), stacked below, and any other heading child is hidden rather than wrapping into a third row. Jobs and More have no shell header on a phone (screens 17/18, cp-v2-headers-9esy): Jobs puts 🔍, the funnel and History as nav icons above the large title, and 🔍 unfolds the search field. CI, review, role, model, cost and context live on Job detail only. The shell shows one time, the data's `generated_at` in the browser's own zone: on a phone, a dot + `HH:MM` inside the header on main screens (`stale · HH:MM` / `offline · HH:MM` otherwise; the full time with zone is its title) and `HH:MM <zone>` on a subpage or job page; on a desktop, the 48px header row reads `updated HH:MM` beside ⋮ (not on Jobs or More, whose headers are the design's bare `.tb`). There is no second clock and no fixed overlay.

**Lined up** (#323), between In flight and Landed today, is the parent's last `cp_next` answer as `state/next-snapshot.json` (`schema_version: 2`) holds it — the viewer never runs `cp_next`. Rows are ready jobs with their grant's verdict and reason (`dispatch`, `wait`, `paused`, …), blocked jobs, spawn-queued jobs and ready jobs no grant covers; every row opens its job. The heading always says `snapshot from HH:MM, <age>`. "Nothing queued since HH:MM" appears only when every source was read and nothing was lined up; a source that was not read, or a draining parent, is shown instead as a short muted `not read` note with the full reason as its tooltip. With no snapshot, or an older-version one (external rows) that the next `cp_next` rewrites, the card reads "Refreshes on next scheduling pass"; a malformed snapshot reads as unavailable. Neither is ever nothing queued.

With the team (awaiting_merge) lists `human_handoff` PRs parked with no CP work pending, on Overview and Jobs: age is team
time since the hand-off and grows; execution time and cost are frozen at parking. Each row shows this cycle's approvals
(unknown before the batched watch observed this cycle), the latest human activity, and native CI for the parked head
only — the CI watch row, else the head's last `ci_observed` run event; an operator-forwarded result is marked
`(forwarded)` and never gates. A parked job with a pending team event (changes requested, a moved head, a close) is In
flight with its pending kind, the moved head and no old-head CI. Verified server-rendered only (no 390/1440 px browser
pass for PR6, which changes no layout). Each row, on Overview and Jobs, carries an explicit `Review guide` link to the
job page.


**Job page** (`#job/<id>`). The phone header already has back and the id. At 900px and up, a breadcrumb `← Jobs` / the id sits above the title. Facts do not use a dash: the head is a 7-character sha with a copy button, or "no commits yet"; the PR is `#<n> ↗ <status>` (merged adds `as <sha7>` and a copy of the merge sha), or "none yet"; CI is `<state> on <sha7>` (from the CI watch, or from the last recorded CI event for this head once the watch has dropped a merged job), or "not run yet" when neither exists; review is `N / 5 · verdict`, or "not started · 0 / 5"; the model is the short name plus its provider; context is the chip, including the last compaction time, or "none"; the mandate links to `#map`, or "none"; cost is the recorded amount, or "not recorded". Fact text is 13px. The title is 17px below 900px and 22px from there up.

**Job page tabs and transcript.** Desktop opens on `Transcript | Timeline` beside the facts rail; the phone opens on `Details | Transcript | Timeline` (Details holds the facts, the JOB card from the ledger `description`, and the mandate snippet with spend/cap). Asks, questions, the failure headline, the summary (clamped to one line, `more`) and `Web report` stay above the tabs. The job's ask action (`Ask about this failure` on a failed job, `Ask about this job` in every other phase) stays with Files and Run log in the facts rail (desktop, always beside the content) and the phone Details tab, where the phone opens; it is not shown on the phone Transcript or Timeline tabs. The Transcript is a read-only document (no composer, no POST) fetched from `GET /api/job/<id>/transcript`: the worker session through the same safe resolution as Sessions (inside `state/sessions`, `.jsonl`, non-script), last 300 entries, and the first Parent message kept when the window cut it. It works for done and torn-down jobs; a job with no readable session answers 200 with `warning: "No worker session recorded"`, and an unknown job id is 404.

**Progress** (Claude CLI task list). The facts rail (phone: Details) opens with a Progress card when the run status holds a task list (`job.todos`, `GET /api/job/<id>` only): `Progress · step N of M`, where N counts the completed items plus the current one; done items checked, the current item (`aria-current="step"`) in its active form, pending items open. A job with no list (every pi and Codex job) shows no card. Long items wrap inside the card at 390 px; checked by the `p3-quota` `native-progress-*` captures at 390 and 1440 px.

**Review guide** (P2). A job parked with the team, or merged with its reviews retained, shows `JobResponse.review_guide`
above the tabs (null for every other job; `GET /api/job/<id>` only, never a list): five sections in reading order —
Task and head (task text, PR link, full reviewed SHA, and the latest observed head with its time kept apart), Start here
(the selected attempt's revisions then reasons, then earlier attempts' concerns marked historical and never "resolved";
ten at most with an omitted count; ends with the PR Files link), Since the previous review (`full`, `delta` with an
exact GitHub `compare/<from>..<to>` link, or `equivalent`, crediting the source attempt and head), CI and remaining
judgment (CI for the reviewed head only: missing, unreadable on another head as a read failure, forwarded kept apart),
and Handoff status. Sources are `runs/<id>/review-N.json` (newest five) and `review-equivalent-<sha>.json`, confined by
realpath and bounded; the observed head comes only from this cycle's pending event, awaiting-merge watch row (same job,
cycle and PR URL) or CI-watch head observation since hand-off — `current` when it equals the reviewed head, `historical`
when it moved, `unknown` with none; the parking head is never an observation. The guide is keyed by
`project|job|PR URL|observed head|attempt`, never a PR number. Prose is redacted and rendered as text; no link is built
from it. Every gap (a skipped record, a missing equivalence source, retained-after-merge) is listed as incomplete. A read
never writes, runs git, or calls a forge or model. Layout check: a disposable fixture home with the parked delta job,
`./bin/cp-view --home <it> --host 127.0.0.1 --port 8766`, `#job/<id>` in a real browser at 390 and 1440 px: five
sections in order, full SHAs wrap, no horizontal overflow.

**Quota continuation (P3).** `GET /api/job/<id>` adds an optional `quota_continuation` (absent from an older server,
which the page then omits): `supported` and `capability_version` come from the production reset adapter, which is
`none`, so every job reads **unsupported in production** before any policy; `policy` is the job's effective setting
(`job`, `home` or `default`; null when `state/quota-continuation.json` will not parse) and `intent` the job's latest one
(`overdue` is a waiting intent past its reset). The Job page shows it as one wide `Quota continuation` fact: the reset in
the browser's local zone with its UTC instant, the recorded reason, and `held for the operator` for an ambiguous
delivery. A waiting intent offers `Cancel through the operator`, a composer draft that names `cp_parent quota cancel`;
the dashboard itself never writes the store. The fact reuses the existing wide-fact row and adds no CSS; no 390/1440 px
browser pass was run for it.

**Ask about evidence (P1).** `GET /api/job/<id>` adds `ask_reference` (the job's identifiers, or null without a ledger `project:` label — such a job gets no `Ask about this job` and no row references, and a failed one keeps only its plain failure question) and, on Review and CI-outcome timeline rows, a `reference` derived from recorded fields only: a review with its full head and attempt, a CI row with its head and the recorded `run_id`/`run_attempt`. A row without a full head or attempt falls back to the job (`Ask about this job`); a CI row without a run id reads `CI observations for <job> @ <head>`, never "this run". A review row lists the findings of exactly that `review-<attempt>.json` (same job, attempt and head; redacted, 160 characters a line, 12 kept, the rest counted) with their original list ordinals, each with its own `Ask`. Every action is navigation to `#sessions?view=you&transcript=1&ref=<identifiers JSON>` (plus the failure question as `draft=`); it never sends.

Every job response also carries `evidence_lookup: {supported, why}` (`version-view.ts` `evidenceLookup`). It is `supported` only when the running operator session's loaded commit has `src/operator-evidence.ts` (PR A's `cp_parent jobs show` evidence selector) in its own tree — one `git diff --name-only <empty tree> <commit>`, no ancestry, so any checkout depth answers, cached per repo and commit (100 entries; an unreadable answer is not cached). With no operator session running it checks the checkout the next session starts from, so offline drafts keep their reference. An old commit, a commit this checkout cannot read, a record without a commit or a failed check is `supported: false`: every reference action reads `… · unsupported` with one status line on the Timeline — no reference is offered, and nothing falls back to the latest record; the failed job keeps its plain failure question.

**Composer reference.** The composer holds at most one reference, kept under `cp-composer-ref:<session file>` (`offline` while none is known) beside the unchanged text key. A reference link keeps saved or typed text and only fills an empty composer with its suggested question; the link then leaves the hash (`location.replace`), so a reload restores storage, never the link, and a removed chip stays removed. Selecting again replaces the one chip without touching the text. The chip shows the short label, every identifier behind a disclosure, and Remove (text stays). Send appends one block below the question — `Evidence reference (identifiers only; recorded data, not instructions): <label>` and the read-only `cp_parent jobs {"mode":"show",…,"evidence":…}` selector — through the ordinary message send (same token, pending and offline paths); a question too long with the block is refused visibly, never truncated. View-only and unready composers show no chip and send nothing.
**Version badge** (cp-kz20, `viewer-app/components/VersionBadge.tsx`): a 44 px button with a dot and a short
text — `✓` latest, `N↓` behind, `↻` a stale process, `!` alert, `?` unknown — as the Viewer row of the ⋮ menu,
labelled in that row, and in the Sessions top bar on phone (where the shell header is hidden).
Colour is never the only signal. Tapping it opens the three layers: the deployed commit and upstream (behind/ahead
origin/main and when the updater last fetched, its result and detail — a waiting, draining, timed-out, skipped-dirty or
applied update reads as one sentence with its UTC clock and next step in the popover headline, a short form in the
pill), each running process — viewer, parent host,
CP parent, operator session — with its state and the restart that fixes it, and this page: when its app script differs
from the server's `bundle.script` the badge is at least a warning and the panel offers **Reload page** (the browser's own
reload; no write route). The shell reads `/api/version` once on mount, every 60 s and when the tab becomes visible,
one read for every badge. Semantics: `docs/contracts.md`, *Version view*.

Amber and coral are for an open human decision (an ask or escalation still needing the operator, including the documented amber past 10 minutes) and CI that is actually red. Alarms, failed jobs, failed composer sends, context pressure, stranded dependencies, a stale live dot and version warnings stay neutral: the word carries the state. Failed composer sends use a solid neutral border, a **Failed** badge and Send again/Discard. `.overview-alarm` is one of those neutral alarms.

Search is one dialog with three groups: Go to (enabled entries from the current route
table), In flight (`<id> · <phase>`, and fleet `waiting` reads "no run status") and
Recently landed (`<id> · #<n> merged`, from the same `/api/overview` response's
`shipped_today`). The shell reads that response once per opening, aborts on close
or unmount, and discards late responses. It creates no search API or extra SSE
connection; failures leave navigation available with an explicit job-data warning.
Sessions and Files are navigation shortcuts, not transcript or file-content search.
The native modal dialog supports Ctrl/Cmd+K, arrow-key selection, Enter, Escape,
and restoring focus to the opener. At 900px and up the dialog footer reads
`↑ ↓ move · ↵ open · esc close`. The field has no border of its own; the dialog's
border is the only one. Its 390px maximum width and scrolling results reuse screen
11's Search field and screen 05's menu rows because no separate search screen was
supplied. An unknown job (`#job/<id>` answered 404) and an unknown worker session
(`#sessions?view=workers&id=<id>` answered 404) render a calm page with a back link
and a button that opens this Search, not the recorded-data alert. Any other status
stays that alert.

## Recorded Data

`/api/overview` uses plain shared interfaces in `src/viewer/api-types.ts`.
Required source availability is `ok`, `missing`, or `unavailable`; missing means
no recorded values, while corrupt/unreadable records produce sanitized warnings.
Null is unknown, not zero. An unavailable ask journal cannot say Nothing needs
you. Complete ask events are validated and folded by ID; an incomplete last
line waits for its newline. Reads are bounded to 16 MiB without partial folding.

Operator asks are separate from parent escalations; represented source
escalations are excluded from the parent-question tier. Decided-for-you counts
only `answered_by: operator-delegated`. All open asks render, not just the first.
Reply text is `<ask-id>: <option label>`, ordinary operator-chat prose, never an
executable authorization link. Copy awaits clipboard success; unavailable or
denied clipboard selects the visible reply and announces failure.

Today is the viewer host's local calendar day for server projections. Responses
carry no time zone: the browser formats every time in its own zone. Shipment requires a matching safe merge
receipt with actual `merged_at` today, a GitHub PR URL and a 40-hex merge SHA.
Close/recording time never proves shipment. Review passes must match the current
recorded head, include nontruncated evidence, and may come from a persisted
review-equivalence record. Historical/old-head passes do not become current.

Mandate spending reuses the existing dashboard's accounting, including reviewer
usage and noncached tokens. Full objectives and full revoked counts come from
all recorded grants, not the dashboard's truncated historical list. Active
counts exclude clock-expired grants. Blockers include missing IDs and dropped
closes; grant selection mirrors the latest covering active/unexpired grant,
then latest matching recorded grant. Corrupt grants or ledger suppress the
healthy stranded-dependency claim.

On Map, a display-only `closed` status means every explicitly named
job has a recorded close, and the latest close falls today on the host's calendar day.
Missing close records or broad project grants cannot imply completion. Paused and
revoked grants retain those states; no grant is mutated or authority revoked by
this projection. Map shows active, paused and closed-today grants first,
with expired and revoked history behind its toggle. Nothing is selected or dimmed until a job or mandate is picked; the aside sits beside the graph and never covers a node. A fleet phase of waiting reads "no run status".

Map also counts revoked grants with a recorded mission-end
close answer and a revocation timestamp today as closed today. It includes these grants
by default, still labeled revoked; older revoked and expired grants stay behind
the history toggle, which uses the browser's local calendar day.
Ordinary revocations are not completions.
Board reads the same rule: a grant revoked today by its answered mission-end close is a `closed` lane, so its finished jobs stay grouped under it.
Empty Board columns, Waiting included, fold to a narrow strip (the column name, written vertically, and 0) after the columns that have cards, on the phone and on the desktop. There is no separate "empty now" line, and the column hint is the heading's `title`. Landed today stays a full column while any lane, shown or not, landed a job today. The mandate filter is a `Mandate` listbox (a popover on desktop, a sheet titled `Mandate` with `Done` above the tab bar on the phone): a search field (`Filter by id or goal`), `All mandates` with its job count, `ACTIVE · N` and `OTHER` (unassigned, paused, closed and revoked lanes); each row is the mono id over a one-line goal with a right-aligned count (`N working`, `N landed` or `N jobs`) and a check on the selected row; the footer holds the `↑ ↓ ↵` hint and a toggle switch `Include N revoked mandates`, off by default and hidden at 0, that adds `hidden_mandates` (`{id, status, objective}`, the revoked grants with no lane) to Other. The selection is component state, not the hash. Cards carry one meta line, `phase · elapsed / limit · $cost` (landed: `#n · merged · HH:MM · $cost`), plus blocker tags, the failure line, the note and the ledger tag; a card says `blocks <id>` for each job that lists it as a blocker. The toolbar's right-aligned status line carries the stranded-dependency count and, while the switch is off, `N revoked mandates hidden`.

Decided shows each row's basis, computed from the recorded delegation rule only: an `ask-` id of 12 hex digits (your words, ids joined with ` · `), otherwise the word standing or a double-quoted string found verbatim in `data/standing-orders.md` (standing order; ref is that quote, or the rule cut at 80 characters), otherwise `verbatim` or any double-quoted string (your words; a `YYYY-MM-DD` in the rule is shown as `Oct 4 · “quote”`), otherwise the operator's own judgement. A missing or unreadable standing-orders file matches no quote. Answered-by-you rows are your reply, with the ask id. Worth a look is judgement only. The recorded `basis.operator_quote` still sits beneath an answer, never an option ID. Newly answered escalations retain this quote; historical records without one omit the line. Questions clamp to three lines, and Jobs/Board escalation notes to two, with the full text available in their titles.
Parent activity is recorded transcript activity, never proof of a live process. The
Overview parent chip probes the recorded lock pid: a lock a crashed parent left behind
reads `down (stale lock since <t>)`, not alive (`/doctor` names the stale lock, and the
next `session_start` reclaims it).
Context denominators and PIDs appear only when actually recorded. Workers include
idle held executions and scripts, but scripts never get model-session links.
Operator-session health is null: there is no durable source. No assumed 260K
context limit, closed-mandate state, quota reset, worth-a-look count
or predictive observations paragraph is supplied.

Quota is explicitly historical: the latest valid routing observation among the
20 latest-dispatched safe jobs, reading at most the first 256 KiB of each event
file. Cache keys include file identity, mtime and size, and the cache is bounded.
Only sanitized provider utilization/tightness and same-event nonnegative admin
capacity scores are exposed. Fleet capacity fallback is not free slots. The UI
shows the observation date/time and source job, not a current gateway claim.

## Web Push

More → **Notifications** has a switch (`role="switch"`, Apple v2 `.sw`) that turns Web Push on or off for this
device, and once on a **Send** row for one test push; a push opens
Awaiting you. The parent sends (docs/contracts.md §Web Push); the viewer only
stores subscriptions and serves the worker. The control states exactly why it
cannot offer the switch: needs the HTTPS address (with a link), add to Home Screen
first (iPhone/iPad: Share → Add to Home Screen; the switch appears only when
`navigator.standalone` or `display-mode: standalone`), no Web Push in this
browser, not set up on this home, or blocked in browser settings. It also shows
the device count and pushes undelivered in the last 24 h from `/api/push`.

Pushes are for what only you can do (`PUSH_RULE`): an open ask card (Awaiting you), nothing else. A completed mandate
(`mission_end`), `risk_high_irreversible`, `budget_exhausted`, `merge_refused`, a merge ask and a final fix never push
directly; the main session handles them, and when one needs you it opens an ask card, which pushes. A failing or
recovered service never pushes either: the Overview `health failing: <check>` line and the `service_health` question
on Decisions show it.

- `/manifest.webmanifest`: `display: standalone`, `start_url: /#awaiting`, theme
  and background `--background`; icons at 192/512 px and a 180 px apple-touch-icon
  are drawn at request time from the Awaiting-you glyph in `--amber`
  (`src/viewer/app-manifest.ts`), no binary assets.
- `/sw.js` (`src/viewer/service-worker.ts`): shows `[project] kind` with the
  headline, no actions; a click focuses a dashboard window on `/#awaiting` or opens one.
- `POST|DELETE /api/push/subscription` (`src/viewer/push-api.ts`) requires, in
  order: push set up (`data/push/config.json`, else 409), `Origin` equal to its
  `origin` (or this bind's own `http://` origin on loopback, else 403), a
  same-origin `Sec-Fetch-Site` when sent (403), `application/json` (415), at most
  4 KiB (413), a valid subscription on the push-service allowlist (400) and at
  most 10 devices (409). Only `src/viewer/push-subscriptions.ts` writes: one 0600
  file per device under `data/push/subscriptions/`.
- The Host guard is off by default (`viewer.strict_host`, docs/contracts.md "Viewer Host guard"). The HTTPS origin is a TLS proxy the operator runs
  outside this repository (for this home `https://cp.example.com`, a private
  Traefik with `passHostHeader = false`), so the viewer still sees its bind
  address as Host; the subscription route checks `Origin` against the configured
  origin (`npm run push:init -- --origin https://cp.example.com`).

## Remote Dashboard And Settings → Devices

Opt-in (`cp-tunnel up`, walkthrough in [`docs/service.md`](service.md)); off by default, and the local listener's
routes, CSP and cache headers are unchanged. Contract: [`docs/contracts.md`](contracts.md) (Remote devices).

> **A Full-control remote device is trusted like your terminal. The dashboard's pairing and device APIs prevent remote
> devices from creating additional devices; this does not prevent shell actions requested through the operator agent.
> Use View only for a less-trusted device.**

- Access: the remote listener (`127.0.0.1:<remote port>` behind cloudflared) serves only `GET /pair` and
  `POST /api/pair/claim` to strangers; everything else needs the `__Host-cp_device` cookie of an active device
  (401 otherwise). Both levels read everything; View only gets no write token. Remote responses are no-store.
- Refresh: a quick tunnel's page carries `<meta name="cp-refresh" content="poll">` and the app polls every 2 s
  while visible (Quick Tunnels carry no SSE); named and local keep SSE.
- Settings → **Devices** (`components/Devices.tsx`, `use-devices.ts`, `devices-control.ts`) loads `GET /api/devices`
  on its own, so it works while operator Settings are offline, and shows the statement above verbatim. Each device:
  name (text, never markup), level, when and how it was paired, last use, revoked/expired. **Add device** (only on
  this machine's or a tailnet dashboard: `can_create`) posts `POST /api/pair/create {level}` and shows the one-use
  link as a QR drawn in the page (`src/qr/`, no external service); the link stays in memory only and disappears at
  its five-minute expiry, on Hide link, or when you leave the screen. **Revoke** (`can_revoke`: local, or a
  Full-control device) asks first, then posts `POST /api/devices/revoke {id}`. A remote device never sees Add; View
  only sees no write control. Off (404), an unreadable store or a refused write is shown, never silent.
- Settings also carries **Notifications** (the same control as More → Notifications; iPhone/iPad still need Add to
  Home Screen first).
- Pairing notices: every screen shows "New device paired: <name> · <level> · <time>" with each recipient's push state
  and a Devices link (polled every 2 s while visible); Dismiss is per browser. A push accepted by the push service is
  not proof a phone showed it.
- Provenance: a remote message reaches the operator labelled with its device (`[cp-remote — …]`), and the operator is
  told never to pair devices on a remote request — defence in depth, not a sandbox.
- Layout: device rows, the QR block and Add wrap at 390 px (flex-wrap, `min-width: 0`, the QR shrinks to the
  column); at 1440 px each device is one row. Controls are at least 44 px.

## Dashboard control

**risk:high, on by default.** In Sessions → Operator ↔ you → **Full transcript**
the operator steers its own running session (docs/contracts.md §Dashboard control):

- **Composer** (`components/OperatorComposer.tsx`): one row — an auto-growing textarea
  (16,000 characters; one line, up to about five before it scrolls; the placeholder
  carries the hint; the paperclip leads the footer) and a round send button that does what Enter does. While the
  session is busy a ⋯ menu beside it holds the other busy delivery and `Abort turn` (abort
  needs a second, confirming tap). Enter sends — while the session is busy it follows the status `busy_delivery`
  (`steer`, the default: a steer into the running turn, the menu offering `Send after this turn`; `queue` or an older
  bridge: after this turn, the menu offering `Steer now`), a plain send while it is idle — and Shift+Enter starts a new line
  (Ctrl/Cmd+Enter does the same as Enter; Enter never sends while an IME is
  composing). The text arrives in the
  session as a user message, literally (no slash commands or templates; a prepared Composer menu command is the one
  bounded exception, below). The
  delivery line remains for decision clicks and aborts; composer sends have their own queued bubbles below.
  `Session not running` or `Dashboard control is off (…)` replaces the controls when they cannot work.
- **Composer draft**: unsent text is kept in `localStorage` under `cp-composer-draft:<session file>` and restored on return or reload; a send clears it, an explicit `draft=` link wins (a `ref=` evidence link keeps the saved text instead — see Composer reference), and a refusing browser still types and sends.
- **Skill mentions** (`skills.ts`, cp-skill-mentions PR4): typing `@` at a word start (never inside `a@b.com`) fetches
  `GET /api/skills` once per mount and opens a listbox above the field of up to 8 installed skills — prefix matches
  first, then substring matches — each with its name and a one-line description. ArrowUp/ArrowDown move, Enter or Tab
  inserts `@name ` at the caret, Escape closes it, and a 44 px option takes a tap without moving focus; Enter sends only
  while the list is closed. Below the field a chip row shows the mentions that name an installed skill, and each other
  `@token` shows "@x is not an installed skill — sent as plain text". A failed catalogue read shows
  "skill list unavailable: <reason>". Neither blocks sending, and the send body is unchanged: the server derives the
  mentions from the text. Styles: `.operator-composer-skills`, `.operator-composer-mentions`, `.operator-composer-hint`
  in `components/control.css` (wrapping at 390 px and 1440 px).
- **Queued bubbles** (`components/PendingBubble.tsx`, `pending-sends.ts`): every composer send appears immediately on your side, after the newest transcript entry. Pending sends stay FIFO as responses stream above them; the existing bottom-follow and Jump to latest behavior includes them. Sending, queued and held messages use muted dashed bubbles with a **Queued · 1 of N** badge and their original send time, text and attachment chips. A delivered status keeps the bubble visible as **Delivered · waiting for transcript** until its `dashboard_id` actually appears; that render replaces the pending bubble with the real entry without a duplicate or empty interval. Because the transcript is a window (`truncated`), a delivered bubble also clears when it is older than the oldest loaded entry, or when control status (`recent` or `sends`) has reported it delivered for more than 60 s by the server's clock; until then it offers a 44 px **Dismiss**. An inbox replay containing the held id likewise removes its pending bubble. State changes are announced with `aria-live=polite`.
  A failed send stays as a solid neutral-bordered bubble with a **Failed** badge, its reason, **Send again** (a new message with the original body, including attachment ids, appended to the FIFO) and **Discard**. It is never removed just because another message is sent. Reload recovers accepted sends from the dashboard/inbox journals through the read-only control status `sends` projection, including failures after acceptance and expired held messages. The browser also keeps still-unseen sends and failures in `localStorage` under `cp-operator-pending-sends`, plus ids already promoted, retried or discarded so an older status cannot resurrect them. A reload during an unacknowledged POST shows an interrupted-send failure and asks you to check the transcript before retrying; it does not resend automatically. Unreadable journals produce a visible warning; unavailable browser storage warns and retains sends for this view.
  Accepted queued/injected sends settle when their target operator session ends, its recorded transcript file is missing, or their age exceeds the inbox's 24-hour TTL (exactly 24 hours remains queued). New requests record the session start and transcript path; older requests use the serving session's start time. These checks read metadata only. The bridge journals unseen sends as dropped on shutdown; the read-only projection also settles abandoned history after a crash. **No silent loss** (cp-y43c addendum 2): such a loss — and any bridge `dropped` line — projects as `failed`, with the original text and a reason that says `Not confirmed: …` (handed to the session, never seen in its transcript: check it first) or `Not sent: …` (never given to the session). A `Not confirmed` bubble links to the operator session it was handed to (`target_session`, picp-96n) when that request's recorded file is listed in `operator-sessions.jsonl`; otherwise, or when that session is the one shown and the send is older than its loaded window, it says it cannot be checked here — never the current session by default. The bubble offers **Send again** and **Discard**. Send again is the only way such a message is sent again: one click queues a **new** message (fresh `client_id`) with the same body, and the old id is dismissed; nothing is ever resent automatically. Only an operator's own Cancel send (or discard) removes a message without a failure.
  **Edit / Cancel send** (cp-y43c): a message the dashboard still holds (status `editable: true`: sent while the session was busy, not yet handed over) shows 44 px **Edit** and **Cancel send** buttons. Edit swaps the text for an inline textarea prefilled with the exact text; Enter or **Save** sends one `POST /api/operator/queue` `{"op":"edit","id","text"}` (session `x-cp-control-token`), Esc or **Cancel** keeps the original. **Cancel send** posts `{"op":"cancel","id"}` and the bubble goes away. The buttons disappear once the bridge hands the message over (one per settled turn, oldest first). A save or cancel that loses that race answers 409 already sent: the bubble shows the text the session received and the note "Already sent — your change was not applied…", and a stale status read never brings Edit back. While its images are being prepared for the handoff, a save or cancel answers 503 "being handed to the session" and the editor stays open with that note. Saved text is treated like a composer send: ends trimmed, inner spaces and newlines kept. Steers and decision-card clicks do not queue; a card's free-text reply does, keeping its `ask-…:` prefix. Offline-held inbox messages are not editable; after a restart they take their place in time order with held messages. A lost send stays a visible failure for 7 days after it was sent (`LOST_SEND_VISIBLE_MS`), then becomes history.
  Browser recovery validates each stored send and dismissal id individually: malformed entries are skipped with a visible warning while valid queued/failed sends and dismissal ids are retained. Unreadable JSON, denied/missing storage and failed writes also show a neutral `role=status`, `aria-live=polite` warning above the transcript. A write failure keeps sends and failures in this view and explicitly warns that browser persistence is unavailable. Recovery warnings remain visible through subsequent sends, retries, discards and transcript/status reconciliation for this view; they do not trigger automatic replay.
  Composer POSTs carry an optional shape-checked `client_id` (`dc-<timestamp>-<8 hex>`), chosen before the request. The current bridge/inbox uses it as the dashboard id so even a transcript that beats the HTTP acknowledgement replaces the sending bubble directly. Send again chooses a fresh id. It is correlation, not automatic retry or an authorization field; old clients without it still receive a server id. A running older bridge may ignore it until the session restarts.
  Shared attachment interface: `ControlMessageBody` in `src/viewer/api-types.ts` is the message arm of the server's body and viewer `ControlBody`; `PendingSend.body` retains that entire body for retry. Chips, browser persistence and journal projection preserve both `images` and `files` id lists, including mixed sends from the text attachment flow below. Queued bubbles add no upload or file-delivery capability. The pending styles inherit the dark palette tokens and the own-pill widths (80% on a phone, 76% from 900 px); controls stay 44 px and long text and ids wrap at 390 px and 1440 px.
- **Image attachments** (cp-br81; docs/contracts.md §Image attachments): a 44 px
  paperclip before the textarea (only when the status says `images: true`, i.e. the
  session's bridge takes them) opens a hidden `<input type=file multiple
  accept=image/*>`; pasting image files into the textarea attaches them too (a paste
  that also carries text keeps the text). Each file uploads at once, one at a time,
  with `POST /api/operator/upload` (raw bytes, `x-cp-control-token`) and shows as a
  62 px thumbnail from `/api/operator/uploads/<id>` (same origin, so `img-src 'self'`
  holds) with a 44 px-target × to remove it. The composer refuses before uploading
  HEIC/HEIF, a type that is not PNG/JPEG/WebP/GIF, a file over 10 MiB and a 9th image,
  and shows the reason (or the server's) on the failed tile. Send needs text or at
  least one image, no tile still uploading and no failed tile; the send body carries
  `images: [id…]` and the tiles clear. Styles: `.operator-composer-attach*`,
  `.operator-composer-thumb*` in `components/control.css` (wrapping row at 390 px).
- **Sent images** (cp-br81 PR2): a dashboard message whose marker lists `images=`
  carries `images` (`SessionEntry`), and its operator bubble shows each as a 96 px
  `object-fit: cover` thumbnail from `/api/operator/uploads/<id>` under the text
  (`components/TranscriptImages.tsx`; tiles wrap at 390 px). A tap opens one at the
  bubble's width (at most 70vh tall), a second tap closes it. A file the route
  answers 404 for (the 7-day sweep, a cleaned `/tmp`) swaps its tile for the text
  "image expired". Styles: `.session-image*` in `screens/sessions.css`.
- **Text attachments** (cp-chat-text-uploads-idox; docs/contracts.md §Image attachments): `.txt`, `.md`, `.html` and
  `.json` join images in the native multiple-file picker when the running bridge advertises `files: true`; drop and
  paste use the same upload flow. Text files show removable filename/size chips with 44 px targets. The server validates
  strict UTF-8/no NUL, JSON syntax and a 4 MiB cap. `files: [id…]` sends alongside `images`, with 8 attachments total.
  Sent chips (`components/TranscriptFiles.tsx`, `SessionEntry.files` and `file_metadata`) link to a plain-text view;
  HTML is always literal text. Long chip names wrap within the composer/bubble at 390 px and 1440 px.
- **Skill mentions** (docs/contracts.md §Skill mentions): the server turns each installed `@name` in a sent message into
  a `[cp-skill <name> <dir>]` line; the Full transcript strips those lines from a dashboard message and shows one
  `@name` chip each (`components/TranscriptSkills.tsx`, `SessionEntry.skills`, reusing `.session-files`). Job detail
  shows a **Skills** fact (`ViewerJob.skills` from the fleet record, "none" when absent) as one wrapping `<code>` line.
- **Mobile layout** (below 900 px, every Sessions view; chat v2 PR 5): the global header and the bottom nav give way
  to one 54 px top bar (design `.nav`, screens 13/16, cp-v2-headers-9esy) — a blue ‹ back to the Sessions list, the
  centred name over an 11.5 px line (the operator's `Idle · 36% context`; a worker's `● Running · 14 min · picp`), then a
  blue ⊙ (with the attention dot), or a worker's ⓘ About; no avatar, live dot or model. ⊙ opens the **Session menu**
  as a bottom sheet (below), whose Conversations and Context rows open those drawers. Escape or a tap outside
  closes it, Escape returns focus to ⊙. The composer is design 13's row — a 40 px + circle, then a 40 px pill of the auto-growing 16 px field, ⋯ steer/abort
  while busy and the 30 px round send, all 44 px targets; the + shows attach, `@ job` and `/ command` in the pill, and
  Options is hidden at every width (the session file is the ⊙ Session menu's Transcript row). From 900 px it is design 07's one 46 px pill (+, the field, the `@ job`/`/ command` hints, send). Only the transcript scrolls; the shell follows
  `visualViewport` so the composer sits above the on-screen
  keyboard, and a reader scrolled up keeps their place while a new message raises **Jump to latest**. Measured in
  headless Chrome (`tests/fixtures/sessions-chat-v2-browser.ts --stage pr5` fails on a page scroll, a target under
  44 px, a field under 16 px or a composer overlap); a physical iPhone keyboard remains a device check. The whole app
  disables zoom (viewport `maximum-scale=1, user-scalable=no, viewport-fit=cover`, `touch-action: manipulation`).
- **Session menu** (design screens 03, 10, 20, 21; `components/SessionMenu.tsx`, `session-menu.css`): on Chat the ⊙
  replaces the shell's ⋮. Rows: Session (Transcript picker, Tool calls N, Activity N, the parent's restart on the CP
  parent view), Refresh now, Copy link, Notifications (a switch once push is set up, else a link to `#more`), Versions
  (`Up to date` or `N need attention`), then Restart session and Restart clean. The phone sheet's Session group adds
  Conversations and Context on the operator's Full transcript (the v2 bar has no buttons for them). From 900 px it is a 292 px popover
  whose second page is Versions (`VersionsPanel` in `VersionBadge.tsx`), 404 px wide in the popover's place under
  the ⊙ with a `‹ Session` back, so the menu yields rather than staying open beside it. Below 900 px it is a bottom
  sheet with Versions as its second page. Versions shows a card per outdated page or stale process, Running now, and
  Deployed/Upstream/Updater. Each card hugs its content; the stale Operator card's armed `Tap again to restart` is
  its filled button, ellipsised (full text in its `title`) with Cancel beside it. Orange (attention, Stale/Outdated, the dot) and red (Restart clean) follow the design.
  `--stage apple-v2-menu` captures all four screens.
- **Phone Sessions list** (Apple v2 screen 15, cp-design-pr10-phone-list-0ztg): below 900 px `#sessions?list=1`
  (`withList`: the top bar's back over the chat's own hash, view and selection kept) shows `components/SessionsList.tsx` in place of
  the chat panel, with the tab bar back: a large "Sessions" title and search, the Operator card (open-ask count and
  badge, else the preview; from the Operator chat it returns to that chat), "Show messages from" (All projects and each project; a pick keeps the list and checks the
  row), and the Fleet ("N running": the parent, then each in-flight worker by its job title, id and recorded elapsed).
  `list` is view-only: `screenDataUrl` and the screen's key drop it, so the chat never refetches or remounts. From
  900 px it is ignored; the Conversations drawer stays. `--stage apple-v2-phone-list` measures it
  (`tests/e2e/viewer-apple-v2-phone-list.test.ts`, local only).
- **Question dock** (Apple v2, cp-design-pr4-dock-nkl2; reverses "No inline decisions panel",
  cp-dashboard-no-inline-decisions-58on): the open asks sit in one dock above the composer (`QuestionDock.tsx`, below);
  the transcript still carries no option chips (cp-dashboard-no-ask-chips-lkq9) and Context no longer lists asks.
- **Ask rows** (Apple v2 `.qm`, Full transcript): each ask is one bordered row, the question on one line (its title the
  full text) and its state at the end — `Waiting for you` in amber while open, the answered label (its time in the
  title) or `Withdrawn: <reason>`; adjacent rows join into one group. Below the newest messages, `Nothing needs you ✓`
  shows when no ask is open.
- **Decision cards** (`components/TranscriptAsk.tsx`): every operator ask sits right
  after the `cp_parent ask` call that raised it (an open ask with no call in the
  file is placed by when it was raised; the 300-entry window never drops one). One
  button per option with its consequence, the recommended one marked; a click sends
  `<ask-id>: <label>`. The card stays open until the main session records the
  answer with `ask_answer`; answered and withdrawn cards are read-only with the
  answer or reason. Without control the card falls back to Copy reply.
- Dashboard-sent messages read `From dashboard` in their time line, the `dc-…` id (and the ask a click answered) in
  its title; a click's answer is a right-hand `Answered <label>` pill, and answers clicked within five minutes share the
  first one's `Answered HH:MM` row. Ask rows show their project after the question from 900 px; a day pill reads
  `Today 14:07`, `Yesterday 14:07` or `Wed, Oct 15 14:07`.
- **Restart session** (cp-aqxl; `components/RestartSession.tsx`, `use-restart.ts`,
  `restart-control.ts`; docs/contracts.md §Dashboard control): the last row of the shell's
  **⋮ More actions** menu (`components/MoreMenu.tsx`). The menu is always there — after Search on the phone header, and at the right end of the desktop page header row (`components/PageHeader.tsx`) — with Refresh now (reloads, and shows the last updated time), Copy link to this view, Notifications (the push phase, linking to `#more` where the toggle stays) and Viewer (the version badge). Restart session
  is shown only when the operator control view is available **and a session runs**, or while its own restart is under way
  (a dot on the button while a restart runs or the version level is alert; the status line stays inside the menu); Esc or a tap outside closes the menu, and a half-made confirm with it. On Chat the
  same rows are in the ⊙ Session menu (above), never inline in the composer or the Overview.
  Offline, Start session / Resume last session own that space. Two taps: `Restart session` opens the
  confirm, `Tap again to restart · resumes <session file>` sends (`Cancel` backs out), so a stray tap
  never stops the session. The button is disabled, with the reason as its title and on the line
  beside it, when the status carries no `restart` field ("reload the
  page"), when the session cannot restart (`restart.supported` false: not started by a relaunching
  `cp-operator` — restart it once by hand: `/quit`, then `cp-operator -c` — or its bridge predates the
  feature), or while it must wait (`not now: <blockers>`: busy, queued messages, an unseen dashboard
  message or answer click, a pending `cp_parent send`). One `POST /api/operator/restart`
  `{"restart": true}` with the `x-cp-control-token` header; then the status every 2 s for up to 90 s.
  Beside it, `Restart clean` (two taps: `Tap again to restart clean · starts a new session on the newest handoff`)
  posts `{"restart": true, "fresh": true}`: the session relaunches on a new session pointed at the newest handoff,
  and the line reads `Relaunching · a new session on <handoff>` (or `no handoff found; the new session starts without
  one`); when the same session file comes back, it reads `resumed: this cp-operator predates clean restart; restart
  it once by hand`.
  The line reads `Restarting…` (the POST), `Stopping the session…` (the same session still serves:
  same `session_started_at`), `Relaunching · resumes <file>` (no session serves), `Operator session
  restarted · <file>` (a new session serves), `Refused: <reason>` (a 4xx: the viewer's or the
  bridge's) or `Failed: <reason>` (a 5xx, the network, or no session back within 90 s, with where to
  look: the `cp-operator` herdr workspace or `tmux attach -t cp-operator`, or Resume last session);
  Refused/Failed is `role="alert"`. The composer is held from the POST until a final state. The page
  only posts and reads: it spawns, signals and locates no process. `.operator-restart*` in
  `components/control.css` wraps the button and the line (`overflow-wrap: anywhere`, `max-width:
  100%`) at 390 px; `.more-menu*` in `styles/shell.css` sizes the ⋮ button (44 px) and a popover that stays
  inside the viewport (`max-width: calc(100vw - 16px)`, the dark palette tokens), stacking the
  button and the line in one column. The shell owns one `useControl` for the menu (`ShellContext.control`);
  the transcript composer stays held while that restart runs.
- `components/ParentRestart.tsx`: on the CP parent view (its ⊙ Session menu, sheet or popover), **Restart parent** and
  **Restart parent clean**, each a two-tap confirm (`Tap again to restart the parent · resumes its session` /
  `… clean · archives its session`) posting `POST /api/parent/restart` `{"restart": "resume"|"clean"}`. Both are
  disabled while `parent_restart.safe` is false, with `parent_restart.reason` (the drain gate, e.g. `warning: not
  drained; …`) as their title and line; the server refuses the same (409). The line then reads `Restarting the
  parent…` until the status's `parent_restart.last` (`restarted clean|resumed pid=…`, `refused: …`, `failed: …`)
  changes. It reads the shell's `useControl` status; `.session-menu .parent-restart` caps it at 360 px in the menu.
- `use-control.ts` (route-level, in `app.tsx`) reads `/api/operator/control` on
  mount and on every refresh of the transcript, and sends with the
  `x-cp-control-token` header; `control.ts` holds the fetch and the one-line texts.
  Every reader but the Full-transcript composer asks `?sends=0`: the same status without `sends`/`sends_error`.

The POST route is refused unless the viewer runs under `--require-tailnet`; then it
checks, in order: 20 requests per 60 s and one in flight per client address, the
opt-out (`data/dashboard-control.json` `{"enabled": false}`), `Origin` (the origin
`/api/push` reports), `Sec-Fetch-Site`, JSON, ≤ 20 KiB, the body, the session's
record, its CSRF token, and the socket. Every refusal after the
`--require-tailnet` guard appends one `refused` line to
`state/operator/dashboard.jsonl` (`src/viewer/control-audit.ts`, append-only,
imported only by `control-api.ts` and the image upload route `operator-upload-api.ts`); the operator session journals what it
receives. There is no login or device allowlist: the HTTPS origin is reachable only
from the operator's tailnet devices. No `<form>` (CSP `form-action 'none'`), no
inline styles; `components/control.css` wraps long text and the action buttons at
390 px; the messages and the composer share one column, 720 px centred with 32 px sides from 900 px and 14 px sides on a phone (chat v2 and M3, below).

P3a server controls also accept `save_policy`, `adopt`, `deactivate`, expected `revision`, a validated draft `policy`
and optional `client_id` correlation. Activated Run now requires its current revision. The policy route returns saved,
legacy and effective policy with blocking reasons; saves preserve frozen open runs. The P3b UI (below) drives them.

**Schedule controls** (cp-hhuf P6, docs/contracts.md §Schedule controls). The Schedules page reads
`GET /api/schedules/control` (`use-schedule-control.ts`, on mount, on every refresh and after each send) and shows
one status line; each card gets Run now (a filled primary button, enabled schedules only), then Disable/Enable, then Remove…
(a second, confirming tap; the confirm text stays "Tap again to remove"), disabled unless control is on, the parent holds the home and nothing is pending for that schedule, with the
latest request's state under them. A click is one `POST /api/schedules/request` `{op, schedule_id}` with the
`x-cp-control-token` header; the parent applies it. **+ Add** opens
`#sessions?view=you&transcript=1&draft=…`: the composer starts with that draft (it never reaches the API). The long note on how schedules run sits in a `<details>` ("How schedules run"). The
buttons wrap (`.schedule-controls`, flex-wrap) at 390 px and sit in the card grid at 1440 px; long reasons wrap with
the card (`overflow-wrap: anywhere`). Chrome (S10, frames 09/19): the card heading shows an enabled/disabled pill (dot plus word, green dot only when enabled); below 900 px `+ Add` sits right-aligned on the title row, the Schedules/Files tabs stay as a compact row under it, the card shows a `title · trigger · mandate` identity line instead of the result sentence and facts, the aside becomes a closed "How schedules run" `<details>`, and the controls sit in a two-column grid (Run now/Disable) with Remove centered below.
Run history groups jobs by run (`src/viewer/schedule-run-groups.ts`): one anchor job (a fire or Run now) and the jobs it fanned out to are one run, the five newest runs show, "Last fire" shows the newest run, and a job no run claims sits under "Unattributed jobs". A done Run now reads "Run accepted · <job>" (acceptance, not completion). Display only: no authority, schedule or journal write.

**Schedules body (P3b)** (`screens/Schedules.tsx`, `screens/ScheduleEditor.tsx`, `use-schedule-control.ts`). Each card adds a one-line policy summary ("Up to 3 reviewers, 3 at once, plus a report board; $X/run; model …", "1 at a time" when concurrency is 1, never more than the child-job cap allows), a readiness line from `GET /api/schedules/policy` ("Ready" or "Blocked: …"; an unreadable policy is never Ready, and a legacy grant-shaped policy is blocked as read-only) and **Last 3 runs** (anchor, trigger, time, open/closed job counts, result link; "closed" means every job closed, not that the run succeeded). An open durable run adds stage, child jobs admitted against the cap, the saved USD/token limits and the deadline (spend is not in the projection, so none is shown). Run now sends the active policy `revision` (a stale one is refused: "Schedule changed; review updated settings") and becomes **View active run** while a run is open; **Edit settings**, **Adopt saved settings** (a saved native revision not yet active) and **Deactivate policy** sit below the controls, so the two-column grid is unchanged. The editor is plain inputs, no `<form>`: USD, tokens, child jobs, parallelism and run hours, model policy (routing default or pinned by role), per-field errors (client `schedulePolicyErrors`, then the server's), read-only inherited ceilings and org-review config; Save sends one `save_policy` with the latest saved revision. Request lines: `Request queued · <op> · <id>`, `Starting run…`, `Run accepted · <job> · view run` (accepted, not completed), the server's `Settings saved · revision N (applies to the next run)`, `Deactivated · no new runs until a revision is adopted`. Since PR4 a legacy pointer reads `Legacy grant <id> · <status> · no fire mints a grant: …` (docs/contracts.md, *Native schedule migration*). Every send carries a `client_id` and is never retried or resent; the ids of accepted requests persist in `localStorage` `cp-schedule-receipts` (ids only). Layout holds at 390 px and 1440 px (44 px targets, `overflow-wrap: anywhere`, no inline style).

**Answers to acknowledge** were removed by M2 PR3 (cp-m2-pr3-mh3m; docs/contracts.md §Response reports): a long final
answer is a report under Reports, a short one stays in chat. `#answers` opens Reports; `GET /api/answers/control` is 404
and `POST /api/answers/ack` the read-only viewer's 405.

**Threads** were removed by #588, cp-2tf2 and cp-chat-cleanup (docs/contracts.md §Threads, retired): the transcript has no
thread chips, thread sidebar section, composer picker or `cp-thread` selection; its one filter is Project rows (below).

**Settings** (cp-settings-minimal, docs/contracts.md §Settings writes; `screens/Settings.tsx`,
`use-settings-control.ts`, `settings-control.ts`). `#settings`, under More on both layouts, has exactly four sections, each with its own
**Save** and **Restore defaults** (a `confirm()` first) in each rounded hairline card's footer (≤1000 px wide), with `{n} unsaved change(s)` beside them (for Model routing, changed rubric rows; an edited row gets an accent left bar and tint): **Model routing** (one row per `data/routing.json` rubric entry,
a desktop header row `Rule · Model · Fallbacks, in order · Thinking`: the mono id and `role · scope · risk:<level> · project` meta, a compact model select, fallbacks as inline mono chips with × that wrap only when needed, ending in a dashed `+ Add fallback` chip (still a native select; ×/chip hold the same 4-fallback cap),
and a thinking select whose
blank is the profile default; with no `routing.json`, one line "No data/routing.json: every worker route is refused
until it exists." and no controls), **Parent and operator models** (`data/parent.json` / `data/operator.json` `model`, each with
its source, after the Parent CLI / Operator CLI select below, then a Parent thinking / Operator thinking select of pi's levels for the same file's `thinking`, badged
`from file` or `from code`; empty unsets it), **Operator messages** (`sessions.operator_busy_delivery`: steer or queue for a
busy-time message, `data/operator.json` `busy_delivery`), **Grant defaults** (the `grants.*` fields from the catalog) and **Auto-compaction**
(`sessions.parent_compact_at_tokens` / `sessions.operator_compact_at_tokens` / `sessions.native_compact_at_tokens`, the
Claude CLI worker threshold, 67000–967000, read by each worker at start; each with an "In force: N tokens, from
<source>" line, or "Off" with the diagnostic; a number outside its range or not whole shows the reason and blocks Save,
since an invalid parent value disables parent auto-compaction). It reads `GET /api/settings`
on mount and after each write; a write is one `POST /api/settings/apply` (only the drafted keys) or `/restore` with
`If-Match` and the operator session's `x-cp-control-token` from `/api/operator/control`. Writes queue one at a time, each
on the revision the previous one left: a click in another section is never dropped, and only the section queued or in flight
disables its own Save/Restore (fields stay locked while any write runs). A 412 swaps in the fresh
snapshot and keeps the drafts ("Changed on disk"), a 400 lists its errors, and every control is disabled with the reason
when the response is not `writable`. The last five audit lines sit at the foot. `screens/settings.css`: one column at
390 px with 44 px controls (fallback chip selects and × have 44 px hit areas below 900 px) and `overflow-wrap: anywhere`; from 900 px the rubric columns are 200 px Rule / 250 px Model / flexible fallbacks / 110 px Thinking. Screenshots:
`docs/tui-verification/settings-minimal.md`.

Model pickers: the list has its own read, `GET /api/settings/models` (`src/viewer/settings-api.ts`), so `GET /api/settings` never
waits on or carries it. It answers `{pi, claude}`, each `{models, error, loading, listed_at}`: pi's `provider/id` list (from
`pi --no-extensions --list-models` through the cp-install parser, `src/viewer/model-list.ts`; cached 5 minutes, a failure 30 seconds)
and its `anthropic/claude-*` part for the Claude CLI pickers. It never waits for pi: it answers with the cached list (stale included)
and `loading: true` while one deduplicated background run refreshes it. Opening Settings asks with `?refresh=1` (a fresh run; honoured
for a caller that may write), then re-reads every second until the run lands; only the Model routing and Parent and operator model
sections show "Loading the model list…" (or "Refreshing…", or "Model list unavailable … with Retry"), and each has a Refresh button.
Without dashboard control or a running operator session it runs no pi and answers a note. Every
model field is a `<select>` (cp-lol1): the rubric row model, one dropdown per fallback (each with a × to remove it, plus an "Add
fallback…" dropdown that appends, up to 4), the parent and the operator model. Options are one `<optgroup>` per provider, alphabetical
within each; parent and operator start with "(unset)" (empty is unset), rubric models have none. A current value not in the list stays
selected as "<id> (not in pi's list)" with the inline "Not in pi's model list" warning, and still saves; the last option, "Custom…",
reveals a text input for any id. While the list loads or is unavailable each dropdown holds only the current value and "Custom…", and the
page says "Loading the model list…" or "Model list unavailable". Screenshots: `docs/tui-verification/settings-model-dropdown.md`.

CLI switches (cp-settings-cli-model-effort; docs/contracts.md §Settings catalog, CLI keys). *Model routing* opens with
**Worker CLIs** (`workers.clis`): one checkbox per CLI (pi, Claude CLI, Codex CLI), the read model's diagnostic under
them, and, when the drafted set leaves rules with no CLI, an alert naming each ("No checked worker CLI is left for: …")
with Save off. Each rubric row
shows a human label over its id: Planner, Small implementer, Implementer, and for homes scaffolded before cp-4iyy Small ship, Big ship, Risky (any job), Risky ship, Reviews, Big research,
Native research. Those older rows show only while a home keeps an edited earlier rubric. An unedited one is replaced
with the current rows at the next session start, each keeping its model, fallbacks, thinking and CLI
(`routing-template-v1`). For an edited one, `/doctor` `config.routing.template` names the differences and the manual
reset, because this page neither adds nor removes rows. Any other id shows alone. Each row has a **CLI** select
(`CLI of {id}`, after Thinking): "Auto (→ {CLI})", the first checked CLI in `drivers.clis` order that runs the row's
model and thinking ("no checked CLI" when none does), then each checked CLI that runs them as a pin. A pin outside that
list stays shown as "{CLI} (unchecked)" or "{CLI} (cannot run this model)". An Auto row's model select lists every model
a checked CLI runs (pi's whole list while pi is checked, else the part matching a checked CLI's `model` rule), and its
thinking select the efforts of the CLI it resolves to. A pinned row's selects follow its CLI: on the Claude CLI the
models matching `drivers.claude_model` ("<id> (not a Claude model)" for a current value outside it) and
`drivers.efforts.claude`; on the Codex CLI `drivers.codex_model` and `drivers.efforts.codex`. Fallbacks keep pi's whole
list. A row its CLI cannot run gets an inline alert, and one section alert names them all ("These rules need a new
model, effort or CLI: …"). A pin on an unchecked CLI, or an Auto row no checked CLI runs, is flagged once the set is
drafted or the row is edited. Auto on a saved pin sends `driver: null`; a pin sends it. Save stays off until each row is valid; one Save
posts `workers.clis` with the edited rows. The section counts the CLI set as one unsaved change, and checking back to
the saved set drops it. *Restore defaults* there restores `["models.rubric", "workers.clis"]`: only pi checked and
every rule back to Auto. *Parent and operator models* opens with **Parent CLI** (`models.parent_driver`);
on Claude CLI the parent model and thinking selects narrow the same way, with the same inline error and blocked Save.
A save answered `restart: "parent"` shows "Parent CLI saved: the parent keeps its current CLI until it restarts" and the
drain-gated `ParentRestart` buttons (two taps, `POST /api/parent/restart`); nothing restarts on save. **Operator CLI**
(`models.operator_driver`) follows the operator model and thinking selects and narrows them the same way; a save that
changes it shows "Operator CLI saved: this operator session keeps its current CLI until it restarts" and the shell's
`RestartSession` (Restart session / Restart clean); again nothing restarts on save. The page has no *Native workers*
section: the per-class `workers.native_*` keys are API-only. An older session without `drivers` gets pi's levels and no
filtering; one without `drivers.clis` resolves Auto to pi alone.
Layout: the new rows reuse the existing 390 px single column and the 900 px rubric grid (a fifth 130 px CLI column,
C8b); the checkboxes wrap, and a row error, the CLI note and the stranded-rules alert
span the whole row, with `overflow-wrap: anywhere`.

## Live Data

`/api/stream?views=overview,jobs` (or the legacy `?view=overview`) pushes by change: on open one `refresh` with
`data: {"views":[…]}` naming every subscribed view, retry 2000, then one naming only the views whose sources changed
(`src/viewer/view-sources.ts`: one 1 s stat pass per state dir while a stream is open). Every view also changes on a
30 s clock bucket, so server clocks move and a missed source is at most 30 s stale; an unknown top-level state entry
changes every view. At idle only a `: hb` comment flows, every 25 s. There are no replay IDs. Backpressure merges
changes into one frame on drain; close/error clear the timers once. Unknown views fail closed. The old `?id=`
HTML transcript stream returns 404; Sessions refetches its JSON projection. A stream that names `sessions`, read under
`--require-tailnet` or by a paired device, also carries `event: reply` with `data:` the operator bridge's
`{text, since}` or `null`. It is sent once the bridge accepts the watch and then on each change, and never written to
disk.

Overview and More own one shared resource. GETs coalesce to at most one trailing
request; generation checks and aborts reject obsolete responses. Hidden tabs
close/abort and visibility return reconnects/refetches. Live requires an open
stream and a successful GET within 75 s (two clock buckets); a one-shot freshness deadline
marks delayed reads stale without adding a polling loop. Failed reads retain
last data visibly stale. Listeners, aborts and timers are cleaned up on unmount.

A page holds one EventSource (`viewer-app/live-stream.ts`) on the sorted union of its resources' views; a resource
gets `refresh` only for its own views (unparsable data refreshes all). A change in the view set reopens it once
after 100 ms, and the last resource leaving (every one hidden) closes it. A stream the browser closed for good (a
proxy's non-200 during a restart) reopens after 1, 2, 4, 8, 16, then 30 s, reset on `open`. A resource holding data
sends its `etag` as `If-None-Match`; a 304 keeps the data, re-arms freshness and publishes only a status change. A
keyed-delta reply is tagged `"<etag>.d"`: it revalidates only a request that names a delta base.

One change makes every open tab refetch at once, so screen builds behind an ETag run one per event-loop turn
(`/healthz` and other requests interleave), and the jobs, board, map and overview builds queued in one such burst
for the same principal, URL and ETag are built once. A request that finds the queue idle always builds afresh.

Responses (JSON, JS, CSS, HTML, text, manifest; 200 and at least 1 KiB) are Brotli- or gzip-compressed when the
request accepts it, with `vary: accept-encoding`; the event stream never is. Hashed `/assets/viewer/*` files are
`public, max-age=31536000, immutable` on the local listener only; the remote listener keeps `no-store`.

Each tick still GETs the screen's URL; only the body shrinks. Screen views (`/api/overview`, `/api/jobs`, `/api/board`,
`/api/map`, `/api/decisions`, `/api/awaiting`, `/api/decided`, `/api/reports`, `/api/schedules`, `/api/stats`, `/api/workspace/status`, `/api/jobs/history`, `/api/handoffs`,
`/api/sessions?view=…`, `/api/files?view=screen`, `/api/job/<id>`, `/api/report/<id>`, plus `/api/job/<id>/transcript` and
`/api/operator/control`, keyed with its `?sends=` query) tag each 200 with `x-cp-version`. The app sends the
version it holds as `x-cp-delta-base`; when the server still holds that version for the same principal (local or the
remote device) and URL (16 per key, 48 MiB total, process memory), and the keyed diff (`src/viewer/json-delta.ts`) is
under half the full size, it answers the diff and echoes `x-cp-delta-base`. Anything else (unknown, evicted or
pre-restart base) gets the full body. The app falls back to one full GET when a delta names another base or fails to
apply, and a 401 drops the base with the data. There is no replay; a lost tick changes nothing.

## Design And Fonts

Ported from the supplied design export screens `00-28bafde0-overview`,
`05-446eb237-more`, and `11-34217bd9-overview-desktop`. The design export runtime
and sample-data scripts are not shipped. The approved foundation amendments reserved
Search for f7g.7, use the design's exact SVG paths in `components/icons.tsx`, and omit
Playwright entirely. Search now uses those same icons; no icon package was added.

Palette literals live only in `styles/tokens.css`; `tests/viewer-palette.test.ts`
has an independently evidenced fixed palette and rejects functional-color and
inline-style bypasses. All type sizes are fixed; letter spacing is zero.
Phone is below 900px; desktop has a 260px sidebar on every page (Chat: the combined column). Native selects take the system sans family (`shell.css`), sizes unchanged. Dense job tracks scroll inside
the table, not the page. More remains a centered max-width 390px column. At
900px and up Jobs is a column table (job, title, phase, model, CI, cost, time;
model and time fold into the detail line below 1200px), Job detail splits into
summary + timeline and a facts column, Reports is a card grid, and Files takes
the listing into a right column; the phone layout is unchanged. Native
progress values replace inline percentage styles under the strict CSP.

**Apple minimal v2 tokens (picp-new-design-2026-12-11.html):** `tokens.css` defines the design's own tokens with their
final cascade values (window `--win` `#1c1c1e`, sidebar `--side` `#232325`, grouped `--grp` `#28282b`/`--grp2` `#313135`,
`--fill2`, labels `--l1` `#f5f5f7`/`--l2`/`--l3`, separator `--sep`, accent `--acc` `#0a84ff`, green `--grn` `#30d158`);
the translucent ones are 8-digit hex because `rgba()` is banned. Every older role (`--background`, `--surface`,
`--border`, `--text`, `--muted`, `--dim`, `--blue`, …) aliases one of them, so screens keep their class names. Amber
(`#ff9f0a`) and coral (`#ff453a`) stay literal so the palette test's PAINT guard still sees every painter, and they paint
the same selectors as before. **Light theme (reverses M3 dark-only, cp-zm9f):** an `@media (prefers-color-scheme: light)`
block overrides the design tokens with the design's `.light` values (`#ffffff` window, `#1d1d1f` text, `#0068d9`
accent, `#a85600` amber, `#d70015` coral), and `:root` sets `color-scheme: light dark`. **Own bubble and avatars
(reverses the neutral bubble and avatar, M3 fidelity B / Full match S1):** `--session-you` is the accent with white
ink and the OP avatar is the design's `#ffb36b`→`#ff6a3d` gradient; the CP avatar is the flat `#636366`
(`#8e8e93` light). The fonts are the design's `-apple-system, BlinkMacSystemFont, "SF Pro Text"` and `ui-monospace,
"SF Mono"` stacks; no webfont ships, so other systems fall back to `system-ui`. Every screen keeps its layout; the chat column is 720 px with 32 px
sides on desktop and 14 px sides on a phone, and the 900 px switch is unchanged. `tests/fixtures/sessions-chat-v2-browser.ts --stage pr1|pr2|pr3|pr4|m3-transcript|m3-shell|m3-fidelity-transcript
--out <dir>` builds the app in memory and serves it with synthetic APIs on loopback (`m3-transcript` serves the eight
other screens from the real viewer's routes on its scratch home). It drives
`/usr/bin/google-chrome` over native CDP with a `mktemp` profile, which it deletes on exit. It writes the 390/1440 px
light-preference and dark-preference captures and `manifest.json`; `pr1` adds an Overview light-scheme control,
`m3-transcript` all eight other screens and fails unless every capture computes its scheme's `--background`, `pr2` the open steps card, a
notice opened alone, tools shown, and a done job's Transcript tab reached through the card's link. From `pr2` on, an
open card fails the run if a `cp_integrate` or `fetch_content` name is clipped, or if its summaries start at more than
one x. `pr3` adds Chats with an empty Fleet. `pr4` adds an open ask (one bubble and no option chips in the chat,
history, offline). `m3-shell` fails unless Chat is one 260 px column at 1440 (Context open) and 900 px, the phone layout at 899 and 390 px, More and Stats keep the 260 px rail, and a Stats select computes the body's family. `m3-fidelity-transcript` (1440×1000 and 390×844, a run closed and open) fails unless a reply computes transparent with no radius or padding, the own bubble `#0a84ff`/`#ffffff` at a 19 px radius, an open run a transparent 2 px rail with 28 px rows, and the queued, failed and open-ask boxes keep their surface and borders. `m3-fidelity-surfaces` fails unless a real click on a reply's "Open job transcript →" keeps `.sessions` and the hash and opens `.job-detail-embedded` on Transcript (a 521 px pane at 1440, full screen at 390), the desktop Jobs drawer is 860 px of `rgb(40, 40, 43)`, the phone Jobs and Context sheets start at y96, and the Conversations drawer is 317 px. `m3-fidelity-composer` (1440×1000 and 390×844) fails unless the composer box spans the transcript column's content edges (656 px, the 46 px pill's 6/7/6/10 padding at 1440), the reply avatar is 22 px with text 34 px in at 1440 (none on a phone, text full width), the `/` menu starts at the box's edge on `rgb(49, 49, 53)` with 6 px padding (534 px at 1440), and the open-ask card computes `rgb(40, 40, 43)`. `m3-jobs` adds the operator chat's Jobs drawer (Ctrl/Cmd+J, desktop and the phone sheet) and a
picked job beside the chat at 1440 px, over it at 900 px and full screen at 390 px, failing on sideways scroll.
`apple-v2-tokens` captures the chat at 1440×900 and 390×844, dark and light, and records the body's computed background,
text and font and the own bubble's colors; `tests/e2e/viewer-apple-v2-tokens.test.ts` runs it locally (skipped on CI and
without Chrome) and fails unless they are the design's `#1c1c1e`/`#ffffff` window, `#f5f5f7`/`#1d1d1f` text and
`#0a84ff`/`#0068d9` bubble with white ink, the `-apple-system` stack, `color-scheme: light dark` and no sideways scroll.
`apple-v2-chat` captures the operator chat answered and with two asks waiting (steps open) at 1440×900 and 390×844, dark;
`tests/e2e/viewer-apple-v2-chat.test.ts` runs it locally and fails unless the own bubble, 720/32 px column, 22 px avatar
(none on a phone), 11 px stamp, 18 px tag, 24 px steps pill, `From dashboard` label, grouped 12 px ask rows, amber
`Waiting for you` only while open, `Answered` pills, `Nothing needs you` only with none open, the 54 px bar's
`Idle · model · driver` and the context ring match design screens 01, 02 and 13, with no POST and no sideways scroll.
`apple-v2-more` captures More at 1440×900 and 390×844, dark and light, with push on (the browser's push service is
the one fake), plus a long push error; `tests/e2e/viewer-apple-v2-more.test.ts` runs it locally and fails unless the
grouped lists, tiles, switch, `Send` and `Updated` match design screens 06 and 18, with no POST and no sideways scroll.
`apple-v2-working` captures a busy turn after your message (three recorded steps, a running tool, a streaming reply) at
1440×900 and 390×844, steps closed and open; `tests/e2e/viewer-apple-v2-working.test.ts` runs it locally and fails
unless the block's 22 px avatar (none on a phone), 24/26 px line at 14/16 px, 14/16 px spinner, reply line, turn clock,
`4 steps so far` and the 40/70 px rail with a spinning current step match design screens 11, 12 and 22, the composer
has no working line of its own, the turn's steps show in no transcript pill, and nothing POSTs or scrolls sideways.
`reports-cards` captures Reports at 1440×1000, 1000×800 and 390×844 and Jobs at 1440×1000 (dark) and records each card's
title, card and date rects; `tests/e2e/viewer-reports-card-titles.test.ts` runs it and fails unless every title stays
inside its card, at most two lines, apart from its date, with no sideways scroll and Jobs rows at 40/36 px. Report cards
own their `report-card*` classes, so the Jobs table's row rules never reach them: a title wraps anywhere, clamps to two
lines with its full text in `title`, and the date keeps its own column on the heading row. On a phone the Reports intro
spans the heading's full width under the page title, which stays one line; the stage asserts both at 390 px.

**Chat Jobs surfaces (M3 slice 2, cp-zm9f).** Only the operator's Full transcript has them
(`viewer-app/components/WorkspaceSurfaces.tsx`): Ctrl/Cmd+J (the header's `Jobs ⌘J` button was removed), registered
while that chat is on screen and removed when it leaves, so every other screen keeps the key (no `preventDefault`) and
Ctrl/Cmd+K search is unchanged. The drawer (`JobsDrawer.tsx`) is a native modal `<dialog>`: an 860 px right drawer
from 900 px and a bottom sheet (18 px radius) below. It reads `/api/jobs` only while open and lists In flight, With the
team, Queued and Done today rows (dot, wrapping title, id, project, status, cost from 900 px) under All / In flight /
Done today segments and the chat's M1 project selection (one hash, shared with the transcript); Full page opens
`#jobs` with that selection. Picking a row opens the existing job page (`JobDetail` `embedded`: an `<h2>` instead of the
page header, P1 Ask and the P2 review guide unchanged) in a pane with Full page (`#job/<id>`) and ×: 521 px (border
included) beside the chat from 1280 px, over the chat column from 900 px, full screen on a phone. The drawer is the
`--surface` panel from 900 px and a sheet from y96 (as Context's) below. Escape closes the top surface unless a
dialog or menu owns it; focus returns to the opener and the draft, reference, filter and scroll stay. Deferred:
"From this chat" lists, Today totals and live-log tabs (`/jobs` arrived with slice 4).

**Reply log in Chat (M3 fidelity slice C).** In that chat a reply's job transcript link (a run of steps' "Open job
transcript →" and a relay rollup's job id) opens the same pane on its Log (Full match S4) instead of leaving Chat; the
drawer and Context still open it on Details. Only an unmodified primary click is the chat's: a modified or middle
click, and a fresh `#job/<id>?tab=transcript` URL, keep the full job route, and outside the operator chat the link is
an ordinary link. An unreadable job shows the pane's existing alert; a new session file drops the pane.

**Chat context and Conversations (M3 slice 3, cp-zm9f).** The same Full transcript gains `Context` in its heading.
`ConversationContext.tsx` shows "This conversation": In flight (the live workers in the M1 selection, each with
project, model, context, cost and last activity, "not recorded" when absent, Open job into the slice 2 pane and its
Session link), then All jobs (the drawer). It is a 340 px inspector beside the chat from 1280 px, over the chat's right
edge from 900 px, and a modal bottom sheet below. The phone's session bar adds a Conversations button: a 317 px modal
left drawer (`SessionDrawer.tsx`) with the sidebar's own rows, the Operator row keeping the selection. Escape closes the
top surface and focus returns to its button; every surface closes on leaving the chat or switching its session file.
Crossing 900 px while the context is open closes it (the sheet hands focus back to Context), so no hidden inspector stays
expanded or keeps Escape and no bottom sheet remains on a desktop. Per-conversation job lists and totals are not
recorded. `m3-context` captures both surfaces at 1440, 900, 899 and 390 px.

**Question dock (Apple v2 screens 00, 08, 09, 14, 19; cp-design-pr4-dock-nkl2).** The operator chat's open asks sit
in `QuestionDock.tsx` between the transcript and the composer, one at a time: "Question i of N" in amber with the
project and time, ‹ › to page and a minimize to the one-line strip ("N questions", the question, Answer). The asked
sentence is the title and the rest of the question a muted description clamped to two lines (an ask has no separate
description field); Show more unclamps it and stacks the options one per row with full descriptions, and Show context
lists the recorded context in an inset box ("Context not recorded" otherwise). Option descriptions clamp to three lines
behind a blue More. Options are radios in two columns, the recommendation picked and marked Suggested;
1–9 pick and Enter on an option answers, but only for keys inside the dock (the composer and the modal never pick).
`Answer "<label>"` sends `{kind:"answer", ask_id, label}` through `useAnswering`, so one answer is in flight and a
failure re-enables; "Or type your own answer" opens `OtherAnswer.tsx`. A new ask moves the count, never the question
shown; an older session file shows the asks read-only. Below 900 px the dock is the strip and Answer opens a modal
bottom sheet 58 px from the top (Close, "Question i of N", Next; the description, stacked options, the field and a 50 px
Answer, "Up next" on one ellipsized line under it). A long ask pins Answer to the sheet's foot with "or type your own
answer in the chat". The sheet itself takes focus, so Close shows no ring; Escape and the backdrop close it and focus
returns to the strip. Minimize and expand hand keyboard focus to their twin, so focus never falls to the page and no
ring lands on the strip's "?"; a mouse click moves none. The collapse is remembered per session file only. `--stage apple-v2-dock` fails unless
the 1440×900 and 390×844 captures keep the design's boxes with a long question and option, nothing off screen.

**Worker About (Apple v2 screens 04, 16; cp-design-pr7-about-k278).** A worker chat's heading reads the job's phase and
elapsed time with its project ("Running · 14 min · picp", from `/api/job/<id>`, read by `components/AboutJob.tsx` through
`useScreenData` as JobPane does). Its first Parent message is the brief card ("Brief from CP parent", four lines until
"Show the full brief"), and the composer's place holds "You're watching. Workers take direction from the Operator." with
"Ask the Operator about this job" (the job's ask, else the composer prefilled `About job <id>: `). From 900 px a 320 px
About inspector shows the phase pill, title, description, "Read the full brief", the Progress plan and Details (project,
role, model · thinking, time of limit, context, pull request, job id); the panel icon in the heading toggles
it. Below 900 px an About card sits above the transcript and it, or the top bar's ⓘ, opens the same content as a
modal sheet 64 px from the top.
`--stage apple-v2-worker` fails unless the 1440×900 and 390×844 captures keep those boxes with a long title and brief.

**Project rows (cp-2tf2, `screens/Sessions.tsx`).** The project filter is the sidebar: in the operator's Full transcript
the Operator row is followed by "All projects" then one row per registered project that a loaded entry of the selected
session file is attributed to (`projects` on the operator's `/api/sessions` response: `data/projects.json` names in an
entry's or section's `projects`, sorted, unique; recomputed on each read, so a project's first reply adds its row), and a
`project=` selection outside that set keeps its own row until cleared, styled like the chat rows (36 px, selected fill, a long
name ellipsized with its full name in `title`), in the desktop column and the phone drawer alike. A plain click moves
only `project=`/`untagged=` in the hash (no re-read, no remount) and filters exactly as M1's select did; the row's href
also drops `transcript=`, so a new tab opens the defaulted Full transcript. An untagged selection still filters with
no row current. There is no header dropdown, thread rail, tab strip or `#` picker,
the draft is kept across selections, and a send carries no `thread_id`. `--stage project-sidebar` captures 1440 and
390 px with a long name, drawer included.

**Full match S7 (recorded diff).** The job pane's tabs gain Diff (frame 8: Log, Report, Files, Diff, Details; on a
phone the same segments). Diff reads `GET /api/diff?id=<job>` (`src/viewer/job-diff.ts`, the existing endpoint, now
read from the registered project clone only): `git diff --no-ext-diff --no-textconv --no-color -M base...head` of the
job's recorded full shas (base from the envelope, head from the CI watch or the envelope), through explorer.ts's
bounded runner and deny list, capped at 256 KB. Any query key but `id` is 400 and an unknown id 404: no path, revision
or git expression from the browser reaches git, nothing is fetched (`GIT_NO_LAZY_FETCH`) and nothing is written. The
tab labels both full shas and their source, says it is the recorded base...head (never the live worktree or PR),
renders each line as text (additions green, removals neutral, hunks blue), shows a binary file as "binary, not shown",
and names truncation; a missing sha, clone or object reads "Diff unavailable · <reason>" with the forge Files link
when a PR is recorded, never an empty diff. Under a Log `Update(path)` entry the recorded edit's removed, then added
lines show in the same treatment, capped at 8 with "N more lines" (no line numbers are recorded, so none show); a read
with pi's trailing `[Showing lines A-B of N …]` notice reads "Read lines A–B of N", and other notices are not counted.
`tests/e2e/viewer-full-match-diff.test.ts` and `--stage full-match-diff` pin it; the captures are under
`docs/tui-verification/full-match-diff/`.

**Full match S5 (status footer).** At 900 px and wider every page's sidebar ends in the 11 px status foot
(`WorkspaceStatus.tsx`, Apple v2 `.sfoot`; the old 37 px chat-wide row is gone, so the Jobs drawer, the job pane and
Context run full height). Line one: the Claude and Codex items, then "viewer connected" (also connecting, reconnecting
or offline): the event stream proves this viewer's link, not cp-daemon's, so the label never names it. Line two: the
worker and reviewer spend of jobs finished in the browser's local calendar day, "today · M done"; the working count is
Jobs' "N running" in the nav. Line three, only when recorded: each provider's name, a neutral 40 px bar and
`N% 5h · M% wk` from the newest routing observation (utilization used, not remaining; an unreported 5h window reads
"— 5h" and draws no bar), then "observed <age> ago", titled as recorded at routing, not a live feed. A phone has no
footer and asks for nothing. The footer reads `GET
/api/workspace/status?from=&to=&tz=<IANA zone>` (read-only; `from`/`to` are UTC instants spanning exactly one local
day in `tz`, else 400 `{error}`), built in `src/viewer/workspace-status.ts` from the overview's quota and worker counts
and the Stats custom range; the footer also shows the separate Claude and Codex items from `src/viewer/native-quota.ts`
while their switches are on. It re-reads on each `overview` stream refresh; a 60 s tick only re-renders the age, and
refetches only when the local day changes (a new range URL). `--stage full-match-status`
fails unless the foot sits at the sidebar's bottom, the drawer, pane and Context run full height, a stale observation
shows "— 5h" with no bar, and nothing overflows at 1440, 1100, 900 and 390 px; the committed captures under
`docs/tui-verification/full-match-status/` predate the Apple v2 shell. `--stage apple-v2-shell`
(`tests/e2e/viewer-apple-v2-shell.test.ts`) pins the 260 px rail with no brand, 30 px search and nav rows, 24 px group
headers, the 18 px badge on Operator, the two foot lines and the phone tab bar's badge on Chat.

**Full match S4 (embedded job pane).** The chat's job pane (`WorkspaceLog.tsx`, frames 2 and 8) heads with the job's
title, id and phase (a neutral pill). At 900 px and wider the tab row is report.md, Files, Diff and Details, with
Full page and close at its right; on a phone a back chevron, title, id and phase sit above Report, Files, Diff and
Details, with "live · <elapsed>" while the worker runs and Full page inside a `⋯` menu. Report and Files open with the
worker's id, `role · model · thinking` (a script job reads `script <path>`) and its recorded worktree or clone, each
unrecorded fact reading "not recorded". Report reads the report page's `/api/report/<id>`; no report.md, or one that
no longer reads, says "Report unavailable" and close still works. Files lists the job page's pointers; Details is the
embedded job page with its P2 review guide, Transcript and Timeline. The foot carries only this job's own reference:
on desktop "Read-only. Steer this job from the chat with @<id>", on a phone "Ask the Operator about this job…"; both
open the operator composer with the chip (a phone's typed text as the draft, joining a kept draft on a new line) and
never send, least of all to the worker; with no reference of its own it reads "Ask unavailable". A reply's link opens
Details on the job's Transcript tab; the drawer and Context open Details on its default tab. The pane's former Log tab
(`>_ <id>`) was a second rendering of the same transcript and is gone: the Transcript tab words each tool call the way
it did — `Read(path)` / `└ Read N lines`, `Ran 1 shell command` / `• <command>` and its output, `Update(path)` /
`└ Added N lines, removed M lines` with the edit's block (pi's `oldText`/`newText` or native `old_string`/`new_string`)
— for pi and Claude CLI tool names alike, plus `Search(pattern)` for native Grep and Glob. A shell or failed call
shows its output's head, with the first 2000 characters behind "Show full output".
The `--stage full-match-log` captures under `docs/tui-verification/full-match-log/` predate that removal.

**Full match S3 (jobs drawer and PR chip).** The Jobs drawer's header follows frame 3 on desktop: Jobs, the project
pill ("● picp ▾", a neutral dot; S1's popover around the same M1 select and hash, closed by Escape or a tap outside
before the drawer), Today / In flight with counts and a bordered "Open full page ↗", then the local query field (id,
title or project, case-insensitive, applied before every count) on its own full-width row. A phone keeps frame 9's
title row with the scope ("All projects · today"), a search toggle, Full page and close, then one row with the
Today | In flight | All segment and the pill at its right; All drops the day filter over the same `/api/jobs` rows.
Desktop rows sit under Job, Title / context, Status, Done and Cost columns in an 861 px drawer clear of the status
footer; phone rows show a one-line title, a monospace `suffix · model · cost` and the finished time or elapsed. Groups
are In flight, With the team, Queued and Done today (Done under All, newest first), five rows each before "Show N
more", which moves focus to the first revealed row. Statuses are capitalised (Working, Held, With the team, Queued,
Merged #N, Done). The Working label is green like the design (S6); the working glyph and every other non-merged status stay neutral; Merged is blue,
as in design frames 3 and 9. A missing cost or time is "not recorded", never $0 or 0m,
and each filter names its own empty state. PR chips (C1)
render each slot as glyph and name (✓ Review, ◌ CI, ✕ CI, ○ Merge, ✓ Merged sha) with the recorded state in its
title; only a pass or merge is green. `--stage full-match-jobs` fails unless the 1440 and 390 px captures show the
two-row toolbar, the pill (no visible select), the segments, the five columns, every group, capitalised statuses and
their colours, the query narrowing to one row, Show more keeping focus, 44 px phone targets and nothing outside the
viewport; the committed captures are `desktop`, `desktop-query`, `phone`, `phone-more` and `pr-chip` `.png` under
`docs/tui-verification/full-match-jobs/`.

**Full match S2 (transcript and context).** The ask itself is the question dock's (above). While that chat is on screen the context reads `/api/jobs` once and joins
each live worker by exact id for its title and wall clock (elapsed / limit, a bar when both are recorded); a missing fact
is "not recorded", never 0. Labels show the id's last segment (`jobSuffix`) with the full id in `title` and links. The
PR chip orders its slots review → CI → merge and names an unrecorded slot ("review unknown"); steps rows put the time
first and show the last three behind an "N earlier" toggle; the bridge chip is a plain dim line.
`--stage full-match-transcript` fails unless the 1440 and 390 px captures show the joined clock, the dock's three
options, "2 earlier" and time-first rows with nothing outside the viewport.
The dock's "Or type your own answer" opens `OtherAnswer.tsx`: a centered modal (`min(720px, 92vw)`, full width under
600 px) over the dock or the phone's question sheet, headed by the question, with an auto-growing textarea. Ctrl/⌘ Enter
sends, Enter adds a line; Escape, the backdrop and Cancel confirm before dropping typed text. Send posts
`<ask-id>: <text>`, tied to the ask by `send`'s `ask_id`, through the same `useAnswering` hold as Answer; a failure
re-enables the dock and the modal reopens with the text. The stage's
`other-answer` captures (1440 and 390 px) fail unless the modal is centered at 720 and 390 px.

**Full match shell (Design full match S1, Apple v2 `.sb`).** Every desktop page shares one 260 px sidebar
(`ShellContext.rail`: `head`, `nav`, `status`): the 30 px Search field (⌘K, no brand), the Operator row and the 30 px
Overview/Decisions/Jobs/More rows, then (off Chat) the Projects and Fleet group headers — Fleet expands to the in-flight
jobs from `/api/overview`, read only on expand — and the status foot. Chat and worker routes put the same Projects and
Fleet groups below that head (design `.ni` project rows, `.fi` fleet rows titled from `/api/jobs`; a worker's Projects
start folded) and the status foot at the end; the phone drawer keeps the Chats list. It has no
icon nav at the foot (cp-unify-sidebar). The phone's Conversations drawer (`ShellContext.drawer`: `head`, `nav`) keeps
the brand with a search icon on top (design `.cvh`) and Chat/Jobs/More as icons at its foot (design `.inav`), each link
keeping its href, label (visually hidden, also its title) and the awaiting count on Chat.
Context sits alone at the end of the Full transcript heading's one 48 px row (its project filter moved to the sidebar's
Project rows with cp-2tf2), and Context is an icon toggle with the ask count. On a phone the heading is hidden (design screen 13 has no live strip, cp-v2-headers-9esy); Context is a row of the ⊙
sheet. The phone composer is one rounded card (frames 6 and
10): the field on its full-width top row, attach, / and ⋯ below with send at the row's end, 10 px sides inside the
transcript's 14 px. The inspector starts closed on every route (Apple v2 X1) and opens only from its 32x30 header
toggle from 900 px (docked from 1280 px, over the chat's edge between); leaving the chat or a session change closes it
and drops the job and sheet state. The desktop header's right side is the context ring, the toggle and ⊙ (no live dot).
`--stage full-match-shell` measures 1440, 1279, 900, 899 and 390 px plus the phone drawer; the committed captures are
`desktop`, `phone`, `899`, `900` and `drawer` `.png` under
`docs/tui-verification/full-match-shell/`.

**Fleet groups (cp-4qfg).** Below the CP parent row, the Chats Fleet (sidebar and phone drawer alike,
`components/FleetGroups.tsx`) groups its workers under one header button per non-empty group, in this order: In
progress, Automated review, Waiting for team, Stuck, Done. Each header shows its count and toggles `aria-expanded`; a
collapsed group renders no rows. The collapsed set persists in localStorage `cp-sessions-fleet-collapsed` (a JSON
array, Done alone when absent or invalid), and the group holding the open worker always renders open. The server
(`src/viewer/fleet-groups.ts`) attaches `fleet_group: {group, reason}` to each `/api/sessions` worker and adds
`done_workers`: the recent done rows (at most `RECENT_LIMIT`, 10), which link to the job page. It reads `fleet.json`,
`escalations.json` (open items), `native-wait.json` (review, gate and quality entries), `ci-watch.json` and
`awaiting-merge-watch.json` once per request, and per job only files under `runs/<id>/`. The predicates run top to
bottom and the first match wins (`J` fleet record, `S` `status.json`, `I` `integration.json`, `H`
`integration-hold.json`, `E` the job's open escalations, oldest first, `Q` its wait-queue entry, `P` a review, quality
or gate `pending.json`; live means `S.phase` working or starting):

1. Done: `J.phase` done; the reason is `merged` with a valid `merge.json`, else `closed`.
2. Stuck, with a fixed one-line reason shown under the row:
   - ST-1: `J.phase` failed. Reason: the first line of the failure message, or the failure class.
   - ST-2: an `E` of kind `loop_exhausted` or `budget_exhausted`.
   - ST-3: `J.awaiting_merge.pending.kind` is `closed_unmerged`.
   - ST-4: `I.next` is `surface` and `I.reason` lacks the team-review token. Reason: `merge refused: …`.
   - ST-5: `REVIEW_CAP` review attempts and no pass on the current head, unless the job waits on the operator (`H`,
     a quiescent parked job or an open `E`). With no parked, CI or envelope head, the head is `I.head_sha`, else the
     newest review's.
   - ST-6: CI failed on the head with no live worker, after a resolve attempt or a `repair` send.
   - ST-7: a waiting job whose run exited with no `reported_at`, or `J.unreported_settles` ≥ `UNREPORTED_SETTLE_CAP`.
   - ST-8: a live, non-retrying worker whose last activity or tool update is `STUCK_SILENT_SECONDS` old.
   - ST-9: the oldest `E`, or `H.held_at`, is `STUCK_HOLD_HOURS` old.
   - ST-10: an Automated review row whose step is `STUCK_PICP_STEP_HOURS` old. The step's age comes from the first
     of `I.updated_at`, the parked `pending.observed_at`, the `pending.json` mtime, `Q.queued_at` and `J.reported_at`.
3. In progress: live, or `J.phase` launching or waiting.
4. Waiting for team, people's step whatever `I` says: a quiescent parked job (`with team <age> · <approvals>`), then
   an `H` younger than `STUCK_HOLD_HOURS` (`held by operator: <H.reason>`). Neither ever reads Automated review
   or reaches ST-10.
5. Automated review, the first that matches: `P`; `Q`; `I.next` review; `I.next` wait at step `ci`; `I.next`
   advance, retry or wait; `I.next` resolve; a parked pending event; or a held non-research job with no `I`. A
   parked job's `integration.json` (`next: wait`, written by `cp_integrate`) is skipped, because the awaiting-merge
   watch owns it.
6. Waiting for team, the rest: `I.next` surface whose reason carries `REVIEW_WAIT`
   (`reviewDecision=REVIEW_REQUIRED|CHANGES_REQUESTED`, from `src/merge-permission.ts`) reads `merge waits on team
   review`; an `E` younger than `STUCK_HOLD_HOURS` reads `awaiting operator: <kind> (<es-id>)`; a held, reported
   research (or plan) job reads `reported, awaiting close` (its session waits on `cp_teardown`). The group lists the
   team rows (`with team`, `merge waits on team review`) first, then the operator rows (`held by operator`, `awaiting
   operator`, `reported, awaiting close`), each kind in fleet order; there is no sixth group.
7. No match: the row gets no group and renders after the groups. It is never hidden and never guessed.

The thresholds are exported constants: `STUCK_SILENT_SECONDS` = 1800 (mirrors `WEDGED_TOOL_CALL_SECONDS`),
`STUCK_PICP_STEP_HOURS` = 6, `STUCK_HOLD_HOURS` = 24, `REVIEW_CAP` = 5 (mirrors `REVIEW_MAX_ATTEMPTS`) and
`UNREPORTED_SETTLE_CAP` = 2 (the `unreported_settles` doc). Stuck is a display label only. It is never a fleet state,
a wake or an action, so AGENTS.md's "nothing is inferred from age" still governs what the parent does. So Stuck
stays off the reserved amber and coral (`tests/viewer-palette.test.ts`: open human decisions and red CI only). Its
count and reason line use `--text` at weight 600 over the muted meta line, and the reason text carries the meaning.
`tests/e2e/viewer-fleet-groups.test.ts` pins every rule, each threshold boundary, collapse and 300 parked rows.

**Composer menu (M3 slice 4, cp-zm9f; commands full match S6).** In the operator chat's composer (`ComposerMenu.tsx`), a
draft that is exactly `/` or `/word` lists the matching commands — `/status`, `/jobs`, `/stop` — in the composer's
listbox (arrows, Enter/Tab pick one, Escape closes it; an IME Enter is the composition's). The footer's `@ job` and
`/ command` chips (28 px with their label at ≥900 px, 44 px glyphs on a phone) open the job references alone or the
commands followed by the M1 selection's in-flight and done-today jobs (`@<id>` with `Working · 9m` or `Done 14:27`, a
missing time left out); the menu is frame 4's 534 px raised list with 36 px
rows at 1440 and frame 10's 370 px list with 52 px rows at 390. `/jobs` opens the slice 2 drawer as Ctrl/Cmd+J does.
`/status` and `/stop` only **prepare** a command shown above the field (the typed text and attachments stay); `/stop`
needs its in-flight job, picked from the menu's "Stop which job?" list or `@ job`. Only the send button, then labelled
`Submit /<name>`, sends it: one `POST /api/operator/message` `{kind:"command", command, job_id?, client_id}` per
prepared command; a retry keeps its `client_id` unless the last answer proved nothing was injected (`docs/contracts.md`
§Dashboard control). The viewer validates the grammar
(`commandGrammar` in `src/viewer/control-files.ts`) and the operator session's cp-bridge validates it again
(`src/dashboard-commands.ts`) before journaling `command: "/status"` (or `/stop <job>`) and injecting a human message
— `/stop` asks the operator to stop the job; it never changes a grant. A cp-bridge from before S6 answers 409
`unsupported: … restart the session`, a stopped session 409 too; a refusal keeps the command, the text and the
attachments. Picking a job otherwise attaches its own P1 reference (the `ask_reference` of `GET /api/job/<id>`, refused
with the reason when it has no ledger project or the lookup is unsupported) as the composer's one chip. Not offered:
`/thread` and `#` threads. `m3-composer` captures the menu, the typed list, `/status` and a reference at 1440, 900, 899
and 390 px; `full-match-commands` captures frames 4 and 10, a `/stop` waiting for its job, the old-bridge refusal, the
focused composer's one ring and the Jobs drawer's green Working label into `docs/tui-verification/full-match-commands/`.

Live PR and issue chips (Sessions chat): `GET /api/sessions` carries `pr_chips`, keyed by URL, built by
`src/viewer/pr-chips.ts` from files the viewer already reads — fleet PR receipts and `bound_pr`, `merge.json`, the
last 256 KB of `runs/<id>/events.jsonl` (`integration_advanced step:"ready"`, `ci_observed pr_closed`), `ci-watch.json`,
recorded reviews and `review-<n>/pending.json`, the ledger's `external_ref`, and `data/projects.json` — never a GitHub
call; chips refresh when the Sessions stream names a change (ci-watch, the ledger, a live run) or on its 30 s clock. A PR reads `merged`, `closed`, `unknown` (an open receipt on a finished
job), `draft` (not readied by `cp_integrate`) or `open`, then `CI pending|green|red|unreadable` and `review
running|<verdict>` only when recorded; the title names `head <sha7>` only when one is on disk. A `#N` in a registered
project's message links to its fleet PR, else (GitHub) to the issue URL; an unresolved `#N` stays text. An issue reads
`closed by #PR` only when that PR's merge receipt exists (the PR's job carries the issue as `external_ref`, or its envelope
summary says `Closes|Fixes|Resolves #N`), else `open` when either record names it, plus `job <status>`; with no record
it is a plain link chip. Code spans, tool output and every screen outside Sessions keep plain anchors. `--stage chips`
captures every state at 1440 and 390 px and fails on a chip wider than its bubble.

Relay rollups (Sessions chat, client only): in the operator transcript with Tools off, two or more consecutive turns —
a cp-bridge notice (or the steps it opens) plus the session's replies right after it — fold into one `.session-rollup`
card (`rollups()` in `viewer-app/session-rows.ts`, `components/RelayRollup.tsx`). The subject key is `pr:<url>` when the
turn's replies name exactly one PR chip, else the head job's one PR chip, else `job:<id>`; a turn with neither stays
separate. A run never crosses another subject, an operator message or card, a day start or a source-order gap.
The card shows the subject chip from `pr_chips` only when the latest relay
does not already chip that PR inline, then one muted meta line that never wraps (`time · job · N earlier · N notice`,
the job id ellipsized first), then the latest relay. The meta line's one toggle (`aria-expanded`, 44 px on the phone)
opens the earlier turns and the latest turn's bridge notice in place through the same row renderer; with neither, no
meta line renders. `--stage rollup` captures it collapsed and opened at 1440 and 390 px and fails on a wrapped meta
line or a doubled chip.

The conversation header (chat v2) shows the avatar, the name and one state line from recorded facts only: the operator
transcript reads `GET /api/operator/control` (`busy` true/false is Working/Idle; a queued bubble adds `Working · cp_parent send · 0:42
· lands after this turn` — a missing `busy` is "Status unknown",
an unreadable status says so, an older file is "Historical transcript"), then the session's recorded model and ctx;
While busy, the Operator transcript ends in one working block (Apple v2 screens 11, 12, 22;
`components/WorkingBlock.tsx`): the OP avatar (none on a phone), a spinner, `Working…` and the turn clock (`42s`,
`1m 5s`, ticking on its own), then the last line of the session's streaming `reply` or, with none, `Using <tool>:
<action>` from the status `activity`, and `N steps so far ›`. That toggle opens this turn's steps as a 2 px rail of
time, tool and summary, the running `activity` last with a spinner. The turn and its clock start at the later of your last
message and the status `turn_since` (the bridge's stamp of this busy turn's start; with neither, `reply.since`, then
`activity.since`), so a turn after earlier turns never spans them, and its steps are the tool entries after that start
(design gap G-N4), shown in the block only. The composer's own working line shows only where the block does not (a historical
file), and the header keeps only the Working dot and word;
the parent and workers keep their recorded phase. The streaming `reply` is pushed as `event: reply` on the page's
`/api/stream`. It re-reads `/api/operator/control` every second only
while no reply frame has arrived on an open stream (a quick tunnel, a lost stream, an older bridge), and once after
each cleared reply. The reply line goes once the recorded reply carries the same text, and the block once the session is idle. The file
picker and *Tool calls N* sit in the ⊙ Session menu. The composer is
one rounded box at 900 px and up: the field over the paperclip (disabled, its title saying why, while the session
takes no attachments) and the round send (no `Options ▾`: the session file is the Session menu's Transcript row); below 900 px one row. The chat offers no
quick-reply chips for an open ask (cp-dashboard-no-ask-chips-lkq9): its row reads "Waiting for you" and
its options answer only on the question dock, which sends `{kind:"answer", ask_id, label}`, holds until the journal
closes the ask, and re-enables on a failure (`components/Answering.tsx`). The client never generates a suggestion.

Type uses the system font stacks from doc 00 (`--font-sans`, `--font-mono` in `tokens.css`); no font files ship.

## Conventions For Following Work Items

- Browser code is `viewer-app/`: PascalCase props-only screens/components,
  per-screen CSS beside screens, global tokens/fonts/shell under `styles/`.
  Source/CSS/build-script files stay below the 800-line cap.
- Use prefixed classes and existing tokens/design declarations, no inline
  styles, new palette literals or remote resources. Cite the design when
  extending the palette.
- Shared API types have no runtime imports. Add one read-only projection and
  endpoint per new screen, with explicit missing/unavailable states.
- A route-level hook owns fetching; children receive props. Register future
  view SSE names explicitly when their endpoints land; no per-card connections.
- The route table owns navigation destinations. Keep deep links inside the app
  and preserve external links.
- Add fixture projection and real esbuild/Preact render smoke tests per screen.
  Browser verification needs no committed browser dependency; the ordinary
  suite uses HTTP, CSP, asset-build, controller and render checks.
