# Storage: where every command-post file lives

**One way only.** Every kind of file has exactly one location and one
definition. There are no fallbacks, aliases, legacy paths, symlinks or stored
copies of a derived value. The structure ratchet (`tests/structure.test.ts`)
and `/doctor`'s `storage.*` checks enforce it. This page is binding for code,
the parent, workers, the operator session and tests.

Decided in cp-u3i2 (storage blueprint, PRs 1–3). Where this page and the code
disagree, the code wins and this page is the bug.

## The home and its one root

The **home** is the command post's working directory: the standard home
`~/.pi-command-post` (the code at `~/.pi-command-post/app`, or an installed pi
package), `CP_HOME`, or a source checkout (single-project mode was removed;
a plain git repository is refused as a home). Everything command-post owns in a home
lives under **one runtime root**. The rule is one, decided by the path alone,
never by probing, with no fallback or alias:

- a home whose own basename is `.pi-command-post` (the standard home) **is**
  its runtime root (`runtimeDirFor(home)` is `""`);
- every other home keeps it in one gitignored directory,
  `<home>/.pi-command-post/` — checkout homes and `CP_HOME` homes.

```text
<runtime root>/     = ~/.pi-command-post/ (standard) or <home>/.pi-command-post/
  data/        durable machine-local config and memory
  state/       runtime and fleet records, owned by code and the parent
  projects/    canonical clones
  operator/    the operator session's workspace
    tasks/  handoffs/  reports/<topic>/  scratch/
  jobs.json  jobs-legacy-fields.jsonl  settings.json
  collaboration-version.json  before-collaboration-v1/
~/.pi-command-post/app/  the standard home's code checkout (not state; never a home itself)
```

Resolution (`src/home.ts` `describeHome`): `CP_HOME` wins; then the standard
app (`<$HOME>/.pi-command-post/app`) and an installed pi package both resolve
the standard home; any other source checkout is its own home. A standard home
is not a repository: the scaffold makes no dotdir and no `.gitignore` there.
Before the mode is known (`settingsPath`, `isMultiHomeDir` in `src/mode.ts`) a
directory is read flat only when it is named `.pi-command-post`, is not a git
repository (a repository keeps `<repo>/.pi-command-post/`
whatever it is called), and is not another home's nested root
(`enclosingHome`); resolution then goes on to git toplevel detection. A home
configured at another home's nested root is flat by name; `storage.alias` warns
and names the parent to use instead.

- The layout is defined once, in [`src/contracts/layout.ts`](../src/contracts/layout.ts):
  `LAYOUT` (`data`, `state`, `projects`, `operatorWorkspace`, `runtimeDir`, every
  `*File`) and `paths.*`, configured per process by `configureLayout(mode, home)`.
  A flat root is `layoutFor("multi", "")`.
- `.gitignore` has exactly one runtime entry, `.pi-command-post/`.
  `NEVER_COMMIT_PATHS` is `[".pi-command-post/"]`. The retired tracker's directory line after it
  is legacy, inert since the tracker removal, and kept only so old clones don't stage that directory.
- A project's clone path is never stored: `paths.projectDir(name)` derives it,
  and a `data/projects.json` record carrying `path` is refused.
- The shipped routing template has one location, the tracked
  `defaults/routing.default.json`; the scaffold copies it once to
  `data/routing.json`, and `routing-template-v1` replaces an unedited earlier
  shipped rubric once, keeping `data/routing.json.bak-<UTC>`.
- **Prose convention.** In docs, briefs, tool results and this page, `data/…`,
  `state/…`, `projects/…` and `operator/…` mean
  `<runtime root>/data/…` and so on. Nothing else is meant by them.

### Why `operator/` and not `state/operator/`

`state/` is code-and-parent territory: the operator note says "never touch
`state/`", task-reference snapshots skip it, and its records are facts written
by tools. The operator session's own notes are authored material, so they get
their own sibling. `state/operator/` keeps only what code writes on the
operator session's behalf (the ask journal, the escalation-relay ledger and `self_compact` handoffs).

## Inventory

Class: **V** versioned, **H** home-local (under `<home>/.pi-command-post/`
unless named otherwise), **M** machine-local outside the home, **T** temp.
Writers name files, not line numbers, so this table does not rot on every edit.

### Versioned

| Path | Writer | What | Class | Who may write |
|---|---|---|---|---|
| `src/ extensions/ docs/ profiles/ prompts/ skills/ tests/ viewer-app/ scripts/ bin/ evals/ defaults/ *.md` | git | source, docs, prompts, tests | V | implementer workers in a worktree, via PR; the operator, via PR |
| `evals/results/contract.json` | `scripts/eval.ts --out` | committed eval result | V | a worker or developer in a worktree |
| `defaults/routing.default.json` | git | shipped default rubric | V | PR only |

### `<home>/.pi-command-post/data/`

| Path | Writer | What | Class | Who may write |
|---|---|---|---|---|
| `routing.json`, `mandate-defaults.json` | `src/scaffold.ts`, `src/mandate-defaults.ts`; `src/routing-template.ts` (`routing-template-v1`, once, after a byte backup `routing.json.bak-<UTC>`); both also `src/settings-write.ts` (dashboard Settings; `routing.json` only its `rubric` rows' model, fallbacks, per-model `drivers` and thinking, never created) | policy, copied once (an earlier shipped routing rubric is replaced once); one-time workflows migration of `mandate-defaults.json` (`mandate-defaults-workflows-v1`) | H | code; the operator edits |
| `projects.json`, `projects.md` | `src/projects.ts` | registry (no stored path) and its rendered view | H | code (`cp_project`) |
| `budgets.json gate.json worker-bounds.json suggest.json quality.json capacity.json parent.json operator.json` | read in code (`src/gate.ts`, `src/bounds.ts`, `src/suggest.ts`, `src/quality.ts`, `src/quota.ts`, `src/parent-context.ts`, `src/operator-compact.ts`); written by `src/settings-write.ts` (dashboard Settings via the operator socket; never `suggest.json`, never creates `capacity.json`, keeps each file's mode); `capacity.json` (0600) is also written by `src/service/gateway.ts` (`cp-install --gateway-url`: once, or its `url` with `--force`) | operator knobs; `compact_at_tokens` defaults to 150000 (`parent.json`) or 200000 (`operator.json`; 150000 when its `driver` is `claude`) when the file is absent; their optional `model` picks the parent / fresh cp-operator model and beats `CP_PARENT_MODEL` / `CP_OPERATOR_MODEL` (`docs/contracts.md` §Parent context control) (policy keys: `routing.json` `deny_by_role`, `worker-bounds.json` `allow_dispatch_override`, `mandate-defaults.json` `scope_policy`/`deny_projects`; hand-edited, preserved but never written by Settings) | H | the operator, by hand or dashboard Settings; the install for `capacity.json` |
| `wake-rules.json` | read in `src/wake-rules.ts` on every evaluation; never written by code | system-one wake-rules kill switch: `{"enabled": false}` turns rule-handled wakes back into parent turns with no restart; absent = on, unreadable or invalid = off (`docs/contracts.md` §Rule-handled wakes) | H | the operator, by hand |
| `standing-orders.md` | `src/parent-context.ts` (created once) | parent preference template | H | code once, then the operator or the operator session |
| `learnings.md candidates.md archive.md curation.jsonl` | `src/memory.ts`, `src/curation.ts` | memory tiers | H | code (`cp_memory`) |
| `trackers.json` | none (retired) | tracker connections from a retired integration; never read, a malformed one is harmless | H | nobody; its tool was retired |
| `push/config.json`, `push/vapid.key` (0600) | `src/push/keys.ts` via `npm run push:init` | Web Push origin and keys | H | code, operator-run |
| `push/subscriptions/<id>.json` (0600) | the **viewer**: `src/viewer/push-subscriptions.ts` (a request-time write, and a device revoke removing that device's own through `src/viewer/device-store.ts`); the parent: `src/push/sweep.ts` (removes a gone device) | one subscribed device each; a remote device's record adds `device_id` + `origin` (both or neither), and a legacy record without them keeps its local/tailnet behaviour unchanged | H | code: a viewer request-time write, and the push sweep |
| `tunnel.json` | `cp-tunnel up`/`down` (`src/tunnel/cli.ts`, remote dashboard PR 2d), each change a new revision under the O_EXCL `tunnel.lock` (holder pid) | the desired tunnel config `{schema_version, enabled, mode, port, binary, hostname?, token_file?, tunnel_id?, zone_id?, account_id?, revision}` (the Cloudflare ids only after `--api-token-file`; no credential: a named token is the file `token_file` names, by default the 0600 `tunnel/token` cp-tunnel copied), read strictly by `src/service/daemon-tunnel-files.ts` `readTunnelConfig` for cp-daemon's cloudflared controller and the viewer's remote runtime; its presence, or `devices.json`'s, turns on cp-daemon's `device-notify` role (`remoteFeatureConfigured`) | H | code only |
| `tunnel/token` (0600, dir 0700) | `cp-tunnel up --token-file` or `--api-token-file` (exclusive temp file, then rename) | the named tunnel's token, copied from the operator's file or fetched with the Cloudflare API token (which is never stored); only its path travels (config, cloudflared `--token-file`); never logged, printed or put in argv | H | code only |
| `devices.json` (0600, dir 0700) | the **viewer**: `src/viewer/device-store.ts` only (atomic exclusive-temp write, fsync, rename, directory fsync); read through `src/viewer/device-files.ts` | remote-dashboard devices (session digest only), pending pairing codes (digest only) and pairing events; malformed refuses, never reset; revoked rows kept; reached only through the store by the remote gate and the opt-in device routes (`remote-server.ts`, `pair-api.ts`, `devices-api.ts`), which the viewer's remote runtime starts only once `cp-tunnel up` configured the feature (`docs/contracts.md` §Remote devices) | H | code only |
| `dashboard-control.json` (optional) | read-only in code (`src/viewer/control-files.ts`) | the dashboard-control opt-out: only `{"enabled": false}`; absent is on | H | the operator, by hand |
| `update.json` (0600) | `src/service/install.ts` (written once, only when absent; `--no-update` → `enabled: false`); `src/settings-write.ts` (dashboard Settings; creates it 0600, keeps 0600) | the auto-update switch `{enabled, interval_min}`: absent is off, invalid is `config_invalid` (read by `src/service/update.ts`, `docs/service.md` §Auto-update) | H | install once, then the operator or dashboard Settings |
| `settings-audit.jsonl` (0600) | `src/settings-write.ts` | append-only settings change journal (`intent`, `applied`, `failed`, `recovered`, `refused`); never read back as config | H | code only |
| `daemon.json` (0600) | `src/service/install.ts` (`--force` replaces a changed one; `--uninstall` and a failed migration remove it); `src/settings-write.ts` writes only `boards_*` (Settings → Boards); read by `src/service/daemon-files.ts` | the cp-daemon config `{schema_version, generated_by, backend, node, app, home, path, port, viewer_host?, parent_model?, worker_memory_max?, boards_port?, boards_host?, boards_index?}` (the last four hand-set, kept by cp-install); invalid names the bad field and cp-daemon exits 78 | H | install only |

**Settings read model.** `src/settings.ts` `readSettings` reads ten owner files from the table above per call: `budgets.json`, `gate.json`, `worker-bounds.json`, `quality.json`, `capacity.json`, `parent.json`, `operator.json`, `routing.json`, `mandate-defaults.json` and `update.json`. The result is a snapshot that is never written; there is no `settings-effective.json`. Each knob keeps its one owner file; `settings.json` at the runtime root stays the mode preference. Dashboard Settings writes go to those owner files only, through the operator session's `src/settings-write.ts` under `state/settings.lock`, each journaled in `settings-audit.jsonl` (`docs/contracts.md` §Settings writes).

### `<home>/.pi-command-post/state/`

| Path | Writer | What | Class | Who may write |
|---|---|---|---|---|
| `feature-messages/<digest>.json` | `src/feature-peers.ts` | messages for one feature roster | H | code only |
| `repo-map/<project>/` | `src/repo-map.ts` | cached repository maps | H | code only |
| `resource-permits.json` | `src/resource-permits.ts` | workspace command queue, grants and interruptions | H | code only |
| `fleet.json escalations.json awaiting.json answered.json wakeups.json answer-cards.json ci-watch.json foreign-ci-watch.json dispatch-queue.json native-wait.json armed-dispatches.json status-block-shipped.json` | `src/fleet.ts`, `src/escalation.ts`, `src/awaiting.ts`, `src/answered.ts`, `src/wakeup-outbox.ts`, `src/answer-delivery.ts`, `src/ci-watch.ts`, `src/foreign-ci-watch.ts`, `src/dispatch-queue.ts`, `src/native-wait-queue.ts`, `src/dependency-dispatch.ts`, `src/shipped-seen.ts` | fleet and outboxes | H | code only |
| `parent.lock`, `parent-host.<gen>.json/.sock`, `parent-host.log` | `src/parent-lock.ts`, `src/parent-host.ts` | one-parent lock, host records; both carry an optional `commit` (the full sha the process loaded, `src/viewer/loaded-commit.ts`, cp-kz20) that only the version view reads — absent in older records | H | code only |
| `settings.lock` | `src/settings-lock.ts` | per-transaction settings write lock (O_EXCL, 0600, `{schema_version, pid, started_at, nonce}`) | H | code only |
| `wakeups.json.lock`, `wakeups.json.lock.reclaim` | `src/wakeup-outbox.ts` | per-mutation `wakeups.json` lock across processes (O_EXCL, 0600, `{pid, started_at, nonce}`, held for milliseconds); a dead holder's lock (one naming no holder: after 1 s) is removed only under the O_EXCL `.reclaim` guard after a re-check, and a live holder is never broken; a guard whose holder is dead or older than 1 s is removed | H | code only |
| `parent-host.stopped.json` (0600) | `src/parent-host.ts` (the `stop` op, before the host exits) | `{gen, at, by}`: the generation a stop closed, `by` `operator` or `update` (absent before #537); the parent supervisor never respawns an operator-stopped one (`docs/service.md`) | H | code only |
| `health.json` | `src/service/health.ts` (run by cp-daemon, a oneshot: its only writer), atomic replace | the watchdog's record: `{schema_version, last_run_at, checks: {<name>: {status, key, since, detail, fails, checked_at}}}` (a record from before cp-health stopped pushing may still carry `notified_key`, `notified_state`, `push_attempts`; nothing reads them); read by `/doctor` `service.health`, the Overview status line and the parent's `service_health` escalation | H | code only |
| `update.json` | `src/service/update.ts` (run by cp-daemon, a oneshot: its only writer), atomic replace | the updater's record: `{schema_version, phase, last_run_at, last_result, since, detail, from, to, lock, bad_sha, fetch_failures, behind, held, updated_at}`; `bad_sha` is set only by `rolled_back`; `phase` ≠ `idle` is a run in flight (or one that died: the next run rolls back), except `held: true`, a rollback live workers held back with no run in flight; read by cp-health (`update` check, parent/viewer suppression, never for `held`) and `/doctor` `service.update`; remove it by hand only after a `rollback_failed` | H | code only |
| `daemon.lock`, `daemon.json` (0600), `daemon.sock` (0600) | `src/service/daemon-outer.ts` (the cp-daemon outer; O_EXCL lock, atomic replace, removed at its stop) | one-daemon-per-home lock `{pid, started_at, argv}`; the outer's record `{schema_version, protocol, pid, state, started_at, backend, outer_hash, token, socket, inner, last_reload}`; the token-authenticated control socket | H | code only |
| `daemon-runtime.json` | `src/service/daemon-runtime.ts` (the cp-daemon inner), atomic replace | per-unit pids, states, start history, viewer hold and the health/update `next_due` timers; `device-notify` only on a home with the remote feature (absent in older records) | H | code only |
| `daemon.log`, `daemon.prev.log` | `src/service/daemon-outer.ts` (the outer's and children's output; over 5 MiB copied to `daemon.prev.log` and truncated) | the cp-daemon log, read by `cp-daemon log` and the reload/start failure tails | H | code only |
| `daemon-crontab.tmp` | `src/service/daemon-backend.ts` (`cp-install --crontab`, removed after `crontab <file>`) | the new crontab, handed to `crontab` as a file | H | code only |
| `drain.json schedules.json push-deliveries.json wakeup-replay.json bridge-retry.jsonl main-ci.json main-ci-fix.json ci-reruns.json next-snapshot.json` (`bridge-retry.jsonl` is the outer-retry journal, including `outer_retry_reservation_failed`) | `src/drain.ts`, `src/scheduler.ts`, `src/push/deliveries.ts`, `extensions/command-post/wakeup-surfaces.ts`, `src/cp-bridge.ts`, `src/main-ci.ts`, `src/ci-infra-rerun.ts`, `src/next.ts` | runtime records | H | code only |
| `parent-idle-wake.json` | `src/idle-wake.ts` (the bridge, atomic replace; removed by any non-idle wake) | `{key, at}` of the last relayed idle parent wake; an identical one within 24 h is journaled `idle_wake_deduped`, not relayed | H | code only; delete to relay the next idle wake |
| `parent-wake-state.json` | `src/wake-noise.ts` (the bridge, atomic replace) | `{[job_id]: {key, at}}` of the last relayed job-stamped wake; an identical repeatable one within 24 h is journaled `wake_repeat_deduped` | H | code only; delete to relay the next wake |
| `operator/housekeeping/<YYYY-MM-DD>.jsonl` | `src/wake-noise.ts` (the bridge, append) | one `{at, kind, job_ids, text}` line per housekeeping turn (unreported, restart recovery) or parent rotation, per local day; read by the Overview digest | H | code only; never pruned |
| `quota-continuation.json`, `quota-continuation.errors.jsonl` | `src/quota-continuation.ts` (the parent that owns the home; atomic replace, then one `quota_continuation` run event) | P3: `{schema_version: 1, policy: {home?, jobs}, eligibility, intents}`; each intent records its job, generation, `state` (`pending`/`consumed`/`cancelled`), `delivery` (`waiting`/`claimed`/`idle`/`sending`/`ambiguous`), reset signal, reason and cancel actor; `worker_pid` and `worker_started_at` are optional (an intent from an older build has neither and still loads); a store that will not parse is left as found and logged to the errors file. Production decodes no reset signal (capability `none`), so it never creates an intent; a hold or command-post cancel queues one distinct `quota:<continuation_id>:held/cancelled` wake | H | code only; `/cp-quota` or `cp_parent quota` |
| `tracker-sync.json` | none (retired) | legacy write-back intents, never read | H | nobody; keep for your records |
| `schedule-runs.json` | `src/schedule-runs.ts` (sole owner/writer; validated atomic replace) | durable run snapshots, membership, authority audit, cap notices and the run's queued result card (`result`, PR1; cards are posted only for runs closed within the last 7 days) | H | code only; activated policy fires; P4 preserves this store |
| `routing-migrations.jsonl` | `src/scaffold.ts` (`routing.roles` step) and `src/routing-template.ts` (`routing.template` step), append-only | one-time `data/routing.json` migrations: `role-defaults-v1` `intent` (rows, `before_sha256`), `done` (ids, `after_sha256`), `covered` or `failed`; a `done`/`covered` line makes the step a no-op; read by `/doctor` `config.routing.migration`; `routing-template-v1` `intent` (from, backup, ids, text, notice, `before_sha256`, `after_sha256`) and `done` (from, backup, ids, both sha256s); a `done` line makes it a no-op; read by `/doctor` `config.routing.template` | H | code only |
| `schedule-policies.json` | `src/schedule-runs.ts` (sole owner/writer; queued validation and atomic replace) | saved policy revisions and per-schedule activation pointer | H | code only; authenticated save/adopt and P4 backup-first startup import |
| `tracker-tasks/<id>.md` | none (retired) | frozen task text an older job's `task_file` note may still name | H | nobody; read as an ordinary file |
| `repo-map/<project>/<commit>.md` | `src/repo-map.ts` | repo-map cache | H | code |
| `runs/<id>/…` (brief, tasks, events, status, gate/review/quality runs, merge, integration, questions, …) | `src/dispatch.ts`, `src/recovery.ts`, `src/run-artifacts.ts`, `src/gate.ts`, `src/diff-review.ts`, `src/quality.ts`, `src/pipeline.ts`, `src/supersede.ts`, `src/questions.ts`, `src/task-addenda.ts`, `src/script-runner.ts`, `src/final-fix.ts`, `src/plan-followup.ts` | per-job run records, reviewer scratch | H | code; a **worker** writes `envelope*.json` and a reviewer `verdict*.json` only through `extensions/worker-reporter/` |
| `artifacts/<id>/report.md` | the **worker's** artifact heredoc (`prompts/briefs/brief-research.md`, `brief-qa.md`); `src/artifacts.ts`, `src/intake.ts`, `src/teardown.ts` | research/QA artifact | H | the worker writes; the parent moves or deletes it, never reads it |
| `artifacts/<id>/board.json`, `site/**` | the **worker** (`brief-research.md`, delivery:board) | a board's source | H | worker |
| `boards/<slug>/board.json`, `site/**` (staged in `boards/.publishing-*`) | `src/board-delivery.ts`, from `src/intake.ts` | published board, served read-only | H | code (intake) |
| `boards/report-<32 hex>/board.json`, `site/{index.html,content.json}` (staged in `boards/.staging-*`) | `src/response-reports.ts` through `src/board-delivery.ts` | response report: a long final answer, permanent (no expiry or cleanup in v1) | H | code |
| `viewer-dist/*` | `src/viewer/build.ts` (viewer startup, `npm run build:viewer`) | viewer bundle | H | code |
| `pipelines/ checkpoints/ mandates/` | `src/pipeline.ts`, `src/checkpoint.ts`, `src/mandate.ts` | links, authorizations, mandates | H | code (parent tools) |
| `sessions/` (worker transcripts, `native/<job>.jsonl` (a Claude CLI job's transcript, 0600, kept after teardown), `cp-parent.jsonl`, `cp-parent-control.json`, `cp-parent-context.json`, `cp-parent.sends.json` (per send: optional `outer_retry_attempts`, the spent transient-retry budget; a retired `origin` is dropped on read), `operator-sessions.jsonl`) | pi via `--session-dir` (`src/dispatch.ts`, `src/gate.ts`, `src/diff-review.ts`, `src/quality.ts`); `src/drivers/claude-transcript.ts`; `src/cp-bridge.ts`; `src/parent-context.ts`; the operator session record (`extensions/cp-bridge/index.ts` writes it through `src/operator-session-log.ts`, `src/viewer/operator-sessions.ts` reads it) | transcripts, bridge control | H | pi and code |
| `model-windows.json` | `src/model-windows.ts` (parent session start, from pi's model registry); `src/viewer/context-usage.ts` reads it | model-window snapshot for the viewer's context chips | H | code only |
| `operator/asks.jsonl`, `operator/compact-<iso>.md`, `operator/escalation-relays.json` | `extensions/cp-bridge/index.ts`; `src/operator-compact.ts`; `src/escalation-backstop.ts` (called from `extensions/cp-bridge/index.ts`) | operator-ask journal (a retired `source` on an `open` line is dropped on read), compaction handoffs, the escalation ids relayed to the operator session (bridge or backstop) | H | code running in the operator session; never hand-written |
| `operator/reply-splits.jsonl` | `src/header-guard.ts` (called from `extensions/cp-bridge/index.ts`) | header-guard outcomes for operator replies (`split`, `superseded`, `hidden`; issue 589), read by the operator Full transcript | H | code running in the operator session; append-only, 0600; never hand-written |
| `operator/dashboard.json` (0600), `operator/dashboard.sock` (0600) | `src/dashboard-control.ts` (in the operator session, at `session_start`) | the dashboard-control record (pid, socket token, CSRF token, optional `commit` the session loaded — cp-kz20) and socket | H | code running in the operator session; removed at its shutdown |
| `devices/control.json` (0600), `devices/control.sock` (0600), `devices/control.lock` (transient), dir 0700 | the **viewer**: `src/viewer/device-control.ts` (remote dashboard PR 1c; nothing starts it until the tunnel PR) | the device CLI owner record (pid, socket, socket token, started_at) and socket; pair/list/revoke go through `src/viewer/device-store.ts` in the owning viewer; the lock (O_EXCL, holder pid) serialises a stale-socket takeover | H | code only; removed at the owner's stop, a stale socket replaced by the next owner; a lock left by a dead pid is refused by name, never stolen |
| `device-notification-deliveries.json` | the pairing-alert sender only: `src/push/device-notifications.ts`, run by cp-daemon's `device-notify` role (`src/push/device-notify.ts`, remote dashboard PR 2); read through `src/viewer/device-notification-files.ts` | one record per (pairing event, recipient): state (`pending`/`unsubscribed`/`unavailable`/`retrying` open; `delivered`/`failed`/`expired`/`revoked` final), attempts, backoff, retry targets, bounded error; subscriptions a push service called gone. Pairing ids, device ids and subscription ids only — no endpoint, key or name | H | code only; an unreadable ledger stops the sender, never reset; records follow their event out of `data/devices.json` |
| `device-notify.lock` (0600) | `src/push/device-notify.ts` (an atomic link of a complete record; removed by its holder at SIGTERM) | the pairing-alert sender's one-per-home lease `{pid, started_at}`; a record whose pid is gone or no longer runs this script is stale and replaced | H | code only |
| `tunnel-runtime.json` (0600) | cp-daemon's cloudflared controller (`src/service/daemon-tunnel.ts`, remote dashboard PR 2c), only on a home that ran a tunnel; read through `src/service/daemon-tunnel-files.ts` | the last published `{schema_version, generation, origin}` plus `revision`, `state`, `mode`, `port`, and while a child lives its `pid`, `binary`, `argv`, `started_at`; nonsecret. The push sweep and the pairing-alert sender refuse owned subscriptions of devices on another generation; unreadable fails every owned one closed and starts no tunnel | H | code only |
| `operator/dashboard.jsonl` (0600) | `src/dashboard-control.ts` (request/outcome lines) and the **viewer**: `src/viewer/control-audit.ts` (refused and Start-session `start` lines, and `src/viewer/device-store.ts`'s secret-free `device` lines), all through one `O_APPEND` write per line | the dashboard-control audit journal, append-only; no rotation yet (bounded by the 20-per-minute rate limit) | H | code only |
| `operator/inbox.jsonl` (0600) | the **viewer** (`held` lines, `src/viewer/control-audit.ts`) and the operator session (`delivered`/`dropped`, `src/dashboard-control.ts`), one `O_APPEND` write per line | composer messages held while no operator session runs (at most 20 waiting), delivered once at the next `session_start`; older than 24 h dropped, never injected | H | code only |
| `operator/answers.jsonl` (0600) | legacy: the operator session (`posted`) and the pre-M2 viewer (`acked`); since M2 PR2 no producer writes it and since M2 PR3 the viewer neither writes nor reads it | pre-M2 answers and schedule result cards with their acknowledgements; `src/migrate-answer-reports.ts` publishes them as `legacy:<ans-id>` reports, then renames the file (never unlinks it) | H | code only |
| `operator/answers.jsonl.migrated` (0600) | `src/migrate-answer-reports.ts` (rename of `answers.jsonl` after verified publication) | migrated legacy journal, kept permanently; with `answers.jsonl` beside it every answer producer stops (`answer migration conflict`) until a human diagnoses | H | code only |
| `operator/threads.jsonl` (0600) | nothing since #588 (formerly the cp-xmw2 operator threads journal) | retired: never read or written; an existing file is left on disk and may be deleted | H | code only |
| `operator/named-threads.jsonl` (0600) | nothing since cp-chat-cleanup (formerly the full match S8 named-thread registry) | retired: never read or written; an existing file is left on disk and may be deleted | H | code only |
| `operator/relaunch.json` (0600) | `src/operator-relaunch.ts`: written by the operator session's bridge on an accepted Restart session (tmp file + rename), taken (read and removed) by `cp-operator` (`src/viewer/operator.ts`) when its pi exits | the Restart session marker `{version, id, pid, session_file, at}`, plus `fresh: true` for Restart clean (relaunch with no resume flag); honoured only for the exited child's pid, any other marker stays inert and may be deleted | H | code only |
| `schedule-control.jsonl` (0600) | the **viewer** (`request` lines, `src/viewer/control-audit.ts`) and the parent (`claimed`/`outcome`, `src/schedule-control.ts` through the same writer), one `O_APPEND` write per line | Schedules page requests and their outcomes (cp-hhuf P6); no rotation yet (rate-limited) | H | code only |
| `.migrations/` | `src/state-migrations.ts`, `src/schedule-migrations.ts` | one-shot markers; P4 marker last, never while a schedule is deferred | H | code |
| `.migrations/backups/` (files 0600) and `.migrations/2026-12-schedule-policy-v2.backup.json` (0600) | `src/schedule-migrations.ts` | verified byte-exact schedules/policies/pointer-grant snapshots and SHA-256/absence manifest, retained across crash retries and rollback | H | code only; before P4 import or a v1 schedule rewrite |
| `.migrations/mandate-defaults-workflows-v1.jsonl` | `src/scaffold.ts` (`mandate-defaults.workflows` step, append-only) | `intent` (backup, `before_sha256`), `done` (`after_sha256`) or `skipped` (not the old default); a `done`/`skipped` line makes the step a no-op | H | code only |
| `.migrations/backups/mandate-defaults-workflows-v1/` (files 0600) | `src/scaffold.ts` | byte-exact `data/mandate-defaults.json` before the workflows entry was dropped; restore by copying it back | H | code only; before the rewrite |

### Other home-local

| Path | Writer | What | Class | Who may write |
|---|---|---|---|---|
| `<runtime root>/before-collaboration-v1/` and `collaboration-version.json` | `src/collaboration-runtime.ts` | protected snapshot and format marker created before startup migrations | H | parent under lock |
| `<home>/.pi-command-post/projects/<name>/` | `src/projects.ts` (clone on demand) | canonical clones | H | code only |
| `<home>/.pi-command-post/operator/{tasks,handoffs,reports/<topic>,scratch}/` | nothing in code | the operator workspace; `handoffs/*.md` (with `state/operator/compact-*.md` and an in-home `data/operator.json` `handoffs_dir`) is read, never written, by the project handoff index (`src/viewer/handoffs-view.ts`) | H | the **operator session** and the human only |
| `<home>/.pi-command-post/jobs.json`, `jobs-legacy-fields.jsonl`, `settings.json` | `src/ledger.ts`; `settings.json` is read-only in code (`src/mode.ts`) | ledger (a retired job `origin` is dropped on read), mode preference | H | code (`cp_job`); settings.json: operator |
| `<home>/.pi-command-post/bin/cloudflared` (0755, dir 0700) | `src/tunnel/cloudflared.ts` `provisionCloudflared`, called by `cp-tunnel up` (remote dashboard PR 2d) | the pinned official cloudflared, used only when no compatible one is on PATH: SHA256-verified, probed in an exclusive temp file beside it, then renamed into place; a failure leaves neither; an existing `bin/` is narrowed to 0700 | H | code only |
| `<package-root>/USER.md` | the operator, by hand | optional context (gitignored) | H | the operator only |

### Outside the home

| Path | Writer | What | Class | Who may write |
|---|---|---|---|---|
| `${PI_HOME:-~/.pi}/command-post/operator-targets/<sha>.json`, `selected.json` | `extensions/cp-bridge/index.ts` | the operator session's target selector (the only thing left in the retired managed home) | M | code in the operator session |
| `~/.pi/agent/**` | pi | pi settings, auth, packages | M | pi |
| `~/.pi-lens` (`PI_LENS_HOME`) | env set by `src/worker-packages.ts` | pi-lens logs | M | pi-lens |
| `~/.treehouse/<pool>/<n>/<repo>/` or `$CP_TREEHOUSE_ROOT` | treehouse, via `src/leases.ts` | **worker worktrees** | M | treehouse; each worker only inside its own lease |
| `~/.local/bin`, installers | `src/install-tools.ts` via `scripts/install-tools.ts` | host tools | M | third-party, operator-initiated |
| `${XDG_CONFIG_HOME:-~/.config}/systemd/user/cp-daemon.service` | `src/service/install.ts` (rendered by `src/service/units.ts`; the systemd backend only) | the thin unit that runs cp-daemon (`docs/service.md`). The legacy `cp-parent`/`cp-view`/`cp-health`/`cp-update` units are removed by the migration (`daemon-backend.ts`); a generated `cp-operator.service`/`cp-operator-resume.service` an older install wrote is removed, never stopped, by the install (on a legacy home: by the migration at its success) (cp-rrye: Start in tmux runs tmux directly) | M | the install only; a changed unit is replaced only with `--force` |
| `~/.local/bin/cp-operator` | `src/service/install.ts` | the generated operator wrapper (`CP_HOME`, multi mode, the service viewer, the pinned `CP_PARENT_MODEL`/`CP_OPERATOR_MODEL`) | M | the install only; same `--force` rule |
| `${XDG_CONFIG_HOME:-~/.config}/pi-command-post/gateway.env` (0600, dir 0700) | `src/service/gateway.ts` (`cp-install --gateway-key-file`, atomic replace) | the optional gateway admin key, `CP_GATEWAY_ADMIN_KEY=<key>`; read by the parent host (`src/gateway-key.ts`), never by a unit or a worker; kept by `--uninstall` | M | the install; the operator |
| `/tmp/cp-dashboard-uploads/<yyyymmdd>/<24 hex>.<ext>` (dirs 0700, files 0600) or `$CP_UPLOAD_ROOT` | `src/viewer/uploads.ts`, via `POST /api/operator/upload` (`src/viewer/operator-upload-api.ts`) | composer image and text attachments, read back by the operator session's bridge; swept after 7 days, capped at 256 MiB (`docs/contracts.md` § Image attachments) | T | the viewer only; `rm -rf` is safe at any time |

### Temp and shell redirections

| Path | Writer | What | Class | Who may write |
|---|---|---|---|---|
| `$TMPDIR/cp-hermetic-pi-home-*` | `tests/harness/hermetic-env.ts` (removed on exit) | scratch `PI_HOME` per test process | T | tests |
| `$TMPDIR/cp-hermetic-uploads-*` | `tests/harness/hermetic-env.ts` (removed on exit) | `CP_UPLOAD_ROOT` per test process, so no test reaches `/tmp/cp-dashboard-uploads` | T | tests |
| `$TMPDIR/cp-home-*`, `cp-wt-*`, `cp-bridge-*`, … | `tests/harness/state.ts`; `mkdtempSync(join(tmpdir(), …))` in test files | test homes, repos, worktrees | T | tests |
| `$TMPDIR/cp-pi-probe-*` (0700) | `src/pi-compat-probe.ts` (removed when the probe ends) | the scratch pi home, `CP_HOME` and `TMPDIR` of pi's capability probe (#375: `pi --version`, then the extension load), so the probe never reads or writes the real ones | T | install-tools, doctor, `cp_project add` |
| `cat > "${artifact_path}" <<'EOF'` | `brief-research.md`, `brief-qa.md` (recognized by `src/watch.ts`) | the sanctioned planner/QA write | — | worker |
| commit / PR body file | `brief-ship.md`: written with the `write` tool for `git commit -F` / `gh pr create --body-file`, location not stated | ship worker scratch | — | worker (see Known gaps) |

## Who writes where

- **Implementer:** only inside its leased worktree, plus `report_result`.
- **Planner and QA:** only the artifact heredoc.
- **Reviewers:** only `report_verdict`.
- **Parent:** only through its tools.
- **Operator session:** only in `<home>/.pi-command-post/operator/`, `state/task-files/` and exactly `data/standing-orders.md`, plus `cp_parent`. Enforced: the bridge's `tool_call` hook refuses any other `write`/`edit`, and a bash sleep or CI poll loop (`extensions/cp-bridge/index.ts`).
- **Tests:** only in their own `mkdtemp` roots.
- **Nobody** writes ad hoc to `$HOME`, the `/tmp` root, sibling repositories or
  another home.

## Temp

One `mkdtempSync(join(tmpdir(), "cp-<purpose>-"))` root per process, removed
on exit. Never a fixed `/tmp/<name>`. Runtime code uses one: `/tmp/cp-dashboard-uploads`
(composer images), fixed because the viewer and the operator session must find the same files whatever their
`TMPDIR`; it is a store with a sweep, not scratch, and tests override it with `CP_UPLOAD_ROOT`.

## Adding a path

Use a `LAYOUT` field, a `paths.*` helper, or `join(home, LAYOUT.<root>, …)`;
never a literal root. A new location outside the home needs a change to this
page plus an R2 allowlist entry. `tests/structure.test.ts` enforces three
rules over `.ts`/`.tsx`/`.mjs` files, skipping comment lines; every allowlisted
file must still hit, so an allowlist never outlives its reason:

- **R1, literal home root:** `join|resolve(x, "state|data|projects…")` in
  `src/`, `extensions/`, `scripts/` and `tests/`. Allowlisted: a few test files
  that build the old layout on purpose, to prove it is ignored or flagged.
- **R1b, literal runtime dotdir:** `join|resolve(…".pi-command-post"…)` in
  `src/`, `extensions/` and `scripts/`, except `src/contracts/layout.ts` and the
  contracts-free `src/viewer/`.
- **R2, outside the home:** `homedir(` / `tmpdir(` in `src/`, `extensions/` and
  `scripts/`, allowlisted per file. `tests/` follows the temp rule instead.
- **Known limit:** template strings and multi-segment joins are not caught.

## `/doctor` checks

Warn-only; each finding names its fix ([`src/storage.ts`](../src/storage.ts)):

- **`storage.state`:** a regular file at the top of `state/` whose name does
  not end in `.json`, `.jsonl`, `.lock`, `.sock`, `.log` or `.tmp` — operator
  material that belongs in `operator/`.
- **`storage.home`** (multi mode only): in a checkout home, untracked paths
  that `.gitignore` does not cover (`git ls-files --others --exclude-standard
  --directory`); in a home without `.git`, any top-level entry other than
  `.pi-command-post/`, `.gitignore` and `operator-targets/` — or, in
  a flat standard home, other than the layout's own top-level entries,
  `collaboration-version.json`, `before-collaboration-v1/`, `settings.json`,
  `app/` and `operator-targets/`. A leftover
  top-level `data/`, `state/` or `projects/` in a nested home shows up here;
  any other entry is listed for review and kept (nothing moves or deletes it).
- **`storage.alias`** (multi mode only): a flat-named home whose parent is
  itself a home (`enclosingHome`: a `.gitignore` or
  `.git/info/exclude` listing `.pi-command-post/`) — the session was pointed
  (by `CP_HOME`, a setting or a launch directory) at another home's runtime root.
- **`storage.handoffs_dir`:** `data/operator.json` is not valid JSON, or its
  `handoffs_dir` is outside the home.
- **`storage.retired_integration`:** `data/trackers.json` or
  `state/tracker-sync.json` exists (existence only, never parsed): "Retired
  integration state is present and ignored. Native jobs and history remain
  available; automatic intake and write-back are disabled." Fix: keep the files
  for your records; ask the operator to configure any external workflow
  explicitly in home standing orders.
- Otherwise one `storage` ok.

## Retired integration state

An existing home may still hold `data/trackers.json`, `state/tracker-sync.json`
and `state/tracker-tasks/` from a retired integration, and other tools'
directories beside the runtime root. Nothing in command-post reads, moves or
deletes them; native jobs and their history are unaffected. `/doctor`'s
`storage.retired_integration` names the two files by existence only (it never
parses them), and `storage.home` lists any other top-level directory for review.
No external workflow runs unless the operator configures it in home standing orders.

A nested home is recognized only by a `.gitignore` or `.git/info/exclude`
listing `.pi-command-post/` (or by `CP_HOME`). A home that had no such marker
should add the `.pi-command-post/` ignore line, with the parent stopped, before
upgrading.

## Moving an old multi home

A multi home from before cp-u3i2 kept `data/`, `state/` and `projects/` at the
top level. There is no compatibility read, no fallback and no shipped
migration: the operator moves such a home once, by hand, drained and with the
parent and viewer stopped. `storage.home` flags a home that has not moved.

## Known gaps

1. **Test `/tmp` litter.** Test roots are not always removed, and leaked
   `tests/fixtures/fake-parent.mjs --mode rpc` processes have been seen.
2. **Worker scratch.** `brief-ship.md` names no location for the commit/PR body
   file, and ship and research workers have written ad hoc `/tmp` files (logs,
   scripts) that no brief sanctions.
3. **Stale operator targets.** `operator-targets/<sha>.json` files are never
   pruned.
4. ~~**Managed-home path doubling.**~~ Closed (cp-daemon v1 P1): an installed
   package now uses the flat standard home `~/.pi-command-post`, and the
   managed `~/.pi/command-post` holds only `operator-targets/`.
5. **Raw bash output in the run log.** `RunRecorder.pi` (`src/run-artifacts.ts`)
   logs pi's `tool_execution_update` events verbatim, and their `partialResult`
   is bash output from *before* the worker-reporter `tool_result` hook redacts
   token shapes; pi's own `$TMPDIR/pi-bash-*.log` (output over 50 KB/2000
   lines) is raw too. The model context and the pi session transcript get the
   redacted text. Whether to stop logging `partialResult` is an open decision.
