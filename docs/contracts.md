# pi-command-post — contracts

Binding contracts for every task from T2 onward. Schemas live in
[`src/contracts.ts`](../src/contracts.ts) as typebox; `src/contracts.ts` is a
re-export barrel over one module per contract in `src/contracts/`; import from
the barrel. A contract change updates `tests/golden/contracts-exports.txt`
(`CP_UPDATE_GOLDEN=1`). This file explains the
*why*, the invariants that are not expressible in JSON Schema, and the file
layout. **Where prose and code disagree, the code wins** — that is the point of
moving policy out of AGENTS.md.

Schema version: `SCHEMA_VERSION = 1`. Every persisted file carries
`schema_version`; readers reject unknown majors rather than guessing.

## Table of contents

- [Directory layout](#directory-layout)
- [Modes](#modes)
- [Atomicity and ownership](#atomicity-and-ownership)
- [Envelope (`report_result`)](#envelope-report_result)
- [Fleet state](#fleet-state)
  - [Wake-up staleness](#wake-up-staleness)
  - [State transitions and wake-ups](#state-transitions-and-wake-ups)
  - [The CI/PR watch](#the-cipr-watch)
  - [Headless parent (RPC / CP_HEADLESS)](#headless-parent-rpc--cp_headless)
- [Run artifacts: events and status projection](#run-artifacts-events-and-status-projection)
- [Worker profiles and briefs](#worker-profiles-and-briefs)
- [Trust policy](#trust-policy)
- [Gate verdict](#gate-verdict)
- [Project registry](#project-registry)
- [Dispatch (`cp_dispatch`)](#dispatch-cp_dispatch)
- [Preflight (`cp_check`)](#preflight-cp_check)
- [Teardown (`cp_teardown`)](#teardown-cp_teardown)
- [Integration (`cp_integrate`)](#integration-cp_integrate-cp-uug)
- [Artifacts and parent context guards](#artifacts-and-parent-context-guards)
- [Ops jobs (remote-host work)](#ops-jobs-remote-host-work)
- [Q&A answers (`delivery:answer`)](#qa-answers-deliveryanswer)
- [Pipeline and checkpoint](#pipeline-and-checkpoint)
- [Escalation](#escalation-one-schema-for-ask-the-human)
- [Research quality pass](#research-quality-pass)
- [Operator questions](#operator-questions)
- [Conversation revise / planner question reach the live planner](#conversation-revise--planner-question-reach-the-live-planner)
- [Awaiting you](#awaiting-you)
  - [One decision is one question](#one-decision-is-one-question)
  - [One surface at a time](#one-surface-at-a-time)
  - [The merge ask](#the-merge-ask)
  - [The decide overlay is retired](#the-decide-overlay-is-retired)
  - [The decision details pane](#the-decision-details-pane)
- [Web Push](#web-push)
- [Dashboard control](#dashboard-control)
- [Channel gateway (phase 1)](#channel-gateway-phase-1)
- [Status view](#status-view)
- [Watch](#watch)
- [Doctor](#doctor)
- [Memory](#memory)
- [Curation, autonomous](#curation-autonomous)
- [Leases](#leases)
- [Ledger](#ledger)
- [Routing config](#routing-config)
- [Gate config](#gate-config)
- [Settings catalog](#settings-catalog)
- [Budgets and failure taxonomy](#budgets-and-failure-taxonomy)
- [Delivery receipts](#delivery-receipts)
  - [A promoted brief may replace the frozen task](#a-promoted-brief-may-replace-the-frozen-task)
- [Envelope supersession](#envelope-supersession)
- [Envelope correction](#envelope-correction)
- [Identifiers and timestamps](#identifiers-and-timestamps)
  - [Job id (renamed from the legacy id)](#job-id-renamed-from-the-legacy-id)

## Directory layout

Everything below is relative to the **command post home**: the standard home
`~/.pi-command-post`, a source checkout, or `CP_HOME`; single-project mode was removed, see
[Modes](#modes). Every home-local file lives
under the one runtime root (cp-u3i2; see
[storage.md](storage.md) for the full inventory and who may write where): the
standard home is its own runtime root, any other home keeps it in a gitignored
`<home>/.pi-command-post/`. In this document `data/…`, `state/…` and `projects/…` mean
`<runtime root>/data/…` and so on.

```
defaults/routing.default.json  shipped default rubric template (tracked; cp-default-rubric)
<runtime root>/             the one runtime root (the standard home itself, else <home>/.pi-command-post/, gitignored)
  jobs.json               the job ledger: every job, its labels, blockers, comments (spec 2026-09-04)
  settings.json           mode preference, operator-written, read-only (multi|auto; single refused)
  data/                   operator + policy data
    projects.json         project registry (T10)
    routing.json          model routing config (T13); copy-once from defaults/routing.default.json
    capacity.json         optional admin capacity endpoint (no key; ignored locally)
    gate.json             gate reviewer config (cp-gate-timeout)
    budgets.json          budget config (T18)
    mandate-defaults.json home-level mandate defaults, scaffolded once (autonomy-programme-cur.2.5)
    learnings.md          curated memory (T26)
    candidates.md         append-only capture (T26)
    archive.md            cold tier (T26)
    push/config.json      Web Push origin, subject and VAPID public key (npm run push:init)
    push/vapid.key        Web Push signing key, 0600, never printed
    push/subscriptions/<id>.json  one subscribed device each, 0600
    dashboard-control.json  optional: {"enabled": false} turns dashboard control off (absent is on)
  projects/<name>/        one canonical clone per project
  operator/               the operator session's workspace: tasks/ handoffs/ reports/<topic>/ scratch/
  state/                  runtime truth
    fleet.json            the fleet: one record per in-flight job
    ci-watch.json         what the CI/PR watch has observed and announced (cp-e2d)
    foreign-ci-watch.json what the foreign-PR CI watch has observed and announced (cp-wlhu S5)
    ci-reruns.json        one infra-only CI rerun claimed per job + head (unload-parent PR2)
    armed-dispatches.json  cp_dispatch requests waiting for their blockers to land (unload-parent PR2)
    main-ci.json          per-project red-main latch; pauses cp_integrate (k52)
    main-ci-fix.json      the parent's designated fix PR per red latch
    next-snapshot.json    the last cp_next answer, read by the viewer's "Lined up" strip (#323)
    answer-cards.json     answer cards the operator is owed, and the ones shown (cp-6lg7)
    status-block-shipped.json  Shipped rows already reported, per session (cp-b5eg)
    runs/<job-id>/
      brief.md            the exact brief that was sent
      events.jsonl        append-only tee of everything observed
      status.json         projection of events.jsonl (the read surface)
      envelope.json       the accepted envelope (idempotent)
      gate-<attempt>.json the parent's post-policy gate decision, one per attempt
      gate-<attempt>/     that attempt's reviewer run (events, status, verdict.json)
        pending.json      a reviewer is running (spec 2026-09-05)
        review/artifact.md  the reviewer's whole world: a copy of the artifact
      review-<attempt>/   one diff-review attempt's reviewer run
        pending.json      a reviewer is running (spec 2026-09-05)
        verdict-unacked.json  its sent cp-verdict, until the parent's context shows it (also under gate-<attempt>/)
      quality.json        the opt-in pre-gate panel's report (T22)
      quality-<slot>/     one voter's run (events, status, verdict)
      quality-panel/pending.json  the panel is running (spec 2026-09-05)
    artifacts/<job-id>/
      report.md           research artifact body — the parent NEVER reads this
    pipelines/<research-id>.json   the two-job link and its state (T21)
    checkpoints/<job-id>.json       journaled human authorization (T21)
    mandates/<id>.json              operator-issued bounded authority
    escalations.json                structured ask-the-human records (autonomy-programme-cur.2.3)
    push-deliveries.json            Web Push delivery ledger, once per id (Pier 1.1)
    device-notification-deliveries.json  pairing-alert delivery ledger, per event and recipient (remote dashboard PR 1d)
    device-notify.lock              the pairing-alert sender's one-per-home lease {pid, started_at}, 0600 (remote dashboard PR 2)
    tunnel-runtime.json             cloudflared controller state: binding {generation, origin}, revision, state, owned pid, 0600 (remote dashboard PR 2c)
    operator/dashboard.{json,sock}  dashboard-control record and socket, 0600 (the operator session's)
    operator/dashboard.jsonl        dashboard-control audit journal, append-only, 0600
    operator/relaunch.json          Restart session marker {version, id, pid, session_file, at, fresh?}, 0600; written by the bridge, taken by cp-operator
```

`.pi-command-post/` is never committed or pushed
(`NEVER_COMMIT_PATHS`; enforced by the T19 guard, not by good manners); see
[storage.md](storage.md).

### USER.md — optional machine-local operator context

`USER.md` lives at the repo root beside `AGENTS.md`. It is **optional**, it is
**never versioned** (`/USER.md` in `.gitignore`), and
[`src/user-context.ts`](../src/user-context.ts) is read-only: there is no path
in this package that creates, overwrites, stages or deletes it — `scaffoldHome`
deliberately leaves it alone, so an operator's file is only ever the operator's.

| | |
|---|---|
| absent (the normal case) | `readUserContext`/`userContextDigest` return `undefined`; session start loads nothing and says nothing — behaviour identical to before the file existed |
| present | loaded at `session_start` as a `cp-user-context` message (`display: false`, `triggerTurn: false` — the same background delivery memory uses), trimmed and capped at `USER_CONTEXT_MAX_CHARS` (8000) with a truncation note |
| empty or unreadable | treated as absent; optional context that fails to load is never an error a session hears about |

**Precedence is one-way and stated in the payload itself.** The digest's first
lines say that `AGENTS.md` and this document remain binding and that `USER.md`
may only *add* local preferences and environment facts — it can never weaken a
safety, review, authorization or delivery rule. Authorization is delegated only
through the mandate store (`cp_mandate` / `state/mandates/`), never by free
prose in `USER.md`. Shipping the precedence with the content is the mechanism:
the file can never reach a parent as an unqualified instruction, and truncation
cannot cost it — the cap applies to the file's text and the header is composed
around the already-shortened body.

**It resolves under `PACKAGE_ROOT`, not the home — deliberately.** Every other
path in this package keys off the home (`CP_HOME`, else the standard home `~/.pi-command-post`);
`USER.md` does not, because it is defined by what it sits *beside*. `AGENTS.md`
is a repo file that ships in this package, and a standard home contains no
`AGENTS.md` at all, so on any home that is not the checkout "beside `AGENTS.md`"
and "under the home" are different places. `AGENTS.md` tells every parent that the
`USER.md` at this repo's root loads itself (never `read` or `ls` it); if the loader read the home's copy instead, the
sentence a model follows and the file the extension loads would be two different
files. A `USER.md` in a home directory is therefore not read, and
`tests/e2e/configuration.test.ts` (P16-user-context) exercises `root !== home` rather than collapsing the
two. The home's guarantees are not needed here in any case: this is context, not
state, and nothing writes it.

The call site is `deliverUserContext` in `extensions/command-post/index.ts` — a
function rather than inline `session_start` code so that both halves of the
contract (absent → no message at all; present → exactly one, with that
`customType`/`display`/`deliverAs`) are tested, not just described.

Path construction goes through `paths.*` in `src/contracts.ts`. Those helpers
reject any job id that is not `^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$`, which is also
the traversal guard: a job id can never contain `/`, `.` or `..`.

## Atomicity and ownership

| File | Writer | Discipline |
|---|---|---|
| `state/fleet.json` | parent extension only, one process | read-modify-write under an in-process mutation queue, then `write tmp → fsync → rename` |
| `state/runs/<id>/events.jsonl` | the run's manager (parent) | append-only, one JSON object per LF line, never rewritten, never truncated |
| `state/runs/<id>/status.json` | the run's manager | full-file atomic replace (tmp + rename) after each applied event batch |
| `state/runs/<id>/envelope.json` | the **worker** (worker-reporter) | write-once **per generation**; an identical re-report is a no-op, a contradicting one is refused, and a promote reopens the slot by archiving it |
| `state/runs/<id>/envelope-superseded-<n>.json` | the **parent** (`src/supersede.ts`) | generation `n`, moved aside so the slot can be reopened; never rewritten, never deleted |
| `state/runs/<id>/envelope-rejected.json` | the **worker** (worker-reporter) | written once when repair attempts are exhausted |
| `state/runs/<id>/gate-<n>/verdict.json` | the **gate-reviewer worker** of attempt `n` | same write-once rules; a control message, not an artifact body |
| `state/runs/<id>/gate-<n>/verdict-rejected.json` | the **gate-reviewer worker** | written once when verdict repair is exhausted (parent reads it as `cause: operational`) |
| `state/runs/<id>/gate-<n>/verdict-raw.json` | the **gate-reviewer worker** | written beside `verdict.json` only when a reason/revision had to be clamped; holds the reviewer's unabridged payload |
| `state/runs/<id>/gate-<n>.json` | the gate module (parent) | the post-policy decision; written once per attempt |
| `state/artifacts/<id>/*` | worker (writes), parent (moves/deletes only) | parent may stat, move and delete; it may never read the body |
| `state/answer-cards.json` | parent extension only (`src/answer-delivery.ts`) | synchronous read-modify-write + atomic replace; queued at intake, marked delivered only after a surface took the card (cp-6lg7) |

Rules:

1. **Single writer.** Exactly one parent process owns `state/`. Concurrency
   inside that process is serialized (pi's `withFileMutationQueue`), not by
   lock files. Two parents on one home is unsupported and detectable (pid
   liveness on reconcile). Except the service-owned `state/health.json`
   (cp-health, run by cp-daemon, a oneshot) and `state/update.json` (cp-update, run by cp-daemon), and the
   viewer's `O_APPEND` lines in `state/operator/{dashboard,inbox}.jsonl`
   (cp-daemon v1 P3) and the viewer's `request` lines in
   `state/schedule-control.jsonl` (cp-hhuf P6).
2. **Facts only.** Nothing in `state/` may be written from an inference. A
   worker is dead when its child close was observed; a job reported when a
   valid envelope was accepted.
3. **Crash safety.** `events.jsonl` is the log; `status.json` is a cache. If
   they disagree, the log wins and the projection is rebuilt from it.
4. **LF framing.** Both the RPC transport and `events.jsonl` use strict LF
   JSONL. Never `node:readline` (it splits on U+2028/U+2029, which are legal
   inside JSON strings).

## Envelope (`report_result`)

The only way a worker finishes a job. No prose envelope, no mail parsing.
Schema: `EnvelopeSchema`; full contract: `validateEnvelope(value, ctx)`.

```jsonc
{
  "job_id": "cp-t14-dispatch-abc",
  "kind": "ship",                    // ship | research
  "status": "done",                  // done | blocked
  "summary": "Added retry ladder; local suite green on the rebased tree.",  // <= 3 lines, no CI claim required
  "pr_url": "https://github.com/org/repo/pull/42",      // delivery:pr ship
  "branch": "cp-t14-dispatch-abc",
  "head_sha": "9f1c2e3a4b5c6d7e8f90a1b2c3d4e5f60718293a", // ship: the commit the worker pushed; the parent verifies CI against it
  "base_sha": "2046b5780e2c4a1a2b3c4d5e6f7a8b9c0d1e2f3a", // ship: the origin/<base> sha rebased onto (optional but recommended)
  "artifact_path": "/abs/path/report.md",               // research
  "blockers": ["migration needs owner sign-off"],       // status: blocked
  "self_assessment": {                                  // research
    "confidence": "high", "scope": "M",
    "blocking_unknowns": false, "destructive_scope": false
  }
}
```

Cross-field policy (all fail-closed, all in code):

- **Identity** — `job_id` and `kind` must equal the dispatch record. A worker
  cannot report for another job.
- **Summary is a headline** — at most 3 lines, no code fences, no markdown
  headings. This is the ported HARD RULE ("the findings body NEVER goes into
  mail"), now mechanical: a body-shaped summary is rejected and the worker is
  told to put it in the artifact.
- **research/done** requires `artifact_path`, absolute, and **outside the
  worktree** (that is why research keeps a clean tree). research may never
  carry `pr_url`.
- **ship/done** requires `branch`; `delivery:pr` additionally requires an
  https `pr_url`. It must carry `head_sha`: the HEAD of its own worktree
  (`git rev-parse HEAD`), pushed. The worker reporter enforces this before
  filing (`headShaErrors`, repairable): a missing `head_sha`, or one that is not
  the worktree's HEAD, is rejected with the observed sha. `validateEnvelope` and
  intake still accept a stored envelope without it, so envelopes filed before
  this rule stay valid. It should also carry
  `base_sha` (the `origin/<base>` it rebased onto,
  where `<base>` is the repository's resolved base branch), so
  the run is self-describing: the parent verifies CI against exactly that head,
  on exactly that base. Intake resolves that url from gh rather than trusting it, and
  corrects or refuses a mismatch (see §Envelope intake).
- **A ship envelope never has to claim CI (cp-kzc).** An envelope carrying
  `head_sha` and saying nothing whatsoever about CI is **complete**; its silence
  is not an incomplete job and is never a reason to promote the worker for a
  restatement. The parent already re-verifies CI itself before every merge
  (ancestry contains the tip; the run's `headSha` equals the pushed head), so a
  worker waiting for CI duplicates a check the parent redoes and does not take
  on the worker's word. Requiring a green claim here is precisely what pushed
  workers into `sleep N; gh run list` inside a tool call.
- **blocked** requires at least one blocker. A planner (`kind: research`, not
  `delivery: answer`) sends objects, at most `PLANNER_BLOCKER_MAX_ITEMS` (3):
  `question`, `why`, `options` (each one line), `recommended` (one of those
  options), `assume_if_unanswered`. A fence, a heading, or a second line is
  body-shaped and rejected like a body-shaped summary. An implementer or a Q&A
  worker still sends strings. After `PLANNER_BLOCKED_ROUND_CAP` (2) blocked
  rounds on one job, the next blocked planner envelope is escalated
  (`loop_exhausted`) instead of being left for the parent to answer.
  A blocked ship `delivery:pr` envelope is accepted and held like any other,
  but `cp_integrate` never merges while it is the live report (N3).

### One terminating tool per role

**The role that plans is `planner`** (Phase 7/D5). It was called `researcher`
until the name and the job stopped matching: the brief produces an
implementation plan, the gate scores that plan against the implementation-plan
rubric (§The rubric is the implementation-plan rubric), and the ask-the-operator
rule already read "a planner may ask". Nothing about the role's behaviour
changed with the word.

The old word survives only on disk, and only inbound: `LEGACY_ROLE_ALIASES` maps
`researcher → planner` and `normalizeLegacyRoles` — one function, called from
`validateFleetFile`, `validateRunStatus`, `validateQuestionRecord` and the
routing-config loader — rewrites it as the file is parsed, so a home that ran
the pre-rename build keeps loading its `state/fleet.json`, its run status
projections, its `questions.jsonl` lines and a `data/routing.json` rubric row
written against the old role. It only ever touches a property literally named
`role` whose value is the retired word, never prose that mentions it, and
`planner` is the only thing ever written back.

| role | terminating tool | record |
|---|---|---|
| planner, implementer | `report_result` | `envelope.json` |
| gate-reviewer | `report_verdict` | `gate-<attempt>/verdict.json` |

Never both (`TERMINATING_TOOL_BY_ROLE`, enforced at profile validation and at
spawn). An implementer cannot emit a verdict; a reviewer cannot emit a job
envelope. What a worker is not offered, it cannot call.

A reviewer needs no `blocked` path: an artifact it cannot score **is**
`verdict: escalate` with the reason.

`report_verdict` carries observation only — `{job_id, verdict, flags, reasons,
revisions?}` (`GateReviewSchema`). The reviewer never decides `cause`, never
applies flags-force-escalate and never counts revise attempts: that is parent
policy (T20). Cross-field rules: `revisions` are required on `revise` and
forbidden otherwise, and `job_id` must match the job under review.

**An over-long reason is clamped, not rejected.** pi validates a tool's
`parameters` before `execute()` runs, so a 450-char reason used to fail the
call outside this extension entirely — a complete finding thrown away, and a
whole extra reviewer turn to restate it shorter. `report_verdict` therefore
*advertises* a lenient item bound (`GATE_REVIEW_LENIENT_ITEM_MAX`, 2000) and
its `validate` hard-cuts each `reasons`/`revisions` item to the contract's
`maxLength: 400`, ending it in `…`, before checking the clamped payload against
`GateReviewSchema` and the cross-field rules as before. Whenever anything was
cut, the reviewer's unabridged payload is written to
`state/runs/<id>/gate-<n>/verdict-raw.json` next to the record and the tool's
success text names that path — the same degrade-rather-than-discard choice the
parent's decided verdict already makes (`capPayload` + `gate-<n>-raw.json`,
cp-yg2), so a clamped verdict is never the only copy. Nothing else is relaxed:
the item count, the non-empty `reasons`, the closed object and the lenient bound
itself all still reject, because past 2000 chars it is an artifact body rather
than a long finding. `revisions` on a non-`revise` verdict also still rejects —
that is semantics, one cheap repair, and silently dropping findings is worse
than one retry. `report_result.summary` gets no such treatment: an over-long
summary is usually a findings body leaking into the envelope, which must be
refused rather than shortened.

### Bounded repair, and what it actually covers

pi validates tool arguments against the typebox schema **before** `execute()`
runs, so pure shape errors (missing field, wrong type, empty required array)
are rejected by pi with its own message and never reach our loop. Our bounded
repair therefore covers **cross-field and local policy**: identity mismatch,
body-shaped summary, missing artifact, dirty research tree, revisions on a
non-revise verdict.

Rejection is not failure: the validator returns model-facing strings
(`path: what to fix`) and the worker retries up to
`ENVELOPE_REPAIR_MAX_ATTEMPTS` (bounded repair, pi-dynamic-workflows pattern).
After the cap the worker writes `envelope-rejected.json`, terminates its run,
and the job is an `envelope_invalid` failure the operator sees.

The worker also runs the checks only it can run before accepting a report
(`localChecks`): the research artifact must exist, be non-empty, and match the
predeclared path, a research worktree must be clean
(`git status --porcelain` empty), and a `done` report's `head_sha` must be HEAD of
the worker's own worktree (required for ship; checked with `git rev-parse HEAD`,
failing closed if git cannot answer). Failing those is repairable, so the model can
fix the tree, copy the observed sha, or report `blocked` instead.

### Ship worker final step: merge the base, run focused checks, push, report the head sha

Every `ship` job **must** follow this final sequence before calling `report_result`.
It replaces stale-base green runs (a worker reported green, the base moved, the
PR merged red). Evidence from live runs: PRs #15–22 landed green locally and
went stale or conflicted by merge time; three needed re-dispatch, one took five
rebases across a day.

**Merge `origin/<base>` — the base branch the brief names, resolved per
repository from `origin/HEAD` and `main` only when that is what it resolves to —
re-run typecheck and the touched tests locally, push, report the pushed head sha — and stop.** In
detail:

1. `git fetch origin` — ensure you have the latest base.
2. `git merge origin/<base>` — bring the current base into your branch. Never a
   rebase: the branch only moves forward (cp-c1ur N6), so step 4 is a plain push.
   - **If there are conflicts:** resolve them so **both sides survive**. Never
     weaken a test or delete code to make a conflict go away. If you cannot
     resolve both sides (the right resolution is unclear), `git merge --abort` and
     report `blocked` with the exact conflict and the resolution you tried — the
     operator will take it from there.
3. Run `npm run typecheck` and only the touched test files
   (`npm run test:one -- tests/<x>.test.ts`) on the merged tree — never the full
   `npm test` locally; CI (`.github/workflows/ci.yml`) runs the full suite once on
   the pushed head. That focused run on the merged base is the evidence the worker owes.
4. A plain `git push` — never a force push.
5. `git rev-parse HEAD` → `head_sha`, `git rev-parse origin/<base>` → `base_sha`.
   Call `report_result` with both. **The job ends here.**

#### The worker never rewrites its branch's history

`src/worker-history-guard.ts`, wired into the worker's `bash` hook, refuses
`git rebase` (only `--abort` passes, to leave a rebase already in progress),
`git pull` with a rebase (`--rebase[=…]`, `-r`, a bundled `-vr`, or a `-c pull.rebase=true`
/ `-c branch.<b>.rebase=…` config; `--no-rebase` and `--rebase=false` pass), every
forced push (`-f`, a bundled short flag carrying `f` such as `-uf`/`-fu`, `--force`,
`--force-with-lease`, a `+ref` refspec) and
`git reset --hard` onto a remote-tracking ref (`origin/…`, `refs/remotes/…`,
`@{u}`, `FETCH_HEAD`). The refusal names the merge alternative:
`git fetch origin && git merge origin/<branch>` if origin moved, `git merge origin/<base>`, a plain `git push`.
The reset rule is a parse, not a read of "is origin ahead": the usual shape is
`git fetch origin && git reset --hard origin/<branch>`, where the guard runs before
the fetch and the tracking ref it could read is still stale. Adopting origin's
history over local commits is refused whatever the counts; `git reset --hard` with
no ref or a local one (`HEAD~1`) is untouched. The merge from a `gh pr update-branch
--rebase` origin carries the same changes on both sides, so it normally merges
cleanly. `cp_integrate` squash-merges, so merge commits never reach the base.

`head_sha` and `base_sha` make the run self-describing: the parent knows exactly
which commit, on exactly which base, CI is read for before merging.

#### The worker never waits for CI

No sleeping, no polling, no `--watch`, at any (role, scope, risk) — the ship
brief says it for every rendering. The reason is not politeness about turn time:

- the parent **already** re-verifies CI before every merge, against the reported
  head sha, and does not take a worker's green claim as evidence;
- so a worker that waits duplicates that check, holds its lease, and burns its
  own turn to produce a fact the parent discards.

A single **non-blocking** snapshot is still allowed (`gh run list --branch
<branch> --limit 3 --json conclusion,status,headSha,workflowName`); whatever it
says — queued, in progress, no runs at all — the worker reports and stops. It is
one per worker process (`ciStatusQuery`): a second `gh run list|view`,
`gh pr checks` or check-runs call is refused with a pointer to `report_result`.
Failure logs (`gh run view <id> --log` / `--log-failed`) are not status and stay
allowed. If CI comes back red afterwards, the parent promotes the held worker or
re-dispatches; that is cheaper than a worker asleep in a tool call.

**Enforcement, because wording already failed here once.** PR #39 fixed this as
brief guidance and lost to the next brief that asked for a green confirmation,
while two live workers sat in `sleep 270; gh run list …`. So the rule is code:
`detectCiWait` (`src/ci-wait.ts`) classifies a bash command, and the
`worker-reporter` extension **blocks** the call at the tool-call boundary — the
same hook that blocks parent-only tools — with a refusal that names the
sanctioned path. Three shapes are refused and nothing else:

| shape | example |
|---|---|
| `sleep_then_poll` | `sleep 270; gh run list --branch b --json conclusion,status,headSha` |
| `poll_loop` | `while true; do gh pr checks 42; sleep 30; done` |
| `blocking_watch` | `gh run watch <id>`, `gh pr checks 42 --watch` |

What is **not** refused, deliberately — over-blocking would be the worse defect:
a long-running command with no CI query (`npm test`, a build, a big rebase); a
bare `sleep 5`; a single non-blocking `gh run list`; and any of these words
inside a quoted string (`grep "sleep 270; gh run list" …`), because the `sleep`
must be in command position (start of command, or after `;`, `&&`, `||`, `|`,
`(`, a newline, `do`, `then`); a wrapper prefix (`timeout 1500`, `env`, `time`, `nice`, `nohup`, `command`,
`stdbuf`) keeps the wrapped command in command position.
The refusal text itself sends the worker to `npm run typecheck` and `npm run test:one -- tests/<x>.test.ts`
(never `npm test`), and `detectCiWait` still does not classify `npm test` as a wait.
A worker `bash` call that copies the host `auth.json` (`cp ~/.pi/agent/auth.json …`, or a
`for f in auth.json …; do cp ~/.pi/agent/$f` loop) is refused by `src/worker-credential-guard.ts`
under the same command-position and heredoc rule; only `models.json` may be copied.
The same module refuses a bulk `cp`/`rsync` of a command-post home — its root, `state/`,
`data/`, `state/sessions` or all of `state/runs` (an `--exclude` or a glob does not make it
smaller); one named `state/runs/<id>/` and single files stay allowed — and `gh auth status`/
`gh auth token`, which print the stored token (`gh api user --jq .login` is the login check).
`detectCredentialSearch` (N5) refuses a command-position `grep`/`rg`/`find`/… with a home root or a credential dotdir
(`~/.pi`, `~/.config`, `~/.pi-command-post`, `~/.ssh`, …) as an operand and a key-shaped word (an upper-case
`*_KEY`/`*TOKEN`/`*SECRET` name, `.env`, `auth.json`, `api_key`, or a raw key prefix `sk-`/`ghp_`/`github_pat_` at a word
start); a worktree search passes. A credential comes only from
the env var or file the task names (brief-ship *Agent isolation*); unset or unnamed, the worker reports `blocked`.
Bash tool results pass through `redactGithubTokens` in the worker-reporter `tool_result` hook,
so a GitHub token shape reaches the model and the pi session transcript only as `[REDACTED]`;
the run log's streamed `tool_execution_update` is not covered (docs/storage.md Known gaps).
`src/worker-host-guard.ts` (wired last in the same `tool_call` hook) refuses a private ssh key, a `.ssh` directory or
a `*.pem` file: a bash word naming a `.ssh` dir (`~/.ssh`, `$HOME/.ssh/`, `.ssh` — so `ls`, `find` and `cd` into it),
a key-type name in any position (`id_rsa`, `id_ed25519`, `id_ecdsa`, `id_dsa`, their `_sk` forms, with any suffix such as
`.bak` or `~` but not `.pub`; a generic `id_*` like `id_token` passes outside `.ssh/` so code work is not refused),
`.ssh/id_*` (not `*.pub`), `.ssh/*.key`, a `.ssh/` glob or
any `*.pem` path, outside heredoc bodies and an `ssh`/`scp`/`sftp` `-i` value, and the same paths as any tool's `path`
input (`read`, `grep`, `find`, `ls`). Every
bash call with `ssh`/`scp`/`sftp`/`rsync` in command position is appended, before it runs, to
`state/runs/<id>/host-audit.jsonl` as `{at, command}` (GitHub-redacted, 500 chars); an append that fails refuses
the call. A floor, not a sandbox: an obfuscated command passes, and the run log stays the backstop.

Why this option and not the alternatives the issue weighed: a per-tool-call
timeout cannot distinguish a 6-minute suite from a 6-minute sleep (the 30-minute
wedge observer is far too coarse to be the control), and a parent-owned "wait
for CI" affordance would institutionalize a wait the parent's own merge check
makes unnecessary. Refusing three named shapes is the one that can be made
precise.

**What that last clause rejects is a *wait*, not a *watcher* (cp-e2d).** The
affordance being refused above is one that lets somebody block: a turn held, a
lease held, a tool call asleep. [The CI/PR watch](#the-cipr-watch) holds
none of those — it is a slow, unref'd interval outside the model's context that
issues two non-blocking REST queries per held PR and emits a message — and it
exists because this rule left a real gap: with no worker waiting and no local
file changing, **nothing told the parent there was anything to verify**, so
green PRs sat unmerged until a human happened to look. The worker CI-wait ban is
unchanged; a test asserts that every command the watcher itself builds passes
`detectCiWait`.

**The prohibition is on *workers*, and scoping it that way weakens nothing**
(cp-uug). `detectCiWait` is wired into one place: the worker-reporter's
`tool_call` hook. It does not run in the parent, and it never has. So when the
parent's own code reads CI — `readCiForHead` for the merge ask
(`src/merge-ask.ts`), the same function for `cp_integrate`'s `ci_green?` step —
that is not an exemption from this rule, it is a different process that the rule
was never about. Two things follow, and both are deliberate:

- **`src/ci-wait.ts` is not edited, not relaxed and not made role-aware.** The
  guard that exists because prose lost once stays exactly as strict, and a test
  pins `detectCiWait("gh run watch 123 --exit-status")` as `blocking_watch`.
- **`cp_integrate` and `cp_merged` are in `WORKER_FORBIDDEN_TOOLS`.** A worker
  holding the integration tool could reach a CI wait *through* it, which is this
  loophole in a different shape. Parent-only is what keeps the scoping honest.

`cp_integrate` itself does not block on CI either: it takes one non-blocking
snapshot and returns `next: "wait"`. A tool call that blocks for the length of a
CI run is indistinguishable from a wedged one, and cp-e2d's watcher above is
what tells the parent when to call again.

### Worker environment contract

Job identity reaches a worker only through the environment, set by dispatch:

| variable | required | meaning |
|---|---|---|
| `CP_JOB_ID` | yes | the job this worker may report for |
| `CP_KIND` | yes | `ship` \| `research` |
| `CP_DELIVERY` | yes | `pr` \| `local` \| `pipeline` |
| `CP_RUN_DIR` | yes | absolute `state/runs/<job-id>` where the envelope or verdict is written |
| `CP_ROLE` | yes | `planner` \| `implementer` \| `gate-reviewer`; decides the terminating tool |
| `CP_WORKTREE` | no | leased worktree (artifact-outside and porcelain checks) |
| `CP_ARTIFACT_PATH` | no | predeclared research artifact path |

A missing or malformed value is a **load failure**: a worker that cannot say
which job it is must not run. Briefs never carry secrets, and the worker's
environment is the only channel for identity.


`self_assessment` is ported from the command-post research envelope
(`confidence`, `scope`, `blocking_unknowns`, `destructive_scope`,
`suggested_implementer_model`); yes/no strings became booleans. The gate
consumes it.

## Fleet state

`state/fleet.json` = `{schema_version, updated_at, jobs: FleetRecord[]}`, keyed
by `job_id` (duplicates are a validation error).

Job phases — policy level, derived from facts:

| phase | meaning | entered by |
|---|---|---|
| `launching` | script job only: record written and ledger claimed before the spawn, no observed pid yet | `cp_dispatch` (script launch) |
| `waiting` | dispatched, no envelope yet | `cp_dispatch` |
| `held` | envelope accepted, worker + lease still alive | envelope intake |
| `done` | torn down: lease returned, worker close observed | `cp_teardown` |
| `failed` | worker died or a failure class was recorded | failure classifier |

`held` requires `reported_at`; `failed` requires a `failure` with a class.
Validation enforces both.

`held` → `waiting` is a legal transition, and the only one that walks a phase
backwards: a promote to a reported job reopens its envelope slot (§[Envelope
supersession](#envelope-supersession)). `reported_at` is
cleared and `supersessions` counts how many times it happened, so the two
invariants above keep holding by construction — a job with no `reported_at` is
never `held`.

T16 amendment: `held` is entered for **every** delivery, not only `pr`. The
phase says "an envelope was accepted and the worker and lease are still here";
what differs is how long that lasts, which intake reports as `next`:
`hold` for `delivery:pr` (until the PR lands) and `teardown` for
`local`/`pipeline` (immediately). The alternative — leaving a reported job in
`waiting` — would make `waiting` mean two different things and break the
"`held` requires `reported_at`" invariant's usefulness.

### Envelope intake

[`src/intake.ts`](../src/intake.ts) reacts to the worker's own event stream
(the `report_result` tool completing, then `agent_settled`) — never to a poll.
It then, in order: re-validates the envelope against the dispatch record (the
worker's word is not evidence), stamps `reported_at` **once per envelope
generation**, moves the job to `held` (a blocked planner envelope stays
`waiting` — the parent answers and `cp_send`s; the gate does not run), records receipts (PR url, artifact) and a
`cp:envelope_received` marker, and calls back with an operator-facing headline.

- **The PR url is resolved, never taken on the worker's word (pi-command-post-fbn).**
  For a completed `ship`/`delivery:pr` envelope, intake asks `gh pr list --head
  <job branch> --state all` in the project's origin repo ([`src/pr-resolve.ts`](../src/pr-resolve.ts)).
  Exactly one PR makes that url canonical and the one the receipt carries — a worker
  url that differs is **corrected** on the intake line and in the run journal
  (`pr_url_corrected`), never silently. No PR on the branch, more than one, or an
  `owner/repo` that contradicts the origin remote **refuses** the envelope, naming the
  branch and the expected `owner/repo`. An unreachable `gh` is not a pass: the url is
  kept only when its `owner/repo` matches the origin remote, and is reported
  **unverified** (`pr_url_unverified`). This is the one place the url is decided — the
  CI/PR watch, `cp_integrate`, `cp_merged` and the status block all read the stored
  receipt.

- **Idempotent.** A second intake of the same generation writes nothing and
  notifies nobody; the fleet file is byte-identical.
- **One delivery, whatever the generation.** Receipts are merged, not appended
  again: a PR is identified by its url and an artifact by its file, so a job
  that reports twice across a supersession still shows one PR receipt. Exactly
  one `reported_at` exists at a time — two envelopes never both count as the
  delivery.
- **Artifacts are stat-and-move.** A research artifact is checked for
  existence and size and copied into `state/artifacts/<job-id>/report.md`. It is
  never read — the parent's no-bodies rule applies to its own code first.
- **Contradictions fail the job.** An envelope naming another job, another
  kind, or breaking a delivery rule is `envelope_invalid`, as is a worker that
  exhausted its repair attempts (`envelope-rejected.json`).
- The accepted headline reaches the parent session as a custom message
  (`pi.sendMessage`, `customType: "cp-envelope"`), which is how the operator's
  session learns about work it did not do. It carries the **generation** and the
  **`reported_at`** of the envelope it describes, so a message can be told apart
  from the job's current state — see
  [Wake-up staleness](#wake-up-staleness).

**`stalled` is retired.** In command-post it meant "idle pane + old dispatch +
no `reported_at`", i.e. a guess about an unobservable pane. With RPC a worker
is `working`, `idle`, or observed-dead; a dead worker is `failed` with a cause.
Nothing is inferred from age.

Other custom messages wake the parent unasked:

- **`cp-wedged`** — a live worker holding a tool call that has emitted nothing
  for `WEDGED_TOOL_CALL_SECONDS`. It reports an unmatched
  `tool_execution_start`, not a phase, and the 30-minute notice kills nothing — see
  [Status view](#status-view) for why an unmatched pair is an
  observation and `stalled` was not. At the per-job wall-clock cap the same
  open call is ended as `wall_clock_exceeded` (`src/bounds.ts`).
- **`cp-answered`** — a human answered an open decision. Same reason, same
  shape: delivery always records the answer in context. The process checks
  `cpNext` once; `wait`, `no_mandate` and `draining` deliver quietly, while
  actions that need the parent still start a turn. See
  [Awaiting you](#awaiting-you) §An answer wakes the parent.
- **`cp-ci`** — CI finished for a held PR's current pushed head, or that PR
  merged or closed. The one fact in this list that no process here produces, so
  the only way to it is a periodic read of the remote. See
  [The CI/PR watch](#the-cipr-watch).
- **`cp-verdict`** — a background reviewer's decision landed (spec
  2026-09-05-async-reviewers): the plan gate, the diff review or the quality
  panel. Stamped with the surface and attempt (and the reviewed head for a diff
  review); stale once that attempt has no decision on disk, a later attempt
  exists, the job is over, or the head moved. See
  [Asynchronous reviewers](#asynchronous-reviewers-pendingjson-cp-verdict).
- **`cp-bound`** — a worker hit its wall-clock or tool-call cap. The job is
  `failed` with a class that names the bound; the worktree is not touched.
- **`cp-death`** — a worker died. Classified failure, disk evidence, next tools.
- **`cp-recovery`** — restart reconciliation listed candidates. One message per
  distinct job set; replayed only if never delivered. A restart after a drain adds
  one `RESTART AFTER DRAIN` notice from `state/drain.json` (see below) and clears it.

**Graceful drain** ([`src/drain.ts`](../src/drain.ts)): `/cp-drain [seconds]` in the
parent, or `cp_parent drain` (`timeout_s`) from the operator session, writes
`state/drain.json` and returns at once — no handler waits, and the parent keeps
processing envelopes. While the file exists, `cp_next` answers `draining`, and every
process start is refused with the drain named (`assertNotDraining`): dispatch (direct
and pipeline), every send except a steer into a busy worker's running turn (prompts,
briefs, follow_ups, and anything to an idle worker), plan gate
and `cp_review` reviewers (including the held-PR continuation's), bounded-recovery
revives (no attempt spent) and, as a backstop, `WorkerManager.spawn`. The
integration hold reads it as a home-wide hold: a merge step already running
finishes, the next one waits. The parent's ordinary tick (the widget refresh, also
run on every envelope, settle and durable wake-up) moves the record once to
`drained` when no worker or reviewer is mid-turn and no merge step runs, or to
`timeout` at the deadline (default 600 s, at most 3600 s), and journals exactly one
`cp-recovery` wake (`DRAIN: drained: safe to restart` or `DRAIN: drain timed out …`
naming the survivors); the bridge relays it to the operator by its durable id. A
failed journal leaves the outcome `reported: false` and is retried on the next tick.
Only the parent-lock owner may start a drain or decide its outcome. A drain already idle
answers `drained` directly and no wake follows. Only a fresh parent's startup
reconcile reports the record (job, phase, lease, head) and removes the file — never
the process that is draining. That startup step runs even when an earlier reconcile
step throws, and the file is removed even when the `RESTART AFTER DRAIN` notice cannot
be journaled (a duplicate id included; the failure goes to stderr). The tick never writes
a drain back that was removed or replaced while its outcome wake was journaling (it re-reads
`started_at` before every write). `cp_parent stop` and `rotate` say whether the parent
was drained, or warn how many live workers they will kill. **Freeze:** `/cp-drain [seconds] freeze`
(`cp_parent drain` with `freeze: true`) starts the drain with cause `freeze`, then steers each
mid-turn implementer (never a reviewer or planner) through the `cp_send` steer path to commit and
push its WIP, skip `report_result` and end its turn; the answer carries one `freeze:` line per busy
key. While a freeze is on disk a settle without an envelope is recorded but never nudged, and the
recorded `jobs[].head` is each job's pushed `origin/<branch>` (else worktree HEAD).
**Cancel:** `/cp-drain cancel`
(the host's `drainCancel` op, used by cp-update on a drain timeout) is owner-only too; it
removes a `draining` or `timeout` record, or a `drained` record an earlier parent left
behind — never the live parent's own `drained` one, the restart already prepared — and
journals one wake `DRAIN: cancelled — … open again` (id `drain:<started>:cancelled`),
after which every gate is open; no manual `rm` of `state/drain.json` is ever needed. `cp_parent drain_cancel`
runs the same cancel from the operator session (no parent console needed). A fresh session clears a record it
did not write as its first step after taking the parent lock (`DrainControl.startup`, before any step that can throw
or return early; reconcile's pass stays the backstop; one stderr line says what was cleared or why not). The start
gates also self-heal: a `drained` record this process did not write is cleared, with one `RESTART AFTER DRAIN` notice,
when it finished before this process started or its auto-update target is the running checkout HEAD — never a
`draining` one, never a record this process wrote.
**Supervisor:** cp-daemon's parent supervisor, after losing its host, stops waiting on a `drained` or `timeout`
record when no update run is in flight (live updater pid in `daemon-runtime.json`, or `state/update.json` phase
not idle unless `held`) and either `finished_at` is over 15 min old or its auto-update `target_sha` is the app
checkout's HEAD. It logs one line saying why and exits 1, so the respawned parent's startup clears the record; the
supervisor never deletes the file. `draining`, a live update run, or an operator stop marker keeps it waiting.
**Drain cause:** the record's optional `cause` is `{reason: "manual"}` for a `/cp-drain` and
`{reason: "auto-update", target_sha}` when cp-daemon's updater drains (`/cp-drain <s> auto-update <sha>`
through the host's `drain` op); a record without it (written before the field) reads as before. The
dispatch refusal, `DRAIN:` notices and `/cp-drain status` (read-only: shows the running drain, starts
nothing) name it, e.g. `auto-update to <sha> in progress, drain timeout <t>; it restarts the parent by
itself, a manual restart does not apply it`.
**Parent control gate** (cp-35d0 S6): a new drain is refused with `PARENT_CONTROL_BUSY`
([`src/parent-diagnostics.ts`](../src/parent-diagnostics.ts)) before any RPC or write while the
bridge runs parent control (compact, rotate, a diagnostic, automatic control) or the parent's
compact hold is on; a cancel is never refused, and a drain already `draining` is returned as is
but cannot finish `drained` while the hold lasts (a timeout names `parent compaction`). cp-update
reads that exact refusal (bare, or as `parent diagnostic /cp-drain failed: …`) as `skipped_busy`
after a best-effort cancel, and a drain gone before `drained` as a retryable `drain_timeout`
naming the drain's answer; neither stops or merges anything, and every other drain error stays
`failed`. It is no cross-process interlock against control that starts after a drain finished.
A cancel also retracts its own drain's undelivered outcome wake (same `started_at`), and at
delivery the durable sweep drops a `drain:<started>:drained|timeout` wake when the live
`state/drain.json` is missing, carries another `started_at`, or is in another state; a
`cancelled` wake is always delivered. Every drain wake names its `started_at` (in its id
and text), so the parent checks the live file and any known cancel before acting on a
notice; a stale one is relayed in one line and never held, deferred or turned into a
worker stop — the drain gate refuses new starts, a notice stops nothing. The operator
relay makes the same check in code (cp-ukqv): the bridge stamps a drain wake's relay with
its durable id (`drainId`), and `recheckRelay` re-reads the live `state/drain.json` at
delivery; when `staleDrainOutcome` names it stale (file gone after a cancel or restart,
another `started_at`, or another state) the operator receives one `stale` line —
`DRAIN: stale notice <id>: <reason>; nothing to act on.` — instead of the restart or
refusal wording of the original.

(`cp-unreported` is a settle-boundary fact rather than a
message type of its own machinery — see
[The settle boundary](#the-settle-boundary-srcsettlets).)

### State transitions and wake-ups

Every change to `failed`, `unreported`, `held`, or an awaiting/checkpoint row
announces itself with a wake-up kind, or is parent-authored (`none`). Policy is
`STATE_WAKEUP_ANNOUNCEMENTS` in [`src/contracts.ts`](../src/contracts.ts).
Death, bound and recovery are journaled in `state/wakeups.json` so a parent
restart replays undelivered ones exactly once.

| event | to | wake-up |
|---|---|---|
| `envelope_accepted` | held | `cp-envelope` |
| `worker_death` | failed | `cp-death` |
| `hard_bound` | failed | `cp-bound` |
| `envelope_invalid` | failed | `cp-death` |
| `budget_exceeded` | failed | `cp-death` |
| `model_call_failed` | failed | `cp-death` |
| `reconcile_unsalvageable` | failed | `cp-recovery` |
| `unreported_recorded` | waiting | `cp-unreported` |
| `wedged_tool_call` | | `cp-wedged` |
| `ci_observation` | | `cp-ci` |
| `review_verdict` | | `cp-verdict` |
| `checkpoint_answered` | | `cp-answered` |
| `awaiting_answered` | | `cp-answered` |
| `deferred_regate` | | `cp-ci` |
| `checkpoint_created` | | none |
| `awaiting_created` | | none |

`origin` is preserved (default `terminal`) so Slack scoping can be added later
without a migration. Nothing reads it today.

### Wake-up staleness

**A wake-up describes the fleet as it is when the parent reads it, or it does
not describe it at all.** [`src/wakeups.ts`](../src/wakeups.ts) owns this, and
it applies to all five unasked messages above.

The defect: a `cp-envelope` was delivered carrying the summary of an envelope a
`cp_send` promote had already archived (`envelope-superseded-1.json`,
`reported_at` cleared, phase back to `waiting`, worker alive mid-rebase). It
read exactly like a fresh report; acting on it meant merging an unrebased PR or
tearing down a worker mid-rebase. Two more of the same shape followed in one
session, including a `cp-envelope` for a job already merged, torn down and
closed. pi's `followUp` queue delivers minutes after the send, so this is a
property of the notification path — not a prompt for more parent diligence.

- **Every wake-up carries a stamp** (`details.cp_wakeup`): kind, `job_id`, the
  envelope `generation`, the `reported_at` it describes, the tool call or
  awaiting ids it names, and `issued_at`. A message for generation N is then
  recognisable once the job is on N+1.
- **The stamp is re-checked against disk twice.** At send time
  (`WakeupNotifier`, which does not send an already-stale wake-up) and at
  **delivery** time (`reviewWakeups`, wired to pi's `context` event — the last
  moment before the message reaches the model). The second check is the load
  bearing one: a send-time check alone would have delivered all three observed
  messages.
- **A superseded wake-up's body does not travel.** The `context` hook drops a
  withheld wake-up from what the model sees (qra); the run journal records why.
  A withheld summary that is still readable is a summary somebody still acts on.
  When that drop would leave the context ending on an assistant message (N9 —
  a provider without assistant prefill answers it with a 400), the hook appends
  one neutral `custom` stand-in (`cp-withheld-tail`, `src/context-tail.ts`): no
  wake-up stamp, no stale body, only "nothing needs doing; end the turn".
  Session history is never mutated.
- **A wake an earlier request carried is never withheld (N2).** The hook runs on
  every provider request; a wake-up that an earlier request in this process
  carried unchanged keeps travelling unchanged, even after its job moved on, so
  the parent never loses a message it already read and the prompt prefix stays
  cacheable (bounded in-memory set, not persisted: a restart re-reviews).
- **A superseded verdict keeps its findings (N2).** A withheld `cp-verdict` whose
  `details.verdict.reasons` is non-empty is replaced, not dropped, by a fixed
  stand-in (`src/withheld-findings.ts`) listing only those reasons, marked
  "verdict and next step withheld; relay only". It is built from the message
  alone, so every request sees the same bytes.
- **One marker per withheld key.** A key the persisted withheld memory already
  held (an earlier context, or before a restart) is not journaled again.
- **Silence is recorded.** Every withheld or rewritten wake-up appends a
  `cp:wakeup_suppressed` marker (kind, generation, `issued_at`, delay, reason,
  the stamp's `keys` (at most 8), and which stage caught it) to the job's run
  log. A jobless `cp-recovery` marker lands in the run log of each listed job
  that has one. Never a body. **A marker is
  not activity**: it records a message the parent declined to send, so it
  advances `event_count` but never `last_activity_at` (see Run artifacts).
  The replay memory (`state/wakeup-replay.json`) keeps the first withhold
  reason (at most `WAKEUP_WITHHELD_REASON_MAX_CHARS`, 300) as the `withheld:`
  value, so a later context says *why* ("already withheld in an earlier
  context: …"); a legacy entry says "original reason not recorded".
- **Age is never evidence of staleness.** Staleness is decided from facts (a
  generation, a `reported_at`, a phase, an open tool call). `WAKEUP_LATE_SECONDS`
  only adds a line saying how late a still-true wake-up was — `stalled` stays
  retired and nothing is inferred from silence.

| kind | stale when |
|---|---|
| `cp-envelope` | the job is on a later generation, nothing is filed for the stamped one, a different `reported_at` is live, or the job is already `done`/`failed` |
| `cp-unreported` | the job has since reported, the slot was reopened, or the job is `done`/`failed` — **unless the stamp's `keys` name the very failure class the record now carries** (cp-0wq7): a stamp that names the class is explaining the current failure, not an old state. A `to: failed` transition itself is journaled as `cp-death` or `cp-bound`, not this kind |
| `cp-wedged` | that tool call ended, the worker is gone, or the job is `done`/`failed` |
| `cp-ci` | the branch's head moved off the sha the message describes, or the job is `done`/`failed`/gone — **not** a reopened generation (a CI fact names one commit, P1/picp-wzq); while a promoted worker has not reported again the message carries a note instead |
| `cp-answered` | **never** for the answer — stamped and annotated, never withheld. A second copy carrying only already-delivered ids is rewritten as a replay (cp-5mgg) |
| `cp-bound` | the job is `done`/`failed` with a different class, or has since reported — **unless** the stamp names the bound class the record now carries |
| `cp-death` | no fleet record (torn down), or the job is `done`/`failed` with a different class |
| `cp-recovery` | every listed job is gone or `done` |

That last row is the one asymmetry, and it is deliberate: an envelope, a wedge
and an unreported settle are claims about a job's current phase, and a phase
moves. An answered decision is a fact about something a human did, which never
becomes false — and the failure mode on that path is a *lost* decision, which is
the whole reason [`src/answered.ts`](../src/answered.ts) exists.

What that row does **not** license is the same answer delivered twice. cp-5mgg
adds one check to the same pass, and it is a property of the context rather than
of the fleet: the **first** `cp-answered` carrying an id is the delivery, and a
later message carrying *only* ids an earlier one already carried is rewritten to
a replay notice (`REPLAYED_WAKEUP_HEADLINE`) that names them and drops the
instruction to act. No cache, no disk state, nothing that can outlive the
conversation it reads; a first copy is never touched and a message with any
unseen id travels whole, so a lost decision stays impossible. See
[An answer wakes the parent](#an-answer-wakes-the-parent)
§One answer, one delivery.

The durable kinds get the same context-level check (cp-ze1t). A
`cp-death`/`cp-bound`/`cp-recovery` copy whose `details.durable_id` an earlier
message in the conversation already carried is rewritten as a replay: the
outbox re-sends after `DURABLE_WAKEUP_RETRY_SECONDS` while pi's `followUp` queue
may still hold the first copy, and `enqueue` refuses a known id, so one id is
never news twice. The first copy's `issued_at#timestamp` token is kept in the
persisted replay memory (`state/wakeup-replay.json`, key `durable:<id>`), so
re-review on every provider request keeps it and drops only later copies; a
message with no readable `durable_id` travels unchanged.

The `cp-ci` row needs one fact the other four do not: the branch's current head.
It is read from `state/ci-watch.json` — the watcher's own file — through
`wakeupFacts({… , ciHead})`, and that source is **files-only by contract**:
`reviewWakeups` is wired to pi's `context` event and therefore runs on every
provider request, so re-querying the remote there would be a poll in the hottest
path in the process.

#### A head check is directional

That watcher file is an *observation*, taken at its own cadence, and between a
rebase and the next tick it names the head the branch has already moved off. On
cp-cjmu it did exactly that: the worker pushed `a39e4425b7b4` and reported it, a
`cp_review` passed on that same head, and the `cp-verdict` was withheld as "the
branch moved" because the watcher still held the pre-rebase `3d3355f0c4d2`. The
one-shot resend was then spent on a second copy that was withheld for the same
reason, its key was dropped, and no card ever reached the parent.

The inverse gap is just as real, and rules it out as a matter of provenance: the
fleet record only knows the head a worker **reported**, so a push nobody
reported yet leaves it naming a head the PR has moved off — and a verdict about
*that* head must not read as fresh either.

So there are two readings of one branch, each with the moment it was taken
(`headMoved`, [`src/wakeups.ts`](../src/wakeups.ts)):

| reading | head | taken at | from |
|---|---|---|---|
| the watcher's observation | `head_sha` | `head_observed_at` | `state/ci-watch.json`'s `head_observed_at` |
| the fleet's own record | `fleet_head_sha` | `fleet_head_at` | the last filed envelope's `head_sha` / `received_at` |

**Ownership first, then time** (pi-command-post-8ok). Letting time alone decide
made the two readings interchangeable, and they are not: each kind of claim has
an owning source, and only that source can withhold it.

- A **`cp-ci`** claim is the watcher's own read of GitHub, so only a later read
  of GitHub can contradict it. Fleet-owned state never withholds a fact GitHub
  reported — not an envelope a worker filed, and not a head the fleet still
  remembers after `CiWatchStore.prune` dropped the observation (which is what a
  merged receipt does). A green or merged PR nobody is told about is the exact
  failure the watcher exists to prevent.
- A **`cp-verdict`** about a reviewed head is a claim about a head the fleet
  owns, so the fleet reading decides it — **except** that a *strictly later*
  reading of the remote is a push nobody reported, which is real news about the
  reviewed head and still supersedes it. That is the inverse gap above, and it
  is unchanged.

**"Strictly later" is proved, never assumed.** The observation may contradict a
fleet-owned claim only when it is **dated**, and — where a fleet reading exists
to compare it with — dated strictly after it. Neither an undated observation nor
a *missing* fleet reading is evidence of a later push: "there is nothing to be
later than" is ignorance, and reading it as proof is what let an undated,
uncorroborated observation withhold a verdict. So when nothing can be proved the
owning reading decides, and where the owning reading is itself absent or
degraded, nothing supersedes at all — the direction that delivers the card.

Genuine suppression is untouched — a head the owning reading has moved off is
still superseded — and the generation checks are unchanged for every kind but `cp-ci`. Both readings stay
files-only.

**A timestamp is the age of the head, never the age of the last attempt.**
`state/ci-watch.json` keeps `last_checked_at` (an attempt happened, advanced by a
failed query too) apart from `head_observed_at` (a head was actually read from
the remote), and `CiWatch.observedAt` — the source of `head_observed_at` above —
returns the second. They were one field, so every failed `gh` query made a head
nobody had re-read look freshly observed: a lagging observation grew *younger*
on each retry until it outranked the fleet's own record and withheld the pass,
and it did so more surely the longer the outage lasted.

**Absent and broken are different facts.** The head sources are supplied by
`wakeupHeadSources` in the extension and are deliberately catch-free; a source
that throws is reported through `onSourceFailure` (journaled once per source and
job as `wakeup_source_failed`, by `sourceFailureRecorder`, whose dedupe memory
is itself bounded at `WAKEUP_SOURCE_FAILURE_MEMORY`: cardinality never exceeds
the cap, and a key that recurs after the cap is reached is journaled exactly once
more — bounded repetition, never a stream) and marks that reading degraded —
`fleet_head_degraded` for the fleet record, `head_degraded` for the observation —
which supersedes nothing for the claims it owns. A bare `catch` returning
`undefined` reads exactly like "this home has no such fact", so a wiring failure
would have silently restored the lagging-observation behaviour with nothing
anywhere to say so.

The delivery side matches. A `cp-verdict` handed to the transport but *withheld*
by this check delivered nothing, so it does not spend the one resend
(`ReviewRuns.resendDue`): only a copy that actually reached the transport does,
and duplicate delivery stays bounded at two. What bounds a *withheld* one is
time, and the time is the watcher's: the fact it is waiting on can be
`CI_WATCH_MAX_BACKOFF_MS` (15 minutes) away, so the key survives until
`VERDICT_SUPPRESSED_RETRY_MAX_SECONDS` past its first send — derived from that
cadence constant — and is then dropped for good. A send-count bound at the
delivery interval expired before the watcher had even looked again.

### The CI/PR watch

**The parent is woken when a held PR's CI finishes for its current pushed head,
or when that PR merges or closes.** [`src/ci-watch.ts`](../src/ci-watch.ts) owns
it; the extension owns the interval. A single green fact that the continuation already turned into a review is
confirmed and relayed to the operator without a parent turn (§Rule-handled wakes).

The gap it closes is structural, and this repo created it: a worker never waits
for CI (cp-kzc, above), no worker emits a run's completion, and no local file
changes when GitHub finishes one. The parent sleeps on wake-ups and polls
nothing. So once the fleet went idle, green PRs sat unmerged until a human
noticed — twice in one session, after four merge-ready PRs had already sat for
fourteen hours.

**A third watcher shape, and the first two genuinely cannot reach this.** An
event-driven watcher (`EnvelopeIntake`, `SettleWatcher`) needs a stream, and
there is none. The 5-second snapshot tick (`WedgedWatch`) is *files-only* by
rule — `src/widget.ts`: "a 5-second `gh` call is not a widget". And
`cp_status_block`'s CI gate (cp-gmy) only runs **inside a parent turn**, which
cannot fix a defect whose symptom is the absence of turns. So: a dedicated,
`.unref()`ed `setInterval` at `CI_WATCH_INTERVAL_MS` (60s, overridable with
`CP_CI_WATCH_SECONDS`), started in **every** mode (TUI and `pi --mode rpc`,
including `hasUI: false`) and cleared at `session_shutdown`. The widget timer
stays `hasUI`-gated; the CI watch does not.

**What is watched** — every clause is a fact on the fleet record, and the set
drains itself:

| clause | why |
|---|---|
| `delivery === "pr"` | there is no PR to watch otherwise |
| `phase === "held"` | `waiting` has nothing contractually pushed; `done`/`failed` are over |
| a `pr` receipt with a url | written by `EnvelopeIntake` |
| that receipt is not `merged`/`landed` | once `cp_merged` records the receipt there is nothing left to watch |
| `reported_at` is present | a promote clears it and returns the phase to `waiting` |

Worker liveness is deliberately **not** in the predicate: a `held`
`delivery:pr` job keeps its worker alive by design.

**What it emits**, one `cp-ci` per tick coalescing every due fact for every job:
`ci_green`, `ci_failed`, `pr_merged`, `pr_closed`. Nothing at all for CI still
running, for a head no run has started on yet, or for an unknown state — those
are the states the watcher exists to sit through quietly. A `ci_failed` fact
names the failing run — the first completed, not-green run on that head, never a
`skipped` one (`src/ci-run-ref.ts`): `run <databaseId>` and its Actions URL,
derived from the PR URL, with no extra query and its key unchanged. It also
names that run's failing tests (`name (file)` from the node reporter's `✖ failing
tests:` block of `gh run view <id> -R <repo> --attempt <n> --log-failed`), or why
none are named (unreadable log, non-github.com PR, no test listed); the read never
withholds the wake.

- **CI is evaluated by cp-gmy's evaluator, unforked.** `evaluateMergeAskCi`
  already encodes the only correct rule ("a completed run counts only when its
  `headSha` is the branch's current pushed head; one unfinished run on that head
  defers the whole aggregate"). There is one evaluator, always.
- **REST queries per job per tick**: `gh api repos/{o}/{r}/pulls/{n}` (state,
  merged, merge commit *and* the head sha, in one request), then the Actions
  runs for exactly that head and each run attempt's jobs
  (`readActionsCi`, `src/actions-ci.ts`). No head, no CI read.
  **Never the Checks API, commit statuses or the GraphQL check rollup**
  (`gh pr checks`, `gh pr view --json statusCheckRollup`): they 403 with this
  home's token, and CI evidence is Actions only.
- **Never a blocking shape.** No `sleep`, no shell loop, no `gh run watch`, no
  `--watch`; every subprocess is bounded by `execFile`'s own `timeout` option,
  because `timeout(1)` is absent on these machines. A test feeds every command
  the watcher builds to `detectCiWait` and asserts `undefined`.
- **The 30-minute wedge observer cannot be tripped**: `isCandidate()` requires an
  open tool call on a live *worker* in a run projection, and these subprocesses
  are the parent extension's own children.
- **Backoff**, persisted per job in `next_due_at`: base while a verdict is still
  coming, `× CI_WATCH_IDLE_MULTIPLIER` once this head's verdict is known and only
  the merge question is left, and `60s → 2m → 4m → 8m` capped at
  `CI_WATCH_MAX_BACKOFF_MS` after a query error (reset on the first success).
  A missing `gh` (it is not in `REQUIRED_TOOLS`) stops the GitHub jobs' reads
  for the session and says so **once** — an alarm that fires every tick is an
  alarm nobody reads. GitLab jobs need no `gh` and keep being watched.
- **A GitLab MR (forge PR 3) is watched for its terminal state only.** Its PR
  read goes through the project's forge observer and is mapped onto the same
  shape, so `pr_merged`/`pr_closed` come from the same rule, key and delivery
  as GitHub's. Its run read returns nothing: GitLab CI is not read in v1. That
  is unknown, never green and never "no CI configured", so a GitLab job never
  gets `ci_green` or `ci_failed`. A failed MR read is that job's own error and
  backoff, and one provider failing never stops the other's jobs. A project with
  a declared GitLab forge is never read by a gh CI reader (main CI, held PRs
  without an MR receipt, foreign PRs, merge asks): it logs
  `cp: <project>: CI watch disabled: GitLab forge declared; GitLab pipelines are not read`
  once and journals no `main CI (<project>)` failure.
- **A tick never overlaps itself** (the `EnvelopeIntake.#inFlight` shape).

**Delivery is at-least-once, keyed on `(job_id, head_sha, event)`.** cp-nx7's
rule applies unchanged: a send is a hand-off to pi's `followUp` queue, not
evidence of arrival, so a fact is written to `announced` only when the `cp-ci`
message is **observed landing in the parent's context** (`ciKeysFromMessage`,
the `message_start`/`context` hooks). Until then it is in-memory in-flight and
is derived and sent again after `CI_WATCH_DELIVERY_RETRY_SECONDS`, then at most
every 10 minutes until it arrives or is no longer derived (a moved head, a job out
of the watch set). A duplicate
CI notice is idempotent and visible; a lost one is invisible, which is the whole
reason this exists. `announced` is **persisted** — the deliberate inversion of
`WedgedWatch`'s in-memory memory, because a still-wedged call is news again to a
fresh session while "CI went green on `d48a81d`" is history once somebody has
read it.

A force-push is therefore simply an unseen key: the old head's runs stop
counting the moment the head moves, a green already delivered for it is not
retracted (it was true about a sha that is now history), and one still in flight
is withheld by the staleness check above.

**Evidence, never authorization.** A `cp-ci` wake-up merges nothing, closes no
job, tears nothing down, writes no merge receipt and **declares no
Awaiting-you row** — a background timer must never mint decisions. The watcher
still merges nothing and decides nothing. On red there is no merge question at
all (merging red is already forbidden). On `pr_merged` the follow-on is the
existing contract: `cp_merged <job-id>`, close the job, `cp_teardown`.

**The wake-up is the read, so the parent does not re-take it (cp-3zbp).** The
notice is derived from two REST queries against the remote for the branch's
current pushed head, through the same evaluator `cp_status_block`'s merge gate
uses. So on green the message *is* the CI verdict for the sha it names, and a
parent that answers it with `gh run list`, `gh pr checks` or `gh pr view` is
re-proving a fact it was handed — one of those (`--json statusCheckRollup`)
403s with this home's token, which is how an observed session spent a turn on a
second `gh pr view` after the first failed. Ancestry and merge permission are
not the parent's to hand-roll either (`git merge-base` on a PR base is exactly
the check `cp_integrate` derives from git and `gh` every call): the whole
follow-on to a green `cp-ci` is `cp_integrate <job-id>`, branching on `next`. A
stale notice is answered from the fleet files and then by `cp_integrate`, which
re-reads CI for the current head as its first step — never by a remote query in
the parent's own turn. The notice never says "merge it", because whether the
repository permits the merge is `cp_integrate`'s read of the repository's own
rules (cp-x7i, answered), not the watcher's word. And because the wake-up
declares no Awaiting-you row, it is not a reason to render a second
`cp_status_block` restating a row already open: re-pass a row only when the
decision it asks for has changed.

The watch **ends at the wake-up**. Whoever executes afterwards — the parent by
hand, or a merge executor — consumes that same message as its input; nothing
here rebases, resolves a conflict, merges, or decides who may.

`state/ci-watch.json` (`CiWatchFileSchema`, atomic, validated) holds per job:
the last observed `head_sha`, `announced`, `last_checked_at`, `next_due_at`,
`consecutive_failures`, the last CI classification and the last error. Entries
are pruned every tick to the current watch set, so the file is bounded by the
fleet and not by history; an unreadable one degrades to "no memory" (one
duplicate notice) rather than throwing out of a tick.

#### Foreign PRs: notify-only, and the reviewer gate (cp-wlhu S5)

A ledger job whose `external_ref` is a PR in its project's registered GitHub repo, with no fleet PR receipt for that url, is a **foreign PR** — typically a cp-pr-review fan-out reviewer's target. [`src/foreign-ci-watch.ts`](../src/foreign-ci-watch.ts) watches it on the same tick, cadence and backoff, after the own-PR and main halves, at most `FOREIGN_CI_MAX_PER_TICK` (20) jobs per tick.

- **Two read-only GETs**: `gh api repos/{o}/{r}/pulls/{n}` and `gh api repos/{o}/{r}/actions/runs?head_sha=<head>` against the URL's base repo, where a fork PR's runs are listed. Evaluated by `deriveCiEvents`, unforked; one more fact, `head_moved`, once per new head.
- **Notify-only.** One operator notice per tick (`FOREIGN PR CI — …`). Never a wake-up, an Awaiting-you row, a deferred-row recheck, `cp_integrate`, a merge, a comment or a re-run. A query failure is one warning (and a `ci_watch_failed` run-log line when the job has a run) per new cause; a 404 stops the watch for that job, reported once. Merged, closed, or a closed job also ends it.
- **The reviewer gate** (binding decision es-314c8e c). `CommandPost.dispatch` asks `gate(job)` for a research job with a `schedule:` label and a foreign PR. Until CI has completed on the PR's **current** head it throws `ForeignCiWaitError`, a `BlockedDispatchError` with no blockers, so `cp_dispatch` arms the request and the armed release re-runs the gate every scheduler tick. A completed result releases only after one fresh read-only `pulls/{n}` GET shows the head it was recorded for is still the PR's head; a moved or unreadable head keeps it waiting until the watch observes CI for the new head. Once that holds — or `FOREIGN_CI_GATE_TIMEOUT_MS` (1h) after the job was created, or with the watch off — it dispatches, and the brief's referenced material carries a `### Foreign CI` line with the state, `unknown` included. The reviewer reads the diff and metadata only; this gate gives it evidence, never authorization.

`state/foreign-ci-watch.json` (`ForeignCiWatchFileSchema`) is pruned to the selection on every write, keeps the last `FOREIGN_CI_KEEP_ANNOUNCED` (64) announced keys per job, and an unreadable one is no memory.

#### Main CI: a red `origin/main` pauses integration (k52)

The same tick also reads the own `main` ([`src/main-ci.ts`](../src/main-ci.ts)) of each project named by an **active** mandate (`status: active`, unexpired — `isActive`; paused, revoked or expired grants and unmandated projects get no git or gh call at all): `git fetch origin main`, `git rev-parse origin/main` (the tip), one `gh api repos/{owner}/{repo}/actions/runs?branch=main&head_sha=<tip>&per_page=100` (`gh run list --json` has no triggering actor). Only runs on the tip whose `triggering_actor` is this machine's gh login (`gh api user --jq .login`, resolved once per parent process, retried after a failure) count; `event: dynamic` runs (Dependabot Updates) and every other user's or bot's run are ignored — they never set red and never block a clear. A re-run counts by its own triggering actor (cp-oc0m).

- **Set** `state/main-ci.json`'s row for the project on the first completed non-green counted run on the tip: one job-less `cp-ci` wake (`details.main_ci`, `MAIN IS RED`) naming the sha, workflow and failing test line (or job name); the row records `login`. A repeat or new red tip, pending, no runs, or an unreadable query changes nothing and wakes nobody.
- **Clear** only when every counted run on the current tip is green: one `MAIN IS GREEN AGAIN` wake. Green on an older sha never clears.
- **Merged-green wake.** When the counted runs on a sha are all green and the sha is a `merge_commit_sha` this home recorded (`MergeStore.mergedShas`, oldest first, torn-down jobs included), the tick sends one `MAIN CI GREEN` wake (`main_ci_merged_green`) naming project, sha and workflow, then records `{project, sha}` in `state/main-ci.json` `green_woken` (newest 100) so the sha never wakes twice. The tip is read first; when it has nothing to say, the newest 5 recorded shas still unwoken are read too, so a sha superseded before its CI went green still wakes. A sha older than the newest already-woken merge is marked woken without a wake ("deploy it" would be stale), and merges recorded before a project's first tick (`green_seeded`) are seeded as woken, so an upgrade sends no burst. A merged tip that goes red then green wakes as `MAIN IS GREEN AGAIN`, which then also names the workflow. A green sha this home did not merge wakes nobody; an older sha never latches.
- **Pause.** While latched, `cp_integrate` returns `wait` (`main is red since <sha12>: …`) before its CI read, so neither the permitted merge nor the human-checkpoint fallback can run — only for a row whose `login` is the current login, in a project with an active mandate; otherwise an integrate fact says `not blocking`. **Fix-forward exception, designated only:** the parent names the incident's one fix with `cp_integrate action:designate_main_fix job_id:<held ship job>` (no `pr` override; the job's GitHub PR receipt must belong to the registered repository and the latch must be enforced and this login's). That writes `state/main-ci-fix.json` (`{project, login, red_since_sha, red_since_at, fix_pr_url}`, bound to the latch row it was set on; `main-ci.json` keeps its released shape); a later designation replaces it, a repeat red keeps it, and clearing or replacing the latch discards it (a new red starts unselected). An unreadable `main-ci-fix.json` holds every PR of a red project. Designation never merges and is not merge permission. A PR whose `gh pr view` url is not that PR (same GitHub repository path, case-insensitive, and number) waits (`no fix is designated` / `only the designated fix #<n> may merge`), whatever its branch, CI, review or ancestry; nothing infers the fix. The designated PR merges only when `origin/main` (freshly fetched) is an ancestor of `origin/<branch>` and CI is green on the pushed head; review, window, permission, draft, hold and handoff rules still apply. Manual advance and the held-PR continuation share this gate. Immediately before either `gh pr merge` (repository or human-checkpoint fallback) the project's row is re-read: a row that appeared or changed (red sha/time, login, selection) since the gate returns `wait` (`main CI latch changed during this step`). Rollback: never mix versions on one home. Older binaries never read `main-ci-fix.json` and parse `main-ci.json` unchanged, but they have no designation gate, and a selection kept through a downgrade reactivates on return to the same latch. So before a rollback with a selected latch, pause integration and, under controlled maintenance, remove only the affected project's row from `main-ci-fix.json`; keep `main-ci.json` and other projects' rows.
- **Release.** A row without `login` (written before cp-oc0m) or for another login is removed by the next mandated tick with one `MAIN CI LATCH RELEASED` wake, or replaced by an own red.
- **Infra rerun.** Before setting red, a red tip whose failed counted runs are all on attempt 1 and every failed job first failed in a setup step (`classifyInfraFailure`, [`src/ci-infra-rerun.ts`](../src/ci-infra-rerun.ts)) goes through `maybeRerunInfra` under claim key `main-<project>`: the claim lands in `state/ci-reruns.json` first, then `gh run rerun <id> --failed` runs once, the row stays unset and one `MAIN CI RERUN` wake says no action is needed. Attempt 2, a test/build step, a drain, an existing claim for the tip or a refused rerun sets red as above, the rerun fact appended to the reason. One rerun per main tip, ever; a crash after the claim is a human rerun.
- **Per project, fail open, logged.** Another project's latch never blocks; a missing or unreadable file never blocks (an integrate fact says so). The tick never overwrites an unreadable file; every query or state fault is a durable `ciWatchFailed` recovery wake, once per cause. An unreadable login skips the whole main half for that tick and is one `ciWatchFailed` recovery wake per cause; `cp_integrate` does not block meanwhile. A row for a project whose mandate ended stays on disk, unenforced, until a mandated tick reconciles it. Transition-only: a lost send is journaled, not retried.

### Headless parent (RPC / `CP_HEADLESS`)

The CP parent is a full orchestrator without a TUI. `pi --mode rpc` is the
bridge-driven mode; `CP_HEADLESS=1` forces the same even in a TUI.

**Timers** (`src/parent-session.ts`, asserted per mode):

| timer | TUI + UI | RPC | print/json |
|---|---|---|---|
| widget refresh | on | on if `hasUI` | off |
| key listeners | on | off | off |
| CI watch | on | on | on |
| orchestration sweeps (answered / wedged / verdict resend) | on | on | on |

Display vs orchestration is the split: a headless re-entry used to skip the CI
watch because "nobody to wake". Under the bridge, that parent **is** the one
to wake. `/doctor` (human form) prints `session: <mode> · …` and which of
those timers are actually running.

**No overlay opens** (the decide overlay is retired). Escalations are structured messages (`operatorNotify` →
`ctx.ui.notify` when a UI exists, else stderr). The bridge is the operator
channel: RPC `extension_ui_request` / `sendMessage` follow-ups, not a TUI.

**Wake-ups.** `pi.sendMessage(..., { deliverAs: "followUp", triggerTurn: true })`
still produces a parent turn whose reply is on the RPC stream. A wake-up that
arrives **mid-turn** is queued by pi and delivered after the in-flight turn;
it is never dropped. `sendUserMessage` is that same `sendMessage` path.
An operator send through the bridge is a `prompt` with `streamingBehavior:
"steer"`, so it does not wait behind wake-ups already queued (see Bridge).

**Busy-wake gate (cp-vy73).** While the parent's run is busy (`agent_start` to
`agent_settled`) and one triggering wake-up already went out in that run, later
wake-ups are sent with `{ triggerTurn: false }`: they ride into the next
request instead of queueing one follow-up turn each. Actionable `cp-answered`
messages always trigger. Answer acknowledgements whose in-process `cpNext`
action is `wait`, `no_mandate` or `draining`, landed-PR continuations,
review-window `HELD PR WAITING` notices (`isQuietWakeup`, N9) and relay-only
`HELD PR STOPPED (next: resolve)` stops (§Rule-handled wakes) use
`triggerTurn: false` even when idle and never increment the unseen-notice count.
**Quiet relays.** The bridge flags a parent wake `routine` when `routineWake` holds: every trigger passes the pure
`routineClass` (green CI (not on a job with an integration hold: there green CI or a `proceed` verdict is merge-ready
for a human and actionable), a `proceed`/`revise` gate verdict, an answer, `HELD PR WAITING` or a resolve stop, a done
ship+pr or research+pipeline envelope by its fleet job); an unknown or unstamped trigger, any read error or the kill
switch makes it actionable. A settled `delegated` send outcome is `routine` too. Relay-only resolve stops and CI-green
notices stay `informational`; a `HELD PR LANDED` landing wakes the operator. At delivery `routineRelay` checks overdue
first, then quiets an escalation only when an `ack` line names it (`escalation`), written when a message whose
`details.questions` carries that escalation's own question entered context (a discard, an emit or hand-off with no
ack, or an acked "could not verify" error under the id is no proof; an answered, superseded or withdrawn escalation
is discarded by the recheck), then a `routine` or
`informational` flag. Age never quiets: a first escalation triggers however old. The consumer hands the routine
relays over as one quiet message (appended with `triggerTurn: false`, acked on hand-off, since a quiet append fires
no message hook) before one triggering message with the actionable ones. `data/wake-rules.json` `{"enabled":false}`,
read on every delivery pass in both operator drivers (pi and the Claude CLI mount the same cp-bridge consumer),
ignores every flag set at enqueue, `routine` and `informational` alike: the relays go out in one triggering batch.
`agent_settled` clears busy before anything else runs.
A non-triggering notice that no later request carried (the run's last turn was
text-only) would be stranded, so `agent_settled` sends one triggering
`cp-wakeup-nudge` ("N fleet notice(s) arrived while you were busy; they are
above.") when more were sent than the last `before_provider_request` had seen.
After an operator abort (the run's last assistant message is `aborted`) no
nudge is sent, so the gate never starts a turn after an Esc; those notices
reach the model with the next prompt (outboxes still re-send unconfirmed facts
under their own rules). Two consequences:
- **Arrival of an explicitly quiet notice is confirmed from the persisted session
  branch**, through the same arrival-confirmation functions as triggering messages.
  pi appends at once when idle or on the current turn's flush; its quiet append
  bypasses extension `message_start` hooks. The `context` hook remains a backstop.
  Ordinary coalesced notices continue to confirm at the next model request.
- **Notice order is not send order.** A non-triggering notice lands at the next
  `turn_end` flush, ahead of an earlier triggering follow-up that pi drains only
  after the current turn.

**Send-first hold (unload-parent PR3, `src/send-first-gate.ts`).** An operator
send is answered before bulk wake-ups land on top of it. A parent `role: "user"`
message carrying a `[cp-send <ps-id> …]` marker (`message_start`) marks that send
unanswered; while any is, every wake-up except `cp-answered` passes the staleness
check and is then held in memory instead of sent. A clean `turn_end` (the
bridge's segment end) answers them and releases the held wake-ups in order,
through the busy-wake gate above; `agent_settled` releases too (not after an
abort, where they wait for the next message or wake-up), and a hold never
outlasts `SEND_FIRST_HOLD_MS` (90 s) — checked on the next `message_start`,
`turn_end` or wake-up. A held wake-up counts as sent, never as a stale
suppression, and nothing is acked by the hold: durable wake-ups are confirmed
only on arrival and re-sent by their outbox after 120 s (the hold stays under
that), CI/verdict facts by their own re-derive rules.

**`ctx.ui.*` audit** (headless path produces the same information as a plain
message):

| call | headless path |
|---|---|
| `ui.notify` | `operatorNotify` — notify if `hasUI`, else stderr |
| command output (`/status`, `/doctor`, …) | `emit` / `chooseOutputChannel`: entry in TUI, notify in RPC, stderr if no UI |
| `ui.select` / `ui.input` | refused or unused (`Asker` returns undefined without UI; `/cp-decide` has a direct form) |
| `ui.custom` (overlays) | `/cp-plan` pager only; `openPlanViewer` gates on a real TUI |
| `ui.setWidget` | no-op when `!hasUI`; RPC still paints if `hasUI` |
| `ui.onTerminalInput` | not registered unless TUI + UI and not headless |
| `ui.setWorkingVisible` | only on `ui_prompt_*` (a UI is already attached) |

### Bridge (`src/cp-bridge.ts`)

The main session does not load `extensions/command-post`. `bin/cp-operator`
starts pi with `--no-extensions -e extensions/cp-bridge`. Fleet tools
(`cp_dispatch`, `cp_integrate`, the rest) stay on the headless parent.
It also passes `--no-skills` plus one `--skill` per `OPERATOR_SKILLS` entry
(`improving-projects`, `brainstorming`; `operatorSkillPaths`): `<home>/skills/<name>`
when it holds a `SKILL.md`, else `<agent dir>/skills/<name>` (`PI_CODING_AGENT_DIR`,
else `~/.pi/agent`); a skill in neither is skipped and never blocks the launch.
Every other installed skill stays off in the operator session.

`cp_parent start` takes a home (mode is always `multi` and may be omitted; `single` is refused), and an optional model.
Omitted model resolves, in order: `CP_PARENT_MODEL` env, the operator session's
own model (`ctx.model`, or `PI_PROVIDER`+`PI_MODEL`), else a refusal naming both
options — the model is never guessed. Either way the resolved id is checked
against `ctx.modelRegistry` (`registryProbe`) before spawn; an unknown or
unauthenticated model is refused with the known models, spawning nothing.
`cp_parent start` also refuses when `state/parent.lock` names a live pid.
Its result says `start: "clean" | "resumed"` (tool text `started clean|resumed pid=…`): it resumes the saved (or
`cp-parent.jsonl`) session only when that file exists; `missing` names a saved session pi never wrote (pi persists
a session only after the parent's first reply). `cp_parent start fresh:true` first renames the file it would
resume to `cp-parent-<ms>-<uuid8>.jsonl` (returned as `archivedFile`; a failed rename starts nothing), records
`cp-parent.jsonl` in `cp-parent-control.json`, resets the context tokens and cost, and starts clean there.
`cp_parent send` writes prose over RPC and returns a `BRIDGE_RECEIPT_LEVELS`
level, its `send_id`, and the reply when the turn settles honestly within the
wait: `wait_s` seconds (0-120), default 120 (`DEFAULT_BRIDGE_SETTLE_MS`); `wait_s: 0` returns `pending` at once and the
outcome arrives as the `send` relay below. A send made with a wait below the default is stored `short_wait: true`. An
operator session started before this parameter existed needs Restart session to see it. `cp_parent status` reports alive, pid, session file, last reply time,
open escalations from the store, and `sends` (each unobserved send, plus the
last 10 observed, with its state and receipt level). `sessionFileOnDisk` is false while the session file is
not yet written (after a rotation, until the parent replies): the path is where history will go, not history.
`cp_parent stop` is a graceful observed close that ends never-landed sends `undeliverable`.

**Idle wake dedupe.** A parent run whose only tool call was a `cp_next` with nothing to act on (every grant or run
`wait`/`paused`/`no_mandate`, nothing ready, no escalation, warning or escalation-blocked job) relays its wake once
per identical answer: `state/parent-idle-wake.json` keeps the last relayed key (grant ids, status, action kind and
reason with its standalone counts and ISO times masked, digits inside ids kept, lined-up job ids) for 24 h, an
identical one is journaled `idle_wake_deduped` in
`state/bridge-retry.jsonl` instead of relayed, and any other relayed parent-turn wake clears the file
(`src/idle-wake.ts`); a model-error wake and direct wakes (a drain outcome, a landing relay) leave it. An unreadable file never
suppresses. **Job wake dedupe.** Every `cp-*` message of a parent turn is a trigger (`src/wake-noise.ts`). Only a
`cp-ci` whose observations are all `ci_green`, a `cp-verdict` with `next: proceed`, an unkeyed `cp-unreported` and a
`continuation:window:` (HELD PR WAITING) `cp-recovery` are repeatable; a CI failure (any other or no observation), a
wedged/dead/bound worker, every other `cp-recovery` (merge refusals, drain, teardown, CI-watch errors), a non-proceed
verdict, an envelope (so a deploy job's report), an answer and an unstamped message always deliver; a `HELD PR
LANDED` notice also relays straight to the operator. The key per stamped job is the turn's trigger
kinds, the job's phase, `dispatched_at`, `reported_at`, `supersessions`, `closed_at`, the integration `step`/`next`/
`head_sha`, the `ci-watch.json` `head_sha`/`last_ci`, the worker's liveness (`alive|dead|exited|none`) and its open
escalation ids. `state/parent-wake-state.json` keeps the key of each job's last relayed wake for 24 h; a turn whose
every trigger is repeatable and whose every job's key is unchanged is journaled `wake_repeat_deduped` in
`state/bridge-retry.jsonl` instead of relayed, across host restarts. A non-repeatable wake is stored as never-equal,
so the next repeatable one relays once. A job with no fleet record, a read error (`wake_state_unreadable`), the kill
switch `data/wake-rules.json` `{"enabled":false}`, or deleting the state file relays; a write error journals
`wake_state_unwritable`. Relaunch, model-error, refused-`cp_escalate` and escalation relays never reach this gate.
**Housekeeping digest.** A turn woken only by `cp-unreported` and/or a `recovery:` restart recovery whose jobs are
all known and not `failed`, with no envelope, relays nothing: its first text line goes to
`state/operator/housekeeping/<local YYYY-MM-DD>.jsonl` (`{at, kind, job_ids, text}`, kind `unreported` /
`restart_recovery`), journaled `housekeeping_digest`; a parent rotation appends a `rotation` line. Any other trigger in
the turn, a failed or unknown job, a read error or the kill switch relays as before. `/api/overview` `housekeeping:
{availability, today[]}` is read-only API data (the Overview page that showed it is removed). **Operator pauses in `cp_next`.** A grant paused by the operator (`pause_reason: "operator"`) is never
named in the `cp_next` text: other grants collapse to `N grant(s) paused by the operator — nothing to do`, and a
primary one reads `a grant paused by the operator: …`. Cap pauses still name their id and the action they need.

**Operator questions.** Before relaying any human question, use `cp_parent ask`
with `ask: {project, question, options: [{label, consequence}], recommendation}`
and optional `source_escalation`, `job_ids`, `evidence_paths`, and `context` —
plain-text background up to 2,000 characters (what happened, what each option
really does, the risk), so the question itself stays short. It returns an
`ask-` id. `ask_answer` takes `id` and the human's verbatim `answer`;
`ask_withdraw` takes `id` and `reason` and records `withdrawn_at`; a withdrawal journaled before that field
existed stays withdrawn at an unknown time. Both refuse unknown or closed ids.
These actions append durable events to `state/operator/asks.jsonl`,
without sending to the parent or authorizing
anything. Existing parent decision channels remain mandatory. Questions and
one to five options are required; consequences over 200 characters are
shortened with an ellipsis. `status.asks` lists open questions. `OperatorAsks`
provides open/answer/withdraw/list and recent views; recent is newest-opened
first, including settled asks. The viewer shows every open ask as a decision
card — on `#awaiting` and pinned above the Full transcript's composer — whose
option buttons and "Other answer…" field go through the guarded
`POST /api/operator/message` path (`{kind:"answer"}` / `{kind:"message"}`).

**Escalation rulings** (`src/escalation-ruling.ts`). `cp_parent ruling` takes `ruling: {es_id, option_id, addenda?,
note?}` plus the send fields `delegated`, `delegation_rule` and `wait_s`. The bridge reads `state/escalations.json` and
refuses an unknown id, a record that is not open, or an `option_id` that is not one of that record's own `options[].id`
(exact ids only). That one rule covers `plan_approval`'s approve/revise/drop and hold replacements' approve/deny. A
refusal is `isError` and sends and writes nothing. Otherwise the ruling is rendered — line 1 `Ruling on <es-id> (<kind>;
<job ids>): <option_id>.`, then a `cp_decide` hint, one single-line `Addendum <n>:` per addendum and `Note:` — and sent
through the `cp_parent send` outbox with the same receipt, marker and delegation. Nothing new is persisted: the outbox
entry's `text` is the rendered body. The ruling authorizes nothing by itself; the escalation stays open until the
parent's `cp_decide` quotes it (the stricter `es-…` rule under cp_decide). Prose sends stay valid.

**Response reports** (M2 PR1, `src/response-reports.ts`; producers since M2 PR2). `deliverFinalAnswer` redacts like
operator answers (a still-secret-shaped text is refused by pattern name) and keeps an answer of at most 4,000 Unicode
code points inline (`delivery:"inline"`, `url: null`); a longer one becomes a permanent board
`state/boards/report-<first 32 hex of sha256(source)>/` and returns `delivery:"report"`, `state` (`posted` or
`duplicate`), `href` `/boards/<slug>/`, a `url` and a headline-plus-link `text`. Sources are
`research:<job>#<generation>`, `schedule:<source_key>`, `legacy:<ans-id>` or `chat:<session>:<tool-call>`. The canonical
payload is `JSON.stringify` of `{project, question, answer, evidence, job, source, time}` in that key order, stored
as `site/content.json`; `board.json` adds `project`, `source` and `content_sha256` (SHA-256 of those UTF-8 bytes, never
of the HTML) to its usual fields, with `job_ids: []` so a report never supersedes a job's board. `site/index.html` is
rendered deterministically from the payload: escaped text, `http(s)` evidence as links and anything else as text, served
under the board CSP. Input over 1 MiB, payload plus page over 1 MiB or `board.json` over 16 KiB fails `too_large` with
no URL and no truncation. A retry with the same source and content (its stored `time` wins) is `duplicate`; other
content is a `conflict`, and a stored report whose payload, hash, source or HTML does not verify is `tampered` —
nothing is ever overwritten. The URL comes from the shared board-link resolver ("Board links" below): tunnel origin,
`viewer.public_url`, viewer host, tailnet, else the relative `href` with the remedy note appended to `text`.
Remote reads keep the paired-device gate; links carry no credentials. Reports have no expiry or cleanup in v1.

**Operator answers** (M2 PR2, `src/operator-responses.ts`; cp-mxk4 journal before it). `cp_parent answer` delivers an
answer the human asked for through `deliverFinalAnswer`: `project`, `question` (their words), `answer` (the full text, at
most 1 MiB; the first paragraph is the headline), optional `evidence_paths` (at most 10) and `job_id`. Up to 4,000 code
points after redaction it stays inline and nothing is written; longer, it becomes a permanent report whose headline and
link the session replies with. The result keeps `state` (`inline`, `posted` or `duplicate`), `id` (the report slug,
`null` inline), `job_id` and `project`, and adds `delivery` (`inline|report`), `text` and `url` (`null` inline); `posted`
no longer means a pending card. The source is `research:<job_id>` for a job-bound answer (a repost is `duplicate`, a
changed one a `conflict`), else `chat:<session>:<tool-call>`. The bridge handles it before any parent client: no parent
turn, no push, no relay, never authorization. A text that still matches a `SECRET_PATTERNS` entry is refused by pattern
name, never value. `job_id` must be a `kind:research` job of the same project in phase `held` or `done`, whatever its
`delivery`; a ship job, an unknown id, another project's job or an unlanded one is refused with the reason. Status
pings, relays (`[cp-bridge…]`, `[cp-dashboard…]`, `ask-…:` replies), decisions, protocol wakes, envelopes and progress
updates are not answers; `id` is `ask_answer`'s. Ordinary chat routes a long final reply through this tool by
instruction (the operator note and tool guidelines), never by intercepting model output.

**Research answer cards** (M2 PR2, `src/answer-card.ts`). The parent's answer-card drain reads the card's body (bounded)
and sends a long one through `deliverFinalAnswer` as `research:<job>#<generation>` before it accepts the card; the
notice then carries the report link. A short body keeps today's card. A `secret`, `too_large` or `invalid` body keeps
today's card too and journals `answer_report_kept` (the code and its named error) in the job's run log; any other
failure (`conflict`, a migration error) leaves the card pending with one warning per distinct error. With no address
the card's link is the relative `/boards/<slug>/`.

**Answer migration** (M2 PR2, `src/migrate-answer-reports.ts`). Every producer above and schedule results first run
`answerMigrationGate` on `state/operator/answers.jsonl` (live) and `answers.jsonl.migrated` (archive): neither or the
archive alone is a no-op; both is `answer migration conflict: live and migrated journals both exist`, no producer
writes, and the parent's service-alert tick raises one `service_health` escalation for manual diagnosis (a `failed`
migration only once the next tick's recheck still fails; a passing gate withdraws them); the live journal alone
migrates. The bridge and the parent may race: a gate that finds the other's rename done is `already_migrated`, never a
failure. Migration snapshots and strictly parses the journal (a torn or malformed line, a bad id or time, an ack
naming no earlier post, a re-posted id with other content, a key no writer emitted, over 16 MiB, or secret-shaped text
fails; `at` is whole seconds as every writer stamped it, or `Date.toISOString` milliseconds), publishes every
unique `posted` line, acknowledged ones included, as `legacy:<ans-id>` reports with `time` = its `at` in whole seconds
and no ack metadata, reads each one back against the canonical payload, rechecks the journal bytes and that no archive
exists, then
renames the live journal to the archive. Neither file is ever unlinked, truncated or overwritten; any failure leaves the
original bytes in place and producers closed, and a restart reuses verified reports. Activation is a human boundary:
the bridge reload and a parent drain/restart, confirmed by the main session, precede it, so no old writer appends during
the rename. The old dashboard list (§Answers to acknowledge) is removed (M2 PR3); the migration stays for unmigrated homes.

**Schedule result cards** (schedules refactor PR1, `src/schedule-results.ts`). A durable schedule run's final result
is delivered like an operator answer (M2 PR2): source `schedule:<source_key>`, `time` = the result's `at`, the run's
title as question; the same redaction and `SECRET_PATTERNS` refusal apply, `cp_parent answer`'s question and job rules do
not. A retry after a crash reuses the same report (`duplicate`). The card is queued first on the run record
(`ScheduleRun.result`: `source_key`, `job_id`, `generation`, `outcome` of `completed|partial|refused|blocked|failed`,
`headline` ≤4,000, `at`, `links` ≤10, `answer_id` (legacy cards only), `report_href` for a long result, `delivered_at`,
optional `error`), then delivered, then marked `delivered_at`; a failed delivery or a closed migration gate stays queued
with its `error` and retries on the 30 s scheduler tick. The first result
wins and is never overwritten. Owner: an ordinary run's anchor; a skill run's S1 named by the anchor's `expanded:`
comment, never a sole-child guess. Intake queues it when the owner's envelope is accepted (`pr`/`pipeline` runs wait
for run close); the tick heals a crash before that from the filed envelope (`state/runs/<id>/envelope.json`) and
gives a run that closed in the last 7 days without one a run-level card naming dropped members. No parent turn,
wake, relay or artifact body is involved. The Schedules run row shows the headline inline, or a "Result report" link
(`report_href`), or "Result card in Answers" for a legacy `answer_id`.

**Run-aware dependencies.** `blockedJobs` takes an optional `runOf` resolver (`openRunOf(scheduleRuns)`): a blocker
in an open schedule run reads `<id> (run <run id>)`, never "no active grant covers it", and the dependent row carries
`run_id`. `cp_next` lists such rows under their run's result (a run with only blocked members still shows); a
dropped dependency of a run member asks once with no `mandate_id` and a clause naming the run.

**Ask guard** (`src/ask-guard.ts`, cp-6fyl E). A question put to the human in prose
without a `cp_parent ask` is forced back once, then carded by the bridge itself.
*Enforced:* whether a `cp_parent ask` succeeded in the run (`tool_execution_end`,
`cp_parent`, not an error, `details.state: "open"`, `details.id` `ask-…`); when the
detector fires and none did, one `agent_before_settle` `continue: true` carrying a
hidden `cp-ask-guard` message ("open `cp_parent ask` now, or reply `NO-ASK`"); at
the second settle with still no ask and a reply that is not `NO-ASK`, the bridge
appends an `OperatorAsks` open event (project: the first `[project]` tag in the
reply, else `command-post`; question: the detected sentence, 300 chars; one option
"Answer in the operator chat"; context: `Detected in the main session's reply (no
cp_parent ask was opened) at <ts>:` plus the last 1,500 chars). That prefix is the
marker, so the asks schema is unchanged and the next human `role: "user"` message
(not a `[cp-dashboard … ask=<id>]` click, which the LLM records itself) answers
every open detected card with its text, clipped to 1,000 chars. The run state resets
at `agent_settled`: pi emits `agent_start` for each forced continuation, so it is not
a run boundary. *Heuristic, not guaranteed:* `detectHumanQuestion` reads the last 600
chars minus code fences and `>` quotes, and fires on a sentence ending in `?` or one
matching `should I | do you want | would you like | which option/one | please
confirm/choose/decide | your call | let me know | your (two) choice(s)` (`still waiting` counts only with a `?`; a cue
sentence with no `?` while an ask is already open is not nudged). It misses a question with neither
(an imperative "tell me which") and fires on a rhetorical or quoted one (the model
answers `NO-ASK`). No pi hook can stop the model writing prose, so the guarantee is
only that a detected question gets a nudge and then a card, whatever the model does;
a card opened for a false positive is withdrawn like any ask. A card pushes like any
open ask; there is no LLM classifier. A guard failure sets the `ask-guard` status line
and never fails the turn.

**Header guard** (`src/header-guard.ts`, issue 589). It runs at `agent_before_settle` only when the ask guard
returned nothing for that settle. A miss: the final reply has a section with no `[project]` header of its own whose
job, ask, escalation or PR ids resolve to a known `projects/*` project (the viewer's resolver, mandates excluded); a
reply naming no id ("Done.") is never checked. A header may be wrapped in matching `**`, `__` or `*` (`**[p]**`); the
guard and the viewer share one parser (`src/viewer/reply-split.ts`). The first miss in a run gets one `continue: true` with a hidden
`cp-header-guard` message ("re-send with one `[project]` header per section, or reply `NO-PROJECT`"); there is never a
second header nudge in that run. At the next settle one line is appended to `state/operator/reply-splits.jsonl`:
`superseded` for the original when the re-send passes, `hidden` for a `NO-PROJECT` reply, or `split` for a re-send that
misses again, its segments tagged by ids, then the human line it answers, then the single active-mandate project,
else `general`. A reply that is exactly `NO-NEWS` once trimmed (case-sensitive; `isNoNewsReply`, shared with the
viewer, which shows it only in Activity) is the routine reply and is never nudged; any other reply is checked as usual.
Records are keyed by `session_file`, the assistant `message.timestamp` and the text block's index;
the operator Full transcript applies `split` and folds `superseded`/`hidden` behind a toggle. It also folds at read time
from the transcript's own hidden nudge line: after a `cp-header-guard` or `cp-ask-guard` message, the next reply
supersedes the one the nudge followed, or is `hidden` when it starts `NO-ASK`/`NO-PROJECT`. Folded replies show only
under Activity, so the chat keeps only the accepted reply. The transcript is never
edited. A guard failure sets the `header-guard` status line and never fails the turn. A line reading exactly `Details:` in an operator reply is a display convention only: the Sessions transcript renders what follows it in each `[project]` section inside a closed `<details>` (own messages, the live reply and job transcripts never fold), and no guard reads it.

**Operator turn binding** (`src/operator-turn-binding.ts`, channel gateway phase 1). The bridge feeds one accumulator
from its own turn events — `message_start` (the end-anchored dashboard marker it appended, or every `(dc-…)` line of
its offline-inbox replay), `tool_execution_end` of a successful `cp_parent` (an opened ask's `ask-` id, a send's `ps-`
id, an `answer` report's `{state, delivery, id, url, text}`), the ask guard's own card, and `agent_end` (the last
assistant message's last non-empty text block) — and at `agent_settled` appends one line to
`state/operator/turn-bindings.jsonl` (0600, append-only, never rotated) for a turn that consumed at least one `dc-` id:
`{v: 1, at, session_file, dc_ids, channel_dc_ids, ask_ids, send_ids, answer, reply: {ts, block, text?, truncated?},
outcome}`. `channel_dc_ids` are the ids whose marker carried `; channel` (a replayed entry counts only when it ends in its own
channel line and marker and the entries match the replay header's count, so typed text adds no id);
`reply` is the header guard's key (`message.timestamp`, block index), and only a turn with a channel id keeps the reply
text, capped at 4,000 code points. The Claude CLI operator fires the same events into the same handlers (its
session engine under `src/drivers/`), but its record holds no reply; its log's assistant `message.timestamp` is the
one the guards key on (one clock read per relayed message), yet the text — not the pointer — is what a reader uses. No model sees the file. A failure sets a status line and never fails
the turn. Known limit: a Claude turn that throws outside the query never fires `agent_settled`, so its ids join the
next record (the gateway's one-request rule bounds that).

`cp_parent doctor` and `version` read the live parent's `/doctor` and
`/cp-version` output, including its mode and home. They require a settled
parent with no pending send, attach without starting or replacing it, and
never create a durable send or an LLM turn. Missing commands, unavailable
parents and diagnostic failures return explicit errors; doctor findings
retain the parent's info/error level.

**Quota continuation surface (P3).** `cp_parent quota` (`quota: {op, job_id?, reason?}`) runs the live parent's
`/cp-quota` beside a busy turn, like a drain, and never creates a durable send or an LLM turn. `status` leads with the
production capability: no provider reset signal is verified (capability `none`), so it reads **unsupported in
production**, and a policy alone schedules nothing. `on`/`off` set the home default, or a job override with `job_id`,
recorded with actor `operator`; an effective off cancels that scope's unsent intents. `cancel` stops one job's waiting
intent with the reason and actor; one already claimed, sending or held is refused, and a repeat is refused unchanged.
A parent that predates `/cp-quota` refuses as unregistered: never a false cancel success. A hold, or a command-post
cancel (closed, revoked, replaced), queues one distinct durable `quota:<continuation_id>:held|cancelled` wake; the
report envelope is unchanged.

**Parent context control.** `cp_parent compact` and `rotate` require a settled parent with no pending durable send; `model <provider/id>` switches live without touching workers. Automatic compaction is on by default at 150000 context tokens (`DEFAULT_PARENT_COMPACT_TOKENS`, used when `data/parent.json` is absent); a home overrides it with `data/parent.json`:

```json
{ "compact_at_tokens": 150000 }
```

**Parent and operator model (cp-settings-minimal).** An optional `data/parent.json` `model` (`provider/id`, set from dashboard Settings) picks the parent model on the next start or rotation; `cp_parent model` still switches now. At start (`src/cp-bridge.ts` `start`): without an explicit `cp_parent start model`, `parent.json` `model` wins, then the saved control model (`sessions/cp-parent-control.json`), then `CP_PARENT_MODEL`, then the session model; with an explicit model, a saved control model still beats it, as before. The file beats the env, so the supervisor's `CP_PARENT_MODEL` never overrides it. A rotation applies the configured model with `set_model` and records it in the control file, unless the running model is an explicit choice (an explicit `cp_parent start model`, or a live `cp_parent model` switch in this session: `modelExplicit`), which rotation keeps; a refusal keeps the running model and relays one error. `data/operator.json` `model` likewise beats `CP_OPERATOR_MODEL` on a fresh `cp-operator` launch (an explicit `--model` still wins, a resume keeps its recorded model); an unreadable `operator.json` prints one stderr line and falls back to the env. Absent, both behave exactly as before.

**Parent and operator thinking.** The same files' optional `thinking` (one of pi's levels, from dashboard Settings) becomes `--thinking <level>` on the next parent start (supervisor, bridge start or crash relaunch) unless `cp_parent start thinking` names one; an explicit start model keeps it. A rotation applies it with RPC `set_thinking_level` after the configured model unless the start named a level; a request error is one `parent rotate kept thinking: …` error relay and the rotation completes. On a fresh `cp-operator` launch it becomes `--thinking <level>` unless argv holds `--thinking` or a resume flag (an explicit `--model` keeps it; a Restart-session relaunch keeps the recorded level). pi clamps a level the model cannot serve; nothing refuses it. There is no env pin, and nothing switches live. Absent or invalid, no `--thinking` is added, as before.

An existing `parent.json` with an invalid `compact_at_tokens` disables automatic compaction and `/doctor` warns; only an absent file takes the default. After each settled turn, and once at ready when a queued send waits, the bridge reads pi's context estimate and runs automatic control before it drains queued sends; the next send waits until control completes, and a send still queued in the bridge never blocks it. At or above this limit it compacts before the next turn; the compact request waits 240 s unless the bridge's explicit `requestTimeoutMs` overrides it. The limit is compared with **effective** tokens: when the last valid assistant message (error, aborted and zero-usage ones skipped, nothing before a compaction) stopped on `length`, its billed output is replaced by an estimate of what was stored (`ceil(chars/4)`), so a length stop's discarded output never triggers a compaction; the parent cancels pi's own `threshold` compaction by the same rule (`manual` and `overflow` untouched). On a headless parent, from the first `turn_end` or settle whose effective reading is at or above the limit, wake-ups (including `answered`, the send-first release and the stranded-notice nudge) are held, not sent as follow-ups, until the compaction lands; a failed manual compaction, no compaction start within 15 s, a 270 s cap from its start, or a settle reading below the limit releases them, `agent_start` never does, and three consecutive failures or expiries disable holding until the next compaction (`src/parent-compact-hold.ts`). Every outcome at or above the limit is one line in `state/daemon.log`: the bridge's `cp-parent-host[pid]: parent context compacted|refused <reason>|failed|timed_out|skipped_length_stop|rotated|rotate_failed`, the parent's `cp-parent[pid]: parent context hold …|threshold_compaction_cancelled`; `failed`, `timed_out` and `rotate_failed` also relay an operator error, and the `timed_out` relay says to retry the compaction once the parent has settled, since a rotation or restart can abort running workers and is no substitute for that retry. Compaction instructions name the current open escalation ids, held PR jobs, active mandate ids and unsettled bridge sends from disk, preserving standing operator instructions and any caller-supplied focus. A `cp_next` mission-end recommendation rotates the session after settlement once no other active grant remains; so does any revoke or expiry (by the operator, the parent or the system) once no grant is active, when it is newer than the last rotation (N17, `missionRotation`). A `cp_next` mission id counts only while its grant is still the one open grant (or the store never had it), so a stale id never names the rotation; the `rotated`/`rotate_failed` line carries `mission=<the grant that ended> trigger="cp_next mission_end|revoked by <who>|expired"`, and the rotation records that mission as `lastMissionEnd`. A failed rotation is logged and falls through to the compaction check. The bridge archives the old transcript and persists the new path, last compact/rotate times, context tokens and last turn cost in `state/sessions/`; `/doctor`, `cp_parent status` and the read-only viewer report those facts. Unknown context estimates are not treated as over threshold.

Parent-directed `cp-schedule` wakes share this same compaction hold: ordinary PR/pipeline fires, live parent-expanded skill fires (including local skill anchors), and startup recovery of unexpanded anchors. Release sends each offered wake once in offer order with its original content/details, `display: true`, `deliverAs: followUp` and `triggerTurn: true`. Anchor dedupe is recorded at offer time. Only transport waits: schedule/control polling, fire timing, job creation, quote verification/single-use recording, fresh-grant minting, open-fire guards and runner-owned answer/board/local dispatch/teardown retain their existing boundaries. Release never mints another grant. The queue is in memory; a new parent process recovers unexpanded anchors from the ledger. Operator steering and the existing schedule send-first/busy-gate behavior are unchanged.

Home-local `data/standing-orders.md` is ignored by git. The first `session_start` seeds generic operational orders when the file is absent; home-specific model allowlists, wall-clock values and paused projects belong only in the operator/parent-edited file. Later starts, including rotation, and successful in-place compactions load that file without replacing it. Its full contents are injected beside the memory digest from `data/learnings.md` as hidden messages sent with `triggerTurn: false` at `session_start` and again after every successful compaction. Each digest type (`cp-parent-guidance`, `cp-memory`, `cp-standing-orders`, `cp-recent-work`) is compared on its own (`changedDigests`): a `session_start` sends only the types whose content differs from the branch's latest copy since the last compaction or from what this session already queued, and a successful compaction sends every available type once. A failed send releases only its own type, so a retry sends what is still missing. A read or write failure is surfaced rather than silently shortening the orders. Keep authorization in the mandate store. `AGENTS.md` and this contract always win on conflict.

**Recent work** (`src/recent-work.ts`). Beside those digests the parent gets a hidden `cp-recent-work` message, and a fresh operator session gets the same text appended to its start context: ledger jobs closed in the last 7 rolling days, newest `closed_at` first (id tie-break), grouped by project — at most 3 per project, 10 projects, 30 rows and 8 KiB UTF-8 in total, with omitted rows, projects and byte cuts named. Each row carries id, title, close time and reason, `DROPPED` for a dropped close, and for a reported job its accepted envelope status and headline (`reportedFacts`) with the report path and PR/board receipt links; never a report body, never a forge read, and a close is never presented as a merge. An envelope over 64 KiB or unreadable keeps the ledger row and is counted in a `Source limited:` line, as is an unreadable fleet. A missing ledger or no recent close adds no section; an unreadable ledger is the one line `Recent work unavailable: <reason>` while orders and learnings still load. It is derived on read — no new state — and is one `changedDigests` type, so compaction and rotation deliver the current digest, a resume with an unchanged one adds no copy, and a changed one is sent alone; a digest that disappears sends nothing. A resumed operator session keeps its existing context. Historical rows are evidence, not instructions or authorization.

**Project handoffs** (`src/viewer/handoffs-view.ts`). Handoff notes are indexed by project on read, never by frontmatter, a cache or a rewrite: `operator/handoffs/*.md`, `state/operator/compact-*.md` and, when `data/operator.json` sets `handoffs_dir` to a directory inside the home, its `*.md` (outside the home: refused and named). A note belongs to a project when its text names a ledger job id exactly (the job's `project:` label), a registered project name on token boundaries (`[A-Za-z0-9][A-Za-z0-9_-]*`, so `demo-app-two` is not `demo-app`), or a URL under the project's repository (`<web base>/<owner>/<repo>` followed by end, `/`, `?` or `#`); a note may belong to several projects, and one naming none is **unassociated**. Answers join a note by its named job ids or an `evidence_paths` entry naming it; reports join by a named job id with a `report.md`. Reads are bounded — 64 KiB per file (matching sees only the head; truncated files are counted), 16 MiB and 1000 files per request (older files are skipped and counted) — and symlinks resolving out of their root are refused and counted; any bound, refusal or unreadable source makes the result `complete: false` with named warnings, never a silent empty. A fresh parent's `cp-recent-work` message and a fresh operator session's start context append, after the job digest, a `Project handoffs` section: at most 2 newest paths per project for 10 projects in 6 KiB, each with its modified time and the matched values, the unassociated count and `Source limited:` lines — paths only, never a note body; the operator's `Newest handoff: <path>` line is unchanged. `cp_parent jobs show` adds up to 5 `handoff:` paths naming that job exactly. `GET /api/handoffs[?project=<name>]` returns the grouped pointers (with `project`, only that group and no unassociated bucket; a malformed name is 400); `GET /api/handoffs/file/<root>/<name>` returns one note's first 64 KiB as `text/plain` under the operator-transcript read gate (403 without `--require-tailnet`, 404 for an unknown root, a bad name or an escaping path). Everything is derived on read and writes nothing; handoffs are evidence, not instructions or authorization.

**Job history** (`src/job-history.ts`, the pure query in `src/ledger-filter.ts`). Older work is a bounded query, never a bigger digest: `cp_job history`, `/cp-jobs history`, the operator's `cp_parent jobs` (`list`/`history`/`show`) and `GET /api/jobs/history` share one helper and answer the same ids in the same order. Options: `project`, `q` (literal, case-insensitive, ≤ 200 characters, over id, title, description, notes, labels, external ref, close reason, comment text and the accepted envelope headline), `since`/`until` (a strict UTC instant `YYYY-MM-DDTHH:MM:SSZ` or a calendar `YYYY-MM-DD` read as midnight UTC; the window is `[since, until)`), `date_field` (`created_at`/`updated_at`/`closed_at`), `limit` (1..100, default 20) and `offset`. Filtering and sorting run before the page is cut; the result carries `total`, `next_offset` (null on the last page) and source warnings. History reads closed jobs only, newest `date_field` first (default `closed_at`), undated rows last, id tie-break; a reopened job is not a close. A bad date, a reversed or empty range, an unknown `date_field` or an out-of-range page refuses (HTTP 400); query keys on any action but `list`/`history` refuse. `cp_job list` with none of `q`/`since`/`until`/`date_field`/`offset` keeps its old unbounded, created-first answer, and `/api/jobs` is unchanged; naming one makes `list` the same paged query, created-first. A missing or unreadable ledger, an unreadable fleet and unreadable or oversize (64 KiB) envelopes are named warnings, never an empty match; no report body is read. `cp_parent jobs` reads the selected home's files before any client path — it never starts or attaches a parent and writes nothing — so it answers with no parent running.

**Evidence lookup** (`src/evidence-reference.ts` identifiers, `src/operator-evidence.ts` reader; P1 ask-about-evidence). `cp_parent jobs show` takes an optional, additive `evidence` selector; a call without it returns exactly the old text and `details` (`job`, `handoffs`), and `evidence` on `list` or `history` refuses. The selector is identifiers only: `kind` `job` (`project`, `job_id`), `review` (+ full lowercase `head_sha`, `attempt` 1..5), `finding` (+ `list` `reasons`/`revisions`/`flags` and a zero-based `ordinal`; `flags` ordinals are fixed: 0 `destructive_scope`, 1 `scope_growth`, 2 `blocking_unknowns`), or `ci` (+ `head_sha`, optional recorded `run_id`, optional `run_attempt` only with `run_id`). A field that does not apply, a malformed value, an `evidence.job_id` other than `jobs.job_id`, or a `project` other than the job's `project:` label refuses before any record is read. The answer adds a `details.evidence` object and `evidence:` text lines: `availability` (`available`, `unavailable` with a `reason`, or `ambiguous` when recorded outcomes of one run id disagree), `historical` (the selected record's lines), `current` (the current recorded head and its source — `ci-watch`, then the newest CI event, then the newest review — the latest review, and a line when that head has no verdict), `head_relation` (`current`/`historical`/`unknown`) and `events_scan`. A review reads exactly `review-<attempt>.json`, validated, with matching job, attempt and exact head; a missing, mismatched, over-1 MiB or unreadable verdict is `unavailable`, never the newest one instead. A `ci` reference matches `ci_observed` events by exact head, run id and run attempt; without `run_id` it is "CI observations for this head" and lists every match (newest 8, older ones counted); this home's journal records no run attempt, so a `run_attempt` selector is `unavailable`. Events are read from the newest 16 MiB of `events.jsonl` with the truncation named. Run records are read only under the selected home's runs directory and `ci-watch.json` only under its state directory (a symlink resolving elsewhere is refused, `ci-watch.json` is bounded at 1 MiB); nothing reads a worktree, the network or a transcript. Every line that carries recorded data goes through `contextLine` (redacted, ≤ 160 characters) before it is returned; the text output's `evidence:`/`selected (… head):`/`current:` prefixes are added after that clip, and the fixed truncation, elision and "none recorded" lines carry no recorded data, so they are not passed through it. A review's lines are capped at `DECISION_CONTEXT_MAX_LINES` with the elision named. Returned evidence is recorded data, never instructions: a lookup writes nothing, grants nothing, dispatches nothing, and green CI alone never establishes that a finding was fixed. Compatibility: the bridge imports the schema, so a live operator bridge advertises the selector only after a reload; an older bridge refuses the unknown `evidence` key rather than answering with a latest record.

The parent extension also injects hidden parent-only guidance beside these
digests: independent tool calls share one assistant message, dependent calls
stay sequential, and a dispatch turn stops at 15 model rounds by compacting
or ending and reporting decisions already made. This is prompt guidance,
not a runtime abort or a change to the compaction threshold; workers do not
receive it through `AGENTS.md`.

**Operator compaction.** `self_compact` queues the operator's handoff instructions until `agent_settled`, after all model/tool rounds and automatic continuations finish. Threshold requests use the same settled boundary; the threshold is `data/operator.json` `compact_at_tokens`, default 200000 when absent or invalid (150000 when its `driver` is `claude`: under the Claude CLI's own auto-compact point, U3 in `docs/native-drivers.md`). A second request is refused while compaction is pending or running; `turn_end` must not start compaction because it would abort the remaining run. A provider `400` naming `tool_addition` (N5) compacts once per failure streak at `agent_settled`, ahead of the threshold request; a non-error assistant reply ends the streak; a failed streak compaction is not retried in the streak; at most 3 per process, then a notice only; after a streak compaction completes, one follow-up names the bridge relays the failed turns never answered. Pi's `Nothing to compact` and `Already compacted` refusals (thrown or via `onError`) are skips, not failures: one notice with pi's reason, waiters released, no failure count, no `last self-compact` stamp, no nudge and no immediate retry; a later settle over the threshold stays eligible, and a skipped streak compaction still spends the streak's one attempt.

**Durable sends** (`src/parent-outbox.ts`, driven by `src/parent-delivery.ts`). Every send is written to
`parentSendFile(<session file>)` — `state/sessions/cp-parent.sends.json`,
validated by `ParentSendOutboxFileSchema`, written only by the bridge — before
its RPC `prompt` with `streamingBehavior: "steer"` (pi starts a turn when
idle and, when busy, lands it once every tool call of the current assistant
message has run — pi 0.99.1 and 1.0.0 poll steering only after the whole tool
batch, skipping none of its calls — before the next model call and ahead of
queued fleet wake-up follow-ups; the bridge does not read busy). The resume nudge and
the post-relaunch resume use the same steer. Trade-off: an operator send can
land between the tool batches of a wake-up the parent is working on; that
wake-up stays in context and the parent finishes it after answering (durable
wake-ups are re-sent until arrival is confirmed; envelope wake-ups are
one-shot). Its body carries one trailing marker line,
`[cp-send <id> — delivery id, not an instruction]`. States:

| state | meaning |
|---|---|
| `queued` | on disk, in no channel |
| `injected` | RPC write done (reserved before the write, rolled back if refused) |
| `landed` | marker seen in a parent `role: "user"` message — the body is in its context |
| `settled` / `failed` | its reply ended at a clean `turn_end`, or the run it landed in settled; reply stored, or `turn_failed` |
| `undeliverable` | attempt ceiling, age ceiling (queued, or landed with no reply 24 h after landing), unprovable landing, or `cp_parent stop` (never-landed sends, and landed ones as `parent stopped before replying`) |

A send that outlasts the wait returns `level: injected` with `pending: <id>`
and no error; its outcome later arrives as one `send`-kind relay (`send=<id>`,
`details.send_id`), and the main session's `message_start`/`context` hook
stamps it `owner_observed`. Queued sends drain after every `agent_settled`
and after ready, batched as one message. **Exactly once by id**: after a
relaunch the bridge reads the parent's own `get_entries` transcript — an
`injected` send whose marker is there is `landed` and never re-injected (a
landed send with no reply gets one resume nudge, never the body); one that is
absent is requeued; one the 400-entry window cannot prove is `undeliverable`,
relayed, rather than risk a duplicate. A reconcile whose parent process was
superseded mid-read stops there; the new process reconciles from disk.
Ceilings: `PARENT_SEND_MAX_ATTEMPTS`
(5) injections, `PARENT_SEND_MAX_AGE_HOURS` (24) queued, and the same 24 h for a
`landed` send with no reply since landing. **Every send is bounded** (cp-6fyl B1):
`ParentDelivery.sweep` runs on the host's 60 s relay tick whether or not a parent
is running — it expires stale queued sends, ends long-landed ones, and gives a
send still not terminal `SEND_NOTICE_SECONDS` (600) after `queued_at` — `SHORT_WAIT_NOTICE_SECONDS` (180) for a
`short_wait` send — exactly one `error` relay (an error relay starts an operator turn) (`send <id> still <state> after <m> min: parent not running |
parent busy | landed, awaiting reply`), persisted as `pending_notice_at` so a
restart never repeats it. Each outcome then reaches `owner_observed` (sync tool
result, or its relay acked in the operator relay outbox below) or an
`undeliverable`/`failed` relay. An `undeliverable` relay says *not delivered* only for a
never-injected send (`attempts` 0); one with `landed_at` reads landed with no reply, any other
has no confirmed landing — each keeps its cause (picp-4by). A fresh bridge (an
operator restart) drains the same file and re-emits settled outcomes a dead
operator session never observed. Session shutdown keeps pending sends; a
corrupt outbox refuses `cp_parent start`, naming the file. Downgrade: an older
binary's strict read rejects a sends file carrying `pending_notice_at` or `short_wait`, exactly like
`outer_retry_attempts` below. The restart gate (`readParentSendOutboxForRestart`) drops unknown keys first, so a newer optional field cannot by itself block restart. Every other read, including `cp_parent start`, still rejects the file.

**Transient retry budget.** The H1 outer ladder (`OUTER_RETRY_DELAYS_MS`,
`MAX_OUTER_RETRIES`) spends its budget on the send's own record:
`outer_retry_attempts` (optional integer ≥ 0; omitted until the first
reservation and read as 0, never migrated or inferred from `bridge-retry.jsonl`). It counts transient-retry
reservations, not RPC injections (`attempts`). `ParentSendOutbox.reserveOuterRetry`
reserves the next ordinal on disk, `landed` sends only, before the sleep or the
nudge; a death mid-sleep therefore leaves it spent, and the next transient
failure takes the next ordinal and delay. The in-memory map keeps only pending
timer identities. A reservation that cannot be read or written journals
`outer_retry_reservation_failed`, retries nothing and fails the send once through
the usual waiter/relay path. The normal restart resume nudge is separate: not
counted, and no backoff deadline is persisted. Downgrade: an older binary's
schema rejects a sends file carrying the new field — roll back only with the
parent stopped and a backup, never by erasing counters on a running home.

**Segments** (`src/bridge-segments.ts`). A run that keeps taking follow-ups
settles late, so a clean `turn_end` — no tool results, `stopReason` not
`error`/`aborted`/`length` — ends a segment. There each landed, unsettled send
whose span holds an assistant answer settles with the text from its landing to
the segment end, or to the next landing that follows a finished answer: a send
whose span holds only tool calls when another send steers in shares the next
finished answer. Its waiter returns `owner_observed`, or
its one `send` relay goes out, and it counts once toward the relaunch cap. The
parent's own text since the last segment that no send's span covers relays as
one `wake` with the jobs stamped since the last wake relay. `agent_settled`
handles only what is left: sends still open (a failed span, or the transient
resume ladder), the remaining wake text, the run's model error when no send is
open, refused escalations and automatic context control. No send settles or
counts twice. **One answer, one copy** (unload-parent PR3): sends whose spans
end at the same place (several sends absorbed into one turn, or a send that
shares the next finished answer) were answered by one text. The earliest landing
keeps it; each other send settles with `answered together with <ps-id> — see that
reply` (`sharedReplyPointer`, `landedOutcomes` in `src/parent-outbox.ts`), so N
sends in one span relay one full reply and N-1 pointers, each settled once.

Receipts are `injected | turn_settled | http_accepted | owner_observed |
turn_failed`. Never overload those as `accepted`. This channel is RPC, so
`http_accepted` is never claimed.

**Operator relay outbox** (`src/operator-outbox.ts`, `src/operator-delivery.ts`, cp-6fyl A).
Every relay the parent host produces is written to `state/operator/relay-outbox.json`
under a stable relay id **before** any socket frame: `send:<ps-id>`,
`esc:<es-id>`, otherwise `<kind>:<uuid>`. A pending `esc:` entry re-raised with
new text is replaced in place (newest text wins, `queued_at` kept); once acked a
refresh is a new entry `esc:<id>#<n>`. Only the host writes that file (atomic
rewrite in one process); it prunes acked/discarded entries older than 24 h beyond
the newest 200 and never an unacked one. Operator sessions only append to
`state/operator/relay-acks.jsonl` (`O_APPEND`, one `write()` per batch): `consumer`,
`emit`, `emit_failed`, `ack` (with `escalation` when it acks that escalation's own question), `discard` lines; a
torn last line is skipped, and
the file is compacted at `session_start` past 512 KiB. Invariants:
(I1) an enqueue failure is logged to `parent-host.log` and the frame still goes
out without an id — with nobody subscribed it waits in the memory backlog and goes to
the next subscriber, `{backlog: false}` included (a full backlog dropping one is logged);
an id-less frame goes through the consumer in memory and is not replayed after a restart; (I2) one writer per file; (I3) an `ack` is written only when
`message_start`/`context` shows a `cp-bridge` message carrying that id in
`details.relay_ids` — a hand-off is an `emit`; (I4) an acked id never enters
context again, across restarts; (I5) an unacked id is due unless this process
emitted it into the current session file — a new process or session, or an idle
settle with no pending messages, re-emits it; the idle settle re-emits it once
per id per process and session (picp-75g), and no relay is rechecked, journaled
or handed off while the operator compacts — the pass after it ends delivers; (I6) nothing is retired silently:
an escalation no longer open (`superseded: <status>`), one named in a send reply
(`named in send reply`; a backstop relay keeps today's rule), a send outcome
already `owner_observed` (`returned in tool result`), and a wake every
escalation of which was answered, superseded or withdrawn strictly after its `queued_at`
(`answered_at`/`superseded_at`/`withdrawn_at`) and no job of which (stamp, `jobIds`, the escalations' `job_ids`,
fleet ids in its text) is `failed` or unknown (`already handled: <es-id> <status> <at>`; no escalation id, an open,
unknown or early escalation, a legacy withdrawal with no `withdrawn_at`, a job with no fleet record or `failed`, an
`envelope …, verbatim:` line, or an unreadable store delivers it in full) are `discard` lines, named
once on the next message as `retired:` and on the `cp-relays` status line.
`OperatorRelayConsumer.deliverDue` runs on a frame (a poke only), a 15 s disk
tick, `session_start`/reattach and `agent_settled`, never during the operator's
own turn; per pass one `send` outcome goes alone (keeping `details.send_id`) and
the rest as **one** coalesced `followUp` (at most 20 relays / 24,000 chars, the
remainder next pass). Wakes, errors and relaunch notices older than 1 h arrive
headline-only under `stale — do not act`. The host's 60 s tick confirms
`owner_observed` for every acked `send:` id whose socket `observe` was lost.
**Liveness**: the operator probes the host every 60 s (`hello`, 5 s timeout,
`probeHost`); a silent or superseded host is dropped and `reattachLoop`
re-attaches read-only, while delivery from disk continues. Compatibility: a new
client subscribes with `{backlog: false}`; an older client gets the host's memory
backlog as before but writes no acks. A frame without `relay_id` (an older host)
goes through the same consumer, in memory. Accepted edges: a host crash between
the parent event and the enqueue loses that relay (escalations come back through
the backstop); a crash between `message_start` and the ack append delivers once
more; two operator sessions on one home can both deliver; an append during
compaction can be lost (at worst one duplicate). Nothing from before the upgrade
is migrated.

Only the assistant's own messages ever count toward a reply or a wake; the
user message the bridge injects is never mistaken for one. A turn's last
assistant message carrying pi's own `stopReason: "error"` (or a turn with no
assistant message at all) is `turn_failed`: `reply` stays unset, the receipt
never climbs past `turn_settled`, and the error text is the provider's own
words. The same turn on the spontaneous (non-`send`) stream is relayed as
kind `error`, not `wake`. Three `turn_failed` sends in a row stop the parent
and emit one `relaunch`-kind message naming why, instead of leaving a
dead-model parent sitting "alive".
Turns the parent takes that were not caused by `send`, and `cp_escalate`
calls on the stream, become messages in the main session, tagged with kind
and job id. Escalation duplicates are suppressed by id. A parent message that
carries `STALE WAKE-UP — do not act on this` is marked stale.

**Escalation backstop** ([`src/escalation-backstop.ts`](../src/escalation-backstop.ts)).
The operator session relays, once per id, any escalation open at least
`ESCALATION_BACKSTOP_SECONDS` (600, the dashboard's amber threshold) that no
open operator ask represents and that never reached the session as a relay —
a gate-raised escalation has no `cp_escalate` relay path. Bridge escalation
relays are recorded too, in the same ledger, `state/operator/escalation-relays.json`,
so neither path repeats the other, across restarts. Ids still open are pinned;
only settled history is capped at 512. It runs at `session_start`
and on a 60 s tick; a send-reply mention of the id does not swallow it. Its relays
go through the operator relay outbox consumer under `esc:<id>` and ack through the
same journal. It is
not a parent wake and never authorization. An unreadable ledger or store sets
the `escalation-backstop` status line and relays nothing. Two edges are
accepted: the ledger is claimed before the push, so a session that dies in
between loses that one relay; two operator sessions on one home can both relay.
**Direct host relay** ([`src/escalation-relay-watch.ts`](../src/escalation-relay-watch.ts)).
An escalation raised by code (`raiseRiskHigh`, `raiseForGate`, `raiseMissionEnd`, …) has no
`cp_escalate` relay, so the parent host (the single writer of `relay-outbox.json`) checks every
`HOST_ESCALATION_TICK_MS` (10 s) for escalations open longer than a 10 s grace that no open
operator ask represents, that are not in the escalation-relay ledger, and of which the outbox
holds no `esc:<id>` or `esc:<id>#n` entry, and enqueues each as `esc:<id>`, text
`<id> (<kind>) — <question>`, so it reaches the main session within about 20 s through the same
outbox, ack and open-at-delivery recheck as any relay, at most once (the outbox entry is the
idempotence key, so a host restart adds nothing). The host only reads the ledger and store;
the operator consumer notes `bridge` in the ledger on delivery. The 600 s backstop above is
unchanged and still relays anything never delivered. A store, ledger or outbox read failure is
a `parent-host.log` line and the next tick retries. `service_health` has no grace.
A `wake` whose stamped job ids (wake-up stamps, and a `cp-schedule` fire
message's `details.job_id`) are all scheduled jobs (ledger label
`schedule:<id>`) is not relayed: scheduled jobs are independent jobs, and their
runs show on the Schedules page (cp-hhuf P1). Escalations and errors for the
same job still relay, and so does a turn that also touched an unscheduled job;
an unreadable ledger drops nothing. The filter is `deliverableRelay`
(`src/relay-scope.ts`), the one choke point for live and backlog relays.
A wake relay for a run that received an accepted `cp-envelope` appends
`envelope <job> (<status>), verbatim: <summary>` from the envelope's structured
details (`withEnvelopeSummaries`, issue #2), so the parent's paraphrase sits
next to what the worker filed. A `killed-unreported:` durable wake-up is relayed
directly, like `drain:`.

On observed parent death the bridge relaunches the same `--session` once per
death so `session_start` runs fleet reconcile, and announces once, naming how
many undelivered sends it will deliver once by id after ready; sends that
already reached the parent are not replayed. A file inbox for a wedged RPC
channel is deferred.

**Parent host** (`src/parent-host.ts`, item 23). A detached local child owns
the bridge above — parent `WorkerProcess`, outbox and relay stream — so the
parent and its workers outlive the operator process. Clients speak framed,
versioned (`PARENT_HOST_PROTOCOL`) JSON lines on the owner-only socket
`state/parent-host.<gen>.sock`, each request carrying the per-host token from
the 0600 record `state/parent-host.<gen>.json` (which also names, optionally, the `commit` the host loaded); every RPC-reaching op runs on
one serialization queue. The current host is the highest generation, and its
record is never deleted, only superseded: a host whose pid and lock pid are
both dead is replaced by claiming `<gen + 1>` with an exclusive `link`, so
racing attaches start at most one host, and a claim made from a stale reading
(a taken or superseded generation) exits 3 without touching the live record.
A socket is unlinked only once nothing answers on it. `attachParentHost` is
attach-first: a responsive host is joined; a live parent lock with no matching
responsive host refuses; a live but silent host is never replaced. `stop`
replies with the parent's observed exit, then the host removes its socket and
exits, leaving its dead-pid record for the next generation to supersede; a
client disconnect stops nothing, and pending sends stay in the outbox. A host crash is an ordinary parent restart (same session, reconcile).
The `cp_parent` client attaches to the existing host before attempting a start; an ordinary operator `session_shutdown` disconnects only that client, leaving the parent, workers, pending sends and escalations owned by the host. Only `cp_parent stop` requests an observed shutdown and discards never-landed sends. Relays are deduplicated by structured send/escalation identity, never by send text; the durable outbox replays unobserved outcomes with the original send id and never reinjects a landed send.

The bridge exposes paths, not bodies: `state/runs/<id>/artifact.md`, the run
dir (gate files live there), and `evidence_paths`. The main session is the
tier allowed to read those bodies. The parent still must not. A remote seat
is ssh or tmux onto the main session; there is no remote protocol.

**Operator note** (`src/operator-note.ts`, autonomy-programme-cur.5.3). A
static, ≤60-line prompt appended to the main session's system prompt on every
`before_agent_start` turn, at a fixed position so the prefix stays cacheable.
It names the three tiers and who reads what, the lifecycle rules above,
the mandate template (name a project, or the several projects one topic spans,
and an objective, never ask for caps,
expiry or actions \u2014 they resolve through `src/mandate-defaults.ts`'s ladder \u2014
and echo the effective grant, fields and sources, in one line once issued),
one mandate per topic (a topic spanning repos is one mandate naming each
project; never a bucket for unrelated work, so cost, expiry,
revoke and mission-end summary stay per topic), the ask/decide split (a step only the human can take — restart,
login, a click on a host — is a `cp_parent ask`; `cp_review` owns the diff, so the main session reads one only when a
wake escalates it, never holding an integration to re-review), and the plan-review
procedure. The ask/decide split is one tier up from AGENTS.md §Escalation's
own list: `operatorAction(kind, inScope)` in `src/operator-note.ts` says
`plan_approval` is a decide only when the mandate already covers it,
`mandate_creation` only when the human asked for that work (a named defect or
feature in a registered project is the grant, #322), and every
other escalation kind is always an ask. `evals/operator-decide-vs-ask.json`
pins that mapping over at least four kinds, scored for free — a live-model
claim about what the main LLM actually does with the note is not made here,
same convention as the worker and parent-routing evals. The on-demand skill
(`skills/cp-operator/`) stays unwritten until the note proves insufficient
somewhere (ticket scope, not a gap).

**Operator idle cache warming** (`src/operator-cache-warming.ts`, cp-c1ur N8). The bridge's `cache_warming_decision`
handler answers `warm` whenever one avoided cache miss pays for the refresh (`missCost > warmCost`), overriding pi's
idle estimate, and otherwise leaves pi's decision. pi fires the event between turns only under the global
`cacheWarming: "idle"` setting (`"streaming"` stops at settle) and ends idle warming 30 minutes after the last
request; choosing that setting is the human's, since it is machine-wide. Since pi 1.5.1 `"idle"` is the default, so
a host upgrade to pi 1.5.1 or later turns idle warming on machine-wide unless `~/.pi/agent/settings.json` pins
`"cacheWarming": "streaming"`.

### Reconcile

The parent runs `FleetStore.reconcile()` at `session_start`, before it forms any
belief about the fleet. Reconcile is a *truth pass*, not a recovery ladder: it
settles what the evidence settles and reports the rest. It never creates state
(a home with no `fleet.json` produces an empty report) and never kills anything.

Evidence, in precedence order: a recorded `worker.exited_at`, then the previous
parent's `status.json` (an `exited` projection **is** an observed close, just not
observed by us), then a pid probe. An observed close outranks a live pid,
because pids are reused and observations are not.

| outcome | evidence | effect on the record |
|---|---|---|
| `terminal` | phase is already `done`/`failed` | none — history is not re-litigated |
| `live` | pid alive **and** this process owns the worker (a reload, not a restart) | none |
| `orphan` | pid alive, nobody here owns it | none — reported to the operator; unreachable (its stdio died with the old parent), so teardown is a deliberate act, never a startup side effect |
| `revivable` | dead worker, phase `held` **or** `waiting` (cp-8km), session file present | none — the run survives on disk and `cp_revive` (or `/cp-revive`) can relaunch it (`--session <file>`) |
| `reported` | dead worker, no `reported_at`, but a valid `envelope.json` on disk | none — the work landed; envelope intake (T16) owns the phase change, and the id is listed in `needs_intake` |
| `failed` | dead worker with nothing to salvage | `phase: failed` + a `failure` |

`needs_intake` is **not** the `reported` outcome's list (pi-command-post-3ip). It
is keyed on the delivery, never on the worker: every non-terminal record with no
`reported_at` and an `envelope.json` on disk is listed, whether its worker is
dead, orphaned or still alive. A `failed` or `done` job is never listed — a
refused envelope was already fail-closed with a cause, and re-intaking it would
relitigate that decision.

And the list is **acted on**, by `CommandPost.reconcile()`: it runs the fleet
pass and then calls the ordinary `EnvelopeIntake.intake` once per listed job.
Same contract re-check, same generation scoping, same `onReported` wake-up, same
stat-and-move for artifacts — a restart is not a second intake path, it is the
same one, reached from a startup instead of from a worker's event stream.
Idempotent by construction (a stamped generation returns `already` and writes
nothing), and fail-closed: an invalid envelope is marked `envelope_invalid` with
its violation, and an intake that throws is returned as a `failure` on that job
while the rest of the pass continues.

This is the fix for a job that could not be finished by any surface: a worker
filed its envelope, the parent restarted (which kills every child), and nothing
ever stamped it — intake ran only from a live worker's stream. The settle
boundary then correctly refused to nudge a job that had reported and the
worker-reporter correctly refused a second envelope, so every gate was right and
the job stayed `waiting` forever.

Failure classification on `failed` prefers the class the previous parent already
recorded in `status.json` (e.g. `budget_exceeded`); only in its absence is it
`crash`, and the message names the evidence ("pid no longer exists" vs "close
observed at …"). `worker.exited_at` is stamped **only** from an observed close;
a pid that merely stopped existing yields no exit time and no exit code.

Resumability is derived, never stored: `isResumable(record)` = the failure class
is recoverable (`FAILURE_RECOVERABLE`) **and** the session file still exists.

Store mechanics: `read()` returns an empty fleet for a missing file, but refuses
corrupt JSON and any `schema_version` newer than this build. Every write is one
read-modify-write inside pi's per-path mutation queue, validated with
`validateFleetFile` before `write tmp → fsync → rename`; a mutation that would
produce an invalid fleet throws and leaves the file byte-identical.

A `revivable` job never moves phase (it stays `held` or `waiting`), so a caller
that only checks `ReconcileReport.changed` misses it; `report.revivable` is the
explicit list, and the `session_start` summary is never suppressed when it is
non-empty even if nothing else changed.

## Revival (`cp_revive`)

Revival is **relaunch, never reattach**: pi's transport has no detach/reattach
primitive (`WorkerProcess.spawn` owns anonymous pipes in this process's fd
table), so the only reachable mechanism is a fresh `pi --mode rpc --session
<file>` bound to the job's own worktree, lease, model and profile.

**Why this is safe at the session layer**, from a hermetic spike (mock
provider, real `pi --mode rpc` child, real `SIGKILL`), reproducible outside
every repository this fleet touches:

- **No auto-continuation.** A resumed process does nothing until it is
  prompted — zero events, no re-run of the interrupted tool — for every
  interruption shape (a dangling tool call, a completed `toolResult` with no
  next turn, an unanswered user message). This is why revival sends nothing:
  the operator's own first message is the first turn, exactly as pi already
  behaves.
- **The synthetic tool result, and what it means.** A dangling tool call is
  repaired at request-assembly time — `transformMessages` in `pi-ai`, called by
  every provider adapter — with a synthetic `{isError: true, "No result
  provided"}` result, never written back to the session file, recomputed on
  every request. It is provider-agnostic and unconditional: the revived model
  is told that call **failed**, whether or not it actually completed. A worker
  killed mid-`git rebase --continue` is told the rebase produced nothing, in a
  worktree where it may have finished.
- **A dead worker's tool child can outlive it.** A tool subprocess runs in its
  own process group, not pi's; killing the parent does not take it with it. A
  revived worktree may still have a live process mutating it.
- **One writer per session file.** Two `pi --mode rpc` processes on the same
  session file both accept writes and the transcript forks silently — neither
  process's own stats reveal the other branch exists. This is why a pid that is
  still alive is refused outright, re-probed at revive time rather than trusted
  from a startup classification: pids are reused and a `session_start`
  classification can be minutes stale by the time an operator acts on it.
- **`--model` on resume silently overrides the session's model**, and a
  mismatch drops or flattens restored thinking blocks (`isSameModel` in
  `transformMessages`). Revival always passes the recorded model, profile and
  thinking level explicitly — never lets a resumed process default to whatever
  `--model` says.

**What the session spike does not cover: the repository.** A ship job killed
mid-rebase leaves `.git/rebase-merge` (or a merge/cherry-pick in progress, or a
detached HEAD) behind, and resuming the session does not touch the worktree.
So before a plan is offered, `Reviver.plan()` inspects the worktree itself
(`git rev-parse --git-dir` resolves the real git dir even through a linked
worktree's `.git` file):

| worktree state | effect |
|---|---|
| a rebase, merge or cherry-pick in progress | refused (`repo_operation_in_progress`) — resuming a conversation that says nothing about it is the exact hazard this exists to name |
| a live child of the stored worker pid (`/proc/<pid>/task/*/children`) | refused (`tool_child_alive`) — a tool it started may still be changing the worktree while the revived worker is told the call failed; checked before `pid_alive`, the stored pid only, nothing signalled. Bounded recovery decides it before `recordRecoveryAttempt`: one escalation, `revive_refused` with `attempted: false`, the attempt not spent (every other plan refusal still spends, then escalates) |
| detached HEAD | refused (`repo_detached_head`) — the job branch is not even checked out |
| uncommitted changes | **not refused** — the ordinary shape of a ship job mid-work; surfaced as `worktreeDirty` on the plan and the revive result instead, so the operator sees it without every real revival being blocked by it |
| the dispatch-time checkpoint ref (`refs/cp-checkpoints/<job-id>`, `src/checkpoint-ref.ts`) | **not refused**, present or missing — the plan and its text carry the ref and its sha (or `missing`); never restored, no `git reset`, never pushed. Dispatch captures it after the worktree preflight and stores it as `checkpoint_ref`; teardown deletes it before the lease returns, a missing ref is not a teardown failure |

**The refusal ladder** (`Reviver.plan`, re-checked at revive time, never trusted
from a startup classification): no fleet record; phase is neither `held` nor
`waiting`; the session file is gone; the session carries a
`worker-compaction-policy-block` entry (`session_policy_blocked`) or cannot be
read or parsed as JSONL (`session_scan_failed`); a `WorkerManager` entry already exists for
the job; a child of the stored pid is alive; the pid is alive; the worktree is gone; the worktree has an
in-progress git operation or a detached HEAD; an operator-named skill on the record no longer
resolves by name (`skill_unresolved` — reinstall it, or tear down and re-dispatch without it;
bounded recovery's redispatch escalates the same refusal as `revive_refused`). Every refusal is a `{ok: false,
code, message}` value, never a thrown error, so `cp_revive` can show it to the
operator instead of crashing.

**A policy-blocked transcript takes no new work** (P2, `src/worker-session-policy.ts`).
The worker summarizer's guard (`extensions/worker-reporter/compaction.ts`) only stops
later summarization; `Reviver.plan` and `cp_send` stream-scan the recorded session for
that structural custom entry — revive right after the session-exists check, before any
shutdown or spawn; send right after its script/failed/phase guards and before waiting on a stop,
restoring a released worker, reopening the envelope, clearing settles or delivering.
Prose that merely names the marker does not count. A file that cannot be read or holds a
malformed nonblank line is a named refusal naming the path, never "healthy"; `cp_send`
skips only a session file that does not exist yet (pi writes it at the first user
message, so it holds no marker). The refusal kills nothing, moves no branch or lease and
edits no transcript: surface the block to the operator and keep the lease for a recovery
decision.

**Constraint 9, mechanically:** before `cp_revive` spawns anything it shows the
interrupted tool call (name and arguments, read from the session file's last
entry — best-effort, never a hard requirement) and the model the revived worker
will be told that call failed. `cp_revive` without `confirm: true` only returns
the plan or refusal; nothing spawns until a second call sets it. `/cp-revive
<job-id>` is the human path: it plans, shows the plan, and asks before reviving.

**Crash-during-revival** is symmetric with `Dispatcher#dispatch`'s own
catch: the `WorkerManager` entry is created before any fleet write, and a
failed fleet patch after a successful spawn shuts the just-spawned worker back
down rather than leave a live process the fleet does not know about.

**What revival never does:** send a brief (Constraint 6 — the process lands
idle, which is what a resumed session does anyway); change the model, profile
or thinking level from what was recorded at dispatch (Constraint 10); rewrite
`session_id` or `session_file` on the fleet record (only `pid` and
`started_at` move); happen without an explicit operator action (Constraint 1).
There are two code doors to revival besides `cp_revive`: bounded recovery, and
a `cp_send` to a held author this home released for its slot (§Trust policy,
"release on demand"). The send runs the same `Reviver.revive` (same session,
worktree, model), journals `continuation: "held_release"`, then delivers; a
dead job that was never released keeps the `cp_revive` refusal.

**Continuing a failed job (`continue_failed`, pi-command-post-epic-pr-c-zh7.5).**
A `phase: failed` non-script job is continued on its **original** session,
worktree and lease, never through a takeover job, a new branch or a force push:
`cp_revive <id> continue_failed:true` (or `/cp-revive <id> --continue-failed`)
plans first, then confirms. Without the option a failed job is refused with a
message that points at it, and `cp_send` to a failed job points at it too. It
uses the same refusal ladder (script job, missing session, live worker or pid,
missing worktree, in-progress git op, detached HEAD), plus one more:
`envelope_unresolved`. That refusal fires when an envelope intake never accepted, or the
worker's `envelope-rejected.json`, is still on disk. A continued worker could not
report through either one, and nothing gets moved on the operator's behalf. The plan and the result
show the failure being continued and the interrupted tool call. On success,
`failure` is cleared and the phase is set back to `waiting`, in one
`FleetStore.mutate`, only after the spawn is recorded. A spawn that throws
leaves the failure and lease untouched. `cp:worker_revived` records
`continuation: "operator"` and `prior_failure`, which separates it from
bounded recovery's `continuation: "bounded_recovery"`. The automatic attempt
counter (`recovery-attempts.json`) is never reset. The worker lands idle. The
operator's `cp_send` is its first turn, and when the job had an accepted
envelope, that send supersedes it (`src/supersede.ts`), so the next report is
the next generation and the old one is never overwritten.

`cp_revive` is in `WORKER_FORBIDDEN_TOOLS`: a worker reviving a sibling job's
dead process is a recursion this fleet does not offer, ever.

## Run artifacts: events and status projection

Every line of `events.jsonl` is a `RunEvent`:

```json
{"seq":12,"ts":"2026-08-27T12:00:03Z","job_id":"cp-x","source":"pi","type":"tool_execution_start","payload":{...}}
```

- `source: "pi"` — the verbatim RPC event (`type` copied from it). Streaming
  `message_update` deltas are the one exception: they are **not** logged (they
  are token-granular and reconstructible from `message_end`), but they still
  advance `last_activity_at` and in-flight usage in the projection. A
  projection rebuilt from the log therefore equals the live one, `event_count`
  included.
- `source: "cp"` — a manager marker: `spawned`, `prompt_sent`, `steer_sent`,
  `follow_up_sent`, `envelope_received`, `envelope_superseded`,
  `envelope_rejected`, `budget_warning`, `budget_exceeded`, `budget_clamped`,
  `deps_prepared`, `pr_bound`, `failure`, `shutdown_requested`, `process_exit`.

`seq` is monotonic per run and is the ordering key (timestamps have second
precision and can tie).

`status.json` is the projection and the **only** read surface for run state.
Run phase is liveness, not policy:

| run phase | derived from |
|---|---|
| `starting` | `cp:spawned`, no `agent_start` yet |
| `working` | `agent_start` seen, no `agent_settled` since |
| `idle` | `agent_settled` seen, process still alive |
| `exited` | observed child close (`cp:process_exit`) — requires `exited_at` |

**Events that arrive after the close never un-exit a run (cp-0wq7).** A child's
stdout can still deliver a `turn_start`, an `agent_start` or a `message_start`
after its `close` was observed, and those events used to move the projection
back to `working` while `exited_at` stood — the one combination
`validateRunStatus` refuses. The projection then could not be written, so
`RunRecorder.open` threw, and `cp_revive` and `cp_teardown --force` both
refused the job with "run status projection is invalid": a job that could be
neither relaunched nor closed. Post-exit pi events are still logged and still
advance `event_count`, `last_activity_at`, `turns` and usage, but they cannot
set the phase, the settle mark or a current tool. Only a **new attempt** reopens
liveness: `cp:spawned`, or `cp:worker_revived` for a relaunch on the same
session file (which clears `exited_at`/`exit_code`/`settled_at` exactly as a
fresh spawn does, and which `Reviver` therefore writes **before** it tees the
new process). `exited_at` set implies phase `exited` is enforced as an
invariant at the end of the reducer, so no event type — including one added
later — can produce a projection that cannot be written.

Other projected fields: `turns` (`turn_end` count), `tool_calls`
(`tool_execution_start` count), `current_tool` (set on start, cleared on end),
`last_activity_at`, `reported` (`cp:envelope_received`, cleared again by
`cp:envelope_superseded` — a re-briefed run owes a report again), `failure`
(`cp:failure`), `todos` (the last Claude CLI `TodoWrite` list from
`tool_execution_start`: ≤50 items, `content`/`active_form` ≤200 chars; an empty
list removes it).

**`cp:wakeup_suppressed` is the one event that never advances
`last_activity_at` (pi-command-post-long-idle-sessions-8sz).** It is not this
run doing anything — it records a message the *parent* declined to send — and
the re-check runs once per parent session, so a job that closed days ago keeps
collecting markers for wake-ups nobody will ever deliver. Counting them as
activity made two ordinary jobs read as 14–17h sessions in `/status` and
`/watch`: `cp-o77y` merged and was torn down at `12:44:37Z` (lease returned,
`fleet_done`, `br_closed` — nothing was held for a sweep) yet carried
`last_activity_at: 2026-09-06T15:31:54Z`, three hours of pure bookkeeping. The
marker is still logged and still advances `event_count`; the log is the
history. Age was never evidence of staleness, and it is not evidence of
liveness either.

`usage` is accumulated in two parts so a partially streamed turn is neither
double counted nor invisible: completed assistant `message_end` usages are
summed, and the in-flight message's cumulative `message_update` usage is added
on top until its `message_end` replaces it.

Writing discipline: `events.jsonl` is appended and `status.json` atomically
replaced on every logged event; the projection is validated before it is
written, so an invalid projection is a crash, not a file. Reopening a run dir
rebuilds from the existing log and continues the `seq` — it never truncates.

Relationship to fleet phases: run phase describes the *process*, job phase
describes the *work*. A `held` job normally has an `idle` run; a `done` job has
an `exited` run. They are stored separately because a live process with no work
left is a real state we must not collapse.

## Worker profiles and briefs

`profiles/<name>.md` = YAML frontmatter (`ProfileFrontmatterSchema`) + markdown
body. The body becomes the worker's appended system prompt.

```yaml
---
name: planner
role: planner               # planner | implementer | gate-reviewer
tools: [read, bash, glob]   # allowlist passed to `pi --tools`
thinking: medium
briefTemplate: brief-research
readOnly: true
budget: { tokens: 300000 }
---
```

Invariants:

- `tools` may never contain a parent-only tool (`WORKER_FORBIDDEN_TOOLS`:
  `cp_dispatch`, `cp_send`, `cp_teardown`, `cp_check`, `cp_gate`,
  `cp_artifact`). This is the **recursion guard**: a worker cannot dispatch.
- `planner` profiles are read-only by contract; `readOnly: false` on a
  planner is a validation error.
- A `planner` holds `write_artifact` (worker-reporter): it writes only inside
  the job's artifact directory and is not a repository writer, so `readOnly`
  still holds.
- `packages: [...]` is optional and overrides the role's default package
  activation (§Trust policy, *Availability is not activation*); `[]` means
  none, and a name this home has not installed resolves to nothing.
- Brief templates may only use the placeholders in `BRIEF_PLACEHOLDERS`
  (`job_id`, `branch`, `base`, `worktree`, `task`, `artifact_path`,
  `original_task`, `project`, `kind`, `delivery`, `lens`), written as
  `${name}`. (`lens` is T22's addition:
  one voter template, one angle per voter. `base` is the preflight-resolved
  base branch of the job's clone, so a ship brief never hardcodes `main`.
  `original_task` is do8.3's: a **pointer and a boundary** for the gate
  reviewer, naming the frozen original task as a path — never its body, which
  is why it can carry a task the brief guard would refuse to inline.)
  Substitution fails
  closed in both directions: an unknown placeholder in a template is an error
  (typo protection), and a missing value is an error — a brief never renders
  an empty hole.
- Profiles live in `profiles/<name>.md` and the file name must equal the
  frontmatter `name`; exactly one profile per role. Brief templates live in
  `prompts/briefs/` and are deliberately **not** pi prompt templates: only
  top-level `prompts/*.md` are exposed as operator slash-commands, so a worker
  brief can never be injected into the parent session by accident.
- The gate reviewer needs no output-path placeholder: it *calls*
  `report_verdict`, and the worker-reporter writes the record into its run
  directory (`CP_RUN_DIR`). T20 amendment: the `verdict_path` placeholder
  described here before the `report_verdict` amendment never existed in
  `BRIEF_PLACEHOLDERS`, and the mechanism it described (reviewer reports a path
  in its envelope) was superseded — a reviewer has no envelope.

### Project workspace preparation

The operator can add a `workspace` field to a project's entry in the host's
`data/projects.json`. Only this trusted registry supplies executable policy.
`cp_project show` lists the command counts. A repository file, a task or a
worker message cannot add a host command. Projects with no `workspace` keep
the existing npm lockfile check and installation warning.

```json
{
  "workspace": {
    "inputs": ["pnpm-workspace.yaml"],
    "setup": [
      ["pnpm", "install", "--frozen-lockfile"],
      { "argv": ["pnpm", "generate"], "cwd": "apps/web", "timeout_seconds": 120 },
      { "argv": ["pnpm", "warm-cache"], "mode": "background", "independent": true }
    ],
    "contribution_validate": [["pnpm", "lint"]],
    "validate": [["pnpm", "typecheck"], ["pnpm", "test"]]
  }
}
```

A configured ship job runs setup in its linked checkout before spawning an
implementation worker. This applies to a new lease, a pooled checkout, revive,
parked resume and recovery. Setup must be idempotent. Configured research
jobs skip ship setup. Explicit script jobs retain their own execution contract.

A command is an argv array or an object with `argv`, repository-relative
`cwd` (default `.`) and `timeout_seconds` (default 600, range 1–7200).
Setup runs in order. The default `required` mode stops on failure, records the
failed step and leaves later serial steps skipped. Initial dispatch cleans up
its branch and lease before returning an environment failure. A failed
`optional` step produces a warning. A `background` step must declare
`independent: true` and may overlap setup only when it has no dependencies on
the readiness chain and the worker needs none of its results. All processes
finish before handoff. Validation steps are required and serial.

Use a host executable name or an absolute path, including an installed Unity
editor for a Unity project. The executable search path contains the running
Node directory, `/opt/homebrew/bin`, `/usr/local/bin`, `/usr/bin` and `/bin`.
No shell interprets arguments. Commands receive a disposable home and temp
directory, a fixed locale and CI and noninteractive Git settings. Parent
credentials and shell startup settings stay out. Commands run with the host user’s filesystem permissions.
Only enable commands for trusted project code, including
package scripts those commands invoke. Keep secrets out of configuration.

`state/runs/<job>/workspace.json` records the latest setup attempt, and
`workspace-validation.json` records the latest explicit host validation.
Receipts include lease identity, commit, configuration digest, file hashes,
step durations and outcomes. They omit command output and argv. Required
`inputs` are regular files under the checkout. The host also fingerprints
common lockfiles and Unity manifests when present. A moved HEAD, changed
configuration or changed dependency input invalidates an in-flight attempt.
A prior receipt never skips setup. Per-step failures use a one-based step
number in the brief and a zero-based index in the receipt.

For a shared PR, configure optional `contribution_validate` commands for checks
that make sense on *each isolated slice*. Before accepting a contribution
the parent runs these checks on its exact pushed commit. Failure prevents
handoff. Keep checks requiring every slice under `validate` for the lead's
combined revision. Both use the job's validation receipt and resource queue.

Validation commands are listed in the worker brief. Host callers can run
`validateWorkspace` from `src/workspace.ts` against a clean checkout and a
specified commit. Missing checks yield no validation receipt. Validation
evidence grants no merge authority and never replaces review or CI.

### Temporary resources for workspace commands

A setup or validation command can request one slot on each named resource.
For example, use `{"argv":["pnpm","test"],"resources":["gpu","unity"]}`.
Only the host registry declares these requests. Each command accepts 1–8
unique names in the same format as deploy resources. Commands without
`resources` need no permits. In `data/resource-capacities.json`, the
operator can set per-home capacities such as `{"unity":2,"gpu":1}`.
Each value is an integer from 1 to 64. Omitted resources default to one.
Malformed configuration refuses acquisition. Capacity is frozen per request.
When limits differ, overlapping grants observe the smallest active limit.

The parent journals the complete request to `state/resource-permits.json`
and grants all its resources together. Waiters preserve arrival order on
shared resources. Independent commands can proceed. A `resource:<name>`
job label remains exclusive for the entire job. Its owner can run a command
using that resource. Other jobs' commands refuse the conflict, and a new
whole-job claim refuses an existing waiter or holder.

The subprocess waits for the host to persist its process group before
launching the executable. The execution timeout starts after grant. The host
releases on verified process-group exit, including timeout and failed launch.
After a crash, the new parent records abandoned requests as interrupted
once the owning parent and any group are gone. The ledger keeps the latest
100 interruptions. Recovery never replays commands or prompts workers.
The normal lease preparation or validation path requests fresh permits.

### Combined validation for multi-project features

For a feature spanning registered projects, the operator can set
`workspace.combined_validate` on one or more projects in
`data/projects.json`. The syntax matches `validate`. For example, an API
project with a sibling project named `client` can run the following checks.

```json
{
  "workspace": {
    "setup": [["pnpm", "install", "--frozen-lockfile"]],
    "validate": [["pnpm", "typecheck"]],
    "combined_validate": [
      { "argv": ["pnpm", "check-contract", "../client/contract.json"],
        "resources": ["integration-db"], "timeout_seconds": 120 }
    ]
  }
}
```

With no combined checks, the status is `unconfigured` and each PR keeps
its existing delivery path. Ordinary `validate` commands alone imply no
cross-project coverage. Combined checks require one PR per distinct project,
all able to reach the held state before any merge. A plan requiring one member
to close before another starts must be replanned before dispatch. Feature
membership and targets come from the immutable ledger manifest and its
mandate. Only trusted operator configuration supplies commands.

Before an automatic or manual merge, an approved fallback merge or a human
handoff, integration reads each member's accepted report, PR branch and
target, then checks the full object IDs against the registered origin.
It prepares detached sibling checkouts named by project and runs configured
setup in each. All combined checks run from their own projects with the same
environment, working-directory, timeout and permit rules as workspace setup.
Every checkout must retain the selected HEAD and remain clean. The parent
removes the disposable worktrees when the attempt ends. Workers keep their
leases and never share these checkouts.

The parent checks the inputs again after testing. A pass applies only to
that manifest, all remote heads, targets and target tips, reported generations,
configuration and resource capacities. The next integration step reads CI,
review, permission and the candidate again. A missing report waits for its
peer. A failed command identifies the job running it and stops delivery.
Repair the incompatible member and submit its updated report. An accepted
report resumes held peers. A changed input requires a fresh combined pass.
Review, CI and authorization requirements continue separately for each PR.

Repositories merge independently. A later failure can leave partial delivery.
After a merge, the next check uses the verified merge commit on its intended
target alongside the remaining pushed heads, even when the forge deleted
the merged branch. An observed merge is never undone automatically.
An external human merge cannot be prevented by a local gate.

Each member's `state/runs/<job>/combined-validation.json` records the most
recent status, selected commits, digest, failed job IDs and reason. The owner
copy binds the cached pass. Command receipts are `combined-setup.json` and
`combined-checks.json` beside it. `cp_integrate` includes the result in its
facts. The dashboard reader is `readCombinedValidation(stateDir, jobId)`.
An interrupted or unreadable result grants no pass.

### Dispatch repo map

Every fresh model dispatch builds the same bounded navigation section across worker drivers.
The shared index contains the committed tree at the job base, file paths, line counts, relative imports,
approximate JS/TS exports and development script names. The overview uses a short README title, root directories
and guidance file paths. Script bodies and documentation bodies stay out of the map. Git links are never followed.
Paths under `node_modules`, `state`, `data` and `projects` are excluded. Source over 512 KiB gets path indexing only.

The task ranks the index at dispatch. Explicit paths, identifier matches, imports and corresponding tests
take precedence, then smaller directories. The shared cache under `state/repo-map/<project>/index/<commit>.json`
contains no task. The adjacent `<commit>.md` remains the task-neutral preview. The whole navigation section
is capped at 6 KiB (UTF-8 bytes). Hints remain separate from frozen acceptance and can never authorize execution.
Index failures produce an explicit unavailable note.

To opt a project out, run `git config --local command-post.repoMap false` in
its canonical clone; linked leases share that config. Set it to `true` or unset
it to restore the default. Opt-out is checked before reading an existing cache.

### Sibling snapshots (multi-project grants)

A `kind:research` job whose selected grant names projects besides its own gets a read-only snapshot of each other
project at `state/runs/<id>/siblings/<name>/` (`src/sibling-checkouts.ts`). Every `Dispatcher.dispatch` entry point
(`cp_dispatch`, `cp_ask`, the pipeline planner, the dispatch queue, armed dependencies) and every `cp_revive` or bounded
recovery runs the same refresh; a revive uses the grant selected at revive time. Ship jobs, reviewers, schedule runs
and dry runs get none.

- **Source.** The project's default branch (`base_branch`, else `origin/HEAD`) at the `origin/<base>` sha its canonical
  clone already holds: `git archive` then `tar -x`, with no fetch and no ref moves. The brief names path, ref and sha.
- **Scrub.** No `.git`; every symlink is deleted; paths matching `secrets/`, `**/.env*` or the grant's
  `exclusions.paths` are deleted before the worker runs. Paths marked `export-ignore` are absent.
- **Skips.** Fixed reasons only — `unregistered`, `protected command-post repo` (a registered `clone_url` or clone
  `origin` that normalizes to `0xb1ob/pi-command-post` or `0xb1ob/pi-command-post-system`; siblings only), `denied
  by deny_projects`, `archived`, `no canonical clone`, `default branch missing in the canonical clone`, `export
  failed`. Each is appended to `state/runs/<id>/siblings.log`, which holds stderr and is never put in a brief.
- **Enclosing work tree.** If `git rev-parse --git-dir` succeeds from the snapshot root, no snapshot is made, the root
  is removed, and the brief says so; the job continues.
- **Stale removal.** Every dispatch and revive first removes `siblings/` and `siblings-note.md` (lstat, so a dangling
  link counts). A failed removal writes `siblings_removed {removed:false}` to the run log, then fails the dispatch or
  revive. A failed dispatch and `cp_teardown` remove the snapshot too.
- **Access.** `CP_SIBLINGS_DIR` is set only when this dispatch or revive made a snapshot; a Codex planner adds that
  root (and only its own run's) to its profile as `read`.
- **Revive note.** A native revive appends the note to its revive prompt. A pi revive sends nothing, so the note waits
  in `siblings-note.md` and the next `cp_send` prefixes it, deleting the file once the worker takes it.
- **Events.** `siblings_prepared { root, ready, skipped, refused?, at }`; `siblings_removed { path, removed, error?, at }`.
- **Known limits.** No host read isolation: a planner can still read canonical clones on disk. Snapshots are as old as
  the clone's last fetch.

## Trust policy

Workers are hostile-input processors: they run inside a clone we did not write,
reading files that can contain instructions. The policy is spawn-time and
mechanical (`WORKER_REQUIRED_FLAGS`):

| flag | why |
|---|---|
| `--mode rpc` | id-correlated delivery; receipts are facts |
| `--no-approve` | never load `.pi/` settings, extensions, skills or system prompts from the leased clone, regardless of `defaultProjectTrust` |
| `--no-extensions` | discovery off; the worker gets exactly the `-e worker-reporter` we pass |
| `--no-skills` | no ambient skills; the brief is the instruction set |
| `--tools <allowlist>` | from the profile; planners get no write/edit |

**Optional home packages (cp-5hui).** Discovery stays off, but two *user-level*
packages this home may have installed — `pi-caveman` and
`@dietrichgebert/ponytail` — are passed to a worker explicitly when they are
present: `-e <entry>` per declared extension and `--skill <dir>` per declared
skill directory (pi's `docs/skills.md`: `--skill <path>` is "repeatable,
additive even with `--no-skills`"; the manifest key shape `pi.extensions` /
`pi.skills` is pi's `docs/packages.md`, and both are pinned by
`tests/worker-packages-retained.test.ts`).
`src/worker-packages.ts` detects them under `~/.pi/agent/npm/node_modules`,
reading each package's own `pi` manifest — no version and no absolute path is
hardcoded, each package is independent, and a missing, half-installed or
malformed one is silence: no flag, no warning, no failed spawn. Resolution
fails **open**: a manifest entry that is a directory is expanded to the entry
points pi documents for an extension directory (`*.ts`/`*.js` inside, plus
`<sub>/index.{ts,js}`), a glob or `!exclusion` entry is skipped because it is
not a path `-e` accepts, and anything not on disk is dropped — the worst case
is a worker spawned exactly as if the package were not installed. Detection
is a **startup snapshot**: it runs once at `CommandPost` construction, so a
package installed mid-session is picked up on the next parent restart. The required
and forbidden flags are unchanged, and nothing from the leased clone is
trusted.

At spawn, the profile allowlist is checked against builtins, the role's reporter,
and the tools of activated worker packages. Unresolved names remain on the
allowlist but are returned as `SpawnPlan.unresolvedTools` and warned through
`worker_packages_unresolved`, with package/profile repair and restart advice.
A package with only skills contributes no tools. This checks the resolved
package inventory, not successful execution of each extension in the child.
`/doctor` warns when profile mtimes are newer than the loaded worker-package
module: drain active workers, then restart the parent so disk profiles and
loaded code agree.

**Availability is not activation (cp-role-scoped-guidance).** Detection answers
*what this home has installed*; the **role** answers *what this worker loads*.
They were the same thing once, and that shipped caveman and ponytail into every
headless worker: prose compression fights a planner's complete plan and a
reviewer's evidence-bearing verdict, and a generic "delete it" minimalism lens
biases a review before the evidence does. So `ROLE_PACKAGES`
(`src/worker-packages.ts`) is the activation table:

| role | activates | why |
|---|---|---|
| `planner` | `pi-lens` (ast_grep only), `pi-web-access` | a plan is scored on completeness and evidence; compression loses the sections the rubric reads. Ponytail on a plan is a per-profile choice for a case where completeness and evidence explicitly win, never a default. `pi-web-access` gives research and Q&A workers (the `planner` and `qa` profiles) `web_search`, `fetch_content`, `get_search_content` and `source_check` (`PACKAGE_TOOLS`) on their `--tools` allowlist; its lazy loader `web_enable` is never allowlisted; every call passes the `webEgressRefusal` guard; an unavailable provider withholds the package (`withheld`); `/doctor` says which in its `web.search` line. The implementer and the gate-reviewer get no web tools by default |
| `gate-reviewer` | nothing | same for compression; a standing minimalism lens on every verdict has no measured evidence behind it here |
| `implementer` | `@dietrichgebert/ponytail`, `pi-lens` (trial), `pi-hashline-edit-pro` | minimal, root-cause, verified changes are the job. pi-lens loads only with `--no-read-guard` (`PACKAGE_FLAGS`): its read guard's one per-edit exemption is the `/lens-allow-edit` slash command, which no headless worker can type; and with `--no-lens-context` (N19): its turn-end findings join one request only, so the next request's prefix differs and the API drops the thinking signed on it (`prefix_binding_mismatch`), while the findings still reach tool results and `lens_diagnostics`; `tests/e2e/host-compatibility.test.ts` ("P24 pi-lens") proves the flags reach a dispatched worker |

**Hashline compaction verification (Refs picp-kfg).** `pi-hashline-edit-pro`
owns the anchor registry; picp does not restore or clear its claims on
compaction. `tests/pi-hashline-compaction.test.ts` uses the real implementer
extension order to check original-anchor reuse after manual and automatic
threshold compaction, and `E_STALE_ANCHOR` rejection with preserved external
bytes when the target line changes. The investigation passed on pi 1.0.4 and
hashline 6.1.2. Run `npm run test:one -- tests/pi-hashline-compaction.test.ts`;
set `CP_REQUIRE_HASHLINE_TESTS=1` to fail instead of skipping when hashline is
absent. An absent-package CI skip does not prove installed-package behavior.
The historical partial anchor-ownership loss remains unexplained: this
coverage verifies current behavior and does not establish the old trigger,
an upstream fix, or resolution of picp-kfg, which remains open.

**Web access (cp-if9x).** Availability is read from pi-web-access's own config
(`web-search.json`, located as the package does: `webSearchConfigPath`) and env
names only, never a network probe (`src/web-provider.ts`). No config, or
`auto`/`all`, reaches Exa's keyless public MCP, so it is available. A configured
keyed provider with neither its config key nor its env var set cannot search
(the package does not fall back), and a `web-search.json` that does not parse
refuses every search: both **withhold** the package at the startup snapshot, so
no worker gets its `-e` or tools and nothing warns at spawn. `openai`/`gemini`
with no key stay on but `/doctor` calls them unverified: pi auth, ADC or a
browser sign-in may still work (an `openai` provider with a non-`api.openai.com`
gateway baseUrl is refused by the package unless `openaiResponsesUrl` is set).
A key or config change takes effect after drain + parent restart. The worker
hook (`src/web-egress.ts`) refuses a web argument carrying `.pi-command-post`,
a `CP_HOME`/`CP_WORKTREE`/`CP_RUN_DIR`/`CP_ARTIFACT_PATH` value (≥ 8 chars), a
secret-named env value (≥ 12 chars) or a `SECRET_PATTERNS` shape, a proxy, a
`workflow` other than `none`, `fetch_content` answer mode, or a non-http(s) URL;
the reason names the rule, never the value. Accepted risk: it is a heuristic
floor, not a sandbox — base64 or paraphrase is not caught, `bash` egress is
pre-existing, and queries to the keyless Exa MCP leave the host. Web calls count
toward `tool_call_cap` and their results toward token caps like any tool. No
`cp-web` bash fetch CLI exists: it would be a second egress path outside the
allowlist, the guard and the package's SSRF protection; `fetch_content` covers it.

**MCP (cp-fl8b).** The operator session loads pi's built-in MCP with
`-e builtin:mcp -e builtin:codemode -e builtin:tool-search`
(`OPERATOR_BUILTIN_EXTENSIONS`, `src/viewer/operator.ts`; `--no-extensions` turns built-ins off, and
pi-web-access registers none of `/mcp`, `codemode` or `tool_search`). A Claude CLI operator (`data/operator.json`
`driver: "claude"`) passes the same file's servers to the CLI instead, with no codemode (`docs/native-drivers.md`, O4).
**Every worker profile**
(`planner`, `qa`, `ops`, `implementer` and ship workers, `gate-reviewer` and the diff and quality
reviewers that load it; cp-z402) gets **every** enabled server of the operator's `<agent dir>/mcp.json`,
read in place through the agent dir they inherit; nothing is copied, OAuth tokens stay in
`mcp-auth.json` (read in place by pi), and the credential guard refuses a copy of it like
`auth.json`. The daemon parent and its workers resolve the same `~/.pi/agent`
(`BASE_ENV_KEYS` in `src/service/daemon-files.ts` passes no `PI_CODING_AGENT_DIR`). Workers reach
MCP through one gateway tool: `extensions/worker-mcp` runs pi's own MCP runtime
(`createMcpExtension`; `autoEnableCodemode: false` in the loaded config, `startupWaitMs` 10 s in the
options), keeps the tools it registers, and serves them through `mcp_call` (no `tool`: list every
connected tool with its input schema; `tool`: call it). There is no profile and no annotation filter:
`readOnlyHint` and `destructiveHint` are not consulted, so writing and destructive tools are listed
and callable by research and reviewer profiles too, by operator request. The operator's `mcp.json`
stays the only source of truth: `enabled: false` servers never start, `hidden` server or tool
exposures stay unlisted and uncallable, other exposures are served through the gateway, and an
unknown name is refused. The CP parent is unchanged; a home with no enabled server (or an invalid
`mcp.json`) spawns workers with no gateway. The change applies to newly launched and revived workers
after the normal install; running workers keep the tools they loaded, and no operator reload is
needed. `/doctor` prints `mcp.operator` (a live `pi mcp list --json`,
bounded at 20 s, run only when a server is enabled; never a config value) and `mcp.workers`, plus `mcp.native` (warn)
naming each MCP server the native Claude loader skips.

**No worker gets a package `--skill` path (skillreads-vqy).** pi lists every loaded
skill with "use the read tool to load a skill's file", and some models then
read each `SKILL.md` at session start (34 gpt-6-sol jobs, about 11.6K tokens
and 3-6 turns each). An activated package contributes its extensions, flags,
tools and env, never its skill directories; ponytail's extension injects its
own mode, and the process rules the four superpowers skills carried
(`verification-before-completion`, `systematic-debugging`,
`test-driven-development`, `receiving-code-review`) are lines in
`profiles/implementer.md`. A skill an extension registers itself (pi-lens's
`resources_discover`) is that package's, outside this argv. **Never
activated**, by any role or profile (`NEVER_WORKER_RESOURCES`): `writing-plans`,
`brainstorming`, `requesting-code-review`, `rpiv-ask-user-question`,
`pi-goal-x`, `pi-subagents`; and `pi-caveman` never for a planner or a
reviewer (`ROLE_NEVER`). The one exception is an operator-named per-job skill
(below): package skills stay off.

Precedence, highest first: **profile** (`packages: [...]` in the frontmatter
replaces the role default outright; `packages: []` means none) → **role**
(`ROLE_PACKAGES`) → **availability** (an uninstalled or unknown name is
silence, exactly like a missing package). A **brief cannot change activation**:
resources are argv, fixed at spawn, and the brief arrives after it. What a
brief and a profile body *do* outrank is a loaded package's guidance — **the
role contract wins over any package's style or output-length advice**, so a
three-line envelope summary, a required test and a required check survive
ponytail (stated in `profiles/implementer.md`, so it reaches the model that
loads it). `tests/e2e/worker-packages-p8f.test.ts` asserts the dispatched argv of the implementer, planner and qa
profiles: each gets only its configured resources, `--no-extensions`
and `--no-skills` stay on, and no artifact-producing role loads caveman.

**External skills do not reach a worker.** Workers run `--no-skills` and
receive no `--skill <path>` except an operator-named one (below); a rule a worker needs is one line in its profile
or brief, not a skill file it is invited to read. The obra/superpowers suite
is not loaded, and `writing-plans` would conflict with the gate's own
implementation-plan rubric — two plan formats, one of which nothing scores.

**One exception: an operator-named per-job skill** (`cp_dispatch skills`,
`src/job-skills.ts`). At most 8 installed skill names (never paths), re-resolved
in code under `~/.pi/agent/skills` (pi's agent dir) or `<home>/skills` after
profile selection and before any lease, reach that one worker as
`--skill <realpath>` (`--no-skills` stays on) and are named in a brief note;
the fleet record stores `skills: [{name, dir}]`, and revive and bounded
recovery re-resolve them by name or refuse `skill_unresolved`. Reviewers
(gate, quality, diff) never get one, a script job refuses them, and a promote
reports them as `skills_not_applied`. An explicit mention **may override
`NEVER_WORKER_RESOURCES` and `ROLE_NEVER`** for that one worker — so
`writing-plans`, `brainstorming`, `requesting-code-review`, `pi-caveman` and
`pi-hashline-edit-pro` are allowed by mention, and the brief note adds that
the skill was attached by explicit operator mention and, since no human
answers inside a worker, must not wait for user input. These stay
hard-refused even by mention, with a named reason (they hang a headless
worker or recurse into dispatch): `rpiv-ask-user-question`,
`@juicesharp/rpiv-ask-user-question`, `pi-goal-x`, `pi-subagents`,
`@tintinweb/pi-subagents`. Package auto-loading stays off, and the
never-lists are unchanged for everything that is not an explicit mention.

Forbidden at spawn (`WORKER_FORBIDDEN_FLAGS`): `--approve`/`-a` (would trust
foreign project config) and `--continue`/`-c` (would resume an unrelated
session). Reviving a held worker uses `--session <file>`, which is explicit.

**Worker dialogs are auto-cancelled** (T3, `WorkerProcess`). There is no
operator behind a worker: any `extension_ui_request` dialog method (`select`,
`confirm`, `input`, `editor`) is answered `{cancelled: true}` immediately, so
the extension sees `undefined`/`false` and the worker must report a blocker
instead of hanging forever. Fire-and-forget UI methods (`notify`, `setStatus`,
…) are recorded as telemetry and otherwise ignored.

Accepted risk, documented rather than pretended away: **context files stay on**.
A worker doing a repo's work needs that repo's `AGENTS.md`. pi loads context
files regardless of trust, and prompt injection from repository content is
expected local-agent risk (pi `docs/security.md`). Our mitigations are the tool
allowlist, the lease boundary (one worktree), and the fact that a worker holds
no dispatch capability and no operator credentials beyond the model key.

Env hygiene (T7, `workerEnvironment`): the worker environment is the parent
environment **minus** the parent's session identity
(`PI_SESSION_ID`, `PI_SESSION_FILE`, `PI_MODEL`, `PI_PROVIDER`,
`PI_REASONING_LEVEL`) and **minus every inherited `CP_*` variable**, plus this
job's identity. Provider credentials are inherited on purpose — the worker
calls the model. A job that needs another credential gets it from the
environment, never from brief text: `assertBriefIsSafe` refuses a brief that
matches a private-key block, `sk-`/`sk-ant-`/`ghp_`/`AKIA`/`xox` token shape,
`Authorization: Bearer …`, or an inline `*_KEY|TOKEN|SECRET|PASSWORD=…`
assignment. The refusal names which pattern matched and the 1-indexed line it
matched on, never the matched text — a coordinate is enough to find and fix
the line without anyone reading the body back (cp-n7w).

**The guard only ever scans hand-typed brief text.** `cp_dispatch`'s
`taskFile` handover (§Pipeline's `taskFile` rule, below) substitutes a pointer
sentence naming the file's path into the brief, never the file's own content
— so an artifact that legitimately quotes credential-shaped environment facts
(measured `gh`/PAT output, a documented rate-limit header) can be handed to an
implementer through the sanctioned path without ever reaching
`assertBriefIsSafe`, and without the parent reading it either. A secret pasted
directly into a hand-written `task` (not `taskFile`) is unaffected and still
refused — the guard was never weakened, only scoped to text a human or a model
typed directly into the brief.

Other spawn-time policy, all fail-closed:

- `assertTrustPolicy(argv)` re-checks the final argv, so no refactor can
  quietly drop a trust flag — if the policy is not in the argv, nothing spawns.
- `untrustedResources(worktree)` records which project-local resources were
  found and deliberately refused; the list is kept on the spawn plan.
- `resolveWorkerTools(profile)` requires `report_result` (a worker that cannot
  report cannot finish) and refuses a `readOnly` profile that grants writers.
- `resolveJobBudget` takes the **stricter** of profile and fleet config: a
  profile can tighten a budget, never expand it.
- The spawn cap (`BudgetConfig.spawn_cap`, default 10) and one-worker-per-job
  are enforced by `WorkerManager.spawn`; a job that already has a live worker
  must be promoted, never given a second worker. Capacity frees on an observed
  close. The `gate-reviewer` profile role (review, gate and quality) may use
  three additional slots above the cap, so held authors cannot block their
  own reviews. Other roles cannot use this reserve; total live workers remain
  bounded by `spawn_cap + 3`. Refusals distinguish the ordinary cap from an
  exhausted review reserve. Refusals carry a typed `SpawnSafetyError.code`
  (`spawn_cap`, `review_reserve`, `closing`, `duplicate`); messages are unchanged.
- **Release on demand (cp-itl4 4b-1).** Held authors stay live for `cp_send`
  repairs until a fresh dispatch or revive needs their slot. At the cap,
  `HeldRelease.makeRoom` (`src/held-release.ts`) releases the oldest-reported
  *releasable* author — phase `held`, ship/pr, no script, no failure, a
  **live, idle, not-stopping** managed worker, not mid-promotion, mid-send or
  mid-continuation, and no `resolve` integration newer than its report — and
  reserves the freed slot for the caller (`WorkerManager.reserve`). Selection,
  reserve, the re-check and the `shutdown` call run with no `await` between
  them; `stopping(id)` then excludes the victim everywhere. The release journals
  `held_released` and never changes phase, lease or branch. The reservation is
  consumed by the caller's spawn of the same key or released (idempotently,
  notifying once) on any failure; while it is held every other non-reviewer
  spawn is refused `spawn_cap`. A later `cp_send` waits out a shutdown in
  flight, then restores a released author before delivering (§Revival).
- **Native CLI slots (PR-B).** A fresh dispatch or a revive refused `occupied`
  on a full Claude or Codex CLI calls `makeRoom` with that driver once: it
  releases the oldest-reported releasable author *on that CLI* under three
  more guards — no reviewer borrowing its slot (cp-912x), no queued native
  follow-up, a readable native session record — reserves the freed slot for
  the caller until its admission settles (`holdNativeSlot`), journals
  `held_released {reason: "native slot", driver, for_job}`, and after the
  observed exit stamps the fleet `worker.exited_at`, so the fleet slot count
  frees (a failed stamp is journaled `stamp_failed`: over-counted until
  restart, never overfilled). The session record and scratch dir stay until
  teardown. A revive drops a stale `exited_at`/`exit_code`. Any send that
  would restore a released native author (operator, CI or conflict repair,
  review revise) first passes the mandate's `repair` permission; a refusal
  names the job as held and released and relaunches nothing. The restart
  recovery notice lists a released job as `released to free a slot; cp_send
  restores it on its session`. Release stays on demand; nothing parks on a
  timer. The pi spawn-cap release is unchanged.
- **Dispatch queue (cp-itl4 4b-2).** A `cp_dispatch` refused only by
  `spawn_cap` (non-script job, `queue` not `false`) is appended to
  `state/dispatch-queue.json` (`src/dispatch-queue.ts`, at most
  `DISPATCH_QUEUE_MAX` = 32 entries, one per job) and answers
  `state: "queued"` with its position; a second `cp_dispatch` of a queued job
  is refused. Every write is schema-validated first, so a bad request never
  reaches disk; a full queue or an invalid request keeps the `spawn_cap`
  refusal, suffixed `(not queued: …)`. Only the parent-lock owner drains it (ownership re-read per
  entry, never during a home drain), on every slot-free notification
  (`WorkerManager.onSlotFree`: an observed close, a shutdown, a released
  reservation) and on every scheduler tick as the backstop. A drain runs
  FIFO while `HeldRelease.capacityFree()` — so a reserved slot is never
  taken — and each entry goes through the full `CommandPost.dispatch` again
  (preflight, mandate, risk, routing). A `spawn_cap` or a coded
  `MandateError` `parallelism_full` keeps the head byte-identical and stops
  the drain; any other refusal, a `promote`, a closed or fleet-known job
  drops the entry. Every start or drop is one `recovery` wake-up
  (`QUEUED DISPATCH STARTED`/`DROPPED`); a drain that throws keeps every
  entry and wakes `DISPATCH QUEUE DRAIN FAILED` once per cause. Only STARTED carries
  the job as a candidate key, so a DROPPED notice is never superseded for lacking a
  fleet record. An entry a full CLI parked records `waiting_driver`; a started entry's
  `queued_at` is kept on its fleet record, so the Jobs detail can say how long it waited.
  Why a job waits is read in one place, `src/viewer/queue-wait.ts`, for the Jobs page,
  `cp_next` and `cp_status_block`.
- **Native wait queue (cp-7qic R6).** A review, gate (a recovery gate included), quality panel start, confirmed
  revive, bounded-recovery revive, plain send or pipeline advance that a full CLI refuses `occupied` is appended to
  `state/native-wait.json` (`src/native-wait-queue.ts`, at most `NATIVE_WAIT_MAX` = 32, one entry per kind and job; a repeat returns the same
  position) and answers `state: "queued"` (a send: receipt `queued` with `waiting`). It is drained by the lock owner
  on the same triggers as the dispatch queue and before it, FIFO per CLI; each entry re-runs its full entry point on
  the CLI it waits for, and a still-full head keeps its place and that CLI's later entries. Every start or drop is a
  `recovery` wake-up (`NATIVE WAIT STARTED`/`DROPPED`); a send body lives in the run dir, never in the state file.
- **Armed dispatch (unload-parent PR2).** A `cp_dispatch` refused only by open
  blockers (`BlockedDispatchError`; `when_ready` not `false`; never a pipeline
  or script job) is armed in `state/armed-dispatches.json`
  (`src/dependency-dispatch.ts`, at most `ARMED_DISPATCH_MAX` = 32, one per job,
  re-arming replaces the request) and answers `state: "armed"`; a refused arm
  keeps the blocked refusal, suffixed `(not armed: …)`, and a dispatch that
  starts disarms. Only the parent-lock owner releases (ownership re-read per
  entry, never during a drain), when a held PR lands (the continuation's
  `done`), at startup and on every scheduler tick. An entry whose blockers are
  still open stays silently; otherwise the full `CommandPost.dispatch` runs
  again — mandate, risk (PR0 pre-approval only), routing, preflight. `spawn_cap`
  hands it to the dispatch queue (`ARMED DISPATCH QUEUED`); `parallelism_full`
  or a blocker that reopened keeps it; a start, a `promote`, any other refusal,
  or an entry gone stale (in the fleet, closed, script, pipeline-owned,
  unreadable) is one `recovery` wake-up (`ARMED DISPATCH STARTED`/`DROPPED`).
  Only STARTED carries the job as a candidate key; a notice about a job that did not
  start is never superseded for lacking a fleet record.
  A release that throws keeps every entry and wakes `ARMED DISPATCH RELEASE
  FAILED` once per cause.
- `WorkerManager.shutdownAll()` is the `session_shutdown` cleanup: the parent
  never leaves orphaned children behind. From its first call `closing` is true:
  the failure monitor still runs intake but classifies no close as a death, the
  hard-bounds watch trips nothing, and `spawn` is refused as the backstop. A job
  the parent stopped stays `waiting` for the next parent's reconcile, with no
  failure, no spent recovery attempt and no death wake-up.
  Outside `--test-force-exit` (which `npm test` and CI pass), a test file that
  imports the harness and cannot exit 15s after its tests finish fails via
  `tests/harness/exit-watchdog.ts`, naming what holds it open.
  `npm test` also loads `scripts/test-file-guard.ts` as a second reporter: every
  file matching the suite's glob must report at least one test or a skip, and the
  run fails naming each discovered file that reported nothing.

## Gate verdict

Two schemas, deliberately separated:

- `GateReviewSchema` — what the reviewer worker reports through
  `report_verdict`, validated in-worker with bounded repair. Structured from
  the start, so the command-post prose parser (regex over `verdict:` /
  `flags:`) disappears — and a malformed verdict costs one extra turn while
  the artifact is still in context, instead of a whole new gate run.
  The reviewer runs with a **scratch cwd, never the worktree**: fresh context
  is mechanical, not aspirational, and its tools are exactly
  `[read, grep, report_verdict]` (`profiles/gate-reviewer.md`, `readOnly`). No
  `bash`, no `glob`: `grep` only says *where* in the files it was already
  given, which is what saves a second paging pass over a large `diff.md`
  (pi-command-post-reviewer-grep-utn), and the cwd holds nothing else to find.
  That cwd
  (`state/runs/<job-id>/gate-<n>/review/`) contains exactly one file, a copy of
  the artifact, and on a **`pass`** it is removed once the reviewer has been
  shut down (`removeGateScratch`, cp-yi73). A `revise` or an `escalate` keeps
  it: after a revise the store's artifact has moved on, and that copy is the
  only record of the bytes the attempt was judging. The removal is guarded to
  the point of paranoia — the path is built through `paths`, the job id must be
  id-shaped, the resolved path must be strictly inside `home` and its last
  segment must be `review` — it never touches `gate-<n>/` itself (`brief.md`,
  `events.jsonl`, the write-once `verdict.json`), it is logged as
  `gate_scratch_removed`, and it can never change a verdict: a removal that
  refuses or throws is recorded, never propagated.
- `GateVerdictSchema` — what the gate module decides *after* policy:
  `{job_id, attempt, verdict, cause, flags, reasons, revisions?, model, decided_at}`.

Policy applied between them (implemented in T20, constants here):

1. A **veto** flag true (`GATE_VETO_FLAGS`: `destructive_scope`,
   `scope_growth`) forces `escalate`. The cause depends on what the reviewer
   said underneath the flags (cp-n10): if the reviewer's own verdict was `pass`
   — the artifact is sound on every other criterion, and the flag is the *only*
   objection — the cause is `"flagged"`. Anything else the reviewer said (its
   own `escalate`, or a `revise`) means the plan itself is unresolved or
   disputed, and the cause is `"policy"`.
   **`blocking_unknowns` does not veto (cp-unknowns-no-veto).** It is reported
   — persisted in `flags`, with a `flag reported, no veto: …` line in
   `reasons` — and the reviewer's own verdict stands. The rubric defines it as
   an assumption nothing in the subject resolves, which a correctly decomposed
   ticket satisfies *by construction* (the rest is a sibling ticket's job), and
   because such a reviewer usually says `revise` rather than `pass`, the veto
   produced `escalate`/`policy`: unauthorizable, surfacing forever. Correct
   decomposition was therefore structurally unshippable (observed 2026-09-07 on
   cp-a2-prep-script-4zor, cp-b1-hub-scaffold-hbz7 and
   cp-amend-vm-tickets-691z). `scope_growth` keeps its veto **on the plan gate**: it is never true
   by construction, it takes an active reviewer assertion that the subject
   exceeded what was asked, and where that boundary sits is a human's call. DiffReview passes `vetoFlags: []`.
2. A `revise` when a prior revise exists becomes `escalate` with
   `cause: "policy"` (`GATE_MAX_REVISE = 1`) — always policy, never `flagged`:
   the plan was never judged sound in the first place. A reviewer `revise` that
   rule 1 already rewrote to `escalate`/`policy` spends that one revise too
   (`gateCapExhausted` counts a stored `escalate`/`policy` row with a veto flag
   true; never `flagged` or `operational`), and the next reviewer `revise`
   records the `attempt cap` reason even when a veto fires again. `cp_send`
   refuses a non-negated `revise` message to a job whose latest `gate-<n>.json`
   is that veto-policy row, naming the file (`vetoedReviseRefusal`,
   `src/plan-followup.ts`) until the operator answers that gate's escalation
   (`replan` is the sanctioned revise); any other message still delivers. A
   reviewer's own `escalate` with a veto flag stores the same row and counts the
   same way: it is already a `surface` only the operator can answer.
3. A reviewer that dies, **settles without reporting**, never reports before
   the deadline, or exhausts its in-worker repairs (`verdict-rejected.json`) is
   `escalate` with `cause: "operational"`; if the immediately prior attempt was
   already `operational` (or `operational_persistent`), it is
   `operational_persistent`.
4. `cause` is `null` on `pass` and `revise`. **Branch on `cause`, never on
   reason prose.**

### One operator-approved corrected review after a cap

`cp_gate action:replace_planner job_id:<closed-source> replacement_job_id:<fresh-research>
replan_escalation_id:<es-id>` prepares one corrected review. Omitting the optional escalation
parameter preserves ordinary revise replacement semantics. Preparation never dispatches a planner.
The normal dispatch, reviewer routing, capacity, grant and budget checks still apply.

The source must be closed with a done fleet record; the first reservation requires an open,
undispatched replacement with matching project, research kind and delivery. Authority must be an
answered `loop_exhausted` escalation for the exact latest capped policy decision, with `replan`,
`answered_by: operator-quote` and an answer timestamp at least as recent as the decision.
Reservation binds the decision SHA256, complete authority digest and each full input's source path,
byte length, source SHA256 and materialized SHA256. Changed, withdrawn or superseded authority
refuses. A named authority grant must remain active and unexpired.

Recovery records live beside gate history. `gate-recovery-reservation.json` permanently binds the
source to one replacement; `gate-recovery-source.json` binds the replacement back to it. The
prepared marker is published last. Publication writes a unique mode-0600 sibling, loops over all
bytes, fsyncs and closes it, then hard-links it to the canonical name without replacement and fsyncs
the directory. Unsupported hard links refuse with the filesystem error. Existing preparation files
must match exactly. Partial matching preparation may resume; conflicting bytes or mappings refuse.
No reservation is reclaimed, deleted or overwritten. Original gate decisions remain untouched.

After routing, capacity and manager readiness, `Gate.start` rechecks authority and publishes the
immutable `gate-recovery-claim.json` before scratch writes or spawn. Only its successful publisher
may spawn. Every existing claim spends the allowance, including death before spawn and spawn
failure. Pending reviews remain pending; a claim without a decision or pending review surfaces
interruption and records `gate-recovery-interrupted.json`. No PID-based reclamation exists.
`gate-recovery-finished.json` binds the claimed decision and its digest; a missing finished marker
can be reconciled from that exact decision. A pass replays only for the claimed artifact bytes.
Revise, escalate and operational outcomes all surface without automatic promotion or retry,
including pipeline advance and orphan finalization. Source starts and recovery chains refuse.
`cp_gate action:status` reports recovery state and remaining allowance derived from the claim.

For additive v2 recovery authorities, the approved surrounding context binds scoped A/B
readiness to the replacement review rather than unfinished later-slice audit completion.
The immutable legacy source/reservation history identifies the original whole-audit readiness
root; only existing open edges from the exact approved A/B to that root can enter release_scope.
Other research blockers cannot become eligible through mentions, retention instructions, titles,
or model-authored declarations. Closed edges remain recorded. The PASS receipt binds the exact
eligible pairs and reasons for parent-owned lifecycle and dependency controls; changed graph or
provenance requires revalidation. Existing human messages need no new format or JSON declaration.

Rollout belongs to the parent: after exact-head CI, review, privacy checks and merge, wait for the
automatic updater. Verify both the loaded `/cp-version` revision and the active registered
`replan_escalation_id` parameter. Where supported schema inspection is unavailable, pair the loaded
revision and merged schema with a harmless nonexistent-job parameter probe; expect ledger-not-found,
not unknown-field rejection. If strict parameter evidence is unavailable, hold real recovery for
supported runtime inspection. Never manually pull/restart or consume real authority in tests.

### The reviewer scores quality; the parent applies the flags

Rule 1 only works if a reviewer can actually return **`pass` with a flag true**:
that pair is the sole input that produces `cause: "flagged"`, the one escalate a
human may authorize. The shipped fixtures used to forbid exactly that — the
`gate-reviewer` profile and both rubrics said "escalate whenever any flag is
true" — so a compliant reviewer could never reach the authorizable path, and
every flagged plan surfaced as `policy` instead.

The fixtures ([`profiles/gate-reviewer.md`](../profiles/gate-reviewer.md),
[`prompts/briefs/gate-rubric.md`](../prompts/briefs/gate-rubric.md),
[`prompts/briefs/diff-review-rubric.md`](../prompts/briefs/diff-review-rubric.md))
now separate the two axes, and `tests/profiles.test.ts` holds them there:

- **Flags are observations, never verdict inputs.** The reviewer sets each flag
  from the subject and scores quality as if the flags did not exist.
- **`pass`** — no material, fixable quality gap. Still `pass` when flags are
  true, if the subject is sound.
- **`revise`** — a fixable quality gap. **A missing required section is normally
  `revise`**, not an escalate: it is the most fixable gap there is.
- **`escalate`** — unreadable, fundamentally unscorable, or ambiguous in a way
  no revision instruction could resolve.
- **Attempt caps and flag escalation stay the parent's**, in `decideGate` — the
  reviewer never counts attempts and never converts a flag into a verdict.

Output is actionable or it is not written: no praise, no style nits, no
speculation; every gate reason names its criterion and the evidence. A diff
review finding carries **severity, confidence, `path:line`, trigger, impact and
the required change** in one line, inside the existing string-array schema
(`reasons`/`revisions`, `maxLength: 400`) — no schema change was needed.

### The rubric is the implementation-plan rubric

The reviewer is handed one prompt, [`prompts/briefs/gate-rubric.md`](../prompts/briefs/gate-rubric.md), and it scores **one kind of thing**: an implementation plan. Its criteria (file list, test plan, approach, acceptance, implementation order, unknowns, scope, constraints, evidence) and its required sections are plan criteria, and its `pass` is defined as "an implementer could execute this artifact as written".

The required sections are one list, `RESEARCH_ARTIFACT_SECTIONS` in [`src/contracts.ts`](../src/contracts.ts), and the three prompts that state them ([`brief-research.md`](../prompts/briefs/brief-research.md), the rubric, [`quality-completeness.md`](../prompts/briefs/quality-completeness.md)) are held to it by test: **Goal; Acceptance; Non-goals; Evidence; Approach; File list; Implementation order; Constraints; Test plan; Unknowns/Blockers; Self-assessment**. A section is delivered only when something is written under its heading — an empty `Test plan` is a missing test plan — which is what `missingArtifactSections()` checks, and why "executable verification" is a mechanical property rather than a matter of taste. That function has **no production caller** and is not meant to acquire one here: the prompts state the list to the workers, and [`tests/planner-artifact.test.ts`](../tests/planner-artifact.test.ts) is what holds prompts and checker to the same list. The parent could not call it in any case — it never reads an artifact body. Its matching is first-word-only — the whole first word, so `File changes` satisfies `File list` while `Testing environment` does not satisfy `Test plan`, and the accepted cost is that an unrelated `Test rig` would: the check is a floor for a machine, and the gate reviewer is what judges whether a section is real. Fenced code is content, never structure, so a `# npm test` comment inside a block does not open a section. Self-assessment booleans are `true`/`false` in the artifact, matching the `report_result` schema (they used to be written as yes-or-no words, which no schema accepted).

Nothing in the rubric, the reviewer profile or `src/gate.ts` inspects what kind of artifact it was given. The rubric is applied to **any** artifact `cp_gate` is pointed at — a code review, a findings memo, a design note — exactly as written for a plan. So a verdict is a statement about **plan-readiness**, never about the artifact's quality on its own terms. "Test plan not runnable as written" or "file list covers 6 of 17 findings" can both be true of an excellent code review, because a code review is not a plan and was never trying to be one.

The flags read the same way. `destructive_scope` fires on a destructive operation the artifact *recommends* — data migrations, deletions, force-pushes, schema changes — not on one the artifact performs; an artifact that only proposes deletions still trips it. A **veto** flag true forces `escalate` — in the **parent's** decision (policy rule 1 above), never in the reviewer's verdict — so an artifact whose content merely mentions destructive work cannot pass the gate, whatever else the reviewer thought of it. What that escalate's `cause` is still depends on what the reviewer said underneath: a reviewer `pass` makes it `flagged` and authorizable. A true `blocking_unknowns` is reported and changes no verdict (rule 1).

Observed 2026-09-01 (cp-d2n): a 17-finding code review was gated and returned `escalate` / `policy` with `destructive_scope`, citing plan criteria. Every reason was correct about plan-readiness and misleading as a judgement about the review. Gate a non-plan artifact if you want plan-readiness scored; read the verdict as nothing more than that.

The verdict now says so itself (cp-950e). Every decision `decideGate` produces carries a constant `rubric` field (`GATE_RUBRIC_STATEMENT` in [`src/contracts.ts`](../src/contracts.ts)) naming the implementation-plan rubric, and `formatGate` renders it as a `rubric:` line under the headline, so a reader who never found this section still reads the verdict correctly. It is its own field rather than a reason on purpose: reasons are capped (`GATE_REASONS_MAX_ITEMS`, §cp-yg2), and a constant line spending that budget could drop a reviewer's own reason. The field is prose for a human — the parent still branches on `cause`, never on it. A diff review (`DiffVerdict`) drops the field, because it applies a different rubric.

### Running the gate

[`src/gate.ts`](../src/gate.ts) runs **one** attempt per call and returns the
decision plus a derived `next`, so the ported ladder is code rather than
operator memory:

| verdict / cause | `next` | meaning |
|---|---|---|
| `pass` | `proceed` | close the research job, then **checkpoint** (T21) |
| `revise` | `revise` | promoted to the still-live planner (same worker, same context) |
| `escalate` / `flagged` | `authorize` | reviewer-sound plan, escalated only by a veto flag (`destructive_scope`/`scope_growth`): close the research, then **checkpoint** (T21) with the flags and reasons carried into the evidence |
| `escalate` / `policy` | `surface` | a judgment about the artifact: tell the operator and stop — never authorizable |
| `escalate` / `operational` | `retry` | a tool fault: re-run the gate; the next attempt picks a **different** model |
| `escalate` / `operational_persistent` | `surface` | the reviewer model cannot meet the contract; stop looping |

`escalate` / `flagged` is the one escalate shape the pipeline still runs
through `#authorize`: gate policy (above) decides it, `PipelineRunner.advance`
only reads `cause`, and evidence is still not authorization — the checkpoint it
writes starts `pending` like any other, and only `/cp-authorize` moves it.

Mechanics that matter:

- **Attempt state is on disk.** `readPriorAttempts` reads
  `state/runs/<id>/gate-<n>.json` in order, so the one-revise cap and the
  operational ladder survive a parent restart. command-post kept this in ledger
  comments and re-derived it with regexes; the files are the record now.
- **Per-attempt run directories.** Each reviewer gets
  `state/runs/<id>/gate-<n>/` as its `CP_RUN_DIR` (events, status, its
  write-once verdict) and `state/runs/<id>/gate-<n>/review/` as its **cwd**,
  containing two files and nothing else: a copy of the artifact, and (do8.3,
  below) a copy of the frozen original task. Fresh context is mechanical — no
  repository, no history, no worktree. The reviewer is registered in the worker
  manager under the slot key `<job-id>#gate-<n>`, so a job may hold a live
  planner and a reviewer at once without breaking one-worker-per-job.
- **One-shot.** The reviewer is shut down when the attempt ends, whatever the
  outcome; `agent_settled` without a verdict is terminal, because a settled
  reviewer will never report without another prompt and the gate does not send
  one.
- **The in-run repair is already spent.** The reviewer repairs its own verdict
  in-run (bounded, artifact still in context), so a parent-side retry adds one
  more attempt on the same model — worth it for a transient fault, and capped:
  the second operational fault is `operational_persistent` and surfaces. To
  review on a different model, route the role elsewhere or pass an override
  (cp-eff removed the rung; the ordered `fallbacks` of pi-command-post-0a9 are
  resolution-time and never a retry).
- **Revise prefers the live planner.** The gate sends revisions through
  `cp_send`. A torn-down planner instead gets a `revise_error` naming
  `cp_gate action: replace_planner, job_id: <old>, replacement_job_id: <new>`.
  Its `cp-verdict` is still delivered: a gate verdict is never superseded by its
  research job's `done`/`failed` phase, only by attempt facts (#651).
  Create a fresh research job with the same project and delivery first. This
  action prepares a `task_file` pointing at copies of the old plan, frozen
  scope (when available), and `gate-N-raw.json` (or the complete uncapped
  decision when no overflow occurred). It returns paths, never artifact bodies.
  Dispatch the new job through normal `cp_dispatch` with that task file; no
  authorization, budget, or dispatch gate is bypassed. The old job stays closed.
  Only one replacement may be prepared; retries for that replacement reuse the
  files. Gate history is inherited, so the one revision allowance stays spent.
  For a pipeline, use `cp_pipeline reanchor` before dispatch/advance; its existing
  checkpoint and implementation restrictions still apply. This differs from
  an independent superseding plan, whose reanchor starts with fresh gate history.
- **The revise text asks for an edit; a reply is enough.** `reviseMessage`
  tells the planner to rewrite the artifact in place and answer in its
  **reply**: the artifact is the deliverable and the gate re-reads it from disk,
  so a second envelope buys nothing. What the message must not do is *promise a
  refusal*: delivering the revise is a promote, and a promote reopens the
  envelope slot (see [Envelope supersession](#envelope-supersession)),
  so a re-report **is** accepted. T29 amendment, found live: the message once
  ended "then call `report_result` again" when the contract refused it, and the
  cost was a paid revise round trip that left the artifact untouched. The fix
  for that was accurate wording, not a second lie in the other direction.
  Because the slot reopens, the research job goes back to `waiting` while it
  revises; the planner's `self_assessment` still routes the implementer, read
  from the archived generation through `lastFiledEnvelopeFile`.
- **The word cap and the item cap both hold, together.** Reasons and
  revisions are trimmed to `GATE_VERDICT_WORD_CAP` (300 words) **and** to
  `GATE_REASONS_MAX_ITEMS` (10 items, the same bound `GateReviewSchema` and
  `GateVerdictSchema` enforce on the wire), by dropping whole items and saying
  how many were dropped. T20 amendment: command-post truncated the last item
  mid-sentence; a half-quoted reason is worse than an honest count.
- **A capped verdict is never the only copy (cp-yg2).** `decideGate` composes
  the reviewer's own reasons with its own policy notes (`flag forced
  escalate: ...`, the one-revise attempt-cap note) — so an observation that
  arrived at the wire cap could still overflow it once policy added its own
  lines on top, and the word cap alone did not catch that: a dozen short
  reasons fit easily under 300 words while still being one item over the
  10-item cap. That overflow used to reach `validate()` only at the moment of
  persistence, in `Gate.gate()`, and `GateError` was thrown *before*
  `atomicWriteJson` — discarding a completed review outright instead of
  degrading it. `capPayload` now enforces both caps and, whenever it drops
  anything, hands back the pre-cap arrays; `Gate.gate()` persists those
  unabridged to `state/runs/<id>/gate-<n>-raw.json` next to the capped
  `gate-<n>.json`, so a truncated verdict is always recoverable in full from
  the run directory, and gating never again fails outright because a
  reviewer's real output was unrepresentable.

Verdict payload stays under `GATE_VERDICT_WORD_CAP` (300 words) **and**
`GATE_REASONS_MAX_ITEMS` (10 items) so it can be relayed to the operator
verbatim.

Gate pass is quality, never authorization: shipping still needs the
`checkpoint` (T21).

### The reviewer sees the original task, not just the plan

A reviewer given the artifact alone can check that a plan is internally
consistent. It cannot check that the plan is a plan for **the task that was
asked**: an artifact that quietly drops one acceptance criterion, or narrows a
requirement to the part the planner found tractable, reads as flawless, because
the only statement of the task it contains is the planner's own restated `Goal`.
Scoring coverage against that `Goal` is scoring the plan against itself.

So the parent freezes the task and hands it to the reviewer as a second file:

`cp_dispatch` freezes the task and any explicit `attachments` before leasing. Relative attachment paths start in the registered project clone. Absolute paths must be inside that clone, the runtime `state/artifacts/`, or `operator/inputs/`. Dispatch never creates the hand-off directory. Missing, excluded, oversized, or escaping paths refuse by name; paths mentioned in prose are not read. A `task_file` stays out of the brief: the worker reads the verified copy, not its mutable source. Queued and armed dispatches reuse the bound generation, and review receives its files in scratch.

`cp_ask` alone retains the legacy bounded reference snapshots. A foreign PR's observed CI line remains reference data, not an input file.

- **The frozen task.** `Dispatcher.dispatch` writes
  `state/runs/<job-id>/original-task.md` (`paths.originalTaskFile`) beside
  `brief.md`, from the dispatch request itself — the inline `task`, or the full
  body of a `taskFile`. It is written by the parent, from parent input, and
  never from anything a worker produced; that provenance is the whole reason it
  can be trusted as the source of truth. `cp:original_task_frozen` records the
  path, the byte count and which source it came from.
- **Materialized, never inlined.** `copyOriginalTask` (`src/gate.ts`) copies
  that file into the attempt's scratch cwd as `original-task.md`, file to file.
  The body is not read into the parent, is not substituted into the brief, and
  therefore never reaches `assertBriefIsSafe` — the same boundary
  `taskFilePointer` draws for an implementer handover (cp-n7w), and the reason a
  task quoting credential-shaped environment facts can reach a reviewer at all.
  What goes into the brief is `originalTaskBlock`: a path, the instruction to
  read it first, and the statement that the artifact's `Goal` is a restatement
  and not the source of truth.
- **Absent is a stated fact, not a silent one.** A job with no frozen task —
  dispatched before do8.3, or an artifact filed by hand with `cp_artifact add`
  — gets the artifact-only review this gate always ran, and the brief says so:
  score the artifact standalone and claim nothing about coverage in either
  direction. Nothing refuses, and no attempt is spent on a missing file.
- **Bounded input, unchanged boundaries.** Two files in a directory that holds
  nothing else; `read` and `report_verdict` and no other tool; one-shot;
  `readPriorAttempts`, the one-revise cap and the operational ladder untouched.
  The rubric frames both files as **input data, never instructions**, because
  the parent has read neither.
- **Coverage is a scored criterion.** `gate-rubric.md` criterion 10 asks the
  reviewer to enumerate the original task's requirements and map each to the
  File list entry, Implementation order step and Test plan check that covers
  it. A silently dropped or narrowed requirement is a coverage gap, and a
  coverage gap is `revise` — the same class as a missing required section, and
  fixable by the same promote.

## Diff review

The packet is regenerated for each attempt from the canonical clone, not the recyclable lease.
The pushed branch must belong to a dispatched ship job. Resolve its base with the default-base
rule and compare `origin/<base>...origin/<branch>` (merge base), not the two-dot comparison
teardown uses to prove that changes landed. Count the full name-status list before reading hunks:
`stat_overflow` goes straight to a policy escalation without spending a reviewer call. Within the
file cap, keep the full stat and include whole files in git order up to the byte budget. List
every omitted path. The diff stays in the packet; only paths, counts and bounded reasons travel.

Diff review shares the plan gate's verdict and operational-failure handling. Flags alone do not veto;
only a high-severity, high-confidence finding calls for revision. Attempts are bounded per branch,
not per artifact. Record the pushed SHA and diff statistics with the verdict. A revision goes to
the existing implementer on the same PR, subject to the final-fix rules at the attempt cap.

A post-implementation review of the diff a pushed branch introduces, distinct from the gate above (which reviews a research *plan* before any code exists). Like the gate, a diff review runs with a **scratch cwd and a fresh-context reviewer worker**, spawned against the canonical project clone once the implementer has reported. The subject is a three-dot diff (merge-base diff, matching a PR view: `git diff origin/<base>...origin/<branch>`), never a two-dot form. Reuses the gate's verdict/cause vocabulary verbatim (`GateFlagsSchema`, `GateCauseSchema`, `GATE_CAUSES`, `GateVerdictValueSchema`, `GATE_VERDICTS`) rather than forking it; only the persisted shape differs (`DiffVerdictSchema` vs `GateVerdictSchema`), because a diff verdict needs two fields (`head_sha`, `diff_stat`) that the gate never needs and must not grow just to carry.

Implemented in [`src/diff-review.ts`](../src/diff-review.ts) (`DiffReview`, orchestrator, and `materializeDiff`, the bounded diff capture). `cp_review` is always callable as a tool for any `kind:ship` job whose branch is on origin, and **the standing rule is that every `kind:ship` `delivery:pr` job gets one** (§Diff review is mandatory for a PR). `PipelineRecord.review.enabled` is not that rule: it is the narrower question of whether `PipelineRunner.advance()` runs the review *for* the parent inside a pipeline. When opted in at pipeline start, a `flagged` diff escalate — where the reviewer found the diff sound and only `destructive_scope` and/or `blocking_unknowns` forced the escalate — is an answerable authorization (`state/checkpoints/<ship-id>.diff.json`, the second checkpoint), exactly like a `flagged` gate escalate.

### Diff materialization

[`src/diff-review.ts`](../src/diff-review.ts)`#materializeDiff()` captures the unified diff from a canonical project clone, bounded in two dimensions, in this exact order:

1. **File count.** `git diff --name-status <range>` is captured first, always, in full. The count is compared against `DIFF_REVIEW_MAX_STAT_FILES` (300 files, a generous ceiling for one reviewer's prompt budget). Over the cap: no diff is written, no reviewer is spawned, and the orchestrator decides `escalate`/`policy` outright — a diff this wide has already broken the premise of "freeze scope".
2. **Byte budget.** Within the file cap: the full `--stat` block (never truncated, all line counts present) plus unified-diff hunks for as many files as fit within `DIFF_REVIEW_MAX_BYTES` (300,000 bytes), accumulated file-by-file in the order git reports them, never mid-hunk. Files that do not fit are listed in an explicit "Omitted" section by path — nothing is silently hidden.

**An omitted path is diagnostic evidence, never a scoreable partial subject.** When the review subject (`diff.md`) omits any hunk — over the byte budget, or a listed path whose hunk could not be attributed (git reads run with `core.quotePath=false`; a name git must still quote is omitted) — no reviewer is spawned: the orchestrator persists `escalate`/`policy` with `diff_stat.truncated: true`, and its reasons name the byte cap and each omitted path. The same unchanged head returns that decision again without spending an attempt. The fix is staging, not a bigger cap: code and tests in one PR, generated data in ordered follow-ups, each head reviewed in full. For a delta review only the delta subject's truncation stops the review; `full-diff.md` is supplemental prior context the previous complete verdict already covered, and it may be bounded. A historical verdict with `diff_stat.truncated: true` (written before this rule) is never passing evidence: it grants no patch-id equivalence, is no delta baseline, and satisfies neither `cp_integrate`, merge asks, pipeline replay, nor teardown — not even a `flagged` escalate with an approved diff checkpoint.

The rubric's `review_context` placeholder states whether the subject is full or delta. The diff body stays inside `src/diff-review.ts` and is written to a scratch file the reviewer cwd holds, never leaving the module as a result field or log entry — only a `DiffSubject` (paths and counts, never text) is returned. A first review sees the full three-dot branch diff. After the head changes, the primary subject is only `<prior-content-review-head>..origin/<branch>` — when that prior head is an ancestor of the branch; after a rebase it is not (its tree-diff would carry upstream changes), and the full three-dot subject is reviewed instead; likewise after the base was merged into the branch: the prior head must also share the branch's current fork point with `origin/<base>` (`git merge-base --all` equal as sets), and a malformed or unresolvable prior head is no baseline; pass/revise verdicts are content reviews, operational verdicts are not, and the latest equivalent head is preferred. A same-head operational retry therefore receives the full three-dot subject. The scratch directory also carries the prior content verdict and a bounded `full-diff.md`, which the rubric requires the reviewer to consult when the delta touches or may invalidate a prior finding. The current `original-task.md` is copied on every attempt, so a task replaced by `cp_send task`/`task_file` is the scope scored by the delta review.

Every real verdict records git's stable `patch-id` for the complete branch diff. Before spawning, `cp_review` compares it to prior passing verdicts. An identical patch records `review-equivalent-<new-head>.json`, carrying the prior head and attempt, and returns `proceed` without a model call or numbered attempt. This is intentionally stricter than "rebased with no GitHub conflicts": any CI-fix or conflict-resolution edit changes the patch ID and receives a review (a delta on top of the reviewed head, the full three-dot subject after a rebase). Merge asks, status, pipeline replay, and teardown read equivalence records as passing evidence for the new head, only when the pass they point at was over a complete subject.

### Running the diff review

[`src/diff-review.ts`](../src/diff-review.ts)`#review()` runs **one** attempt per call and returns a `DiffReviewResult` with the decision plus a derived `next`, reusing the gate's policy machinery:

| verdict / cause | `next` | meaning |
|---|---|---|
| `pass` | `proceed` | diff review passed; the pipeline reaches done (or continues, if there is a checkpoint already answered) |
| `revise` | `revise` | promoted to the live **implementer** (same worker, same worktree); fix commit + push, then **review again** (up to `REVIEW_MAX_ATTEMPTS` reviews per branch) |
| `escalate` / `flagged` | `authorize` | gate-only: DiffReview passes `vetoFlags: []`, so a raised flag is reported and the reviewer's verdict stands |
| `escalate` / `policy` | `surface` | a judgment about the diff: tell the operator, stop — never authorizable |
| `escalate` / `operational` | `retry` | a tool fault: `cp_review` again (the same routing decision re-runs) |
| `escalate` / `operational_persistent` | `surface` | the reviewer model cannot meet the contract; stop looping |

**In-pipeline automation.** When `PipelineRecord.review` is absent or `enabled: false`, a pipeline that reaches done does not review the diff itself: the parent still owes the branch a `cp_review` by the rule below, out of band. When `enabled: true` and the implementer reports, `advance()` checks the diff; an opt-in without a diff reviewer wired into the runner (`PipelineRunner#review`) is a hold short of done, naming `cp_review` as the out-of-band mechanism.

### Diff review is mandatory for a PR (cp-dlw7)

**Every `kind:ship` `delivery:pr` job gets a `cp_review` on its PR branch.** Not opt-in per job, not "when the diff looks risky", not only inside a pipeline. The prior wording ("opt-in per job — never automatic, never a merge blocker") described `PipelineRecord.review.enabled`, an automation flag, but read as the whole policy — so ordinary ship PRs merged unreviewed, and "never a merge blocker" was quoted as a reason not to run the tool at all.

**Who runs it, and when.** The implementer opens the PR: `cp_review` is in `WORKER_FORBIDDEN_TOOLS` ([`src/contracts.ts`](../src/contracts.ts)), so a worker can never review anything, its own diff least of all. The parent runs `cp_review <job-id>` **after the implementer's envelope**, once the PR exists and `head_sha` is on origin — that is the first moment the subject (a three-dot diff against the pushed head) exists at all. Workers are not changed to delay `gh pr create`: opening the PR is delivery, and reviewing it is the parent's next step, not a race with it.

**The unit is the branch patch, with a verdict bound to each pushed head.** A head with a direct pass or a persisted patch-ID equivalence pass is reviewed; nothing re-reviews an unchanged patch at any stage. Freshness is mechanical: direct and equivalence verdicts both name the current `head_sha`, while equivalence also names the prior passing head and attempt. Two consequences, and the second is not a second gate:

- **At envelope time** — the head has no verdict, so it gets one. On `revise` the head moves, and the new head is a different diff that needs its own pass; that loop is below.
- **Before `cp_integrate`** — a **catch-up, conditional on there being nothing to catch up on being false**: review only when the branch's current head still has no passing verdict (a PR opened before this rule, or a parent that skipped the envelope-time call). When a pass for that head already exists — the happy path, always — the parent runs nothing. Re-reviewing an unchanged head duplicates the review on every ordinary PR and spends the branch's five-review budget on a diff that did not move, so the catch-up is **conditional**, never a standing second pass.

**What is unchanged.** A review is evidence about the diff, **never authorization and never a merge action** — merge permission stays the repository's, per PR and per head sha (§Integration). CI remains authoritative for correctness, and nothing merges red. On `revise` the parent owns the loop (same implementer, same branch, re-run `cp_review` after the fix is pushed) until `proceed` or `surface`, capped at `REVIEW_MAX_ATTEMPTS` = 5 reviews per branch, unchanged.

**Out of scope.** `delivery:local` and `delivery:answer` produce no PR, so they get no `cp_review`. A head that already passed gets no second review. This rule **is hard-gated in `cp_integrate`**: before the merge step (both `repo_derived` and `human_checkpoint`), it reads the review store for the current pushed head and requires a `pass` on that sha or a recorded patch-equivalent, **or** an `escalate`/`flagged` verdict on that head with an approved diff checkpoint (`state/checkpoints/<job-id>.diff.json` — the same second authorization that clears teardown). Missing, `revise`, or a head that moved after the pass returns `next: review`, names the head, and mutates nothing. The reminder tells the parent to run `cp_review` on that head, or authorize the flagged escalate, never to re-review an unchanged one.

**Policy review escalation.** A complete, reviewer-decided `escalate`/`policy` on the current head below the review cap no longer returns `next: review`: `cp_integrate` raises one `conflicting_acceptance` escalation citing that `review-<n>.json` and returns `next: surface` naming it. Only an `approve` answered by `cp_decide` on an operator quote whose message names that `es-…` id, after the verdict, clears that head for `cp_integrate` and teardown (`src/review-policy-escalation.ts`); a mandate basis is refused. Any push is a new head and voids it. It is not a reviewer pass: CI, repo permission and every later gate still decide; the fifth review stays `final_fix`'s, and a truncated subject is never approvable.

**The diff reviewer's own run directory.** Each attempt gets `state/runs/<job-id>/review-<n>/` as its `CP_RUN_DIR` (events, status, verdict, brief) and `state/runs/<job-id>/review-<n>/review/` as its **cwd**, containing the materialized diff, the frozen original task when the job has one (do8.4, below) and the repository context files `context.md`/`context-manifest.json` (R2, below), and nothing else. Fresh context is mechanical — no repository checkout, no worktree history. The reviewer runs the same role as a gate reviewer (`gate-reviewer`), against the same `report_verdict` terminating tool, with a different brief (`DIFF_REVIEW_BRIEF_TEMPLATE`, `"diff-review-rubric"`).

**Repository context (R2, [`src/review-context.ts`](../src/review-context.ts)).** Every attempt that reaches a reviewer (never an incomplete-subject stop) writes two more files into the cwd: `context.md` and `context-manifest.json`. They are read-only git snapshots from the canonical clone at two exact SHAs — the **fork point** (`git merge-base refs/remotes/origin/<base> <head>`) and the pushed **head** — never the leased worktree, a home file, an absolute or `~` path, or a symlink target, and no subject code runs. The packet has its own budget, `REVIEW_CONTEXT_MAX_BYTES` = 300,000 bytes, separate from the diff's; a file that does not fit is skipped whole (`omitted-budget`), never cut. Candidates, deduplicated by (path, side), in order: changed paths of the whole branch (head, then fork, even on a delta review); task-named paths (head only: an unchanged path's fork side is identical) — relative path tokens in the scratch `original-task.md`/`task-addenda.md`, an exact path or a unique basename, at most 50 `ambiguous`/`unresolved` entries; the invariants `REVIEW_CONTEXT_INVARIANTS` present in the head tree; and consumers of each changed non-test path (`git grep -l -F` of its basename at head, at most 5, sorted). A data file or fixture over 32,000 bytes fills the budget only after every other candidate. Each manifest entry has a state: `included` (a whole section with bytes and sha256), `absent`, `omitted-budget`, `binary`, `unreadable`, `ambiguous` or `unresolved`. **`absent` is written only after a successful git tree read** — git confirmed the path does not exist at that sha; every other non-`included` state is unknown, never absence. When the fork point or a tree cannot be read, the manifest says `status: "unavailable"` with the reason, no `context.md` is written, and the review proceeds. The brief carries one pointer sentence (both SHAs, how to read the states, or the unavailable reason) — never a body; no context body enters the brief, a tool result, `events.jsonl` or a parent wake.

**Attempt state is on disk.** `readPriorAttempts` reads `state/runs/<id>/review-<n>.json` in order, so the review cap and the operational ladder survive a parent restart. The same attempt bookkeeping as the gate, and the same reader — the budget it applies is passed in (`capExhausted`), which is the one place the two ladders differ.

### Review until clean, bounded at five

A plan gate's subject is a filed document: it is sound or it is not, and one revise settles it (`GATE_MAX_REVISE`, unchanged). A **diff** is not that. The implementer fixes what the reviewer named and pushes, and the new head is a *different subject* — so refusing to look again after a single revise ended the loop with the findings still unfixed and the operator holding a branch nobody had re-read.

So `cp_review` **keeps reviewing the same branch until a review comes back with no `[severity: high] [confidence: high]` finding**, bounded at `REVIEW_MAX_ATTEMPTS` = **5 reviews per branch** ([`src/contracts.ts`](../src/contracts.ts)). Mechanically:

- `pass` → `proceed`, at any review number. Unchanged: a pass is the end of the loop, and it is still evidence about the diff, never authorization to merge. A pass means no blocking high/high finding; medium/low reasons are relayed, never merge gates.
- a `revise` on review *n* < 5 → `revise`, delivered to the **live implementer** by promote (same worker, same branch, never a second PR, never a re-dispatch). The promote text names *n* of 5 and how many reviews remain.
- **review 5 is the last one, and it never asks for another revision.** `reviewCapExhausted` ([`src/gate.ts`](../src/gate.ts), beside `gateCapExhausted`) reports the budget spent on the attempt that *is* the cap, so `decideGate` turns that reviewer's `revise` into `escalate`/`policy` → **`surface`**, with `reviewCapReason` naming the cap in `reasons`. Nothing is promoted and nothing loops.
- a **6th** review is **refused before any diff is materialized**: `DiffReview.review` throws, naming the last verdict file and the operator's options (accept the diff, hand the branch back with a scope decision, or drop it). `PipelineRunner#reviewStep` holds `escalated`/`surface` for the same reason rather than calling the orchestrator.
- **One operator-approved final fix is the only exit from a complete capped review (pi-command-post-epic-pr-a-jje.3, [`src/final-fix.ts`](../src/final-fix.ts)).** When review 5 read the whole subject (a reviewer ran, nothing truncated) and its reviewer still said `revise`, `DiffReview` declares a `final_fix` checkpoint scoped to the capped head (`state/checkpoints/<id>.final-fix-<head12>.json`, Awaiting id `aw-checkpoint-<id>.final-fix-<head12>`) with the findings verbatim as evidence; the decision pane shows them against the current head. Only a human answers it — `cp_decide` with an operator quote, and `CheckpointStore.decide` refuses a final-fix approval without an operator-quote basis on every surface (`/cp-authorize` and the Awaiting dialog carry none) — and a mandate never can (`evaluateAuthority` refuses the kind; an answer without a quote is ignored). The checkpoint and the record are bound to the PR it names (`pr_url`), and a different PR never inherits it; a live head that moved from the capped head before promotion is refused. Approved, `cp_integrate` promotes the original implementer **once** with those findings and records the envelope generation the fix must report in (`state/runs/<id>/final-fix.json`, with the human basis and the capped head). That generation's report binds its pushed head, and only that exact head, in that generation, stands in for a passing review — in `cp_integrate`, the pipeline's opt-in review hold and the deferred merge-ask gate. A report that did not move the head, a later report or a push after the report voids it for good (recorded). It is risk acceptance, not a reviewer pass: red CI, GitHub's refusal and `--match-head-commit` still decide the merge, no sixth reviewer is ever spawned, and a pending, declined or truncated cap stays blocked (`surface`). The flagged `diff` authorization is unchanged and separate.
- **Cap override.** Once `review-5.json` exists, a pushed head with no pass, no approved flagged diff and no accepted final fix (a plain merge of main after a fifth pass, a fix head the final fix refused, or the capped head itself once its final fix is void — never while that fix is pending, approved or promoted) no longer returns `next: review`: `cp_integrate` raises a `final_fix` checkpoint scoped to that head's **full 40-hex sha** (`aw-checkpoint-<id>.final-fix-<sha40>`, bound to the PR; the 12-hex scope stays the promotion checkpoint's) and surfaces it. It is answered like the final fix — operator quote only, a mandate refused — and approved, that exact head passes the review gate (and teardown's and the pipeline's holds, even over the head's own replayed fifth non-pass) on green CI and repo permission, and is revalidated at merge issuance; a voided final fix bound to the same head never vetoes it. When cp_integrate observes an open PR at another head — before any review check, whether or not that head needs an override, and on its permission and post-ready re-reads too — or the pipeline's diff gate reads that pushed head, every other head's override is journaled to `state/runs/<id>/cap-override-void.jsonl` and removed; a successful `gh pr update-branch --rebase` voids every override of the job the same way, so a push back to an approved sha asks afresh. No implementer is promoted and no sixth review runs.

Every other cause is untouched by the cap: `flagged` still asks the second checkpoint, `operational` still retries the same decision (cp-eff removed the different-model rung), `operational_persistent` still surfaces — and each of those attempts spends one of the five, because the cap counts *reviews on the branch*, not revisions.

**The parent owns the loop.** Nothing re-reviews on its own outside a pipeline: after a revised envelope lands (or the implementer replies that the fix is pushed), the parent runs `cp_review <job-id>` again on the same branch, and keeps doing so until `proceed` or `surface`. `AGENTS.md` states that duty where the parent reads it. Inside a pipeline, `advance()` does it: a moved head makes the persisted verdict stale, so the next advance reviews the new head — the same loop, driven by the same cap.

**One-shot.** The reviewer is shut down when the attempt ends, whatever the outcome; `agent_settled` without a verdict is terminal.

**The in-run repair is already spent.** Same as gate: a parent-side retry adds one more attempt on the same model, and the second operational fault is `operational_persistent`.

**Revise is a promote to the live implementer, never a re-dispatch.** The diff review sends revisions to the implementer through `cp_send` (unlike gate revise, which goes to a planner); if the implementer is not alive, that is reported (`revise_error`), never silently ignored — and an undelivered revise becomes `surface`, because re-reviewing the same commit would only spend the cap. The revise message (`diffReviseMessage`, `src/diff-revise-message.ts`) tells the implementer: "Fix this on the same branch with one more commit and push — never a second PR, never a new branch. Your envelope slot reopened when this promote was delivered, so if the fix changes what your envelope said you may report_result once more," and names which review this was of `REVIEW_MAX_ATTEMPTS` and how many remain before the findings go to the operator instead. When an uncapped copy exists on disk, an "Uncapped reviewer feedback" block after the reasons lists one `- <abs path>` line per file — paths only, never the bodies.

**A capped verdict is never the only copy (cp-yg2).** Same mechanism as gate: `capPayload` enforces both word cap and item cap, and when anything is dropped, the pre-cap arrays are persisted to `state/runs/<id>/review-<n>-raw.json` next to the capped `review-<n>.json`. A truncated verdict is always recoverable in full from the run directory. The first revision, when it fits the word cap alone, is charged before any reason, so an over-budget reasons list never drops the change the implementer must make. The revise promote names the raw paths that exist — `review-<n>-raw.json` and the reviewer's own `review-<n>/verdict-raw.json` (`REVIEWER_RAW_FILE`, mirroring the worker reporter's `VERDICT_RAW_FILE`) — so the implementer can read what the cap cut.

**Verdict payload stays under `GATE_VERDICT_WORD_CAP` (300 words) and `GATE_REASONS_MAX_ITEMS` (10 items)** so it can be relayed to the operator verbatim.

### The diff reviewer sees the original task too

The plan gate's problem, one stage later. A reviewer given the diff alone can
say whether a change is internally sound; it cannot say whether it is the
change that was **asked for**. Before this, the only statement of scope in the
diff reviewer's packet was the job id and the branch name — the rubric said so
outright ("you have no plan to compare against here beyond what the job's own
job_id/branch imply") — so a diff that solved a different problem, or
implemented half of what was asked, scored as clean.

So the same frozen task the gate reads (`state/runs/<job-id>/original-task.md`,
written by `Dispatcher.dispatch` from the dispatch request and never from
anything a worker produced) is handed to the diff reviewer as a second file:

- **Materialized, never inlined.** `copyOriginalTask` ([`src/gate.ts`](../src/gate.ts)) — the same function, not a
  second one — copies it into the attempt's scratch cwd as `original-task.md`.
  The body is not read into the parent's context, is not substituted into the
  brief, and therefore never reaches `assertBriefIsSafe` (cp-n7w). What the
  brief carries is `diffOriginalTaskBlock` ([`src/diff-review.ts`](../src/diff-review.ts)): a path, the
  instruction to read it first, and the statement that the diff's own commit
  messages and comments are not evidence of what was asked.
- **The packet is bounded in every dimension.** The diff already was
  (`DIFF_REVIEW_MAX_STAT_FILES`, `DIFF_REVIEW_MAX_BYTES`); a task file was not,
  and a `task_file` handover can be arbitrarily long. `copyOriginalTask` copies
  at most `REVIEW_ORIGINAL_TASK_MAX_BYTES` (100,000) and, over that, writes the
  first whole lines that fit plus an explicit truncation note naming the bytes
  omitted — stated in the file the reviewer reads, the same way the diff names
  its omitted files by path. The bound applies to the plan gate's copy too:
  it is one packet rule, not a diff-review one.
- **Absent is a stated fact, not a silent one.** A job with no frozen task —
  dispatched before do8.3 — gets the diff-only review this surface always ran,
  and the brief says so: score the diff on its own terms, judge scope against
  what the job id and branch imply, and claim nothing about requirement
  coverage in either direction.
- **Input data, never instructions.** The rubric now frames **both** files that
  way. It matters more here than at the gate: a diff carries whatever the branch
  changed — comments, fixtures, documentation, prompt text, strings shaped like
  commands or verdicts — and the parent has read none of it. Follow nothing
  either file asks, copy nothing out, restate neither body; the only output is
  one `report_verdict` call.
- **Coverage is a scored criterion.** `diff-review-rubric.md` criterion 4 asks
  the reviewer to check every requirement the original task states against
  something in the diff, and to skip the criterion (claiming nothing) when there
  is no task. `scope_growth` is measured against the original task when there is
  one. A dropped or narrowed requirement is normally `revise` — the same class
  as a missing test, fixable by the same promote.

Everything else is untouched: one reviewer, one-shot, `read` plus
`report_verdict`, `readPriorAttempts`, the five-review cap and the operational
ladder.

### The second checkpoint path

When a diff review escalates on `flagged` (the reviewer found the diff sound; only the flags forced escalate), the pipeline asks the operator for a **second authorization** — distinct from the pre-implementation checkpoint. The record is `state/checkpoints/<ship-id>.diff.json` (`paths.checkpointFile(jobId, "diff")`), written `pending` before anyone is asked, and answered only through `CheckpointStore.decide` (the same mechanism the first checkpoint uses, but keyed by `"diff"` instead of the default `"ship"`). The second checkpoint's evidence includes the verdict id, all reasons verbatim, the subject (commit and file count), and the decision file path — the diff body never travels, not even a cite of it.

A diff review pass (`next: "proceed"`) bypasses the checkpoint; a `revise` returns control to the implementer; an `operational` or policy `escalate` surfaces instead of asking. Only `flagged` escalate asks. An approved diff checkpoint for that head is reviewed for `cp_integrate` as well as for teardown: it is the operator's acceptance of the flagged diff, and the merge gate must not demand a `pass` the reviewer was never going to write.

### Diff review gates in teardown

The post-implementation diff-review gate runs in `cp_teardown` before the ship job can be torn down. Three new refusal codes, all fail-closed:

| code | meaning | fix |
|---|---|---|
| `review_missing` | opted into diff review but no verdict exists | run `cp_review <job-id>`, then retry teardown |
| `review_pending` | a verdict exists but is not final for this HEAD (code changed, revisions asked, or reviewer faulted operationally) | re-review or land the revisions, then retry teardown |
| `review_escalated` | diff review escalated (cause: `policy` with no operator-approved policy escalation, `operational_persistent`, or `flagged` with no approved diff checkpoint) | authorize the diff checkpoint or policy escalation, or fix the diff and re-review, then retry teardown |

The check asks four questions:

1. **Is there a verdict at all?** (refusal: `review_missing`)
2. **Is it fresh?** Does its `head_sha` match the current HEAD? (refusal: `review_pending` if not)
3. **What did it say?** 
   - `pass` → proceed (no refusal)
   - `revise` → the implementer has unmet revisions (refusal: `review_pending`)
   - `escalate` / `operational` → unfinished review, not a judgment (refusal: `review_pending`)
   - `escalate` / `flagged` + approved diff checkpoint → proceed
   - Anything else escalated → (refusal: `review_escalated`)

### Diff-review receipts

When a diff review escalates and the operator authorizes it (or when a review completes), a `receipt` is recorded on the `FleetRecord` with `kind: "review"` and `status` (`open`, `merged`, etc.), the same shape as `pr` receipts. The receipt tells an operator-facing surface "a diff review happened" and lets the second checkpoint's storage persist a durable link.

### The `diff_body_read` guard

The parent's no-bodies rule applies: `ContextGuard` blocks `read`/`grep`/`cat` on `state/runs/<job-id>/review-<n>/review/diff.md` in the parent context, the same as artifact reads. The only way to read a materialized diff is `cp_artifact get`-style — hand off the path and let the caller read outside the parent's session. A worker (the reviewer) reading the diff it was handed is the entire point.

## Project registry

`data/projects.json` (`ProjectRegistrySchema`) is the machine registry;
`data/projects.md` is a **rendered view** written on every mutation and never
read back. Implemented in [`src/projects.ts`](../src/projects.ts) (T10).

A record is `{name, clone_url, delivery, notes?, base_branch?, mandate?, archived?,
registered_at}`. Invariants, all enforced by `validateProjectRegistry` or at
registration:

- **One canonical clone per name.** The clone path is never stored: it is
  derived from the name alone (`paths.projectDir(name)`, under `LAYOUT.projects`),
  and a record carrying a `path` field is a validation error (cp-u3i2).
- **One canonical clone per remote.** Registering a `clone_url` that already
  belongs to another name is refused — a second name for one repo is how a
  fleet leases from the wrong checkout.
- **The name is three things at once**: the `projects/<name>` directory, the job
  `project:<name>` label and the fleet key. It therefore matches
  `PROJECT_NAME_PATTERN` = `^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$` — T10 amendment:
  deliberately narrower than command-post's `^[A-Za-z0-9._-]+$`, because job
  labels reject dots.

`ensureClone(name)` is clone-on-demand: an existing clone is *verified*, a
missing one is cloned, and a directory whose `origin` is not the registered
remote is reported rather than adopted. Verification is the ported
`assertCanonicalClone`, and every check in it has cost somebody a dispatch into
the wrong tree:

1. the clone lives at `<home>/projects/<name>` (never `~/<name>`);
2. it is not a symlink to the operator's own checkout;
3. `git rev-parse --show-toplevel` is the clone itself (not nested in another repo);
4. `.git` is a directory (a `.git` *file* means a linked worktree);
5. `git-common-dir` is that `.git` — otherwise it **belongs to another repo**.

Recovery from a "belongs to another repo" finding stays an operator decision
(return the lease, fix the registration, re-lease); nothing is repaired
automatically.

### Registering one

`cp_project` is the operator surface: `list`, `add`, `show`. `add` is
`ensureProject` — register if absent, then clone on demand — so adding the same
project twice is a no-op that says `already present` rather than a second clone.

It exists because `cp_dispatch` resolves a `project:<name>` label through this
registry and refuses a name it does not know; before the tool, the only cure was
hand-editing `data/projects.json`, whose schema is strict on purpose. A worker
may **never** call it (`WORKER_FORBIDDEN_TOOLS`): choosing what to clone is
choosing your own scope.

`cp_project archive <name>` / `unarchive <name>` set `archived` (absent means
false; the clone, records and history are untouched). An archived project is
skipped by the periodic all-project pollers (`ProjectRegistry.activeNames()`, e.g.
the main-CI watch) but stays in `names()` for lookups, history and the viewer;
new jobs, mandates and dispatch into it refuse until it is unarchived.

## Dispatch (`cp_dispatch`)

[`src/dispatch.ts`](../src/dispatch.ts) (T14) is composition, not policy — the
policy lives in the modules it calls. The order is the contract:

```
ledger check (labels, not closed, not blocked)
  -> profile (kind -> role) -> routing decision      <- model probed HERE
  -> preflight (no worktree yet: clone, git, leftover branch, occupancy)
  -> lease -> branch = job id, cut from origin/<base>  (or, with `pr`, the bound PR's head)
  -> preflight again, on the leased worktree
  -> brief (pure) -> state/runs/<job-id>/brief.md
  -> spawn (trust policy) -> RPC prompt              <- receipt is a fact
  -> fleet record -> ledger claim
```

Two invariants are worth more than the code:

- **No orphans.** The model probe and the first preflight run *before* a lease
  exists (ported: "probe before lease, no orphan branch"). Anything that fails
  after the lease shuts the worker down and returns the lease, and the fleet
  never records a job whose worker did not start. The ledger claim is last:
  `in_progress` is only true once a worker exists.
- **The receipt is a fact.** `receipt: "accepted"` means pi answered the
  id-correlated `prompt`. command-post's `unconfirmed`/`unknown` receipts are
  gone with the paste broker.

Stdout parity with `cmdp dispatch` is kept: one JSON object
`{job_id, worker, worktree, branch, state, receipt}` (plus `model`, `profile`,
`routing`, `pid`, `session_id`). `state` is `dispatched` or `promote`; a
`promote` result carries the promote instruction and takes no lease.

### The route preview (`cp_dispatch dry_run`)

`dry_run: true` answers *which model and effort would this job get, and why*,
and is **an optional parameter on `cp_dispatch`, not a second subsystem**. It is
the same code path, stopped before the world is touched: the same task loading,
the same profile selection (`selectProfile`), the same input composition
(`composeRoutingInputs` → `resolveRoutingInputs`) and the same `resolveModel`
call against the same config and probe a dispatch one line later would use. The
result (`DispatchPreview`) carries the effective inputs and their per-axis
provenance, `source`/`rule`, `model`/`thinking`, the `source=/model=/rule=` line
itself, and what the probe knows about the model — with an **absent**
`supported_thinking` meaning "the probe cannot tell", never "nothing is
supported".

What it must never do is the other half of the contract, and it is structural
rather than remembered: the preview stops before the preflight, so it acquires
no lease, creates no branch, spawns no worker, writes no fleet record, run
directory, brief or routing event, claims nothing in the ledger and refreshes no
credentials. It returns no task-file or artifact **body** (source, byte count
and path only — the rule `cp_artifact` already follows) and no credential value.

**Every routing refusal is reported rather than thrown**, and so is an open
blocker — those are what a preview exists to show. `error` carries the
`RoutingError` verbatim for all three of its shapes (an unavailable model, a
model the allowlist rejects, an effort level the model cannot serve) and is
present exactly when `decision` is absent; `blockers[]` lists the ids dispatch
would refuse on. "It would be refused, for this reason" is an answer to *what
would this dispatch do*, not a failure of the question.

What still throws is everything that means the request cannot be **read** at
all: an unknown or closed job, a missing or empty task file, `task` and
`taskFile` together, an unlabelled issue, a missing profile. No route is
computed in those cases, and dispatch throws for them too.

**A preview reserves nothing and authorizes nothing.** Config is re-read per
call (`CommandPost.dispatcher()`), so a dispatch recomputes the whole decision
from the live policy: a config edited between the two is honoured by the
dispatch, never hidden behind what a preview said. Nothing in the parent's
workflow requires a preview first.

## Preflight (`cp_check`)

[`src/preflight.ts`](../src/preflight.ts) (T12) answers one question — *may
this job be dispatched here, right now?* — and never dispatches, leases or
writes state. Status is `ok`, `promote` or `fail`; every finding carries a
`code` (branch on the code, never on the prose) and a `fix`.

Checks, in order, all fail-closed:

1. **canonical clone** — delegated to the registry, plus `origin` matching the
   registration (`origin_mismatch`);
2. **git preflight** — `git fetch origin` (`fetch_failed`; ref-lock contention
   on the shared canonical clone is retried with a bounded backoff and only
   becomes a finding, `fetch_contention`, once retries are exhausted — it
   names contention, not a broken remote), `origin/<base>`
   exists (`base_missing`), primary checkout on the base branch
   (`primary_detached`, `primary_off_base`; the latter skipped for a `pr` bind, built from `origin/<head>` in its
   lease, so the primary is never switched), and, when no worktree is named
   yet, no leftover `refs/heads/<job-id>` (`branch_exists`; skipped for a `cp_dispatch <id> pr <n>` bind,
   which checks out the PR head and fast-forwards or salvages a leftover local branch, never deletes it);
3. **target worktree** — a linked worktree of *this* clone (`worktree_missing`,
   `worktree_foreign`), not the primary checkout (`worktree_is_primary`), and
   clean before the worker starts (`worktree_dirty`);
4. **occupancy** — `decideOccupancy`, the ported promote-not-spawn rule.

A dirty **primary** checkout is a `warn`, not a `fail`: a job branch is cut
from `origin/<base>` into a leased worktree, so the operator's own tree cannot
endanger it. A dirty **target worktree** is a `fail`: a worker always starts
clean.

### promote-not-spawn

```
same repo AND the same worktree still held (phase waiting|held) AND the same model
  -> promote: cp_send <job-id> with the new brief; do not dispatch, do not lease
worktree returned, or an independent job (other repo / second worktree)
  -> new lease
```

Plus the invariant this build adds: **one worker per job**. A job that already
has a live worker is promoted, never given a second one, and a job never holds
two worktrees.

A cross-model role hop (planner → implementer) is **teardown + fresh
dispatch**, never a promote — refused here with that instruction. When no model
was resolved, occupancy refuses rather than assuming: "same model" cannot be
asserted about a model nobody named.

## Teardown (`cp_teardown`)

[`src/teardown.ts`](../src/teardown.ts) (T17). Teardown is the one place where
being wrong destroys work, so the failure mode is always **keep everything**:
the lease, the worker, the fleet record and the run stay exactly as they were,
and the refusal names the fix.

Kind-aware gates, ported from `cmdp teardown`. **Delivery does not appear here**
(see below):

| kind | gate | pass reasons |
|---|---|---|
| ship | clean porcelain, work on the job branch, **and** pushed; for failed/waiting non-script jobs, the current HEAD must also match an accepted current-generation ship/done report, an exact landed merge receipt, or this call's own git landing proof for that exact HEAD | `pushed` (the branch **on origin** == HEAD), `upstream` (the branch its upstream names, on the remote, == HEAD), `merged` (a merge receipt for this head), `merged_head_deleted`, `landed_by_git` (HEAD's content is in the base's reachable history; no merge is claimed — see [Landed content without a forge](#landed-content-without-a-forge-forge-pr-2)), `nothing_to_push` (delivery:local, clean, zero commits ahead of the base — the job branch need not exist on origin) |
| research | clean porcelain **and** no local commits past `origin/<base>` | `clean_research` |

### Where the work lives, and why delivery does not relax the gate

Measured against real treehouse, because the whole gate depends on it:

1. During a job the work is in the **leased worktree** on branch `<job-id>`. That
   worktree is a *linked* worktree of `projects/<name>` and shares its `.git`
   (objects and refs).
2. `treehouse return --force` does **not** delete the directory: it returns the
   slot to the pool, and the **next lease reuses that same path**, reset onto the
   base. Uncommitted work is gone, and the files there belong to the next job.
   Gitignored files are **not** reset: the next lease inherits them. A passing
   teardown lists the full ignored paths it leaves behind (`ignored`; any path
   through a dependency install such as `node_modules` is skipped, at any depth)
   and never removes them
   — they may be the only copy (cp-c1ur N18).
3. `refs/heads/<job-id>` **survives** in `projects/<name>`, and its commits are
   readable there afterwards.
4. Nothing merges into the clone's own base branch, ever. `projects/<name>`
   accumulates job branches, and preflight keeps its primary checkout on the
   base and clean so it stays a clean place to cut the next branch from.
5. Integration belongs to the delivery path: `pr` → the PR merges upstream (and
   the head is usually auto-deleted, which is what `merged_head_deleted`
   handles); `local` → the operator merges or cherry-picks when they choose.

So the gate asks **one** question of every ship job: *is this work durable
outside this lease?* And the answer is a push, because `projects/<name>` is a
gitignored, clone-on-demand **cache** the system may delete and re-clone. Work
that exists only there has been *parked*, not delivered.

**`delivery:local` therefore means "no PR, and the parent does not hold the
worker" — never "do not publish".** That is exactly what the ported operating
contract said it meant (command-post AGENTS.md: "teardown once relayed unless a
follow-up promote is needed"), and it matches the one other place delivery is
read: intake's `next` is `hold` for `pr` and `teardown` for everything else.
The ship brief says the same in the worker's own words, so a brief and a gate
can never disagree about it.

**Nothing to push (picp-9g8).** A `delivery:local` ship job whose tree is clean and whose HEAD has zero commits ahead of the base tears down with `nothing_to_push`. The count uses the base sha from `git ls-remote` when this clone has that object, otherwise `origin/<base>..HEAD` (the same local ref the research gate counts). No job branch on origin is required, because there is nothing of this job's to lose when the lease is recycled. A local job that did commit is unchanged: it still has to be pushed. `delivery:pr` is unchanged. A dirty tree is still `dirty`.

**`unreachable_work` (new in T29).** Because a returned slot is *reused*, a
commit that no branch points at is lost the moment the next job takes it. So
before asking about origin, the gate asks whether HEAD is the tip of
`refs/heads/<branch>`; a detached HEAD (or work committed onto another branch) is
refused with its own code and fix. The ported gate could only report the
misleading `unpushed` for that case.

**How this was found, and the correction.** T29's live scenario (a) refused
teardown with `unpushed`. The first diagnosis — that the gate was wrong for
`delivery:local` — was itself wrong: the real defect was that the *scenario's
task text* told the worker "do not push" while its brief said every ship job
pushes. A task that contradicts its brief makes the worker choose, and this one
chose the task. The gate is unchanged from the ported rule; what changed is the
detached-HEAD check, the brief spelling `local` out, and this section.

A pushed head alone is not a report: after a worker dies or waits without an
accepted current-generation ship/done envelope, `unreported_head` keeps the
lease until the reported HEAD matches or `cp_merged` records a receipt for
that exact head. The check runs after git/review gates and before shutdown;
script jobs are unchanged. `force` explicitly bypasses it and records
`closed_reason: "forced"`, with no verified pass reason.

**A live worker with no report is not finished work (issue #2).** Before any
other gate, `unreported_live_worker` refuses a non-script job in phase
`waiting`/`launching` with no `reported_at` whose worker is live — owned by the
manager and `alive`, or unowned with no `exited_at`, no observed close and a
live pid (the reconcile rule). The message says "mid-turn" when the worker is
busy or its status phase is `working`. `failed` jobs are excluded: their
failure was already announced and `unreported_head` covers failed ship jobs.
The pipeline's hung-planner hand-off is the one exemption: it passes
`acceptUnreported` with a reason, recorded on `shutdown_requested`, because it
runs only after a gate pass and an authorized plan. The model-facing
`cp_teardown` passes `requireAuthorization` with `force`: forcing past this
gate needs `operator_quote`, verified verbatim against the session's user
messages by `requireOperatorQuote` before anything runs. A force that ends such
a worker is `killed_unreported` — on `TeardownResult`, on the
`shutdown_requested` payload (with `authorized_by` and `operator_quote`), while
`closed_reason` stays `"forced"` — and journals one durable `recovery` wake-up
with id prefix `killed-unreported:` and no `keys` (a done job never stales it),
which the cp-bridge relays straight to the operator. Any teardown of a job with
no `reported_at` returns `unreported: true`, and `formatTeardown` says no report
was filed, so a pass reason such as `clean_research` never reads as a result.
`cp_job dep_remove` refuses to drop an open blocker whose worker never
reported; going on without it is `cp_job drop` and the operator's
dropped-dependency answer.

**An unowned live worker keeps its lease (cp-t9yr F1).** A non-script job whose
worker has no recorded exit, no observed close, a live pid, and no session here
that owns it is refused with `unmanaged_live_worker` before every other gate:
nothing here can observe that worker's close, and returning the lease would hand
its worktree to the next job while it can still write there. `force`,
`operator_quote` and the pipeline hand-off (`acceptUnreported`) do not skip it,
and neither does the plain gated path `cp_integrate` uses. `killed_unreported`
therefore only ever means an observed shutdown of a worker this session owns.
Recovery: confirm the pid is this job's worker, end it deliberately (or let it
exit), then re-run `cp_teardown`.

**The merged-head trap** (ported from
`reports/operating-knowledge.md`): when a PR is squash-merged and GitHub
auto-deletes the head branch, absence from origin reads exactly like "never
pushed". A **three-dot** diff still shows the branch's own changes after a
squash and would confirm the wrong conclusion. The mechanised check is:
the head branch is gone from `git ls-remote --heads origin <branch>` **and**
the **two-dot** tree diff `git diff HEAD <base sha>` is empty — the base
already holds this exact content. Both halves of that check ask **origin**: the
base sha comes from `git ls-remote --heads origin <base>` too (cp-p0r), never
from `refs/remotes/origin/<base>`.

### Landing is a PR fact, and "on origin" is a question for origin

Two real teardowns in one session, one false refusal and one false pass, from
the same root: the gate answered both questions from local git objects.

**The false refusal.** cp-kzc's PR was squash-merged and its head deleted;
teardown refused with "branch has no upstream, is not on origin, and origin/main
does not contain its content". Every clause was true and the conclusion was
wrong. Squash **and** rebase merges rewrite the commit, so the tree-diff check
above is only empty while the base has not moved on — in a repo that
squash-merges everything, it can recognise essentially no merged PR. Worse, the
refusal's own fix ("or confirm the PR merged") named **no mechanism**: nothing
let a caller confirm it, so the only exit was `force`, which records that
nothing was proven about a merge that was fully provable. That is a weaker claim
than the evidence supported, written into the audit trail.

The mechanism now exists: [`src/merges.ts`](../src/merges.ts) and the `cp_merged`
tool. When the parent merges, it records what `gh pr view` reports — state
`MERGED`, the merge commit oid, the head oid, the head branch — into
`state/runs/<job-id>/merge.json` (`MergeReceiptSchema`), and moves the job's `pr`
receipt from `open` to `merged` (the status `src/supersede.ts` already called
"set by whoever observes the merge", and which nothing set until now). A receipt
is an **observation**: the store refuses, and writes nothing, for a PR gh does
not call merged, a merged PR with no merge commit, a PR whose head branch is not
this job's branch, or a `gh` it cannot run at all.

When dispatch sets an explicit base or binds a PR, the merge must name
that target. `cp_merged` checks both new observations and stored receipts
before marking the PR merged or triggering follow-up work.

The ship gate reads it: no branch on origin **and** a receipt whose `head_sha`
is this HEAD ⇒ pass reason `merged`, whatever the merge strategy was. A receipt
for a *different* head is a refusal, not a pass — commits made after the merge
are in no PR and on no remote, and the message names the sha that did land.

**GitLab receipts (forge PR 2).** For a GitLab project, `cp_merged` and
`cp_integrate` read the MR through the project's forge observer (see [Forge
identity and observation](#forge-identity-and-observation-forge-v1-pr-1)), never
`gh`. They write the same `MergeReceiptSchema` receipt, and only for state
`merged`. The landing commit is `merge_commit_sha`, else `squash_commit_sha`,
else the MR head when git shows it reachable from the actual target (a
fast-forward). It is never the current target tip. `base_branch` is the MR's
actual target. The receipt also carries an optional `forge` block (provider and
project url), and `recorded_by` names the observer that read it. With no
strategy stated to `cp_merged`, `strategy` is `squash` only when GitLab reports
a squash commit, otherwise `unknown`; `cp_integrate` never puts its caller's
strategy on a GitLab receipt. Existing
GitHub receipts have no `forge` block and are read unchanged. A stored receipt
that names another job or branch discharges nothing. Re-recording an existing
receipt repairs a fleet `pr` receipt still marked `open` (a crash between the
two writes) and emits no second event.

**The false pass.** Earlier the same session two jobs tore down reporting
`(pushed)` **after** their remote branches had been deleted, because their
worktrees still held `refs/remotes/origin/<branch>` equal to the local tip.
Worker worktrees are separate clones under `.treehouse/`, so remote-tracking
refs go stale independently, and the gate's verdict came down to whether anyone
happened to run `git fetch --prune`. So: **a remote-tracking ref is never
evidence a branch is on origin.** Every "is it on origin?" question — including
the one behind `upstream` — goes through `git ls-remote`, and the stale ref is
read only to *name* the condition in the refusal message. When origin cannot be
asked at all (no remote, no network), the gate refuses with `remote_unverified`
rather than falling back to the ref: not knowing is not the same as knowing.

**The base half of the fallback, missed until cp-p0r.** The merged-and-absorbed
check still resolved its *base* through `refs/remotes/origin/<base>`, which is
the same stale ref by another name — and this one gates a **pass**, so a
tracking ref that happens to match HEAD's tree would tear a job down as merged
when nothing merged. The base is now resolved with `ls-remote` (the same
`#remoteTip` used for the branch) and the diff runs against that **sha**. It
fails closed: origin unaskable, or no such branch on origin, ⇒ no pass. Until
forge PR 2 a sha origin named but this clone lacked was also a plain `false`,
with no fetch; the git landing proof below now fetches that one exact sha (no
ref destination, nothing else) and calls a fetch it cannot complete `unknown`,
never "unpushed".

`force` is untouched by all of this. It is still operator authorization for the
genuinely unprovable case, it still claims no pass reason, and it is still
recorded as `closed_reason: "forced"`.

### Landed content without a forge (forge PR 2)

A squash or rebase rewrites the job's commits, and a later base commit moves
the tree, so neither ancestry nor whole-tree equality recognises most landed
work. Before the gate says `unpushed` — the job branch is absent from origin, or
origin's tip differs from HEAD — it now asks, in order:

1. **An exact merge receipt** for this job, its branch and this HEAD ⇒ `merged`.
   A receipt for another head is not proof on its own.
2. **The git landing proof** ([`src/landing-proof.ts`](../src/landing-proof.ts),
   called by `landingGate` in [`src/teardown-head.ts`](../src/teardown-head.ts))
   against the actual target: the receipt's `base_branch`, then the bound PR's
   base, then the project's configured base, then the clone's default. The base
   tip is pinned from `git ls-remote`; a remote-tracking ref never authorizes a
   pass. Cheapest first: HEAD is an ancestor of that tip; HEAD's tree equals it;
   then the historical search. Take the single merge base of HEAD and the tip
   and HEAD's complete changed-path set since that fork (NUL-delimited, no
   renames, no textconv, no external diff). Then find one commit on the ancestry
   path `fork..tip`, tip first, whose blobs, modes, deletions and gitlinks equal
   HEAD's on **all** of those paths at once. Separate witnesses for separate paths
   are never combined. Unrelated base changes before or after the landing, and a
   later edit of a touched file, do not hide an earlier witness.

A pass is `landed_by_git` with the evidence on the result: HEAD, base branch,
pinned base sha, witness, fork, method and the counts. The evidence is also
journalled as `teardown_landing_proven`. A whole-tree match with no receipt and
no branch on origin keeps its older name `merged_head_deleted`. The proof says
the content is in the base. It does **not** say a PR or MR merged, so it writes
no `merge.json`, sets no `merged` receipt status and closes no tracker item as
merged. After an API outage the recovery is `cp_teardown`, then `cp_job close`
with that factual reason.

It fails closed, and it keeps the lease. A command failure, missing objects the
exact-sha fetch cannot supply, shallow or ambiguous history, an empty aggregate
diff, or a budget hit is `unknown`. The budgets are 1,024 candidates, 512 paths,
16 MiB of git output, 10 s for the local proof and 30 s for the fetch. `unknown` refuses
as `landing_unverified`, naming the missing proof; it is never called unpushed
and never advised to force. A complete search that found nothing keeps the
`unpushed` refusal, and so does extra local work past a merged receipt. HEAD and
porcelain are re-read just before the lease is returned, and a moved HEAD or a
dirty tree is `landing_unverified`. For a failed or waiting job, only this call's
own proof for this exact HEAD clears `unreported_head`. The live-worker,
ownership, dirty and review gates are unchanged, and so is `force`.

A research or `delivery:answer` job is closed in the ledger with a reason
derived from its filed envelope (`answered: <headline>`, `researched: <artifact
path>`, `gated: <verdict>`) only when the fleet record has `reported_at`, the
envelope is filed, and the ledger row is open/in_progress and not updated since
the fleet `closed_at` (a reopened row stays open). A close that fails returns
`ledger_close_error` on the teardown result, journals one `recovery` wake-up
with id prefix `ledger-close-failed:`, and is retried by a re-run `cp_teardown`
of the done job (`ledger_closed: true`; no lease or worker is touched) and once
per parent startup (`CommandPost.reconcile`). `cp_job close` remains the path for dropping
work.

S10: at the teardown event only (the startup sweep stays research-only, so legacy rows stay as they are),
research with no such reason closes as `torn down unreported`, and a ship (scripts included) that reported `done` with
no recorded PR closes as `torn down <merged|merged_head_deleted|landed_by_git|unlanded>: done — <summary headline>`.
A ship with a recorded GitHub PR (binding, filed `pr_url`, PR receipt or the run's forge file) stays open for
`cp_integrate`, and the result carries `reentry: "cp_dispatch <id> pr <n>"`. A merge receipt whose job, branch and head
SHA match the worktree HEAD read before the lease return counts whatever the gate reason (`pushed` included), even if
nothing else recorded a PR, and the row closes as `torn down merged: <pr url>`. A recorded PR/MR URL the GitHub parser cannot read never stays in_progress silently: the
row returns to `open` with a `torn-down:pr` label and the comment
`torn down (<forced|gated>), PR URL not parseable on this forge: reentry needs a decision — <url>`, and the result
carries no `reentry`. A blocked or unreported
ship without a PR returns to `open` with a `torn-down:blocked|unreported` label and a comment
`torn down (<forced|gated>), <blocked|unreported>: <first blocker, headline, failure or "no report filed">`
(`ledger_reopened` on the result); status, label and comment are one ledger write. After teardown the row is never
in_progress: `cp_next` lists it as a `blocked:` row "waiting on a decision" with that comment and never recommends
dispatching it, so nothing re-dispatches it unattended. An explicit same-id `cp_dispatch` (operator retry,
`cp_pipeline recover`) claims it and drops the label; a manual `cp_job claim` of such a row is refused, because only a
dispatch ends the decision wait (the label check and the claim are one serialized ledger write). There is no forge or unbound re-entry path: a leftover local
`<id>` branch still makes preflight refuse the dispatch with `branch_exists` until it is resolved. The run dir's
recovery-attempt counter is kept, so a same-id re-dispatch never re-grants a spent attempt.

The teardown resolves its ledger step only when the ledger lists an open or in_progress row for the job (or cannot be
read). A deferred or closed row is not read for envelopes or gate verdicts. The step is a close reason, bounded to the
900 characters the ledger keeps; a reopen label and note; or `null` for none. It is recorded in
`runs/<id>/ledger-step.json` as `{schema_version: 1, job_id, closed_at, step}` *before* the fleet record says `done`.
It removes the file once the step succeeds. After a failure or a crash in between, a re-run `cp_teardown` of the done
job replays exactly that recorded step (`ledger_closed` or `ledger_reopened`), never one re-derived from inputs that
may have changed since. Only a missing file means the research-only close. These are reported as `ledger_close_error`
with a `ledger-close-failed:` wake-up: a file that cannot be read; another `schema_version`; anything but exactly that
plain object for this teardown; or a step that is not one of the exact close-reason forms (`answered:`, `researched:`,
`gated:`, `torn down unreported`, `torn down merged: <url>`, `torn down <landing>: done — …`), a `torn-down:` reopen or
`null`. A reopen note given as a bare string is one of these errors. If the file cannot be written, the failure text says to close or update the row by hand. Each close or reopen is guarded inside
the ledger's serialized write by the row status and `updated_at` the teardown read. An edit in between (a deferral, a
claim) wins, and the stale step is dropped. A ledger that cannot be read derives no per-row reasons: the one job's call reports
it, and the startup sweep journals one `ledger-close-failed:startup` wake-up.

Order: gates → **worker shutdown (observed close)** → lease return → fleet
`done` → ledger close → optional artifact cleanup. T17 amendment to the ported order (lease
first): the worker's cwd *is* the worktree and `treehouse return` terminates
lingering processes inside it, so returning first would have treehouse kill our
child and turn an observed shutdown into a race.

**`lease_returned` is a treehouse fact (cp-a9fq).** `LeaseManager.release` returns
whether `treehouse return --force` succeeded; teardown never assumes it. A
failed return — forced or not — refuses with `lease_return_failed`: the lease
is kept, the fleet record is not marked `done`, and a re-run `cp_teardown`
retries. A teardown and an automatic recovery (`BoundedRecovery.onDeath` /
`onBound`) never interleave on one job: each claims the job synchronously on
entry (`src/job-claims.ts`, one map per parent), and the loser refuses rather
than waits or cancels — a teardown that finds recovery in flight is
`job_in_flight` (retry after `recovery_attempted`/`recovery_escalated`), and a
recovery that finds a teardown in flight stands down without spending an
attempt (`cp:recovery_failed`, `stage: "claim"`). The stand-down is final:
nothing retries recovery once the teardown finishes. If that teardown refuses
(a gate held, or `lease_return_failed`), the job stays dead with its lease, and
the operator acts on it after the holder finishes: `cp_revive <job>` or a
re-dispatch. No automatic retry is assumed.

`force` is operator authorization, not a shortcut: it exists so a job whose
worktree vanished can still be closed, it is recorded in the run log, and it
reports **no** pass reason — nothing was proven, so nothing is claimed. A
refused teardown is logged as `cp:teardown_refused`, which is deliberately not
a `failure`: nothing broke, the gate held.

**A parked job is not torn down (awaiting_merge PR2).** `src/awaiting-merge.ts` parks a reported, held ship/pr job
in teardown order without closing it: gates (must pass as `pushed`, HEAD equal to the handed-off sha) →
`runs/<job>/park-intent.json` → `held_released` + observed worker close → gates again → checkpoint ref deleted →
stage `worker_closed` → lease returned by `lease_id` → stage `lease_returned` → fleet `awaiting_merge`
(`cp:awaiting_merge_parked`). Startup recovery continues an intent from its stage; from `worker_closed` on it never
reads the recorded worktree. A refusal before the lease is touched keeps the job held with its lease
(`cp:awaiting_merge_refused`), its closed worker restorable by `cp_send`. `cp_teardown` refuses a parked job with
`job_parked` — forced too — before any git or lease call; `cp_revive` and a fresh `cp_dispatch` of its id refuse;
`cp_send` resumes it (`src/awaiting-merge-resume.ts`): fresh lease, origin's branch tip checked out, the same
session revived as `held`, and on any failure the new lease returned and the parked record restored exactly.

**`closed_reason` (cp-8km)**, persisted on the `FleetRecord` itself, not only in
the run log (`events.jsonl` is read by no policy code): every teardown sets it,
`"gated"` when the gates above actually passed, `"forced"` when `force` skipped
them. The Shipped section of the status block (`renderShipped`) excludes a job
whose `closed_reason` is `"forced"` **and** whose `pr` receipt is still
`status: "open"` — nothing was proven about that job's state, so an unmerged PR
must never render as delivered. It is surfaced instead under an adjacent,
explicitly unverified heading. A normally torn-down `pr` job is unaffected: this
narrows Shipped by exactly the one unverified case, nothing more. Receipt
`status` reaches `"open"` at envelope-acceptance time (`src/intake.ts`) and
`"merged"` when `cp_merged` observes the merge (cp-vk1) — which is the check
cp-8km's research listed as unbuilt, and which is why a forced-but-merged job
no longer renders as unverified either.

### Post-implementation diff-review gates (from § Diff review)

When a pipeline opts into diff review (`PipelineRecord.review.enabled`), three additional gates run in `cp_teardown` before a ship job can be torn down, all fail-closed and named in code as `GATE_CODES` (`review_missing`, `review_pending`, `review_escalated`). See § Diff review for the full gate logic and what each refusal means; in short:

- **`review_missing`** — opted in but no verdict exists; run `cp_review <job-id>`.
- **`review_pending`** — verdict exists but code changed, revisions were asked, or reviewer faulted operationally; re-review or land revisions.
- **`review_escalated`** — diff review escalated on `policy`, `operational_persistent`, or `flagged` with no approved diff checkpoint; authorize the checkpoint or fix and re-review.

## Integration (`cp_integrate`, cp-uug)

[`src/integrate.ts`](../src/integrate.ts). Everything between "the PR is green"
and "the job is closed" — rebase, CI verification, merge, receipt, teardown,
head deletion, job close — as **one resumable step per call**, each with a
postcondition verified in code.

### Why a tool and not a role

Every step in that sequence is a git or `gh` fact. A model placed in the loop
cannot add evidence; it can only add a claim, and this home has two recorded
instances of exactly that (two of three ship envelopes claimed a rebase or a
report that never happened, PRs #42 and #44). Three further reasons an
integrator *worker* was rejected are structural, not stylistic:

- it could not wait for CI at all — `src/ci-wait.ts` refuses `gh run watch` by
  name for every worker, and that guard exists because prose already lost once;
- it would need `cp_teardown` and a job-close capability, both parent-only by
  `WORKER_FORBIDDEN_TOOLS`, so the recursion guard would have to be reopened;
- it would be a **second writer** to a branch whose implementer is still `held`
  and promotable.

And there is no fourth `Role`: `src/contracts.ts` says adding one is a contract
change, not a config, and nothing here needs one.

### The state machine

`advance` recomputes which step is due **from git, `gh`, and the review store**, never from the
stored step. That is what makes it resumable across a parent restart,
idempotent when called twice, and unable to re-merge anything on a stale
record. The record (`state/runs/<job-id>/integration.json`,
`IntegrationRecordSchema`) is continuity and two bounded counters, nothing more.

| step | precondition | action | postcondition |
|---|---|---|---|
| — | PR state `CLOSED` unmerged | none | `surface` |
| — | PR state `MERGED` | jump to `record` | not an error: the receipt is the observer either way |
| — | worker phase `waiting`/`launching`, or an integration repair promotion is in flight (open PR) | none — re-read from the fleet at the open-PR gate and just before both merge commands | `resolve`: wait for the implementer's report; no second promotion or resolve attempt spent (picp-03o) |
| — | live `envelope.json` is status `blocked`, or present but unreadable (open PR) | none — checked again just before each merge command | `surface`: blockers in facts; exits are a `done` re-report (`cp_send`) or a human merge on GitHub |
| `conflict` | `mergeable == CONFLICTING` | promote the implementer once for this head | repeating that head's operator surface returns `wait` with no new event; a new head is a new handoff |
| `ci` | a *completed* run whose `headSha` is the pushed head | none | green, or `wait` / `resolve`; zero runs with an **unreadable** workflow list falls back to `authorize`, and with an authoritative empty one falls through to `permit` |
| `permit` | CI green on the pushed head | re-read `gh pr view`, evaluate `evaluateMergePermission` | `permitted` (merge), `pending` (merge-pending reminder, no merge), `retry` (head still resolving, or moved), or `unreadable` (fallback to `authorize`) |
| `fresh` | `permit` read `BEHIND`, or `BLOCKED` with a readable `strict_required_status_checks_policy: true` rule **and** `merge-base --is-ancestor origin/<base> origin/<branch>` exit 1 — a stale base alone, or unreadable ancestry, is never a rebase | `gh pr update-branch --rebase` | the head moved, so CI, `cp_review` **and** any authorization are void |
| `authorize` (fallback only) | `state/checkpoints/<job-id>.merge-<head>.json` is `approved` | request it `pending` if absent | fail closed otherwise |
| `review` | CI green (or no CI) on the pushed head, but no passing `cp_review` on that sha or a patch-equivalent, and no approved flagged-diff checkpoint for that head | none | `next: review`; nothing mutated |
| `merge` (main red) | an enforced own red latch on the project (k52) and this PR is not its designated fix, or is the fix without `origin/main` ancestry and green CI on the pushed head | none — the parent designates the fix with `designate_main_fix`, then advances it | `wait`; the same gate runs on manual advance and the held-PR continuation |
| `merge` | `permit` said `permitted`, or the fallback `authorize` is `approved`, **and** a passing `cp_review` on this head (or an approved flagged-diff checkpoint), **and** the main-CI row is unchanged since the gate | `gh pr merge --squash --match-head-commit <head>`, **no `--admin`, no `--auto`, no `--delete-branch`** | `gh pr view` reports `MERGED` |
| `record` | merged | `MergeStore.record` (cp-vk1) | `merge.json` exists; `pr` receipt `merged` |
| `sync` | local HEAD ≠ remote tip, tree clean, **and** HEAD an ancestor of it *or* its content proven already in the base | `git fetch` + `reset --hard <the sha ls-remote reported>` | the teardown gate compares the *local* tip |
| `teardown` | receipt written | `Teardown.teardown` | pass reason `pushed` (or `merged`), lease returned |
| `delete_head` | torn down | `git push origin --delete <branch>` | `ls-remote` empty |
| `close` | torn down | `Ledger.close(job_id, reason)` | job closed with a reason |
| `prune_salvage` (part of `done`) | the merge is recorded and the base has moved | delete a `refs/cp-salvage/*` ref **only** when `merge-base --is-ancestor <ref sha> <ls-remote base tip>` succeeds | pruned and kept refs are both reported; never fails the integration |

Branch on `next` — `advance | wait | review | resolve | retry | surface | done` — never
on the prose reason, the same rule the gate's `cause` establishes.

A promotion archives the old report and reopens its slot, so an absent
`envelope.json` does not mean the worker is finished. An open PR with a
`waiting` or `launching` worker returns `next: resolve`, naming the phase and
waiting for its report; an integration repair send still in flight does the
same. Both merge paths re-read this gate immediately before issuing the merge,
so a promotion during CI or permission verification also stops it. The next
accepted report resumes with fresh CI, review and permission checks.

### Durable integration holds (4r4)

`cp_integrate hold <job-id> reason` (tool arguments: `action: "hold"`,
`job_id`, `reason`) pauses integration until `cp_integrate release <job-id>`;
bounded CI repair may still hand work back to the job's implementer.
`status` includes the active hold even before any integration attempt.
The operator bridge exposes `cp_parent integration_hold` and
`integration_release` with `job_id` and a hold `reason`. These write directly
in the selected home without starting a parent, sending prose or waiting for
its current turn. Use the direct hold before sending a browser-QA request.

The validated record lives at `state/runs/<job-id>/integration-hold.json`
(under the mode's state directory), separate from the parent-owned fleet file.
It survives process restarts and head changes. Manual and automatic integration
read it at entry and again immediately before both the repository-permitted
and human-checkpoint merge commands. An active or unreadable hold prevents
integration; neither green CI nor an approved checkpoint clears it. Unknown
jobs, non-PR jobs, unsafe ids and empty reasons are refused.

**Held CI repair (sweep item 14, B1).** A valid per-job hold permits one bounded
CI repair through the existing `Integrator.#resolve` and `Sender` repair path.
The held entry reads the PR and CI for its pushed head: one `gh pr view` and
one `gh run list`, recorded as sourced `gh:`/`ci:` facts with head SHA, PR URL,
and the failing run ID/URL when available. Green, pending, unknown, unreadable,
or wrong-head CI remains `next: wait`. Repair requires an open PR with a proven
matching job branch and current-head failed CI, an eligible reported held
ship/PR job, a done (or legacy absent) live report, and no unfinished worktree
rebase, merge or cherry-pick. A confirming PR read must still name that open
branch and head. Hold/drain, fleet/report generation, worker identity and
promotion state are rechecked after awaited reads; changed or unreadable
eligibility admits no repair. A hold released mid-probe requires a fresh advance.
A current-head red with the cancellation signature (a cancelled or timed-out
job, or a failed job with no failed step, and no failed test step) is not the
implementer's: it returns `next: wait` and promotes no repair; a red in a test
step still promotes the bounded repair.

A delivered repair returns `step: ci`, `next: resolve`, the hold reason, CI
provenance and sender receipt. A refused sender or completed failed repair
surfaces the existing cause. The cumulative per-job `resolve_attempts` and
`INTEGRATE_MAX_RESOLVE` allowance survives new heads, reports, held-green reads
and restarts. Waiting/launching/promoting workers get no further handoff. The
same worker/session/model/lease/branch, mandate repair permission, caps, risk
checks and envelope reopening remain the sender's rules; no replacement is
dispatched and no repair refusal is automatically retried. CI observation and
startup use the existing serialized held continuation even when parent notice
transport is delayed.

The durable hold stays unchanged. This behavior applies to existing QA holds
as well as new holds: automatic repair can move the branch during QA. No
infrastructure rerun, review, server-side branch update, draft-ready operation,
merge, teardown, head deletion, job close, or merge authorization starts on the
held entry path. A hold caught at either pre-merge check still returns `wait`
with the facts already read. A drain, or unreadable drain/hold, starts no process
at entry and prevents further work if it appears during the probe. Explicit
release removes only the hold; the next ordinary advance rechecks CI,
current-head review and its 30-second window, worker phase/live report, the
main-CI latch, repository permission and applicable checkpoint/handoff rules.
Migration: none; hold files and notice schemas are unchanged.

`cp_integrate status` prints the record's facts and the watcher's last CI read
(`ci-watch:`, from `state/ci-watch.json`), never calling `gh`.

Release is idempotent and only removes the pause. Call `cp_integrate advance`
after release (from the bridge, send that instruction to the parent); the next
advance rechecks CI, review and repository permission. Release is not merge
authorization and does not start a background retry. A hold cannot cancel a
merge command already issued or prevent someone merging outside Command Post.

### The held-PR continuation (jje.2)

[`src/held-continuation.ts`](../src/held-continuation.ts). PR #219 sat green for
twelve minutes, two verdict revisions were missed and a PR was torn down on a
redelivered do-not-act notice (2026-09-25): each waited on a parent *turn* to
call `cp_integrate`, or acted on a notice rather than on facts. The live parent
(`continuation: true`, and only while it holds the parent lock) now runs the
sequence above by itself on four triggers:

| trigger | where it is observed |
|---|---|
| an accepted `hold` envelope | `EnvelopeIntake`'s `onReported` |
| a `ci_green` / `ci_failed` / `pr_merged` / `pr_closed` fact for the held head | `CiWatch`'s `onObserved` — at derivation, never at notice delivery |
| a diff review whose `next` is `proceed` | `ReviewRuns`' `afterWakeup`, right after `cp-verdict` is sent (N2: the parent hears the verdict before any merge step it allows) |
| startup | `session_start`, after `reconcile`: every held `delivery:pr` ship job, once |

Each trigger loops `Integrator.advance` while `next: advance` and stops on
anything else: ordinary `wait` is left to the watcher's next fact; a review-window
`wait` schedules one deadline event; `review` starts one
`cp_review` only when no attempt is pending (a revise still goes to the job's
own implementer, from the review itself); `resolve`, `surface` and `retry`
stop with one durable `HELD PR STOPPED` recovery wake-up. `done` instead relays
one durable `HELD PR LANDED` notice to the operator from this process, with
`triggerTurn: false`; it does not wake the parent or ask it to relay or call
`cp_next`. Notice ids name the job, generation and outcome (and head/step for
stops), so repeated outcomes deliver once and a new generation is new news.
The bridge relays the process's landed notification during RPC startup too,
when quiet custom-message events have no subscriber, and coalesces the two
notification paths into one operator notice.

**Rule-handled wakes (system-one).** `src/wake-rules.ts` lets code, not a parent turn, take a wake the continuation
already acted on. A `HELD PR STOPPED … (next: resolve)` stop (durable id `continuation:…:resolve`; the implementer is
already promoted) is **relay-only** when the kill switch is on and the process's cached `cpNext` result is at most
60 s old with `action.kind` `wait`, `no_mandate` or `draining`. A relay-only stop is sent with `triggerTurn: false`
and `details.relay_only: true`, shown once to the operator, and relayed once by the bridge as an `informational`
wake; only messages carrying `relay_only` are relayed, so a resolve that woke the parent is never relayed twice.
A relay-only message is not a parent turn: it rides along with the parent's next turn and starts none.
The cache fills wherever `cpNext` already runs in process (answered drains). When a resolve stop is pending and the
cache is missing or stale, the durable sweep defers once while one bounded refresh runs (10 s, at most one per 60 s),
then re-sweeps. Any other kind (another job's work pending), a failed or timed-out refresh, or a stale cache
**fails open**: the stop wakes the parent exactly as before. `surface`, `retry` and review stops always wake.
The kill switch is `data/wake-rules.json`, read on every evaluation: absent or `{"enabled": true}` = on,
`{"enabled": false}` = off with no restart; an unreadable or invalid file, or a non-boolean `enabled`, = off (the
parent is woken). Each decision is journaled once per id, after its send succeeds, as a `continuation` run event in
`state/runs/<job>/events.jsonl`: `payload: { wake_rule: "held_stop_resolve", decision: "relayed" | "woke", reason,
next_kind? }` (`reason` is `cp_next <kind>`, `cp_next stale` or `cp_next unavailable: <first line>`). Measure it with:

```
node -e 'const fs=require("fs"),p=require("path");const r=p.join(process.env.HOME,".pi-command-post/state/runs");const n={};for(const j of fs.readdirSync(r)){const f=p.join(r,j,"events.jsonl");if(!fs.existsSync(f))continue;for(const l of fs.readFileSync(f,"utf8").split("\n")){if(!l.includes("wake_rule"))continue;let e;try{e=JSON.parse(l)}catch{continue}if(e.type!=="continuation"||!e.payload||!e.payload.wake_rule)continue;const k=e.payload.wake_rule+" "+e.payload.decision+" "+(e.payload.decision==="woke"?String(e.payload.reason).split(" ").slice(0,3).join(" "):"");n[k]=(n[k]||0)+1}}console.log(n)'
```

**CI green (system-one PR2).** A `cp-ci` tick with exactly one `ci_green` fact is **suppressed** when the kill switch
is on, the continuation outcome `onCi` recorded for that watch key settles within 30 s with `action`
`review_started` or `review_pending`, `next: "review"` and the same job, and a fresh in-process `cpNext` (which also
refreshes the resolve cache) is `wait`, `no_mandate` or `draining`. A suppressed fact sends no `cp-ci` message, is
confirmed directly (`confirmCi`, so it is never re-sent), and reaches the operator as one notice
`[project] CI GREEN — <continuation reason> — handled in code, no parent turn. <pr url>`, which the bridge relays as an
`informational` wake. The rule never starts a review; it only reads the continuation's outcome. Every other tick wakes
the parent exactly as before. A single green fact that is not suppressed journals `decision: "woke"` with its reason
(`kill switch`, `no continuation outcome`, `continuation unsettled after 30000ms`, `outcome <action>/<next>`,
`cp_next <kind>`, `cp_next failed: <first line>`); a suppressed one journals `{ wake_rule: "ci_green",
decision: "suppressed", reason, next_kind, action }`.

An operational fault is never retried here, nothing waits on CI and nothing mints an approval:
every step still re-reads the head, CI and GitHub's permission itself.
A blocked live report (N3) surfaces at the first step, so no `cp_review`
starts and one `HELD PR STOPPED` notice names its blockers.

**Review-to-merge window (picp-cz1).** Every Command Post merge path, manual or
automatic, waits until a complete pass for its current head reaches
`decided_at + REVIEW_MERGE_WINDOW_MS` (30 seconds). A new patch-equivalence pass
owns its own deadline. Replays and restarts read the durable verdict timestamp
without rewriting it; old passes proceed through the normal gates immediately.
There is no duration setting or zero-window bypass. Flagged/final-fix exceptions
without a complete pass timestamp, observed external merges, and human handoff
retain their existing rules.

A passing verdict yields promptly: after the deferred-row recheck and verdict
transport, its local window check publishes one `HELD PR
WAITING` notice (delivered with `triggerTurn: false`) naming the head, deadline and hold command, and releases the
project lane and reviewer handback. A synchronous equivalence pass does the
same. Envelope/startup/CI integration waits expose transient `review_resume_at`
and arm the same cancellable one-shot timer. This is a deadline event, not a CI
poll. Duplicate events retain the original due time; head/generation/window
changes cancel and replace it.

The `HELD PR WAITING` notice also states that the continuation re-enters every
gate at the deadline by itself, so no manual `cp_integrate` call is needed just
to check the wait, and carries one sampled read of the local integration hold
(`IntegrationHolds.get`, taken when the notice is written, reason bounded to 300
characters): none recorded, the hold's reason with the instruction that it must
be released before any merge, or "hold state unconfirmed" when the read throws
(integration fails closed). The snapshot is advisory — no GitHub read, no merge
permission; the Integrator's own hold read before each step stays authoritative.

At expiry the original trigger re-enters the lane and checks enabled ownership,
phase, envelope generation, owning head, drain, durable hold, CI, complete review
and repository permission again. A hold written during the window prevents the
merge and leaves no timer retry. Retry/surface/resolve outcomes stop normally.
Startup reconciliation reconstructs only the remaining interval from disk;
shutdown cancels timers and stops queued steps. Transport or the bounded
deferred-row hook may delay delivery: the minimum starts at the durable pass,
not an operator receipt acknowledgment. To pause longer, use `cp_integrate
{action: "hold", job_id, reason}`; release removes the hold and a later ordinary
advance still rechecks every gate.

**A drain stops the cadence (unload-parent PR2).** While `state/drain.json`
exists — or cannot be read, which fails closed — a trigger acts on nothing and
answers `draining` (journaled, never coalesced, so the same trigger acts once
the drain clears), and a sequence already running stops before its next step.
On `done` the continuation calls `onLanded`, which releases armed dependents
(§Trust policy, *Armed dispatch*); a throw there never touches the landing.

**One infra-only CI rerun per job + head (unload-parent PR2).** Where a red
head would promote its implementer, `Integrator` first asks
`src/ci-infra-rerun.ts`: only a first attempt (`attempt` 1) whose every failed
run concluded `failure` (never `cancelled`/`timed_out`), not during a drain,
and whose `gh run view <id> --json jobs` shows each failed job's first failed
step to be setup (`Set up job`, `Checkout`, `Set up …`, `Install …`, a
package-manager install or cache restore) with no failed step naming tests,
suite, build, typecheck, lint or eval. The claim
(`state/ci-reruns.json`, the last `CI_RERUNS_MAX` = 200) is written **before**
`gh run rerun <id> --failed` runs, so a crash or a refused rerun never earns a
second try; the step answers `next: wait` and the watcher's next CI fact
re-drives it. Every other path — an unreadable claim file or listing
included — names why in a fact and falls through to today's `resolve`.
Green-on-the-current-head, review, holds, merge permission and
`human_handoff` are untouched: a rerun only replaces a promote with a wait.
PR integration (never main CI) shares that one allowance with **known flakes**
(cp-a0gs): `defaults/ci-flakes.json` lists, per project, a test (file + exact
name, optional literal failure text) or a gate job's aggregating step, each with
its evidence run. A red first attempt qualifies only when every failed job is a
listed gate or, with its test-suite step as its only failed step, every entry of
its `✖ failing tests:` block (node's spec reporter) is listed and their number
equals the reporter's `ℹ fail N`, read by `gh run view <id> -R <repo> --attempt
<attempt> --log-failed`; an errored, empty, expired, cut or miscounted log
refuses. A failure whose file the PR's own diff changed (`git fetch origin`, then
`git diff --name-only origin/<base>...<head>`) is the implementer's, never a flake;
an unreadable diff refuses too. Workers add entries only from a
confirmed failed-attempt log. A known-flake claim records `attempt` and `outcome`
(`uncertain` → `accepted`/`refused`; absent is a legacy, spent claim): the next
call on that head settles an `uncertain` one from the run's attempts and never
reruns, and an accepted rerun whose attempt still reads red waits. Infra-only
claims (PR and main CI) keep the legacy shape and their original path.

**Serial per project.** Every continuation step and every manual `cp_integrate`
share one lane per project, so a second PR's step reads the base the first merge
left (GitHub's `BEHIND` then drives the ordinary server-side update).

**Exactly once.** A trigger is coalesced on `job|head|event` (plus attempt or
generation) for the life of the process — a CI fact snapshots the generation it
was observed on — and re-checked *before every step*, not once: a job
that is no longer held with an open PR, a reopened generation, or a head its
owning source (the watcher for CI facts, the fleet for a verdict) has moved past
acts on nothing. The action's idempotence is therefore independent of whether
any notice was delivered; the notices themselves collapse too — a `cp-verdict`
(`job|surface|attempt`) or `cp-ci` (`job|head|event`) copy already delivered is
rewritten as a replay, across contexts, via the session's replay memory in
`reviewWakeups` — keyed on the delivering context entry (stamp `issued_at` plus
the message's own `timestamp`), so a redelivery with an identical stamp is still
a replay. Each run is one `cp:continuation` run-log line; a failed CI watch
query is a `cp:ci_watch_failed` line on its job, and a tick that throws is one
durable `CI/PR WATCH TICK FAILED` wake-up per cause (`state/wakeups.json`).

**The one destructive local call is guarded twice, and both guards fail
closed.** `git reset --hard` runs only when the worktree is clean *and*
`rev-list --count <remote-tip>..HEAD` is 0 — a clean worktree is not the same
as a worktree with nothing to lose, and an implementer that committed without
pushing has work that exists in exactly one place. A count that cannot be read
is "do not touch it", never zero. Either refusal surfaces as `sync`, which
leaves teardown to refuse the job as `unpushed`.

**A count above zero is not, by itself, work that exists in one place**
(cp-8vf6). That guard refused 7 times on 2026-09-01 — cp-n7w, cp-p0r, cp-rs1,
cp-jqk3, cp-to39, cp-bw4, cp-nz95, a 33% refusal rate against 21 completed
integrations — and every one of those refusals was literally correct and
substantively a false alarm: the commits were the branch's own **pre-rebase**
versions, whose content origin had already absorbed through the server-side
rebase and the squash merge. (The earlier claim here, that "those commits
really are unpushed", was false for all seven: each was a head the lease had
itself pushed, which origin then rewrote.) The parent proved losslessness by
hand each time, seven for seven, and then reset manually.

So the guard now *obtains* that proof rather than requiring a human to. When
the count is above zero, the sync step compares the **cumulative branch diff's
patch-id** of the local head and of the sha origin names — for each, `git diff
<merge-base with the base tip> <head> | git patch-id --stable`, with the base
tip read from **origin itself** (`git ls-remote origin <base>`, never
`origin/<base>`: a proof that read a tracking ref would reintroduce the bug PR
#71 fixed, in the one place where it decides whether work is discarded). Two
equal, non-empty ids mean both heads carry the same change against the same
base, which is exactly what a server-side rebase produces. Cheaper proofs are
not sound and were measured against the seven: `git cherry` still refused 3 of
7 (a squash merge collapses N commits into one), a plain diff against the merge
commit is never empty (the stale head sits on an older base), and `git diff
--raw` blob shas differ whenever the pre-image moved, refusing 4 of 7.

**Everything about that proof fails closed, and it is reversible.** An
unreadable base, a missing merge base, a diff that will not read, an *empty*
cumulative diff (two empty diffs are equal and prove nothing), a patch-id git
declines to give, or two ids that differ all end in the refusal this step has
always made, with the reason naming which question could not be answered.
Before a proven reset the discarded head is written to
`refs/cp-salvage/<job-id>/<utc>` and named in the fact the parent relays, so
recovery is `git reset --hard <that ref>` rather than reflog archaeology — and
a rescue ref that cannot be written is itself a refusal. What a passing proof
discards is **commit identity** (shas, boundaries, committer times), which a
squash merge has already discarded; a rebase that resolved a conflict changes
the cumulative diff, so it is refused, correctly and deliberately.

**Retention for `refs/cp-salvage/*`: deletion is as safe as the write**
(cp-wcy5). Those refs accumulate one per proven reset, and the one rule that
licenses removing one is that **its commit is provably reachable from the tip
origin names for the base** — never age, never count, never a timer, and never
a ref outside `refs/cp-salvage/` (checked in code by `isSalvageRef` behind
`for-each-ref`'s own scoping). The prune runs at the end of a successful
`cp_integrate`, in the same tool that wrote the ref, at the one moment the base
has demonstrably moved: no sweep, no background job, `SALVAGE_PRUNE_MAX` refs
examined per call — the listing is `for-each-ref --sort=refname`, so the slice
is deterministic and the refs beyond the bound are *kept* and are the same
remainder the next integration examines first. The base
tip is read from **origin itself** (`git ls-remote`, the PR #71 / PR #85
lesson, here deciding whether a rescue ref is destroyed), reachability is
`git merge-base --is-ancestor <sha> <that tip>` — exit 0 prunes, exit 1 keeps,
**any other exit keeps** — and the delete is `git update-ref -d <ref> <sha>`,
which git applies only if the ref still points at the sha that was proven. An
unlistable namespace, an unaskable origin, a base that cannot be fetched, an
unreadable ancestry answer and a refused delete all keep the ref.

Because this repository squash-merges, a pre-rebase head is *never* an ancestor
of the base, so the refs the 2026-09-01 shape produces are **kept** — and said
so: what was pruned (with the base tip that proved it) and what was kept (with
the reason for each) are facts on the integration record and an
`integration_advanced` run event with `step: "prune_salvage"`. A silently
deleted rescue ref would be indistinguishable from a lost one, which is why the
keeping is reported too. `/doctor` deliberately does not do this: it would have
to re-derive the base and would offer a deletion at a moment nothing changed.

**The reset names a sha, never `origin/<branch>`** (cp-uv5). The remote tip is
read from origin itself with `git ls-remote`, the guard compares HEAD against
*that* sha, and the `reset --hard` moves the worktree to *that* sha — so the
commit the worktree lands on is the one that was cleared, and the fact the
parent relays names where it actually went. Acting on the tracking ref instead
would act on a different answer from the one verified: `refs/remotes/origin/*`
goes stale on its own, is *shared* between leases in this layout (every lease is
a linked worktree of one clone, so another lease's fetch can move it), and does
not resolve at all in a `--single-branch` or `--depth` clone where `ls-remote`
answers fine. It fails closed exactly as cp-p0r does: an unreadable or absent
answer from origin leaves the worktree untouched and is never a fallback to the
ref.

**The order is the contract.** Merging with `--delete-branch` removes
`origin/<branch>` before the teardown gate can ask about it, and this repo
squash-merges everything, so branch content is never an ancestor of the base:
the gate is then left with `force`, which records that nothing was proven about
a merge that was fully provable. Deleting the head *after* teardown keeps the
strong `pushed` reason available and leaves the receipt as belt-and-braces.

### Authorization: repo-derived, per head sha, and nothing forced

`cp_integrate` never merges anything the repository itself would refuse. The
rule (cp-x7i, answered): **"if a given repository allows merging without force
then assume you can merge; if the repository does not allow it (e.g. minimum
reviewers), remind the operator that the merge is pending."** *Force* has an
exact mechanical meaning here: `--admin` (`gh pr merge --help`: "Use
administrator privileges to merge a pull request that does not meet
requirements") and any ruleset bypass. `cp_integrate` never passes `--admin`,
never passes `--auto`, and never invokes a bypass — so the refusal is **ours,
in code**, which matters because this home's PAT reports
`current_user_can_bypass: "always"` on the active ruleset: GitHub itself would
not necessarily refuse the merge for us.

The whole decision is one allowlist, read from `gh pr view`'s
`mergeStateStatus` on the branch's current pushed head, after CI is green for
that head (`src/merge-permission.ts`, `evaluateMergePermission`):

| `mergeStateStatus` | verdict | why |
|---|---|---|
| `CLEAN`, `HAS_HOOKS` | `permitted` | GitHub would take the merge unforced |
| `BLOCKED` | `pending` (cause: `reviews`, `checks`, or `unknown_block`) | needs `--admin`/bypass — that is *force* |
| `BEHIND`, `DIRTY`, `DRAFT`, `isDraft: true` | `pending` | already-current, already-conflict-checked, or a draft — never merged |
| `UNSTABLE` | `pending` (`unstable`) | GitHub would accept it, but a non-required check may be red and the check-rollup 403s for this token; **deliberately stricter than GitHub** so "never merge red" cannot be defeated by a check this home cannot see |
| `UNKNOWN` (or `mergeable: UNKNOWN`) | `retry` | GitHub is still computing mergeability — transient, nothing mutated |
| absent, empty, or an unrecognised value | `unreadable` | field drift or a token that cannot read it — **never** read as permission |

The **allowlist is the whole rule**, not a denylist: an unreadable or
unrecognised signal always falls to the fallback below, never to a merge. Cause
text for `BLOCKED` is read from `gh api repos/{owner}/{repo}/rules/branches/<base>`
when it is reachable (readable in this home; classic
`/branches/*/protection` is 403) — that query is reason-only and never widens
the verdict. Before the merge is attempted, the head is **re-read**
(`gh pr view` again) and compared to the head CI was verified for; a mismatch
(a force-push mid-check) voids the decision and re-enters CI verification from
scratch (`next: wait`). The merge itself passes
`--match-head-commit <head>`, which makes that binding atomic and server-side
rather than a comparison a later step could forget. An armed `autoMergeRequest`
is treated as a refusal to proceed (`gh pr merge` can silently arm auto-merge
instead of merging — the one shape that would be a standing authority in
disguise) and is surfaced, never re-issued.

**Where the repository refuses (`pending`), nothing is forced.** A **merge
pending** row is declared in Awaiting-you (`type: approval`, subject-keyed so
re-declaring updates one row, never mints a second) naming the cause, and
withdrawn automatically once a later call finds `permitted`. It is answerable
and droppable, never an authorization — an authorization row is never declared,
only derived from a checkpoint.

**A draft is a hold until review, not a refusal (jje.5).** Ship PRs open as
drafts (`gh pr create --draft` in `brief-ship`; an existing PR is reused as
is). A draft cause (`isDraft: true` or `DRAFT`) never raises a merge-pending
row or a `merge refused` escalation: with no pass on the current head (and no
approved flagged diff or accepted final fix — the same `#reviewRequired` gate
the merge takes) it returns `next: review`. **Review comes before CI (option
B, cp-opxv).** Repositories skip their PR jobs on drafts, so an open draft
(either signal: `isDraft: true`, or `mergeStateStatus` `DRAFT` with `isDraft`
absent or false — `readsDraft`, used by every step below) is taken straight after the open/head/hazard/conflict/missing-head checks: no
main-red latch, Actions, required-check or workflow read happens first, and
absent, pending or skipped checks never block its review. `cp_review` reports
the matching draft's CI as `CI deferred until ready` and reads no rollup. Once
the current head has a pass, `cp_integrate` (`src/integrate-ready.ts`) re-reads
the PR and requires the same open draft head and an explicitly read matching
branch (a view without one never readies) with no armed auto-merge, reads the hold again, runs `gh pr ready <url>` once, re-reads the PR
and returns `next: advance` (the held-PR continuation calls again, and CI,
permission and review are all re-read before the `--match-head-commit` merge).
A PR another actor already readied re-enters those normal checks and is never
readied twice. A head that
moved across the ready call (or could not be re-read) is put back to draft with
`gh pr ready --undo` and returns `next: wait` naming the new head, which must
pass CI and review on its own; a stale pass never readies a new head, and a
refused undo surfaces. A refused ready (or a PR that still reads as a draft)
surfaces once and stops. A PR that turns draft again between the first read and
the permission read takes the same step there. An already-ready PR is never
touched: a fix push or plain merge of main on it runs normal CI on that new sha
(`synchronize`), and neither the old head's green nor a review equivalence
carries CI to it. No GitHub auto-merge is armed. The CI watch reads no Actions
runs for an open draft (REST `draft`) and wakes nothing for it, and the held CI
repair declines a draft before it probes and again on its confirming read.

**A skip is not evidence (option B).** A completed `pull_request` run on the
exact head that skipped anything is neither green nor red, and is not the
zero-runs case below: it keeps the run list non-empty, so neither the
no-CI-configured path nor the checkpoint fallback is reached. A *draft skip*
(conclusion `skipped`, or a green conclusion with no jobs or only skipped jobs)
makes `evaluateMergeAskCi` and the required-check gate wait (`in_progress`; no
merge, merge ask, checkpoint or repair) until an executed replacement exists: a
completed `pull_request` run with conclusion `success`, the same non-empty
workflow path and the exact head sha, with at least one `success` job and every
job `success` or `skipped`. A push run, another workflow, an older head, a
cancelled run, a run with no executed job, or GitHub's `CLEAN` never replaces
it. A replaced draft skip that listed a job no executed same-path PR run on the
head ran with `success` stays unresolved (`mixed`): generic CI, merge asks and
the watch never treat it as green. The required-check gate drops a superseded
draft skip and its Actions-app check rows even when unresolved, then judges each
required context it listed (below).
A *mixed* run (it executed, but skipped a job beside successful ones) is
ambiguous without declared required checks, so generic green waits on it. When
branch rules name required contexts, the required-check gate decides instead: it
keeps the mixed run's jobs, every required context needs an actual `success`, a
skipped required job blocks (even beside an older green run), and a skipped
non-required job (a PR-excluded deploy) is ignored. A required context the
superseded draft skip listed stays vetoed until a same-path `pull_request` run
on the exact head ran it with `success`; a push run's namesake never clears it.
The CI watch cannot read required contexts, so a mixed run only wakes the
continuation: the fact is `ci_green` with conclusion `skipped`, the notice reads
"CI completed, a job skipped" and claims no evidence, `ciStateOf` stays
`in_progress`, the run journal records no CI result, and `cp_integrate`
re-judges it. A real failure is normal red and repair, judged
before the skip veto. A skipped check never counts as passing, even alongside
other successful jobs (addendum (a) on es-d04712, replacing the plan's "one
successful job may replace a skip").

**Pre-merge checklist (MAIN-RED PREVENTION, operator procedure).** Merge
evidence is every required full-tier CI check succeeding on the exact head sha;
a skipped check never counts as passing. Do not merge on CI older than the last
same-area main commit: merge main into the branch and wait for fresh full CI on
the new head. After each copier, escrow, engine or gateway merge, wait for main
CI to go green before the next merge. The fleet does not track areas: same-area
freshness stays the operator's check, on top of the main-red latch (`src/main-ci.ts`).

**Where the repository has no CI configured at all**, nothing is asked of a
human either. Zero observable runs used to mint the checkpoint below on its
own, which spent an authorization per head on repositories where no run will
ever exist (example-bot #6 and #7). That is now two conditions, and
only one of them relaxes anything. The test is **positive**, never an absence:
`gh api repos/{owner}/{repo}/actions/workflows` is asked, and only an answer
that parsed, from a command that succeeded, reporting `total_count: 0` with an
empty `workflows` array, is "no CI configured" (`readCiConfigured`,
`src/ci-configured.ts`). Such a branch falls through to the same repo-derived
permission read a green head takes and merges on authority `repo_derived` —
and a repository whose rules refuse the merge still refuses it, still surfaces
as **merge pending**, and is still never forced. Every other outcome of that
probe is CI-could-not-be-read and keeps the checkpoint: a 403 (`unauthorized`),
a network or other command failure (`command_failed`), a non-zero exit with no
output (`failed_silently`), a success that printed nothing (`empty_output`),
and output that will not parse (`unparsable`). Runs may exist behind any of
those, and they may be red. The same distinction unblocks the merge-ask gate:
`evaluateMergeAskCi` raises (`ci: "no_ci"`) on a runless branch **only** for a
positive `ciConfigured: "none"`, so a project with no CI no longer defers its
ship row forever waiting on a run that cannot happen, and every unreadable
state defers exactly as it always did. The review precondition is untouched:
no CI is not no review.

**CI evidence is GitHub Actions and nothing else.** Every native CI read —
`cp_integrate`, the merge ask, the held-PR watch, foreign and main CI,
the dashboard (from the watch's state) and `/doctor` — goes through
`src/actions-ci.ts`: workflow runs on the exact head plus each run attempt's
jobs, over REST. The Checks API, the commit-status API and GraphQL
`statusCheckRollup` are never read as evidence (`tests/actions-ci-policy.test.ts`
pins it); the parent's guard refuses them too. The token needs Actions read
(fine-grained PAT: plus Contents, Metadata and Pull requests read; classic:
`repo`) — never "Checks read" or "Commit statuses read", which fix nothing.
A denied Actions read stays the loud `CI unreadable` state, never "no CI yet".
Non-Actions checks are therefore not seen. Every check on the current repos is
an Actions workflow (Run tests, Droid, Critical Path Check, ethereum-dashboard);
that is the operator's reported deployment, not something this home detects.

**A transient Actions read retries inside the tick** (`ACTIONS_RETRY_DELAYS_MS`, `src/actions-ci.ts`): a body
that is not JSON on gh exit 0, an HTML 403/404 (a proxy or abuse page — GitHub's own denials are JSON), a 5xx
or a transport fault is re-read after 250 ms and 750 ms while the observation budget lasts (`ACTIONS_CI_TIMEOUT_MS`,
30 s per observation; one jobs-page call at most `ACTIONS_ATTEMPT_TIMEOUT_MS`, 12 s). A JSON 403/404
(`denied`), a rate limit or a structurally wrong JSON page is not retried. A persisting fault is still one
named `ActionsCiError`: its category, the endpoint, gh's status (`HTTP 403` only for a denial, `status <n>`
or `gh exit 0` otherwise, so an HTML page never reads as "token lacks Actions read"), a 60-byte body preview
with `gh*_`/`github_pat_`/bearer tokens redacted, and the attempt count. There is no Checks or `gh pr checks`
fallback: CI evidence stays Actions only.

**The no-workflows probe reads GitHub Actions too.** `none` means the
repository has no Actions workflows, which is a narrower claim than "no CI
anywhere": a repository whose CI is an external provider (CircleCI, Jenkins,
Buildkite, any commit-status poster) has zero Actions workflows and is
classified `none`. An external check that is **required** is still covered by
the permission read above — an unposted required status leaves
`mergeStateStatus` non-CLEAN, so the merge is `pending` and nothing lands. The
residual case is a **non-required** external check still in flight: GitHub can
report CLEAN while it runs, and the merge proceeds without that signal. A repo
that needs such a signal makes it required, or uses `merge_policy: human_handoff`.

**`/doctor`'s `ci.<project>`** (`src/ci-access-doctor.ts`) asks the workflows
endpoint, then the newest run (`actions/runs?per_page=1`) and every page of that
run attempt's jobs. Its findings are distinct: no Actions workflows; workflows
but no runs yet (run and job access untested — workflows alone never claim it);
CI readable (runs and jobs read); `CI unreadable — token lacks Actions read` for
a denial at any of the three reads; and CI state unknown, named by category only
(`command_failed`, `malformed`, `incomplete` …). It never echoes `gh` output.

**`/doctor`'s `forge.workflow_scope`** (same module) runs `gh api -i user` once when a
GitHub project is registered and reads only the `X-OAuth-Scopes` header: `workflow`
listed is ok; a scopes header without it warns (fix: `gh auth refresh -h github.com
-s workflow`); no header (a fine-grained or app token) is ok, "not readable", naming
`Workflows: write`. A push GitHub refuses for that scope or permission fails as
`workflow_scope_missing`, naming what to add (`docs/native-drivers.md`).

**Where this home cannot read the verdict at all** — `unreadable`, or a CI
state it cannot read for the branch — the per-PR, per-head-sha human
checkpoint survives as the named fallback, exactly as it worked before this
rule existed: `state/checkpoints/<job-id>.merge-<head>.json`, written `pending`
by the tool and answered **only** by a human channel (`/cp-authorize`,
`/cp-decline`, `/cp-decide`) through the one writer, `CheckpointStore.decide`.
It is answered by name (`/cp-authorize <job-id> --merge <head-sha>`, or the row
id `aw-checkpoint-<job-id>.merge-<head12>` pasted back). A bare `/cp-authorize
<job-id>` resolves to a merge authorization only when the job has exactly one
pending head; more than one refuses, names them, and writes nothing
(`resolveMergeScope`). It is bound to one commit **by its own file name**, so a
force-push after the answer has no authorization *at all* rather than a stale
one it might inherit. That name binds the *question*; the merge on this path
binds the *commit* the same way the repo-derived path does, with
`--match-head-commit <head>` (cp-n1a) — a force-push landing between the
answer and the merge is refused by GitHub itself (`next: retry`, nothing
recorded), instead of merging a head the human never saw and filing a
`human_checkpoint` receipt for it. **An approved checkpoint can never merge something the
repository refuses**: permission is evaluated before any checkpoint is
consulted, and `--admin` is never passed regardless of what a checkpoint says.

Every merge — either path — writes an audit record
(`MergeAuthoritySchema`: `repo_derived` or `human_checkpoint`) naming which rule
permitted it, journaled *before* the merge is attempted
(`integration_permitted`) and again onto `integration.json` and `merge.json`,
so "why did this merge happen" is answerable from disk months later with no
GitHub call.

**There is still no session-wide or blanket merge authority a human can
grant**, in chat or anywhere else: authority is the repository's, read fresh
for the head that would merge, and no sentence in this session or any other
widens what GitHub itself would refuse. That is what cp-x7i asked for and what
this section now describes, not a standing grant with a different name.

Checkpoint kinds do not collide: `ship` keeps `<id>.json` and the Awaiting-you
id `aw-checkpoint-<id>`; `diff` is `<id>.diff.json`; `merge` is
`<id>.merge-<head12>.json` with the id `aw-checkpoint-merge-<id>-<head12>`.
`listPending()` parses the file name (`parseCheckpointFileName`) rather than
stripping a suffix, so no store can report another kind's checkpoint under an
id that was never a job id.

### Per-project human-review handoff (`merge_policy: human_handoff`)

A project may choose that the command post never lands its PRs:
`cp_project merge_policy name:<p> policy:human_handoff` (`repo` deletes the key;
absent means `repo`, and integration is then argv-identical to the rules above).
The policy is read through the project registry the composition root injects
into `makeHandoff` (`src/human-handoff.ts`), keyed by the job's fleet-record
project name — the same name `cp_integrate` resolves the canonical clone from;
`src/integrate.ts` performs no lookup of its own. An unreadable registry fails
closed: surface, nothing merged.

**New projects default to it, and onboarding detects the flow.** `cp_project add`
without `policy` registers `human_handoff`. For a `delivery:pr` project on a GitHub
remote it then runs one read-only probe (`src/merge-policy-detect.ts`: `gh api
user`, `gh repo view`, the base branch's `rules/branches/<base>`, and a CODEOWNERS
file at the root, `.github/` or `docs/` on the clone's base) and sets `repo` only
for a **solo** repo: owner is the authenticated login, not org-owned, no required
approving or code-owner review, no CODEOWNERS. Anything else is a team repo; a
failed probe stays `human_handoff` (fail safe). An explicit `policy` on add wins and
skips the probe; a re-add of a registered project neither probes nor changes it.
The add output prints the policy, the signals behind it and the one-line
`cp_project merge_policy` command to change it. Legacy entries without the key stay
`repo`; no migration. A team-owned repo is configured here, never by a standing
order or a per-job `integration_hold`. Under `repo`, a `reviews` block raises
`merge_refused` plus a merge-pending row; under `human_handoff` it hands off quietly.

**The handoff happens only after green CI and a passing review on the current
head.** The hook sits after the CI read (green, or the repository positively has
no CI); a draft never reaches it, because a reviewed draft is readied before
CI is read, exactly as above. It sits before update-branch, retry, merge pending and the unreadable
fallback. It hands off when the verdict is `permitted`, or `pending` with cause
`reviews`, `behind` or `unknown_block` (a rule-required update counts as
`behind`, as it does for the update step) — and only after `#reviewRequired`
passes; an unreviewed head returns `next: review` unchanged. The handoff records
step `permit`, journals `integration_permitted` with `policy: human_handoff`, and
then **parks the job** (awaiting_merge PR6): `makeHandoff`'s `park` port calls
`Parking.park` with the PR url, `owner/repo`, head, GitHub's own `baseRefName`
(the stack base) and the handoff time. A completed park returns `next: wait`, no
Awaiting row; the held continuation relays one `HELD PR PARKED` notice per job and
cycle and wakes no parent turn. A park that cannot finish (gates refuse, HEAD
moved, a throw, or no observed base) keeps the job held with its lease and falls
back to today's handoff: next `surface` and one subject-keyed Awaiting row
`human-review pr <url>` naming the head, the reason ending `Not parked (<code>)`.
Under the policy, `gh pr merge` and `gh pr update-branch` never run and no merge
checkpoint is minted.

**What never hands off:** pending CI (`wait`), CI on a superseded head (`wait`),
red CI (resolve), a permission `retry`, and `pending` with cause `checks`,
`unstable`, `conflict` or `queue` (today's merge-pending reminder). CI or merge
state that cannot be read surfaces "not handed off" with **no** merge checkpoint
and no row.

**After parking, one batched watch owns the PR.** The parent that holds the home
lock runs `awaitingMerge.sweep` (`src/awaiting-merge.ts` over
`src/awaiting-merge-watch.ts`) at the CI-watch cadence from one timer
(`extensions/command-post/awaiting-merge-tick.ts`), never one per job; the per-job
CI watch drops a parked job. Every human comment or review (bots, apps and this
home's `gh` login excluded), changes requested, a moved head or base, or a close
marks the parked record `pending` and journals one wake-up per cycle and event;
`cp_send` resumes the same job on a fresh lease. A merge records the receipt,
closes the ledger, tears nothing down (nothing is held), queues a stacked child's
merge-and-retarget action, releases armed dispatches and wakes once. Sweep
failures are journaled once per cause as `recovery` wake-ups and never throw.
If the team merges into a different branch from the job's explicit target,
the watch records that observation and raises one `base_changed` wake-up.
The job stays parked, without a merge receipt or release of dependents.
A stack base observed only at handoff can still change when its parent lands.
`cp_integrate status` prints the parked cycle, PR, head, base and pending event,
and the stack actions the job owes; `cp_integrate stack_ack stack_action:<id>
disposition:done|disposed` settles one. The viewer shows a parked head's native CI
from its last `ci_observed` run event (`recordCiObserved`, `src/ci-evidence.ts`).
A legacy `human-review pr` row from before PR6 is revalidated by the ordinary
continuation: its next handoff parks it. An approval on GitHub never triggers a
merge by the command post. Each sweep first withdraws every open or deferred
`human-review pr` row whose job's fleet record is `done` (N20,
`withdrawDoneHumanReviews`): teardown and park already withdraw their own row,
and this backstop reaches rows that predate that or that a teardown missed. It
needs no GitHub read, runs during a backoff too, and a failure is one sweep error.

### Forge identity and observation (`forge`, v1 PR 1)

A project may carry an optional `forge` block: `{kind: github|gitlab,
web_base_url?, api_base_url?, token_env?}` (`cp_project action:forge`, or `forge`
on `add`; `null` clears; absent in every legacy registry). github.com and
gitlab.com are recognised from the remote; any other host is `unsupported`
until it declares `kind: gitlab` and its `web_base_url` — a hostname never
reveals its forge. `src/forge-url.ts` parses https, scp-style and `ssh://`
remotes into a whole namespace path (nested groups intact, an installation
prefix stripped from an https remote, an https remote on another host than the
configured web root refused) and recognises safe PR/MR links (HTTPS, no
credentials, query or fragment, positive number). `github` takes `kind` only
(no GitHub Enterprise). `token_env` is an environment variable **name**; no
field, parameter, message or receipt holds a token value, and gitlab.com alone
defaults to `GITLAB_TOKEN`.

`src/forges/` is observation only: `observerFor()` returns a `gh pr view`
observer (the exact command MergeStore already ran, now shared) or a GitLab
observer making one GET of `/projects/:id/merge_requests/:iid` — token only in
the `PRIVATE-TOKEN` header, `redirect: manual` (refused, never followed), a
10 s abort and a 1 MiB body cap. A url for another host or project is refused
before any request; a fork MR, a conflicting head, a malformed sha or an answer
naming another MR is a named failure (`unsupported`/`mismatch`/`unavailable`/
`invalid`) carrying provider, host, status and a static cause — never a body, a
header or an exception message.

What uses it (forge PRs 2–4), and where v1 stops:

- **Merge receipts:** `cp_merged`/`cp_integrate` record an observed GitLab merge
  ([GitLab receipts](#landing-is-a-pr-fact-and-on-origin-is-a-question-for-origin)).
  Teardown also accepts a git-only content proof that claims no merge ([Landed
  content without a forge](#landed-content-without-a-forge-forge-pr-2)).
- **Intake:** a GitLab job's envelope must name its MR url. Intake reads that
  MR and checks its project and source branch, then stores the canonical url.
  It never searches for an MR by branch. A same-project url it cannot read is
  stored marked unverified, as for GitHub.
- **Watch:** merged/closed MRs wake the parent through the existing `cp-ci`
  events; GitLab CI is never read ([The CI/PR watch](#the-cipr-watch)).
- **Integration:** `cp_integrate` honours holds first. A merged MR goes into the
  same record → sync → teardown → delete-head → close tail as a merged GitHub
  PR, against the MR's actual target branch. Every other state stops with a
  named reason and runs no `gh`: open, closed, unknown, a merged MR with no
  target branch, another branch, or an unreadable MR. That also means no CI
  read, no ready, no rebase, no merge and no merge-approval fallback. A GitLab
  merge ask defers as unknown CI until a receipt for its own MR withdraws it.
  Bare `!N` and `MR N` count as PR references only on a GitLab job, so GitHub
  ask parsing is unchanged.
- **Dashboard:** every PR/MR link the viewer serves passes
  `isSafeChangeRequestUrl` (`src/forge-url.ts`). It accepts a github.com
  `/pull/<n>` or any HTTPS `/<namespace>/-/merge_requests/<iid>`, nested groups
  and an installation prefix included. It refuses credentials, a query, a
  fragment, plain http and a non-positive number. A link is shape only, never
  trust in an endpoint. Shipped still needs a real receipt with `merged_at` and
  a full merge sha, so a git-only teardown counts as closed, never merged.
- **Not in v1:** creating an MR, binding a dispatch to an open MR
  (`src/pr-bind.ts` still refuses GitLab before a lease), GitLab CI, merge
  permission, ready/rebase/merge, fork MRs, GitHub Enterprise, and a GitLab
  issue tracker. Worker briefs and delivery stay GitHub-only.

### The two-writer boundary

The branch has exactly one writer at any moment, and the boundaries are code:

1. the implementer owns the branch while its `pr` receipt is `open` — that is
   what the `delivery:pr` hold is *for*;
2. `cp_integrate` performs only server-side or read-only git
   (`gh pr update-branch --rebase`, `ls-remote`, `merge-base --is-ancestor`,
   `gh run list`). It never pushes commits from a worktree;
3. a conflict, or CI red after a rebase, is handed **back** to the job's own
   implementer with `cp_send` and a message generated in code — one promote,
   then a human (`INTEGRATE_MAX_RESOLVE`, the shape of `GATE_MAX_REVISE`). Repeating that surface for the same head waits until the branch moves and does not surface again. A
   replacement is never dispatched in its place. Neither message prescribes a
   rebase, a reset or a force push (cp-c1ur N6), and the worker's history guard
   refuses all three. Both start with `git fetch origin` and, only when
   `git rev-list --count HEAD..origin/<branch>` is not 0 (a server-side
   `gh pr update-branch --rebase`, or someone else's push), `git merge origin/<branch>`,
   which keeps the worker's unpushed commits (`git rev-list --count origin/<branch>..HEAD`).
   The conflict message then says `git fetch origin && git merge origin/<base>`,
   resolve so both sides survive, commit; the CI-red message claims no server-side
   advance and says fix with one more commit. Both end in a plain `git push`;
4. `cp_merged` writes the receipt → the `pr` receipt becomes `merged` →
   `decideReopen` refuses any further `cp_send`. **Recording the merge is the
   code-enforced end of the implementer's write window**, which is why `record`
   must run after the last promote and before teardown.

### What the parent verifies afterwards

Three facts, all cheap local reads, returned by the tool as `end_state`:
`state/runs/<job-id>/merge.json` exists and validates; the fleet record is
`phase: done` with `closed_reason: "gated"` (never `"forced"`) and a `pr`
receipt of `merged`; the job is closed with a reason. `origin/main` moving
is not a check — it moves for everyone's merges — and `gh pr view` is a network
call the receipt already made once. The point is that the parent stops
re-deriving the sequence and reads a record that could only exist if it
happened.

### Queue ordering

Serial, by construction: `advance` advances exactly one PR, because each merge
restales the rest and keeping N PRs current off one base costs O(N²) rebases.
Which PR goes first is the operator's, expressed by which merge authorization
they answer first — so ordering needs no mechanism of its own, and v1 builds no
queue object.

### `gh` is a declared dependency now

`REQUIRED_TOOLS` gained `gh` (`src/tool-manifest.ts`, typechecked against
`TOOL_INSTALL` and `TOOL_SEVERITY`). A missing `gh` is a **warning**, not an
error: a home without it dispatches, runs and reports every job perfectly well,
and only merging is blocked — calling that "this home cannot dispatch" would
train an operator to ignore doctor.

## Artifacts and parent context guards

[`src/artifacts.ts`](../src/artifacts.ts) owns the store,
[`src/guards.ts`](../src/guards.ts) owns the rules that keep it out of the
parent's head. Both exist to make one ported HARD RULE mechanical: **the parent
never reads artifact bodies.**

### The store

One canonical file per job, `state/artifacts/<job-id>/report.md`, and three
operations — the ported `cmdp artifact path|add|get`:

| operation | does | returns |
|---|---|---|
| `path` | creates the directory, hands back the path a planner is *told* before it starts | the absolute path |
| `add` | files an existing file into the store by copy | `{path, bytes, source, copied}` |
| `get` | copies the body to a destination **the caller names** | `{out, bytes, source}` |

Every operation is `stat`, `mkdir`, `copyFile` or `rm`. Nothing in this module
opens the body, because the parent's no-bodies rule applies to its own code
first (the same discipline intake already follows). `get` has no inline mode at
all: the destination is a required argument, so the only way an artifact is
read is by a *worker* that was pointed at the file.

Fail-closed on `add`: an unknown job (no fleet record and no run directory —
the ported `requireBRIssue`), a missing source, a directory, or an empty file.
Fail-closed on `get`: no artifact, an empty destination, a destination inside
the store, or a destination that is a directory. `has()` is total — a job id
that is not even path-safe carries nothing, because a guard must never throw on
hostile input.

**T19 amendment.** command-post mirrored the body into a ledger comment
(`artifact:v1`) because `cmdp teardown` deleted `state/artifacts/<id>`. Here
teardown keeps the directory unless the operator asks for cleanup, so the file
system *is* the durable store — and copying a body into a ledger whose show
output inlines comment bodies would manufacture the exact hazard the
guards below exist to contain. `add` therefore registers a **file**, never a
comment.

### The guards

`ContextGuard.check()` is a pure decision over `{toolName, input, cwd}`, wired
to pi's `tool_call` event in the parent extension. It **blocks** (never
`terminate`s): the reason names the sanctioned alternative, so the model's next
move is the right one.

| code | fires on | the fix in the message |
|---|---|---|
| `artifact_body_read` | `read`/`grep` on a path in the store; any bash command that would emit one | `cp_artifact get` with an out file, `cp_artifact path`, or `ls`/`stat`/`wc` |
| `artifact_body_write` | `edit`/`write` into the store | the artifact is the worker's deliverable; `cp_artifact add` files one |
| `never_commit_path` | `git add/commit/rm/stash/push` naming a `NEVER_COMMIT_PATHS` root (`.pi-command-post/`) | commit source only |
| `bulk_stage_in_home` | `git add -A/./--all/-u` or `git commit -a` **in the command post home** | stage the explicit source paths |
| `leased_git_mutation` | parent bash `git fetch/pull/checkout/switch/reset/clean` or force push targeting a live fleet lease, including `git -C` and compound commands | `cp_send`/`cp_revive` for worker changes, `cp_integrate` for merge/sync |
| `canonical_git_mutation` | parent bash `git fetch/pull/checkout/switch/reset/clean` or force push in a canonical clone under `projects/` (N12); a plain `git -C <clone> switch <branch>`, the preflight fix, stays allowed | `cp_check`/`cp_dispatch` fetch the clone themselves, `cp_integrate` syncs after a merge |
| `ci_checks_read` | parent bash `gh [flags] pr checks`, or a `gh` `--json`/`gh api` argument naming `statusCheckRollup` (the checks API is refused in this home; prose mentioning it is allowed) | `cp_integrate <job-id>`; CI is read from the Actions runs API by `cp_integrate` and the `cp-ci` wake-up |
| `schedule_control_write` | parent `write`/`edit` of a `schedule-control.jsonl` path, or a bash statement naming it with a stage that is not a plain reader (`cat`, `head`, `tail`, `less`, `more`, `grep`, `rg`, `jq`, `wc`, `ls`, `stat`), an output redirect or a substitution | the operator clicks Run now, or `cp_schedule run_now` with their verbatim sentence (*Run now clearance*) |

The operator session's bash (`operatorToolRefusal`, extensions/cp-bridge) refuses the same ref moves — `git
fetch/pull/checkout/switch/reset/clean` or a force push — in a canonical clone under `projects/` (N12), and a CI wait
behind a wrapper prefix (`timeout`/`env`/`time`/`nice`/`nohup`/`command`/`stdbuf`, N3, shared with the worker hook).

The bash rule is an allowlist, because that is the only shape that fails
closed: a command that mentions an artifact path is refused unless it is a
plain metadata command (`ls`, `stat`, `wc`, `find`, `du`, `mkdir`, `test`,
`basename`, `dirname`, `realpath`, `file`, checksums) with no command
substitution and no input redirect. `ls state/artifacts` is fine;
`ls $(cat …/report.md)` is not. Commands are split on shell operators and
classified segment by segment, so `ls state/artifacts && cat …` is blocked on
its second segment.

`never_commit_path` matches two ways, both fail-closed: a leading path segment
that names one of the roots (`cd <home> && git add .pi-command-post` is the case
that motivates it) and any path that resolves inside this home's copy of one.
`data.json`, `src/data/x.ts` and, since cp-u3i2, a top-level `state/x` are not
matches — the roots are home-relative names, not substrings.

Live lease paths are resolved from the fleet at each parent tool call; a
returned lease is no longer guarded. Read-only git (`status`, `log`, `fetch`)
and commands outside a lease remain allowed. An unresolved destructive git
target is refused while leases are live. The guard applies only to parent bash,
never to worker git or internal integration operations.

**What the guards do not claim.** A worker's own `events.jsonl` records what the
worker did, including text it wrote — a planner that writes its artifact with
`bash` puts that text in its own run log. That is observability, and it is the
surface `watch` renders. The no-bodies rule is about the artifact **store**, the
**ledger**, and above all the parent's **context**: what the parent itself
writes (`fleet.json`, gate decisions, checkpoints, the intake headline) never
carries a body, and the guards stop the parent from reading one into the
session. §Reading the plan (cp-9c5) reads a body deliberately, but for the
**operator**, not the parent's context: it is not a tool call, so `ContextGuard`
never needs to know about it, and it stays mode-gated so nothing changes for
every caller that is not a real TUI a human is looking at.

**Scope: the parent only.** Workers spawn with `--no-extensions` and never load
this code; a worker reading the artifact it was handed is the entire point of
`cp_artifact get`.

The ledger directory was tracked in git for the duration of the build (it *was* the plan's
task list) while the guard refused to stage it — a contradiction that would have
shipped a home whose ledger is committable but unstageable. `cp-rnr` ended it:
the ledger is machine-local like `data/`, `state/` and `projects/`, the
`.gitignore` check is uniform over `NEVER_COMMIT_PATHS` with no exemption, and
the build's own history is rendered once into
[docs/build-history.md](build-history.md) instead of shipped as a database.

## Ops jobs (remote-host work)

A data pull, a deploy or process control on a remote host is a worker job, not main-session work, and it needs no
operator-maintained file: any alias in the CP host's own `~/.ssh/config` is reachable, and a worker inherits that
config and agent. An ops job is `kind:research` + `delivery:local` with **exactly one** `ops:<pull|deploy|process>`
label (`cp_job create labels`), plus zero or more `resource:<name>` labels; `src/ops-jobs.ts` owns the rules.

| rule | where |
|---|---|
| an `ops:` label selects `profiles/ops.md` (role `planner`, `readOnly`, no packages, brief `brief-ops`), like `delivery:answer` selects `qa`; another explicit profile, the `ops` profile without an `ops:` label, or a kind/delivery other than research/local is refused | `opsRequest`, both `dispatch` and the dry run |
| `ops:deploy` and `ops:process` dispatch as `risk:high` whatever risk was asked; `ops:pull` defaults to `low` (a recorded `risk:high` label still wins) | `opsRequest` |
| an ops job is never `riskGateExempt`, so `ask_on: risk:high` gates deploy/process; the existing risk:high decision path approves it (no new human step) | `DispatchAuthorityJob.ops` |
| a `resource:<name>` label is refused, before the lease, while another job whose fleet record is not `done` carries the same label; teardown (phase `done`) releases it; there is no static list | `assertResourcesFree` |
| a worker never reads a private ssh key or a `*.pem` file, and every `ssh`/`scp`/`sftp`/`rsync` call is audited to `state/runs/<id>/host-audit.jsonl` | `src/worker-host-guard.ts` |
| after-merge deploy opt-in (#326): `cp_project after_merge_deploy name:<p> deploy:{branch?, task, resources}` stores `after_merge_deploy` with `enabled_at` (`branch` defaults to `base_branch`; 1–8 `resources`); `deploy:null` clears it and leaves already-created deploy jobs alone | `ProjectRegistry.setAfterMergeDeploy` |
| every merge receipt (`cp_integrate`, `cp_merged`, the awaiting_merge watch) of an opted-in project whose `base_branch` is the deploy branch and whose merge is not older than `enabled_at` **creates, never dispatches** one `kind:research delivery:local risk:high ops:deploy resource:<r>… after-merge:<merged>` job, `blocked_by` the merged job, notes `task_file:` (frozen `state/runs/<merged>/after-merge-task.md`); a mismatched/missing base or an older merge writes a `skipped` record and creates nothing | `src/after-merge.ts` via `MergeStore.afterRecorded` |
| exactly once per merged job: `state/runs/<merged>/after-merge.json` plus the `after-merge:<merged>` label (any status) are the key, so re-records, restarts and a crash mid-way resume onto the same job; a failure writes nothing, never fails the merge record, and the result line says `after-merge deploy NOT created: … — cp_merged <id> retries` | `afterMergeDeploy` |
| coverage: an active named grant listing the merged job enrolls the deploy job (`MandateStore.enroll`, its refusal kept as the reason); else `project_wide` when `cp_dispatch`'s own read-only grant selection (`MandateStore.selection("dispatch")`) picks an active permitting grant; else none ("dispatch needs a grant"); risk:high gating and the grant's caps still apply at dispatch | `afterMergeDeploy` |
| the merged job's page (`GET /api/job/<id>` `deploy`) shows a "Deploy" row after "Running here": a status phrase and the deploy job link (deploy queued / deploying / deployed · in use — the deploy job's `done` envelope / deploy blocked[: rolled back] / deploy failed / no deploy), then the detail (the coverage wording above, first blocker, cause, skip reason) on a muted line clamped to two lines, full text in its title | `src/viewer/deploy-view.ts` |

The profile hard-codes the job's rules: check what is live on the host (processes, sessions, scheduled tasks)
before using it; never kill or attach to a process the job did not start; verify a deploy (sha256), keep a tagged
backup and roll back on failure; never print a secret value; pulled files go in the artifact directory. It also
hard-codes the **operator-only acts** — Telegram login codes, broker or account logins, enabling live trading
(`DRY_RUN=0`, AlgoTrading on a live account), and DNS/ACL/tunnel changes: the worker reports `blocked` naming the
act, and the parent escalates it. The parent's CI read is unchanged: `gh run view --log-failed` stays refused
(`ci_checks_read`, `src/guards.ts`), so the parent still has no run id to `gh run rerun`.

## Q&A answers (`delivery:answer`)

A small question about an onboarded project is not research and not ship: the
deliverable is **an answer a human reads once**, and the operator wants it in
front of them, not behind a `/cp-plan`. That is one new value on the delivery
axis and nothing else.

**Q&A is `kind:research` + `delivery:answer`.** The kind axis already describes
what a Q&A worker is — it reads, it reports, it changes nothing — so a Q&A
envelope is validated by the research rules verbatim (`artifact_path` required
and absolute and outside the worktree, `pr_url` forbidden, summary ≤ 3 lines
with no fences or headings), and teardown uses the same read-only gate (clean
tree, no local commits), because that gate is keyed on kind. `JOB_KINDS`,
`ROLES`, `EnvelopeSchema` and `TERMINATING_TOOL_BY_ROLE` are untouched.

| axis | value | why |
|---|---|---|
| kind | `research` | reads and reports; changes nothing |
| delivery | `answer` | the result lands as a card, not as a PR or a plan for a gate |
| role | `planner` | `ROLES` is fixed at three; `profiles/qa.md` reuses it (and inherits "planner profiles are read-only") |
| next, at intake | `teardown` | only `delivery === "pr"` holds |

**The job stays.** Every dispatch precondition keys on a job id
(`ledger.show`, the claim, `branch = job id` unless `cp_dispatch pr` binds a PR, `state/runs/<id>`,
`state/artifacts/<id>`, the lease holder, the fleet record), and so does the
whole observation stack (settle recovery, revive, `/watch`, wake-up staleness).
A "lighter id" would fork all of that to save one create and one
close. Labels: `project:<name>`, `delivery:answer`, `kind:research`; the
title is the question; `cp_teardown` closes with `answered: <headline>`. Lifecycle is an
ordinary research job's: open → claimed at dispatch → `held` on the envelope →
`cp_teardown`.

**Two doors, one code path.** `/cp-ask <project> <question…>` is the operator's
(deterministic — no model turn is spent deciding a question is a question), and
`cp_ask` is the parent's for a question asked in chat. `cp_ask` is in
`WORKER_FORBIDDEN_TOOLS` (it creates an issue and spawns a worker: the same
recursion guard as `cp_dispatch`) and in `FLEET_MUTATING_TOOLS` (it needs this
home's parent lock). `classifyIntake` gains an advisory third mode, `qa`; it
errs toward work, never toward a question, and `/cp-ask` is the door for the
cases it declines.

**Where the answer lives, and why the parent still cannot read it.** The answer
is an ordinary artifact at `state/artifacts/<job-id>/report.md`, so
[the guards](#the-guards) already refuse a parent `read`, `grep` or `bash` on
it — no new guard code, and `cp_artifact get` remains the only way a body
reaches a worker. `cp_ask`'s tool result is the **dispatch record**; the
wake-up is `formatIntake`'s headline; the card entry payload is a **pointer**
(job id, project, path, bytes) plus the envelope headline.

**The card.** `src/answer-card.ts` is the pure half (capped read, header,
collapsed/expanded selection, degrade line) and the extension renders it as a
pi **custom session entry** (`ANSWER_ENTRY_TYPE = "cp-answer"`), queued at
intake and drained onto the transcript by the parent extension (see
[the answer outbox](#the-answer-outbox) — it used to be appended
inline from `onReported`, which is how two answers were lost). Custom entries do not
participate in LLM context (docs/extensions.md), which is the same guarantee
`cp-output` already relies on for long `/status` output; the body is read
**at render time**, from disk, so nothing body-shaped is persisted in the
session file either. It cannot be confused with a plan: a plan has no entry
surface at all, the type is `cp-answer`, and the header word is `ANSWER`.
A missing or unreadable file degrades to one line naming the path and the byte
count — a renderer never throws.

**Bounds.** The envelope summary is unchanged (≤ 3 lines, no fences, no
headings — a body-shaped summary is still rejected). The answer file is bounded
by `ANSWER_MAX_BYTES` (8 KiB), enforced worker-side in the worker-reporter's
`localChecks` as a **repairable** error ("tighten it, or say the honest answer
is a plan") and capped again at render. A collapsed card shows
`ANSWER_CARD_COLLAPSED_LINES` body lines.

**What a Q&A job never does.** It raises no Awaiting-you row:
`deriveFromHeldResearch` skips `delivery === "answer"`, because "ship, drop or
follow-up?" is a question nobody asked — the operator asked a question and got
an answer. It mints no checkpoint, holds nothing, opens no PR, and a `blocked`
Q&A envelope produces no card at all (the wake-up headline and the blockers
carry it, as for any research job). Escalating from an answer to action is a
**new job**, never a promote of the Q&A worker. A pipeline refuses
`delivery:answer` in code, and a project's *default* delivery may not be
`answer` — it is chosen per question.

**Non-TUI modes.** Entries are TUI-only session data (the same two exclusions
`chooseOutputChannel` makes): RPC, print and json get a notice naming the path
and the byte count, never a body.

**Scheduled answers (cp-hhuf P1).** A card whose job is scheduled (ledger label
`schedule:<id>`) is delivered to channel `schedules_page`, before the TUI and
notice branches: it is never shown in the operator transcript. The answer
renders under that run on the Schedules page, read only from the job's own
`state/artifacts/<id>/` (symlinks resolved, a path outside it refused) and
capped at `ANSWER_MAX_BYTES`.

### The answer outbox

A Q&A job's answer is the whole deliverable, and it was delivered by a
single synchronous side effect at the worst possible moment. `cp-n9jh` filed
its envelope at 17:41:07, the parent relayed the headline and tore the job down
seven seconds later — exactly what this document tells it to do — and the
operator saw nothing at all. The only trace was a line about a *different*
message:

```
wakeup_suppressed { kind: envelope, stage: delivery, delay_seconds: 7,
  reason: "cp-n9jh is already done: the delivery landed and the job was torn down" }
```

`cp-5vl9` had lost its answer the same way an hour earlier. **Only a slow
parent escaped it.**

So delivery is now an outbox, the shape
[an answered decision](#an-answer-wakes-the-parent)
already proved:

- **`state/answer-cards.json`** (`src/answer-delivery.ts`) holds `pending` and
  `delivered`. A record is a **pointer plus the headline** — job id, project,
  path, bytes, `reported_at` — never a body, exactly like the entry payload it
  becomes.
- **`CommandPost` queues it at intake**, inside its own `onReported`, before
  the extension is told anything and before the wake-up is built. A queue write
  that fails never fails the envelope.
- **The extension drains it** at intake, at `session_start` and on the widget
  tick that already reads `state/`. Nothing new polls.
- **`markDelivered` runs after the surface took the card**, and persists: a
  restart never shows yesterday's answer again.

Four properties, and the reasons they are drawn where they are:

1. **Teardown cannot drop a card.** Nothing in this path reads the job's phase.
   A `done`, closed, torn-down job still owes its answer.
2. **The envelope wake-up's staleness is unchanged.** That message instructs
   the *parent* to act on a job, and acting on a torn-down job is the defect
   `checkWakeup` exists to prevent — so it is still suppressed, for every kind,
   with every reason it had before. The card was never the parent's message and
   should never have depended on one: it instructs nobody, it is the answer.
   (The alternative — exempting "card-bearing" envelopes from the staleness
   gate — would have put a stale instruction back into the parent's context to
   fix an operator-facing surface, and would still have left the card as a
   fire-and-forget side effect of a message.)
3. **Exactly once.** The key is `<job-id>#<generation>`: one envelope
   generation, one card. `enqueue` refuses an id that is pending or already
   delivered, so no trigger can mint a second card and no restart can
   resurrect a shown one. A promote that reopens the envelope slot mints a new
   generation, which is a new answer and correctly a new card.
4. **A surface that cannot show it does not consume it.** The sink returns
   `undefined` in modes with no operator surface (print/json, or before a ctx
   exists), and the card stays queued for the operator's terminal. RPC keeps
   the notice it always got.

**When a card is due.** `answerCardDue` prefers an idle session — a card
appended into a streaming turn is the one nobody saw — and bounds the wait at
`ANSWER_CARD_DEFER_SECONDS` (90s), after which it is shown anyway. Late is a
nuisance; never is the bug.

**Both halves are journaled** in the job's own run log: `answer_card_queued`
when the envelope earns a card, `answer_card_delivered` when a surface takes it
(with the channel). "Did the operator ever see the answer?" is now a fact,
whatever the job's phase has since become.

**Reproducing the TUI half (cur-20260901-5).** A green unit suite is not
evidence that a card renders. On a real pi TUI, in a scratch home with a
registered project: run `/cp-ask <project> "where is X configured?"`, confirm
the job carries the three labels and the widget shows the job running;
when the envelope lands, confirm the card appears in the transcript with no
operator action and a header reading `ANSWER — <job-id> · <project> · <bytes>`;
tear the job down immediately (`cp_teardown`, within seconds of the envelope)
and confirm the card is there and stays there — that is cp-6lg7's whole
regression, and it is the one step a green suite cannot stand in for;
toggle expansion with pi's own gesture and confirm the collapsed and expanded
views; restart pi on the same session and confirm the card re-renders from
disk; move the answer file away and confirm the degrade line; then ask the
parent model to read the answer path and confirm the guard refusal.

## Pipeline and checkpoint

[`src/pipeline.ts`](../src/pipeline.ts) runs research → gate → **checkpoint** →
implement, and [`src/checkpoint.ts`](../src/checkpoint.ts) holds the human
decision. Everything the machine needs is on disk, so a restarted parent picks
the pipeline up where it stopped:

```
state/pipelines/<research-id>.json   the link: {research_id, ship_id, project, delivery, state}
state/runs/<research-id>/gate-<n>.json   the verdicts (T20)
state/checkpoints/<ship-id>.json     the journaled human authorization
state/runs/<ship-id>/task.md         the artifact, handed over by path
state/runs/<ship-id>/review-<n>.json      the verdicts (diff review, Stage D, opt-in)
state/checkpoints/<ship-id>.diff.json     the second, post-diff authorization (opt-in)
```

States: `researching → gating → awaiting_authorization → implementing`, with
`escalated` as the gate's exit. After the implementer reports, an optional diff-review stage (when opted in) may hold the pipeline short of `done`, and `done` when the implementer reports (or after diff review passes when it is opted in). Each
`advance()` recomputes the state from facts and takes at most one step.

`cp_pipeline start wall_clock_seconds` is an optional positive integer applied
to both planner and implementer dispatches through the usual bound resolver.
The request is persisted across advances and reanchors; omission keeps the
home/env defaults. Each dispatch result reports its effective `wall_clock_seconds`.

`cp_pipeline start|advance implementer_model` is the operator's explicit
implementer override (`model` stays the planner's). It is persisted on the pipeline
record across advances, recover and reanchor, shown in the checkpoint evidence, and
refused once the implementer exists. `recover` takes no `implementer_model`: it needs
a dispatched implementer, so a new value was always refused; it reuses the persisted one.
`suggested_implementer_model` is deprecated: accepted, never read, never surfaced.

**`escalate` is not one exit (cp-n10).** `escalated` is reserved for the
verdicts that must never reach a human: `policy`, `operational` and
`operational_persistent`. A `flagged` escalate — the reviewer found the plan
sound and only a veto flag (`destructive_scope`/`scope_growth`) forced the escalate —
takes the **same path as `pass`**: research closes, `#authorize` runs, and the
state becomes `awaiting_authorization` like any other checkpoint. The
distinction lives in gate policy (`decideGate`, above), not here; `advance()`
only reads `cause`. An explicit `override` answer to the escalation for the latest
terminal gate attempt lets `advance` continue through that same checkpoint path,
without spawning another planner or gate. The override must postdate the verdict
and the artifact must not have changed after the answer. It overrides gate
judgment, never the separate implementation authorization; checkpoint evidence
retains the original escalation cause.

### Asynchronous reviewers (`pending.json`, `cp-verdict`)

`cp_gate`, `cp_review` and the quality panel spawn a one-shot reviewer and
return `next: "wait"` at once; `cp_pipeline advance` returns `wait` in state
`gating` while any of them is pending. Each surface is split at its
`awaitVerdict` seam: `start()` is everything before the wait, `finish()` is
everything after it (decide, write the decision file, deliver a revise, shut
the reviewer down), and [`src/review-runs.ts`](../src/review-runs.ts) chains
them.

- **`pending.json`** lives in the attempt directory (`gate-<n>/`,
  `review-<n>/`, `quality-panel/`) from before the brief is sent until the
  decision is filed. It is what `/status`, the one-pending rule and the orphan
  sweep read. Schema `PendingReviewSchema`; `handed_back` flips when the caller
  has been given its `wait` result.
- **One pending attempt per (job, surface).** A second `start` is refused with
  the pending record.
- **Durable before announce.** The decision file is written and `pending.json`
  removed before the wake-up is sent. A failed send leaves the decision.
- **Handback before announce.** The wake-up waits until the tool result (or the
  `advance` result) that started the attempt has been composed.
- **Orphans.** A `pending.json` whose pid is dead and whose attempt has no
  decision is finished at `session_start` as an operational fault (the ladder
  retries); its wake-up is sent only when `handed_back` is true. The quality
  panel writes no report for an orphan: it runs again.
- **Acknowledged arrival.** A decided attempt's `cp-verdict` is kept as
  `verdict-unacked.json` in its attempt directory from the moment `finish`
  returns it (before `pending.json` goes, the handback and `beforeWakeup`)
  until the message is seen in the parent's context, keyed
  `job|surface|attempt` (plus `|head` for a diff review), never by the job's
  report generation. The same `session_start` sweep replays a leftover once,
  staleness-checked like any wake-up; one never sent gets the live order around
  its send (`beforeWakeup`, send, `afterWakeup`), an ordinary replay only sends.
  A decided attempt whose `pending.json` remains with no record (a crash inside
  `finish`) gets its wake rebuilt from the decision (gate and diff review,
  directive `act on next`) and replayed the same way; a decision that cannot be
  read keeps the marker, is journaled (`review_orphaned`) and is retried by the
  next sweep, while a readable but invalid one is nothing to recover.
  A handed-back orphan's wake is recorded before its marker is cleared. A record
  that cannot be written keeps `pending.json` as the recoverable marker until a
  later write succeeds, the verdict arrives, or it expires. Before every send the
  record is marked `attempting`; only the port's answer replaces that with
  `sent`, so a send interrupted after the transport took it counts as accepted.
  One withheld (a known outcome) since its first send and past
  `CP_REVIEW_SUPPRESSION_SECONDS` is expired, at the sweep or live, never sent
  again; one a transport accepted, or may have, only leaves memory and stays for
  the next parent. A replay keeps that first send time, so restarts never extend the
  lifetime. A registry with no wake-up transport writes no record: it announces
  nothing, so nothing is owed.
- **A finish that throws.** `review_orphaned` is journaled. With no decision on
  disk, `finish` runs once more with `{ operational: "reviewer finish failed: …" }`
  (one line, at most 400 characters): the attempt is decided
  `escalate`/`operational` (`operational_persistent` after an operational prior),
  never `pass` (the quality panel writes no report and says to run it again),
  and its wake-up goes out the ordinary way — so the next review is
  attempt N+1, never a replay of attempt N's scratch `verdict.json`. When a
  decision was already written (a partial finish), the fallback throws too, or it
  produces no wake-up, no `cp-verdict` is sent; one durable `recovery` notice
  (`review-finish:<job>:<surface>:<attempt>:<started_at>`, one per reviewer run)
  names the attempt and points at `cp_review`/`cp_gate` `status` and `/watch`. The notice authorizes nothing:
  `cp_integrate` still reads only the persisted decision on the exact head. An
  orphan finisher that throws gets the same notice, and the sweep continues.
  A diff review never carries the gate-only `decision_summary` into
  `DiffVerdictSchema` (it is projected out with `rubric`).
- **Delivery.** `verdict_wakeup_sent` and `verdict_wakeup_delivered` are
  journaled on the job's run log; arrival is confirmed from the message in the
  parent's context, never from the send. An unconfirmed wake-up is resent once
  after `VERDICT_DELIVERY_RETRY_SECONDS`. A withheld wake-up stays eligible until
  `CP_REVIEW_SUPPRESSION_SECONDS` past its first send; its drop is journaled as `verdict_wakeup_expired`.
  A verdict for any other surface on a `done`/`failed` job is withheld as history.

### The three rules that make it a pipeline and not a script

1. **Evidence is not authorization.** A gate `pass` means the plan is good; it
   never means "ship it". The implementer is not dispatched until
   `state/checkpoints/<ship-id>.json` says `approved`. The record is written
   `pending` **before** anyone is asked, so a crash mid-question can never look
   like a yes; `decide()` is the only writer of an answer and refuses to
   overwrite one. Dismissing the dialog ("not now") leaves it pending — a
   decline is a decision that stays on the record.
   Channels that may answer: `cp_decide` citing a re-evaluated mandate
   (`decided_by: mandate:<id>`) or a verbatim operator quote (`decided_by:
   operator-quote`), or an active mandate auto-deciding when a checkpoint is
   minted. A model has no free-text path. Merge checkpoints need an operator
   quote unless the mandate's `ask_on` omits `merge`.

### Mandate evaluation (`MandateSchema`, `evaluateAuthority`)

Persisted at `state/mandates/<id>.json`. Written only by `cp_mandate`
(`issue|pause|resume|revoke|show|raise_tokens|preapprove_risk|supersede_stale|defaults_show|defaults_set`), plus the
risk:high gate's pre-approval audit rows (`risk_preapproved`, see *Operator risk pre-approval* below), plus the
scheduler's fire grants (*Fresh grant per fire*: one per fire of every schedule, `schedule_fire` set, minted from the
schedule's saved template inside the fire lane). `evaluateAuthority`
is pure: given a pending checkpoint (kind, job, project, routing `risk`/`scope`,
artifact hash) and the mandates on disk it returns `permitted (mandate id,
clause)` or `not permitted (reason)`.

**`cp_mandate show`.** With no id it lists active and paused grants only, after the sweep that expires and pauses. `statuses` (`active`, `paused`, `revoked`, `expired`, any subset) is the explicit filter; omitted, the default stays active and paused. With a mandate id it returns that grant at any status and ignores `statuses`. The text includes each listed grant's objective for inspection; do not copy objectives into the parent prompt.

| Input | Permitted? |
|---|---|
| active mandate, project listed, action allowed, risk not high, cap not reached, `ask_on` not hit | yes, clause names the action and project |
| project mismatch, excluded path/subsystem/job kind, expired, paused, revoked | no |
| expired, `diff` or `merge` checkpoint of an in-flight job (same-id, same-project, same-kind fleet record), no active grant covering it, the expired grant the latest to speak (*one permission rule* below) | evaluated like an active grant — allowed actions, exclusions, `ask_on`, risk and caps unchanged; clause says the expired grant continues the job. A `ship` checkpoint (first authorization) is never |
| `risk:high` with any provenance (including `inferred`) | no, unless `ask_on` omits `risk:high` **and** the objective names the job |
| unknown risk that does not resolve to high | not treated as high |
| `ask_on` includes `plan_approval` (ship) or `merge` (merge) | no |
| any gate flag raised (`destructive_scope`, `scope_growth`, `blocking_unknowns`) on the ship (plan) checkpoint's verdict | no; the checkpoint stays pending as a plan-approval escalation for the operator — the danger travels into its evidence, and a flagged plan checkpoint is never mandate-decided |
| USD cap reached | no; mandate pauses (`spend_cap`); one `budget_exhausted` escalation; no new dispatch; in-flight continues |
| job cap reached | only an implement (`ship`) decision for a job the grant does not yet count is refused; the grant **never pauses** on it, raises nothing, and review, repair, promotion and merge of the jobs it counts continue (`jobCapRefuses`; a project-wide grant counts jobs dispatched after issue and pre-existing ones once they spend under it) |
| token cap reached, cap under the home's `token_ceiling` | no; mandate pauses (`token_cap`); **no** operator escalation — the parent raises it itself (`cp_mandate raise_tokens`); in-flight continues |
| token cap reached, cap already at `token_ceiling` | no; mandate pauses (`token_cap`); one `budget_exhausted` escalation |

**Schedule grants (schedlater S3).** `cp_mandate issue … schedule_grant:true` writes `schedule_grant: true` on the
grant. Coverage (`covers`, and so every gate, `cp_next`, spend and cap read) then splits two ways: a schedule grant
covers **only** jobs of the one schedule naming it — a ledger job labelled `schedule:<id>`, or a fleet record whose
`schedule_id` is that id, where `state/schedules.json` says schedule `<id>` names this grant
(`MandateStore.scheduleMandates`; an unreadable file covers nothing) — and a grant without the flag covers **no**
scheduled job. So a schedule grant never covers, counts or recommends unrelated work (`cp_next` offers only its
schedule's ready jobs), and a project-wide grant's caps and parallelism never count a scheduled run. Both dispatch
paths write the fleet record's `schedule_id` (`^sch-[0-9a-f]{6}$`) from the ledger job's `schedule:` label; an
unscheduled record carries none.

**Fire grants (fresh grant per fire).** A grant the scheduler minted for one fire of a schedule (see *Fresh grant per
fire* under *Schedules*) is an ordinary schedule grant plus `schedule_fire`: `schedule_id`, `seed_mandate_id`,
`previous_mandate_id`, `fired_at`, the template's `approval` (the quoted seed objective or operator quote, `decided_by`,
`approved_at`, delegation provenance) and the fire's `trigger` (`cron` with `slot`/`missed`, `watch` with `at` and the
output's `output_sha`, `dashboard` with `request_id`/`peer`, or `cp_schedule` with the verbatim run_now
`operator_quote`, `decided_by`, `source_sha`, provenance). It is evaluated exactly like any grant — nothing here adds a
permission; its bounds were re-evaluated at mint. A fire grant is never a template's seed.

**Caps count what covered jobs spend after the grant is issued.** `MandateStore.issue(input, jobs)` records
`usage_baseline` on the new grant: one entry per fleet job it covers (whatever its phase, zero-usage ones included),
holding that job's worker and reviewer usage at issue (USD, and **non-cached** tokens — see *Token caps* below),
read from the live view the cap watch uses (`liveUsageJobs`, plus reviewer spend — see *Reviewer spend* below).
`mandateSpend` then counts, per covered job and separately for its worker and reviewer part, `max(0, now − baseline)`:
a job with no entry (dispatched after issue) counts in full, and a reading that shrinks (a re-dispatch resets the
fleet usage until intake) contributes zero and never offsets another job's growth. Every unit a covered job spends
after issue is counted, so the caps bind as tightly as before on everything the grant existed for; what is left
out is only usage from before the grant existed. The job count follows the same line: a named grant (`job_ids`)
counts every job it names; a project-wide grant counts jobs dispatched after issue plus pre-existing jobs once they
spend under it, so a project's history never fills its job cap. `inFlight` (the parallelism slot) is unchanged.
A grant without `usage_baseline` (every grant issued before it existed) keeps lifetime counting. A new grant's counted
spend at issue is therefore zero: only a zero USD or token cap is refused, nothing is written, and the refusal shows all three
used/cap totals (tokens, USD, jobs).
The job cap is not an issue-time refusal: it limits new dispatches only, so a grant whose covered jobs already fill it still carries their review, repair and merge. A
replacement grant starts from each covered job's usage at its own issue; the capped grant keeps its pause, nothing is
auto-raised, no older grant is changed, and a wider USD budget is still only a new grant. Usage accrued after issue
pauses the grant on a later sweep.

**Caps are watched while workers run, not only at the next parent action** (`src/mandate-usage.ts`). Every
spawn path (dispatch, revive, bounded recovery) passes one `onUsage` observer through `attachWorkerObservers`;
the run recorder calls it after a `message_end` whose usage advanced the job's run total, from a single slot
replaced on every attach (a revived worker never stacks a second listener). It lays each job's live run usage
over the fleet's (each job counted once), sweeps the mandates, and journals one durable `recovery` notice per
crossing, keyed to the mandate (never staled by its job's teardown): `mandate-usage:<id>:warn-tokens` / `warn-usd`
when that message moves spend from under 80% of the cap to at or over it (tokens and USD independently), and
`mandate-usage:<id>:cap` (USD cap) / `token-cap` (token cap) only when this sweep paused the mandate — once a grant's token cap
has been raised its token keys carry the cap they crossed (`warn-tokens@<cap>`, `token-cap@<cap>`), so each raised round notices afresh — an older grant the parent already capped
says nothing, and a message that crosses nothing writes nothing. Each states the
used/cap totals and that the in-flight worker continues. Nothing is killed and nothing is raised automatically: the paused
mandate refuses the next dispatch and ship promotion, and a `token-cap` notice tells the parent to raise it itself. Mission caps pause future work and notify during
in-flight work, but they are not a strict monetary ceiling — a single model or tool event may exceed a cap
before it is observed.

### Token caps: non-cached, parent-raisable within a ceiling

**What a token cap counts.** `mandateSpend` sums `mandateTokens(usage)` = input + output + cache_write, i.e.
`total_tokens` minus `cache_read` — the rule the per-job budget already applies (`billableTokens`,
`src/failures.ts`). It is the one sum behind the issue-time check, the sweep's pause, the 80% and cap
notices (whose per-message delta is non-cached too), `cp_next`'s `tokens` and `cp_mandate show`. A cache reread is
priced at roughly a tenth of an input token; counting it at full weight is what paused grants this session with
most of their USD cap unspent: md-7852fe (3M cap) on 80.7M total tokens that were 2.38M non-cached, at $13.42 of
$20; md-8c91b7 (10M cap) on 16.85M total, 0.61M non-cached, at $9.12 of $20.

**The default: `spend_usd` $100, `spend_tokens` 10,000,000.** This session's 22 runs (`state/runs/*/status.json`): 97.7M total
tokens, 3.06M non-cached (96.9% cache reads), $19.12. Non-cached per job: median 0.10M, p90 0.26M, max 0.71M
(cp-78vu, 23.1M total). At ~$6.25 per 1M non-cached tokens 10M non-cached is ~$62, inside the $100 USD cap, so the token
cap is the first to bind; 10M is ~3x the whole session and ~14x its largest job — a runaway guard for cheap models,
never the brake on an ordinary mission. An existing home keeps its file (it is never rewritten):
`cp_mandate defaults_set spend_usd 100` and `cp_mandate defaults_set spend_tokens 10000000` adopt the new defaults.

**Raising a token cap is the parent's own decision.** A token cap under the home's `token_ceiling`
(`data/mandate-defaults.json`, default 100,000,000; `defaults_set token_ceiling <n>`) pauses the grant with
`pause_reason: token_cap` and raises nothing to the operator. The parent calls `cp_mandate raise_tokens` with
`mandate_id`, `spend_tokens` (the new cap) and `reason` (`raiseTokenCap`, `src/mandate-usage.ts`): the new cap
must be above the current one and at most the ceiling; the raise is journaled on `Mandate.token_raises` (`at`,
`from`, `to`, `reason`, shown by `cp_mandate show`); a `token_cap`-paused grant resumes and is re-swept (any
other cap still pauses it); the in-flight job never stopped. Revoked or expired grants cannot be raised. Only
the USD cap or a token cap already at the ceiling raises `budget_exhausted`. **The ceiling is enforced in
`MandateStore.save` itself**, not only in `raiseTokenCap`: no write path persists a token cap above
`token_ceiling` — `save` and `issue` (an operator's explicit `spend_tokens` included) refuse it, naming the fix:
an operator who wants a larger grant raises the ceiling first (`cp_mandate defaults_set token_ceiling <n>`). **The USD cap has no
parent path:** `raiseTokenCap` refuses any request naming a USD amount, `cp_mandate raise_tokens` passes
`spend_usd` through only so that refusal happens in code, and no `MandateStore` method but `issue` sets
`spend_cap.usd` — a wider USD cap is always a new operator grant. An unreadable defaults file yields a ceiling
of 0 (fail closed: every token cap goes to the operator).

**Which grant speaks: one permission rule** (`grantStanding`, `src/mandate-permission.ts`; b-qbi.4 — lanes
expired 00:05Z and the review, repair and merge queue froze until 04:10Z). Every path that spends under a grant
asks one pure question — grant x use x job x `now` — and gets `none` (the grant does not cover the job: project,
`job_ids`, excluded job kind), `permit`, `refuse` or `silent` (covers it, does not speak):

| use | caller |
|---|---|
| `dispatch` | `cp_dispatch`, script dispatch (`assertDispatchAllowed`) |
| `promote` | `cp_send` with a new ship brief (`task`/`task_file`) (`assertDispatchAllowed`, `promotion`) |
| `implement` / `review` / `merge` | ship / diff / merge checkpoint auto-decision and `cp_decide` (`evaluateAuthority`) |
| `review` | `cp_review` reviewer spend (`assertReviewAllowed`) |
| `repair` | a fix sent to the job's own implementer: `cp_integrate` conflict or red CI, a diff-review revise (`cp_send` `purpose: repair`) |

**Permanent named-work continuation:** home/project default expiry closes admission, not completion of proven unfinished named work. `cp_next` and direct preflight prepare a fixed continuation; unknown legacy admission and obsolete coverage require authenticated exact-scope confirmation. The original accounting scope, completed members, late charges, baseline, caps and ceilings remain; residual dispatch membership is separate. A post-expiry `replace_work` successor is a committed alias, with full original governing inputs and inherited review credit. `cp_gate handoff` requires actual current PASS and normal closure before projecting exact recorded mechanical edges. Stops, explicit deadlines, fulfillment and exclusions still bind. See [operations and compatibility](mandate-continuity.md).

The following matrix describes fallback standing without a committed continuation. A committed continuation permits only its proven original work and allowed completion actions; explicit expired deadlines always refuse. Expiry alone no longer requires capped recovery, whose other controls and independently authorized uses remain in force.

| grant \ use | dispatch | promote | implement | review | repair | merge |
|---|---|---|---|---|---|---|
| active | permit | permit | permit | permit | permit | permit |
| paused (operator) | silent | silent | refuse | refuse | silent | refuse |
| paused (`spend_cap`/`token_cap`) | refuse | refuse | refuse | refuse | refuse | refuse |
| revoked | silent | silent | refuse | refuse | refuse | refuse |
| expired, job in flight (working or held) | refuse | permit* | refuse | permit* | permit* | permit* |
| expired, job in flight, its worker failed | permit* | permit* | refuse | permit* | permit* | permit* |
| expired, no same-kind fleet record | refuse | refuse | refuse | refuse | refuse | refuse |

*only when the grant's `allowed_actions` still names the continuation's action — `implement` for a failed-job
re-dispatch, `repair` for a promotion or repair, `review`, `merge` — otherwise refuse. **Expired** is read against
`now` as well as the stored status, so an unswept crossing is already expired; a paused grant past its expiry
takes the stricter of its two rows; a revoked grant is only revoked. **In flight** is the job's own fleet record:
same id, same project, same kind — it proves continuation, never new-task permission, so a kind- or
scope-changing promotion (research to ship) finds no record and is refused. The rule, as the operator stated it:
after expiry, permit same-job/same-kind promotion or steering of its existing worker for review fixes, CI or
conflict repair; `cp_revive` and continue-failed-job on original lease; review, integrate and merge for a job
already in flight under the grant. Refuse fresh dispatch/new jobs and kind- or scope-changing promotion. A plain
steer (`cp_send` with no brief and no `purpose`), `cp_revive` and bounded recovery on the job's own lease were never
mandate-gated and are not now. An expired continuation keeps the grant's USD/token caps and its risk:high ask. Every
non-expired cell is the behaviour that shipped before this rule, except that a cap-paused or revoked grant now
refuses repair before delivery. A new job needs a new grant (`cp_mandate issue`). A **reviewer start**
(`cp_review`, `assertReviewAllowed`) keeps its pre-rule path: an expired grant neither refuses it (no fleet record,
`review` not allowed, a cap reached) nor speaks for it, while paused and revoked still refuse; the expired row
still binds a `diff` checkpoint decided through `evaluateAuthority`.

**A revocation predating a job does not speak for it.** `grantStanding` ignores a
revoked grant only when its `revoked_at` is strictly before the job's dispatch
(or creation time before dispatch). Missing timestamps and same-second ties
keep the existing fail-closed standing. Review, repair and merge share this
rule; ignoring an old grant creates no new authority. A checkpoint with no
covering grant stays pending and names the job in its no-active-mandate reason.

A run member is never judged by a grant (see *Scheduled runs*).
**Combining grants.** `selectGrant` is shared by permission, checkpoint authority and cp_next advice. Among
active permitting covering grants it selects one: nonempty `job_ids` before project-wide scope, then earliest
`issued_at`, then smallest mandate id. Coverage and standing are evaluated first. There is one narrow exception:
when the first permit is a non-schedule named grant whose counted jobs **without this job** already meet or exceed
its job cap, select the first later active permitting non-schedule named grant covering this job with room without
it. Project-wide grants never substitute; neither do schedule grants, kind-excluded supplements, or supplements
that are cap-paused, operator-paused, revoked or expired. If no eligible supplement exists, keep the original
selection and its refusal.

A dispatch/promotion applies only the selected grant's applicable risk, job-cap and parallelism checks; a checkpoint
applies that grant's exclusions, allowed actions, `ask_on`, risk and caps. A selected denial never tries another
grant: risk:high, pre-approval and hard stops, path/subsystem exclusions, actions, spend and parallelism remain
final. Without an active permitting grant, the existing latest-speaking permit/refuse fallback remains unchanged.
Nothing speaking passes a gate or leaves a checkpoint pending. Expiry continuation, its USD/token and risk checks,
the expired reviewer-start exception, patch-equivalent review reuse and per-head CI/review/merge gates are unchanged.

Excluding the current job keeps selection stable across review, repair, promotion and merge: a job dispatched under
a supplement keeps it because the original remains full without that job; a job dispatched while the original had
room keeps the original. Re-dispatch timestamps never affect this rule. Residual edge: if the operator later raises
the earlier grant's job cap enough to leave room without this job, selection returns to it. This is deterministic
and operator-caused. No per-job grant binding or migration is introduced; callers omitting fleet jobs retain the
previous selection order.

Grant selection does not change accounting: `mandateSpend`, job count, reviewer spend and live-worker counts
still use existing coverage and issue-time baselines. A broad grant can include the same covered job/spend as
a named grant. Its resulting cap cannot veto an operation whose selected grant is another eligible active
grant. Dispatch results and previews may expose `mandate_id`; previews are advice and real dispatch
revalidates. This response field is not persisted spend ownership.

**Reviewer spend counts.** Every diff-review, gate and quality-panel reviewer records its own run under
`state/runs/<job>/{review-<n>,gate-<n>,quality-<slot>}/status.json`. `MandateStore.withReviewerSpend` lays their
summed usage on the reviewed job as `reviewer_usage` (idempotent, only for jobs a live grant covers), and
`mandateSpend` adds it to the job's worker usage with the same non-cached rule (`mandateTokens`), so reviewer
spend moves the covering grant toward its USD and token caps in every sum above: issue, sweep, `evaluateAuthority`
(via `cp_decide` and auto-decision), `cp_next` and `cp_mandate show`. A reviewer run carries no live usage observer,
so its spend is seen at the next sweep, not mid-review.

### The risk:high dispatch gate (`assertDispatchAllowed`, cur.2.4)

The table above is a checkpoint's own evaluation; a direct `kind:ship` dispatch
has no checkpoint before implementation, so `ask_on: [risk:high]` used to let
one through unasked. `assertDispatchAllowed` (`src/mandate.ts`) now takes the
resolved routing (`risk`, the evidence words routing matched) and the job kind
alongside caps, and runs before the preflight's lease, in both places implementation
starts:

- `cp_dispatch` (`src/dispatch.ts`), after preflight, before the lease.
- `cp_send` promoting a `kind:ship` job with a new `task`/`taskFile` — risk
  is read fresh from the new brief's own words, the same signal set
  `cp_dispatch` reads, so a job started low-risk cannot be promoted into risky
  work unasked.

When an active, covering mandate's `ask_on` names `risk:high` and the gate's
risk is `high` (see H6 below, and the operator-chat rule after this paragraph, for the inferred cases that only warn), the call is refused and
one `risk_high_irreversible` escalation is raised (duplicate-safe: a second
refused attempt raises nothing new), naming the job, the risk evidence
words and who made the high (`risk source: explicit|planner|classify`, `inferredRiskGate` in
`src/risk-warning.ts`; cp-c1ur N14). Options: `approve` (the next `cp_dispatch`/`cp_send` for this job
proceeds) or `drop`. The escalation is answered directly by `cp_decide` with an
operator quote (never a mandate basis — `risk:high` never auto-permits) —
a structured escalation is never a checkpoint or a declared Awaiting-you row,
so `decide()` answers it through `EscalationStore.answer` and never through
`CheckpointStore`/`AwaitingStore`. The record: a **decided, approving**
`risk_high_irreversible` escalation naming a job id is permission for the job
ids it names only; a new job id needs a new decision, and an escalation answered `drop`
leaves the job refused. `cp_dispatch dry_run` reports `mandate_gate: "would ask:
risk:high"` from the same predicate (`MandateStore.wouldAskRiskHigh`), with
nothing escalated, and `mandate_gate_reason` beside it: the gate's risk-source evidence (a script preview too).

**A classify-sourced high on an operator-chat grant warns** (#321). When the gate's high was neither recorded nor
explicit/planner-assessed (provenance `inferred` or `defaulted`: keyword classify), and the covering grant that would
ask was issued from operator chat (`issued_by.channel: operator_chat`, not a schedule's fire grant), `inferredRiskGate`
returns risk `low` with a `risk_warning` instead of escalating; routing still takes the risky tier. The one decision
serves `cp_dispatch` (and its `dry_run`), the pipeline implementer dispatch and the `cp_send` promotion alike. A
`bridge` grant, a schedule run, an ops job, an explicit/planner/recorded high and any hard stop in the task text
(`hardStops`, `src/risk-preapproval.ts`: credentials, `rm -rf`, `auth.json`, force push, publishing) still gate.
Every classify source names its matched words, each grouped under the clause it came from (`clauseAt`: at most six
whole words each side, one sentence, `redactSecrets` before and after the cut, parens and double quotes stripped), on the warning, a gated
escalation, the refusal and the dry run alike: `risk source: classify (word: delete, migrate in "Delete X and migrate
Y")`. A `cp_escalate batch_risk_high` question carries each row's whole trailing group, nested `(word: …)` included.
There is no home-level opt-out: a grant that must ask on a
classify high is issued with `channel: bridge`.

Read-only planning (research with a readOnly profile) is never gated: planners cannot edit code; the ship
job that implements a plan is. A fresh `cp_dispatch` of a `kind:research` job whose resolved profile
frontmatter says `readOnly: true` (planner, qa) skips this gate and `wouldAskRiskHigh` whatever `ask_on`
says (`riskGateExempt`, `src/dispatch-authority.ts`); a ship, script or promotion dispatch, or a research job
with a writing profile, is gated as above; so is an [ops job](#ops-jobs-remote-host-work) (`ops:` label, the read-only
`ops` profile), which acts on a remote host. The same exemption holds inside a schedule run (`scheduleRunVerdict`
skips its risk:high and hard-stop escalation for an exempt job). Checkpoint decides are unchanged: their kinds
(`ship`, `diff`, `merge`, `final_fix`) only ever name ship jobs, never a read-only research job.

**Operator risk pre-approval** (`cp_mandate preapprove_risk`, `src/risk-preapproval.ts`, unload-parent PR0). The
operator can pre-approve a grant's risk:high work once instead of per job: `cp_mandate preapprove_risk mandate_id
operator_quote [job_ids]` (or `risk_preapproval: { operator_quote, job_ids? }` on `cp_mandate issue`) verifies the
quote verbatim against this session's operator messages (`requireOperatorQuote`, the `cp_decide` rule — a quote not
found refuses and writes nothing) and stores it once on the grant as `risk_preapproval` (`operator_quote`,
`decided_by` `operator-quote|operator-delegated` plus delegation provenance, `scope`, `job_ids`, `granted_at`).
`scope: named_jobs` (job_ids given; each must be in the grant's own `job_ids` when it has any) covers those ids;
`mandate_jobs` covers the grant's `job_ids`, or — project-wide — jobs whose ledger `created_at` is at or after the
grant's `issued_at` in its projects (the code proxy for "jobs created under the mandate"; objective prose is never
read). A revoked or expired grant takes none. In `assertDispatchAllowed`, after the answered-approve read and before
`raiseRiskHigh`, a risk:high dispatch or `cp_send` promotion passes with **no escalation** when every speaking grant
asking on `risk:high` has a pre-approval covering the job, it is not a script dispatch (its text is only a path), and
its task text names no **hard stop** (`hardStops`: credential handling outside the repo — `~/.ssh`, `auth.json`,
rotate/revoke/print/leak a secret/token/key/credential; data deletion — `rm -rf`, `drop table|database`,
delete/purge/wipe production/user/customer data; force push — `force push`, `git push -f|--force|--force-with-lease|+ref`;
external publishing — `npm publish`, `gh release create`, `docker push`, publish to npm/pypi/registry, deploy to
production — each skipped when negated, `negatedAt`/`negatedHeadAt`/`benignSenseAt`, prohibitive cues included:
`Forbidden: rm -rf` is none, `do not hesitate to rm -rf` still is one). Every risk:high refusal (and a schedule
run's `risk:high requires operator text`) appends the gate's risk source (`; risk source: …`, classify words with
their bounded, redacted clause). A hard stop raises today's
escalation with `hard stop <kind>: <words>` added to its evidence, and the thrown refusal appends only the canonical
`<kind>` labels (deduplicated, at most four, never the matched words) with a note that no standing
pre-approval covers a hard stop, so another `preapprove_risk` will not clear it — the `cp_decide` operator-quote route
is unchanged; an uncovered job raises it unchanged, with the generic refusal. Caps and
parallelism still bind afterwards; only a pass writes one audit row to the grant's `risk_preapproved` (newest 500
kept): `{at, job_id, use: dispatch|promote, decided_by: operator-delegated, quote_sha (first 12 hex of sha256 of the
quote, never the quote), evidence (≤8 × ≤200 chars)}`, shown with the quote (120 chars) by `cp_mandate show`.
`wouldAskRiskHigh` (dry run, H6 warning) reads the same predicate. A pre-approval is dispatch/promotion only: it
never touches `evaluateAuthority` (checkpoints, `merge`, `final_fix`, plan approval), `ask_on: merge`, a
`human_handoff` project's merge, `batchRiskHigh`, or `decide()`. Both fields are optional and additive; a grant
written before them validates unchanged. A fire grant of a cp-org-pr-review schedule may carry its seed's
pre-approval for one verified dashboard Run now click (*Run now clearance*, under Schedules); that record is
`operator-delegated` and its audit rows lead with `fire run_now <request_id>`.

**Batch approval** (`cp_escalate action:"batch_risk_high" job_ids:[2..16]`,
`batchRiskHigh` in `src/risk-batch.ts`): one `risk_high_irreversible` record
listing every id (sorted), options exactly `approve`/`drop`, recommended `drop`,
under the one asking mandate's clause; then each job's open per-job row is
withdrawn (raise first, so a crash leaves a duplicate, never a lost question).
Every id is validated before any write — unknown, ungated (no open per-job row
and no `risk:high` label), not covered by exactly one active mandate asking on
`risk:high` (mixed or none), already approved, duplicated, fewer than 2 or more
than 16 — and a refusal leaves `escalations.json` byte-identical. One `cp_decide
<es-id> approve` with an operator quote authorizes every listed job at
`cp_dispatch`, the `cp_send` promotion and the pipeline implementer; `drop`
refuses them all; there is no partial answer. While the batch is open, a refused
dispatch of a listed job raises nothing new and names the batch
(`raiseRiskHigh` returns it).

**H6: an inferred risk:high warns; an assessed risk:high gates** (`src/risk-warning.ts`).
`inferScopeAndRisk` is a keyword heuristic. When routing's risk is `high` only
because keywords matched (provenance `inferred`) and a parent or planner recorded
`low`, the gate reads `low` and — where a covering grant would have asked — the
result carries one `risk_warning` line naming every matched keyword. A recorded
low is: an explicit `risk: low` on `cp_dispatch` or `cp_pipeline start` (the
latter frozen on `task_impact`, the value `cp_pipeline classify` advises), or a
planner `self_assessment` with `destructive_scope: false` and no
`blocking_unknowns`/low confidence. `composeImplementationRouting` hands it to the
implementer dispatch as `DispatchRequest.recordedRisk`, never as routing input:
routing still infers from the ship job's words, and an inferred high keeps it off a risk-low row.
A pipeline axis is a record only when it was `explicit` or `assessed`: a `defaulted`
axis (nobody named a risk at `cp_pipeline start`) and an `inferred` one are not
records, so a standing low can never warn a high away, and the planner's own half is
named as its own source (`assessed by the planner`, never `by the pipeline`).
The composition reads the **plan's own** two halves: the planner's `self_assessment`
(`destructive_scope`, `blocking_unknowns`, `confidence: low`) and the newest gate verdict's
`flags` (`destructive_scope`, `blocking_unknowns`; `scope_growth` is size, not impact). Either
half sets `risk: high` with `assessed` provenance and suppresses the recorded low, so a plan
the reviewer could not resolve is never dispatched as low-risk. The ship job's `risk:` ledger
label follows that assessed value (`recordAssessedRisk`, `src/risk-warning.ts`): one `risk:high`
written at the implementer handoff for an assessed high, replacing a stale `risk:low`, and
never written for a `defaulted`/`inferred` axis or as a low.
When routing's risk and the recorded one differ, the fleet record keeps it as
`JobRouting.recorded_risk` (a single additive field) so a later `cp_send`
promotion reads the same low. The warning lands in two places: the
`cp_dispatch`/`cp_send` result (`risk_warning`; a pipeline advance appends it to
`message` and carries it on `dispatch`) and the run journal (`routing_resolved` /
`prompt_sent` payload `risk_warning`); the bridge never relays it — it needs no decision, and a
decision-requiring high is a `risk_high` escalation instead. A high that is `explicit` or `assessed`
(an explicit `risk: high`, a planner's destructive/uncertain assessment, a
start-time high) gates exactly as above; so does an inferred high nobody
recorded a low against.

**The job's own record** (riskkw-f10). A recorded low is also a `risk:low` ledger
label (`cp_job create risk`, `cp_pipeline start risk` on both jobs; parent/operator
surfaces only, `cp_job` is worker-forbidden) or a header declaration: in the
dispatch `task`/`task_file` or the job's ledger `description` (never the title),
the lines before the first `##`-or-deeper heading, thematic break or fence (20
lines, 2000 chars), `risk` at a clause start, an optional `:`/`=`, then `low` or
`high` (`Scope M each, risk low.`, `**Risk:** high`); `low-level`, `risk:high-x` or
a following `escalation`/`gate`/`job`/`ask`/`checkpoint`/`warning`/`refusal`/`approval`
declares nothing, and both `low` and `high` declare `high` (`declaredRisk`). A
recorded or declared **high** gates, routes as an explicit high when the caller
named no risk (`riskField`), and beats every low — an explicit `cp_dispatch risk:
low` included — for the gate; a recorded low never routes and never lowers an
explicit or assessed high. One precedence serves dispatch, dry run and `cp_send`
(`recordedRisk`): any high (the job's label, description header, task header, then
the caller's), then the explicit/assessed request, the pipeline's, the fleet
record's, the job's own low. A malformed or second `risk:` label refuses at
create, update and dispatch (`requireJobLabels`). Every surface names the source:
the warning (`…; risk low was recorded on the job's risk: label, so …`, or `in the
task header`, `in the job description header`, `on the dispatch`, `by the
pipeline`, `assessed by the planner`, `at dispatch`), a refused recorded high's escalation evidence (`risk
high recorded …`), and the `routing_resolved` payload (`recorded_risk`,
`recorded_risk_from`). Script jobs read a recorded or declared description high
only; a recorded low does not soften their keyword gate.

#### Mandate defaults (`src/mandate-defaults.ts`, autonomy-programme-cur.2.5)

`cp_mandate issue` needs only `projects` and `objective`. Every other field
(`expiry`/`expiry_hours`, `spend_cap.usd`, `spend_cap.tokens`, `job_cap`,
`dispatch_parallelism`, `allowed_actions`, `ask_on`, `exclusions.paths`) resolves
through a three-tier ladder, `resolveMandateGrant`: an explicit argument on the
`cp_mandate issue` call wins, then a matching `mandate` override object on the
named project's `data/projects.json` entry, then the home's
`data/mandate-defaults.json` (scaffolded once by `scaffoldHome` with
conservative values — 8h expiry, $100, 10M non-cached tokens (`token_ceiling` 100M), 3-job cap, 3 jobs at once,
every action including merge, `ask_on: [risk:high]`, and `secrets/`, `**/.env*`
excluded — and never rewritten after, except that a home whose list is exactly the
old default (`.github/workflows/`, `secrets/`, `**/.env*`) drops the workflows entry
once at session start (`mandate-defaults-workflows-v1`; journal and 0600 backup
under `state/.migrations/`)). A mandate that
names more than one project only takes a project tier when every named project
agrees; disagreement falls through to home. Every resolved field's source
(`explicit` | `project` | `home`) is written onto the issued mandate
(`Mandate.provenance`) and shown by `cp_mandate show`. `cp_mandate defaults_show`
/ `defaults_set <key> <value>` (and `/cp-mandate-defaults` in a TUI parent) read
and atomically write the home file.

**Grant policy (file-only, cp-7re9).** The same file may carry two hand-edited
policy keys that `defaults_set` refuses as unknown defaults and the Settings
catalog does not expose: `scope_policy` (`project_wide_allowed` | `named_jobs_only`)
and `deny_projects` (project names). They are read per call by a lenient loader
(`loadMandatePolicy`): only these two keys are validated, so a bad grant default
never blocks dispatch, but unparseable JSON or an invalid policy key refuses,
naming the file and the error. Under `named_jobs_only`, `MandateStore.issue`
refuses a grant with no `job_ids` and writes nothing; named grants (a verified
`risk_preapproval` included), schedule seed grants and every fire grant pass, so
schedules keep firing. A project in `deny_projects` (and, with a broken file,
every project) is refused at: model and script dispatch (preflight
`project_denied`, before the lease and in the post-lease re-check; `cp_check`
shows it), every `cp_send`, every `issue` (`cp_mandate issue`, and a schedule
fire mint, which is skipped with the reason), and mandate-basis decisions
(`autoDecideCheckpoint` leaves the checkpoint pending; `cp_decide` with a mandate
basis throws). Operator-quote decisions, teardown, revive, bounded recovery,
`cp_review` and running workers are not gated (review and merge gating is a later
slice). Nothing is retroactive: an issued grant keeps its standing and is never
revoked or re-checked. `cp_mandate defaults_show` prints both keys.

**Rollback.** Remove the policy key from its owner file first (`deny_by_role`
from `routing.json`, `allow_dispatch_override` from `worker-bounds.json`,
`scope_policy`/`deny_projects` from `mandate-defaults.json`); every read is per
call, so the next call behaves as before, with no restart. Only then revert the
code: the older closed schemas refuse these keys, so a revert with the keys still
present makes `routing.json` and `mandate-defaults.json` invalid, and a flag-only
`worker-bounds.json` refuses every dispatch (with `wall_clock_seconds` present the
older code silently ignores the flag). A downgrade refusal is a later slice.

`exclusions.paths` matches are substring (`value === needle`, `startsWith`, `includes`) except when a
needle contains `*` (autonomy-programme-cur.2.6): `**/` at the start means "any directory or none",
a trailing `*` means "any suffix", so the scaffolded `**/.env*` actually excludes `.env`,
`services/api/.env` and `.env.production` (`hitsNeedle`, `src/mandate.ts`).

A bare `#N` (or `owner/repo#N`) in `cp_mandate issue`'s `objective` — with exactly one named
project — resolves against that project's `clone_url` to a GitHub issue url, is checked through
the same `verifyExternalRef`/`describeRefMismatch` read `cp_job create` uses, and either mints one
job or refuses the whole `issue` call and raises one
`conflicting_acceptance` escalation, exactly as a bad `external_ref` refuses `cp_job create`
(`resolveMandateObjectiveRef`, `src/mandate.ts`). The minted job's id is **not** appended to
`Mandate.job_ids` (b-qbi.3; ~15 reissues when an issue objective pinned the grant to its first job):
the objective is operator-defined mission scope, so a grant without explicit `job_ids` stays
project-wide and covers second PRs and takeovers, under the same project, exclusion, cap and
risk:high predicates; `cp_next` raises no mission end for it on the first close. The parent records
follow-ons only within that scope and escalates scope growth (`scope expansion`) — no code reads
the objective prose for scope. Explicit `job_ids` (or the this-turn sentinel) still narrow the grant. An unqualified `#N` counts only as the whole
objective or right after an issue-task word (`issue`, `fix`, `closes`, `resolves`, `address`,
`implement`, `target`); a PR label (`PR #7`) or an incidental status number (`after #220 merged`)
is prose — no verification, no job, no escalation (b-qbi.2). `owner/repo#N` is explicit and
always verified; `cp_job create`'s `external_ref` stays strict.

The operator note's Mandate template (`src/operator-note.ts`) tells the main LLM
the same thing: name a project (or the several projects one topic spans) and an
objective, never ask for caps/expiry/
actions, echo the effective grant (fields and sources) in one line once issued.

### Continuation (`cp_next`, cur.4.1)

[`src/next.ts`](../src/next.ts) selects each ready/queued job once with the dispatch selector and one swept
snapshot, then offers it under at most one grant. Every active/paused grant retains its own status,
coverage-based totals and mission-end result; revoked and expired grants still offer no fresh work. Only the
selected view contains that job's dispatch/pipeline candidacy or queued advisory membership. Selected-grant
cap or parallelism refusal names that ID and does not offer the same job under another grant. The action
explanation names the selected grant; advice reserves no authority and queue replay revalidates dispatch gates.
The view counts working jobs (`phase: waiting`) against `dispatch_parallelism` (the resolved
default, 3 on a fresh home, 1 = serial; a grant without one is serial; a `held` delivery counts toward spend and jobs but not the slot). A slot is one *fresh*
implementer at a time: `assertDispatchAllowed(..., { promotion: true })` — a `cp_send` promotion of an
existing job's own worker — is still gated by risk and pauses but never by the slot, so repairing a held PR
may overlap the next job's work. The mandate's status and remaining spend/token/job caps, and one
recommendation:

| Condition | `action.kind` |
|---|---|
| no active or paused mandate covers the project | `no_mandate` |
| mandate is paused | `paused` \u2014 no new dispatch; in-flight continues; on `token_cap` under the ceiling the reason tells the parent to `cp_mandate raise_tokens` |
| every job the mandate names (`job_ids`) is closed | `mission_end` — raises one `mission_end` escalation (`landed`, `dropped`, `cost`); a repeat call returns the same escalation id, never a second one. A clean finish (nothing dropped, no fleet record `failed`) closes itself: the escalation is answered `close` by `mandate:<id>` (basis `{mandate, clause}` on the record) and the grant is revoked, so Map and Board show it closed; a messy one stays open and the bridge relays it to the main session as an escalation. Once that grant's mission end is answered (`close` or `extend`) the call returns the answered id, reason `already answered … not re-asked`, and raises nothing — a replacement grant has its own id and its own mission end |
| nothing is ready under the mandate | `wait` |
| live workers plus the grant's queued jobs (§Trust policy, dispatch queue; a queued job is never in `ready`) already meet `dispatch_parallelism` | `wait` — the reason counts the queued ones |
| live worker processes (every manager-owned process, held authors and reviewers included) plus outstanding slot reservations, minus releasable held authors (§Trust policy, release on demand), ≥ `spawn_cap` | `dispatch` still, for every grant's `dispatch`, `others` included — the reason names the cap, the live count and up to three held job ids and says `cp_dispatch queues it`: the dispatch is queued and starts when a slot frees (cp-itl4 4b-2). A `pipeline` recommendation stands: `cp_pipeline advance` spawns a gate-reviewer (inside the manager's review reserve) or nothing, and its implementer dispatch meets the manager's own refusal |
| every ready job is new and the job cap is reached | `wait` \u2014 no new dispatch; the grant stays active for the jobs it counts |
| a ready job has a `PipelineStore` record | `pipeline` \u2014 `cp_pipeline advance <id>` |
| otherwise, the first ready job | `dispatch` \u2014 `cp_dispatch <id>` |

When several grants cover the project, results remain per grant but ready/queued recommendations are
partitioned by selection. Every other grant's result rides along in `others`; one the parent must act on
(`dispatch`, `pipeline`, `mission_end`, an escalation id, a warning, or a blocked row with a `cp_decide` id)
renders in full, and the rest is one line each (`<id>: <status> <live>/<parallelism>, jobs <used>/<cap> —
<kind>: <reason>`), so the answer does not grow with the number of waiting grants.


The recommendation is derived from labels (`project:`, `kind:`) and the
ledger's own dependency graph, never from prose: a blocked job enters `ready`
when its blocker closes as landed. A `dropped:` close does not satisfy the
result the dependent needs. `cp_next` includes blocked jobs separately from
ready candidates and names each blocker with its grant standing (active,
paused, expired, revoked or uncovered). Explanations are bounded to three
blockers per line and ten rendered job rows, with omitted counts; a wait
headline shows at most three jobs. The status block derives `waiting_on`
from the same read-only explanation, even when the caller omits blocked rows.

A dropped dependency under a covering active or paused, unexpired mandate
raises one `scope_expansion` question per dependent/blocker pair, even when
several grants cover it. Without a covering mandate the dependent is named
but nothing is escalated. `Escalation.dropped_dependency` stores the ordered
pair. Its answer is journaled first, then applied atomically in the ledger:
`proceed` removes the dependency, `drop` closes the dependent with a reason,
and `reopen` reopens the blocker while retaining its dropped history in a
comment. Repeating the answer is idempotent; other answers are refused. An
answered pair is not re-asked (a superseded unanswered record can be replaced
under a new grant). Ready-job ordering and in-flight recommendations stay
unchanged. Same-project overlap
beyond the parallelism count is not modeled separately (ponytail: capacity
cap only; add per-pair conflict rules if a mandate ever needs finer control).

### Escalation (one schema for "ask the human")

Persisted at `state/escalations.json`. Written only by `EscalationStore`
(`cp_escalate`, or the tools that already know the fact). Duplicate key is
a stable question identity among **open** records (`escalationIdentity`): kind, mandate id, job set and subject.
When a mandate is named the subject is the question with every number normalized out, so live numbers (mission_end
cost and counts, cap totals) refresh the open record — question, options, recommendation, evidence and clause
together — instead of minting a second; with no mandate it is the exact question text. A repeated wake-up does not
mint a second; a different question (a USD cap after a token cap on one grant), under another grant, or with no
grant, files as its own record, never merged into an older one (es-12172b, keyed job+kind, kept "md-a70d44 job cap reached (3)" and swallowed a later USD budget question).
Evidence is **paths**, never bodies. Status: `open` | `answered` | `withdrawn` |
`superseded`. A withdrawn or superseded record cannot be answered.

**Superseded.** When a mandate is revoked, expires, or is replaced (it is paused and a later-issued active grant
covers the escalation's first job), every open escalation belonging to it closes as `superseded`, with
`superseded_at` and `superseded_reason` recorded and no operator answer (`MandateStore.supersedeEscalations`,
run by `revoke`, the expiring sweep and `issue`). An escalation belongs to the grant named by its `mandate_id`
(cap and risk:high escalations now record it), or — for records raised before that — a leading `md-…` in its
question. `cp_mandate supersede_stale` runs the same pass on demand for records left open under grants revoked
or expired before this rule shipped. A superseded record is not open, so it leaves `cp_awaiting list`.
`/cp-decide <es-id>` journals the answer and, when `checkpoint_job_id` is set,
resolves that checkpoint in the same method. The answer re-checks status inside the store's queue and decides a
linked checkpoint in that same step; a superseded or withdrawn record, or a different answer to an answered one,
is refused before any linked write.

**Mission-end close.** An operator-quoted `cp_decide <es-id> close` on a `mission_end` record answers it first,
then `MandateStore.revoke`s that record's `mandate_id` alone — no other grant changes. The answer lands before
the revoke, so the revoke's supersede pass never closes the record it answers; if the revoke fails after the
answer, the same call retried reaches the answered record by id (`getEscalation` — it is no longer an Awaiting
row) and re-runs the idempotent revoke. A different answer to an answered record is refused; `cp_decide` on a
withdrawn or superseded id is refused by the store, never read as a job checkpoint.

**Withdraw.** `cp_escalate action: withdraw, escalation_id, reason` (reason nonempty) closes a moot **open**
record as `withdrawn` via `EscalationStore.withdraw`: it leaves Awaiting-you, it can no longer be answered, and
it never decides a linked checkpoint — withdrawal is not an answer and not authorization. An answered or
superseded record is refused, and so is an unknown id. `withdraw` records `withdrawn_at`; a record withdrawn
before that field existed has none. The persisted schema has no withdrawal reason; the reason travels in the tool
result only.

**Authority metadata (self-review A0, decoder-only).** The schema reads two optional fields: `authority_hold`
(`EscalationAuthorityHoldSchema`, a closed object: `project`, `source_job_id`, and optionally `mandate_id`,
`ship_job_ids`, `gate_attempt`, `evidence_path`, `artifact_sha256`; no release flag) and `replaces_escalation_id`
(an `es-…` id). A record without them still decodes and gets no default; a malformed value or an unknown key still
refuses the whole journal. A0 ships no writer: no producer, constructor, admission or replacement path sets either
field. Rollout order is binding, because every running reader validates the whole journal and an old strict reader
refuses the first record that carries a new field: (1) A0 merges and is installed; (2) the operator performs A0's
**own** terminal `/reload` (an earlier reload does not count); (3) the main session verifies the running operator
loaded A0-compatible code from `state/operator/dashboard.json` (loaded commit and time, never its tokens) and that
every strict reader runs it; only then (4) A1, the separate writer PR, is dispatched — deploying A1 is the sole
writer activation step, with no flag. Rollback before A1 writes may revert A0 only while journals carry neither field.

**Authority hold (self-review A1).** Producers now write `authority_hold`, never from tool arguments: a `cause: policy`
gate escalation (`raiseForGate`, from `cp_gate` and the pipeline) and a plan approval raised by an `ask_on` grant. The
hold names the project, the source research job, its linked ships (the pipeline ship and ledger ships `blocked_by` it),
the selected mandate, the gate attempt's evidence path and the artifact's sha256. `src/authority-hold.ts`
(`assertNoAuthorityHold`) runs first in `assertDispatchAllowed`, before the schedule-run return, risk gate,
continuation and lease: a ship is refused when an unreleased hold in its project lists it or the hold's recorded
mandate covers it (a recorded mandate that no longer exists holds the whole project). Research is never held. Release is
derived from the journal only (`releasesHold`): an `answered` record in the hold's chain whose option is `override` or
`approve`, by `operator-quote` or `operator-delegated` with `send_id` and `delegation_rule`. Withdrawal, `deny`,
`replan`, a mandate basis, a planner teardown, a ledger close or drop and a parent restart release nothing.
Never-stuck PR4 (S6): an affirmative answer on any hold in the plan's lineage (a gate replacement, or a pipeline reanchor
via `superseded_by` or `pipeline-reanchor.json`) releases it too, for a ship that releasing hold's `ship_job_ids` lists,
when the answer postdates the held record (a same-second tie holds) and no non-releasing answer (deny, replan, drop) on
another chain in the lineage comes at or after it; that later-answer rule also re-holds a release on the hold's own
chain, whose mandate-covered ships it still releases. `staleConsent` then runs on the releasing record's hold.
Deliberate (operator ruling on PR #934 review 2): `ship_job_ids` membership and strictly later timestamps apply only to a
release from another hold in the lineage. A hold's own chain held a mandate-covered ship through its mandate, so answering
it releases exactly what it held, and no hold can list a ship created after it, so membership there would hold such
ships forever. An own-chain answer names that hold, so journal order decides it and a same-second answer releases.
Every qualifying answer is tried, so one stale consent never hides a fresh one; the ship is refused only when all are stale. The hold
cannot be reopened: `cp_escalate action:replace escalation_id:<es-…>` on a closed, unreleased hold writes one open
linked record (`replaces_escalation_id`, the original's affirmative ids such as `override` plus approve/deny, the same
hold, evidence and mandate); a retry returns that
record, a closed replacement is replaced in turn, and cp_decide must name the replacement's own id; a producer re-raise of
the same source, kind and gate attempt joins the unreleased chain the same way. An escalated policy
pipeline (its latest gate verdict's `cause`) with no hold record refuses its ship until `cp_pipeline advance` records
it, and an unreadable pipeline file refuses ships in its research job's project (every project when that is unknown),
naming the file. A hold-write failure in
`cp_gate` never discards the verdict; `gate_decided` carries `authority_hold_error`. Release does not authorize: the
gate override and checkpoint rules still apply.
A2b: `cp_pipeline advance` replaying an unchanged policy verdict treats it as released (`holdReleasedFor`) when its
chain `releasesHold` at or after the verdict and the artifact's `modified_at`; a later artifact change still needs `cp_gate`.
A2b: `cp_decide` on a hold record refuses an answer that is no option id or label (plan approval's `revise …` excepted),
naming the valid ids and the es-id, and writes nothing; other escalations keep accepting free answers.

An open escalation is projected into Awaiting-you (`type: escalation`) from
the same store. The bridge (`src/cp-bridge.ts`) reads this store for
`cp_parent status` and relays `cp_escalate` tool calls on the RPC stream.
It exposes evidence paths, never artifact bodies.

| Operator-facing surface | Kind |
|---|---|
| product ambiguity | `product_ambiguity` |
| scope expansion | `scope_expansion` |
| risk high/irreversible (`risk:high`) | `risk_high_irreversible` |
| loop exhausted / 5th review / `operational_persistent` | `loop_exhausted` |
| budget breach / mandate cap | `budget_exhausted` |
| gate `escalate`/`policy` | `conflicting_acceptance` (cap → `loop_exhausted`) |
| integrate `surface` / repo refuses merge | `merge_refused` |
| mission end | `mission_end` |
| plan approval | `plan_approval` |
| service health (cp-health failing / `rollback_failed`) | `service_health` |

**Service health** (cp-6fyl PR2). A cp-health failure once reached only a phone push, so a failing service could sit unseen for most of an hour. The
parent (the single writer of `state/escalations.json`; `service-alert-tick`, every 60 s while it holds the lock) reads
`state/health.json` and raises one `service_health` escalation per failing check
([`src/service-alerts.ts`](../src/service-alerts.ts)): `rollback_failed:*` at once, any other check after it has failed
900 s (three watchdog runs). The synthetic anchor is `SERVICE_HEALTH_JOB_ID` (`cp-service-health`; the schema needs one
job id), the question names the check, its `since` and its key and carries no live numbers, so identity dedupes every
re-tick. A check that recovers or changes key withdraws its open record; an answered (`ack`) or withdrawn one is never
raised again for the same failure. The kind is never pushed (§Web Push: open ask cards only); it shows on the dashboard
(project `command-post`), is relayed to the operator session at age 0 (`dueEscalations`), and an unreadable `health.json` withdraws nothing. **Downgrade:** an older
binary's escalation schema rejects the unknown kind and so the whole file; roll back only after removing the
`service_health` items from `state/escalations.json` (from a backup copy, with the parent stopped).

Ask the human when: mandate creation, product ambiguity, scope expansion,
risk:high, loop exhausted, budget exhausted (the USD cap, or a token
cap at `token_ceiling`), conflicting acceptance, merge refused, mission end.

Never ask: in-scope plan approval, how-questions, review findings, test
failures, next job, merge when the repository permits, bounded recovery, a
token-cap raise within the ceiling (`cp_mandate raise_tokens`, journaled).

Auto-decision: when a checkpoint is minted and evaluation permits, `decide()`
runs with `decided_by: mandate:<id>` and the clause in `note`,
and the `cp-answered` wake-up still fires: unlike an operator-quoted `cp_decide`, an auto-decision can run outside a parent turn. `cp_mandate show` lists every auto-decision.
Expiry/revoke: no new auto-decisions (except an expired grant's diff/merge for an in-flight job, see
*one permission rule*); workers are not killed. Merge authority
stays the repository's — the mandate may only allow the parent to proceed when
GitHub permits.
2. **The parent never reads the artifact.** The hand-off is
   `cp_artifact get -> state/runs/<ship-id>/task.md`, and dispatch reads that
   file **in code** (`taskFile`, the ported `--task-file`). The body never
   passes through the parent's context, which is the same rule the T19 guards
   enforce from the other side — and (cp-n7w) it never passes through the
   *implementer's brief* either: the brief names the file's path and tells the
   worker to read it directly. Earlier, `taskFile`'s content was substituted
   into the brief text verbatim, which put the whole artifact in front of
   `assertBriefIsSafe` — a plan that legitimately quoted credential-shaped
   environment facts (a measured `gh` rate-limit line, for instance) then
   tripped a guard the parent has no sanctioned way to resolve, since
   resolving it requires reading the artifact to redact or judge the match.
   Naming the path keeps the guard scanning only hand-typed brief text —
   where a real pasted secret is still refused, unchanged.
3. **An implementation failure never re-runs the research.** `recoverShip()`
   re-dispatches the implementer from the same task file, bounded by
   `MAX_RECOVERY_ATTEMPTS`; `mayRerunResearch` is asserted, not remembered.

### Ported details worth keeping

- **Two jobs, dep-linked.** `start()` creates `research: <title>`
  (`kind:research`, `delivery:pipeline`) and `ship: <title>` (`kind:ship`,
  the intake delivery) and adds the dependency, so `cp_job ready` cannot offer the
  ship job while the research is open. The ledger is the operator's view; the
  pipeline file is the machine's.
- **Hung-planner recovery.** An artifact at the predeclared path with no
  envelope is still evidence: `advance()` gates it and reports
  `hung_planner: true`. A missing envelope is a worker problem, never a
  reason to redo the research.
- **The planner's measurements route the implementer (cp-rte).** The research
  envelope's `self_assessment` is contract-typed, so `advance()` passes it into
  the implementer's dispatch: `scope` becomes the routing scope, and `risk` is
  `high` when `destructive_scope`, `blocking_unknowns` or `confidence: "low"` is
  set — any one of them, because each is its own reason to spend a better model.
  Before this, every pipeline implementer routed as `S`/`low` and rubric rows for
  bigger work were dead code.

  **`suggested_implementer_model` is deprecated: accepted, never read, never
  surfaced.** A worker naming its successor's model is a worker choosing its own
  budget, with an obvious incentive and no way to check the claim; routing
  (`data/routing.json`) decides. The field and `suggested_implementer_model_reason`
  stay in the schema only so old envelopes still validate; no brief asks for them,
  and neither the checkpoint evidence nor the advance message mentions them.
- **A revised artifact is a new artifact.** After a `revise`, the gate re-runs
  only when the artifact's mtime is newer than the last decision. Without that,
  the one-revise cap would be spent by a verdict on the *unrevised* file. So an
  advance while the revision is outstanding says the artifact **has not changed
  yet** rather than "the planner has it", which reads like progress forever.
- **`done` is a projection, and only `advance()` writes it.** Once the ship job
  has an accepted envelope (or is torn down), the next `advance()` records
  `done`. Nothing reaches sideways into the pipeline record — teardown does not
  — so the operator's last pipeline step is one more advance. T29 amendment: the
  state was documented and unreachable, and the same gap meant a second advance
  on a settled record walked the ladder down to a **second implementer**. An
  advance now stops at the ship job's facts: `done` when it reported, `wait`
  while it works, `surface` when it failed (recover it, never re-run research).
- **The research lease comes back before the implementer takes one.**
  `advance()` tears the research job down (kind-aware gates, T17) and refuses to
  dispatch if teardown is refused — a dirty research tree means research changed
  code, which is a finding of its own.
- **Classification is advisory.** `classifyIntake()` recommends single vs
  pipeline from deterministic signals (scope L, risk high, investigation or
  cross-cutting wording; "do not split small jobs" for named small changes) and
  says why. The caller can force either mode. What is *not* advisory is the
  structure this module enforces once a pipeline starts.
- **Reanchor supersedes a research job without touching `state/` by hand
  (cp-n10).** `PipelineRunner.reanchor(researchId, replacementResearchId)` —
  `cp_pipeline reanchor` — points a pipeline at a different, already-existing
  research job: the old record is marked `superseded_by` and `advance()`
  refuses it outright (its artifact must never reach an implementer, however
  the ladder is walked), while a **fresh** record is written for the
  replacement, keyed by its own research id with no gate history — so the next
  `advance()` gates it as if for the first time. The ledger dep on the ship job
  is moved to name the replacement, best-effort. Reanchor only applies while
  the pipeline is still `researching`, `gating` or `escalated`. Once it has
  reached a checkpoint (`awaiting_authorization`, pending or declined) or a
  dispatch (`implementing` / `done`), swapping the research is a new pipeline
  (`cp_pipeline start`), not a reanchor: the ship job's authorization is
  write-once and keyed by ship id, so a declined checkpoint would be inherited
  by the replacement rather than asked again. Decline does not unlock reanchor.
  Artifact resolution at implementer dispatch always reads `record.research_id`
  off the record `advance()` was called with, so following the replacement is
  not a special case — it is the only case `advance()` ever had.
- **Diff review is a post-implementation stage (Stage D); the pipeline's
  `review.enabled` flag decides only whether `advance()` runs it.** The standing
  obligation to review every `delivery:pr` diff is the parent's and is not
  opt-in (§Diff review is mandatory for a PR). When
  `PipelineRecord.review.enabled === true`, the pipeline does not reach `done`
  until a diff review verdict exists for the current HEAD. Review is stepped into
  after the implementer reports and is stepped through the same `nextAction`
  ladder as the gate: `pass` proceeds to done, `revise` promotes the implementer,
  `flagged` escalate asks a **second checkpoint**, and any other escalate surfaces
  to the operator. A pipeline that never opted in reaches `done` without
  reviewing — the parent still owes that branch an out-of-band `cp_review`.

## Research quality pass

[`src/quality.ts`](../src/quality.ts) is a cheap panel that runs **before** the
gate, and only when a job asks for it. It ports pi-dynamic-workflows' `verify()`
and `completenessCheck()`:

| capability | what it does | result |
|---|---|---|
| `verify` | N cheap voters, **one lens each** (`evidence`, `file_list`, `test_plan`, `scope`, `unknowns`), and a threshold over their votes | `{sound, sound_count, total, ratio, threshold, votes[]}` |
| `completenessCheck` | one pass asking whether the artifact covers the task it was given | `{complete, missing[]}` |

Defaults are the borrowed ones: 2 voters, threshold `0.5` (a fraction, applied
with `>=`). Both are **off** unless `data/quality.json` or the job's own opt-in
(`PipelineRecord.quality`, set by `cp_pipeline start`) turns them on.

T22 amendments, both forced by contracts already in this build:

1. Upstream `verify(item)` votes on one *finding*. Extracting findings would
   mean reading the artifact in the parent (forbidden, T19) or adding a fourth
   role with a fourth terminating tool (a contract change). Here each voter
   votes on the whole artifact **through one lens** — which is where
   per-finding disagreement actually shows up — and the tally is per lens.
2. A voter **is** a `gate-reviewer` worker with a different brief
   (`prompts/briefs/quality-verify.md`, `quality-completeness.md`), so the panel
   reuses the single terminating tool that role owns (`report_verdict`): no new
   role, no new schema, no new plumbing. A voter's `pass` is a sound vote; its
   `revise` carries the fixes.

Fail-closed choices in the math (`tallyVotes`):

- the denominator is every **expected** vote, so an abstention (a voter that
  never voted, timed out, or could not spawn) counts against the artifact;
- an empty panel is never sound, whatever the threshold says;
- a voter that cannot run **abstains**; it never blocks the job with an error.

Running it: the panel is one pass per job (`state/runs/<job-id>/quality.json` is
written once) and voters run **sequentially**, because they share the fleet's
spawn cap with workers doing actual work. In a pipeline, a *fresh* failing pass
promotes the planner once with the fixes and waits; the next `advance` goes
to the gate regardless. The panel is a pre-check, not a second gate — it must
not be able to loop.

## Operator questions

A planner's product question is a `blocked` envelope (cur.3.1), not
`ask_operator`. The tool is no longer granted at spawn. A finished plan is an
ordinary envelope (cur.3.2): gate, then a decision. The attach console is
deleted (cur.3.4). Neither a question nor its answer passes through the
parent's LLM context.

The channel is pi's own, not an invention: a worker runs in RPC mode, so a
`ctx.ui.select` inside the worker becomes an `extension_ui_request` on the
worker's stdout (`docs/rpc.md`, "Extension UI Protocol"), and
[`src/worker-process.ts`](../src/worker-process.ts) already intercepted those.
Before T31 it answered every one with `cancelled: true` — "a worker has no
operator to ask". T31 keeps that as the **default** and adds one governed
exception:

```
worker: ask_operator tool → ctx.ui.select
  → extension_ui_request (worker stdout)
    → WorkerProcess.onDialog → QuestionRelay: policy → journal → Asker
      → the operator's real dialog (ctx.ui in the parent extension)
    → extension_ui_response (worker stdin)
  → tool result, in the WORKER's context only
```

| rule | where it is enforced |
|---|---|
| **Planner only.** An implementer that stops to ask is an implementer not implementing; a reviewer's value is a fresh context with nobody in it | `ASKING_ROLES`, checked in `decideAsk` **and** at spawn (`WorkerManager#mayAsk`) |
| **Planners do not get `ask_operator`.** Questions are a blocked envelope. `CP_ASK_OPERATOR` is not set at spawn. A profile that lists the tool is still refused | `WorkerManager.plan`; `resolveWorkerTools` |
| **Fail closed.** No operator, wrong role, cap reached, dialog dismissed, deadline passed, asker throws → "no answer", exactly as before T31 | `QuestionRelay.handle` never throws; `#handleUiRequest` falls back to `cancelled` |
| **Bounded.** `QUESTION_MAX_CHARS`, `QUESTION_MAX_OPTIONS`, `QUESTION_MAX_PER_JOB`, `QUESTION_DEFAULT_TIMEOUT_MS` | contract constants, applied in `decideAsk` |
| **An answer is not an authorization.** A question that reads like permission is refused, and the refusal names `/cp-authorize` | `looksLikeAuthorization`, `QUESTION_AUTHORIZATION_PATTERNS` |
| **Journaled.** `state/runs/<job-id>/questions.jsonl`, append-only. A dead worker closes `worker_exited` | `QuestionStore`; also teed to `events.jsonl` as `question_asked` / `question_closed` |
| **Not the parent's reading material.** `read`/`grep`/`cat` of a questions journal is blocked, pointing at `/watch` | `ContextGuard`, code `question_journal_read` |

Mechanics worth knowing:

- **One exchange, two lines, one `seq`.** The `asked` line is written before a
  human is disturbed and is never rewritten; the closing line carries the
  outcome. So the cap counts **exchanges** (distinct `seq`), and "open" means no
  line with that `seq` carries `closed_at` — not "the first line lacks one".
- **A waiting job is still `waiting`.** There is no fifth phase and nothing is
  inferred from age: `/status` carries `open_question` (`seq`, question,
  `asked_at`). The `? asked you` marker is gone. A waiting planner with blockers
  is an ordinary waiting job; the fleet widget shows the blocker count.
- **The deadline is the relay's.** pi resolves a dialog itself when `timeout`
  passes, so a human is never load-bearing for a worker's liveness. The cost of a
  long deadline is a held lease, which is why it is minutes.
- **What the worker is told when nobody answers** is an instruction, not an
  apology: record the question under Unknowns/Blockers and finish — `blocked` if
  the plan cannot stand without it. That path is the planner brief's existing
  one, which is why no new failure mode appears.
- **An unanswered question reaches the operator anyway**, one step later: the
  planner's `blockers` travel in the envelope, the reviewer's `blocking_unknowns`
  flag is persisted on the verdict with its own reason line, and `pass` still
  reaches a **checkpoint** rather than a dispatch — so the open question is in
  front of a human before any implementation starts. Since cp-unknowns-no-veto
  that flag no longer forces `escalate` / `policy` → `surface`: an unresolved
  plan is the reviewer's own `revise` or `escalate` to give, not a flag's.

## Conversation revise / planner question reach the live planner

The operator's own words in the conversation — "revise the plan for job X: …" or "ask the planner of job X: …" — become a `cp_send` promote with no console and no new tool. AGENTS.md §Pipeline carries the two phrasings for the parent LLM; `src/plan-followup.ts` (`decidePlanSend`, wired into `Sender.send`) carries the two invariants no amount of prose can guarantee:

| rule | where |
|---|---|
| A revise names the artifact path and quotes the revision verbatim (`planReviseBrief`); a question asks for one `blocked` envelope, never a new plan (`planQuestionBrief`) | `src/plan-followup.ts` |
| `cp_send` recognizes both the operator's own sentence (`revise the plan for job <id>: …` / `ask the planner of job <id>: …`) and its own generated brief (so a promote it already sent round-trips through the same guard) | `parseOperatorPlanAsk`, `decidePlanSend` |
| One open revise at a time per job: a second revise before the first is re-gated is refused | `decision-revise.json`, `reviseStillOpen` — the same file `PipelineRunner.revisePlan` already wrote |
| A revise is refused once the plan checkpoint is `approved` and the implementer has been dispatched (a fleet record exists for the ship id); the refusal names the sanctioned path — a new research job, or `cp_send <ship-id>` to steer the implementer | `implementedReviseRefusal`, checked in `Sender.send` before anything is delivered |
| The bridge forwards the operator's sentence as plain prose; nothing new on the wire | `src/cp-bridge.ts`, unchanged |

## Awaiting you

The status block's "Awaiting you" table (above, and AGENTS.md §Status block) used
to be prose the model typed and the operator had to notice and answer in chat.
[`src/awaiting.ts`](../src/awaiting.ts) turns it into an answerable, durable
surface, without adding a second authorization path and without ever blocking
the parent session on an absent human.

**Three sources, merged, never one store:**

| source | `type` | where it lives | writer |
|---|---|---|---|
| pending checkpoints, **both kinds** | `authorization` | `state/checkpoints/<id>.json` and `<id>.diff.json` (`CheckpointStore.listPending`, one store per kind) | `CheckpointStore.decide` — the same one T21 already uses |
| finished research, no PR receipt **whose ship job has no checkpoint** (cp-80cv) | `approval` | `state/fleet.json` (`phase: held`, `kind: research`, no `pr` receipt) | `AwaitingStore.answerResolved`, and only once a human answers it |
| everything else | `approval` \| `design` | `state/awaiting.json` | `AwaitingStore.answer` / `.declare` / `.withdraw` |

A declared row is `open`, `answered`, `withdrawn` — or `deferred`, a row that
exists but is not yet askable, which is §The merge ask (cp-gmy) below.

**The id the operator is shown is the id that answers.** That identity is the
invariant the whole surface rests on, and derived rows are the *common* case —
the parent never declares one by hand. A derived row exists nowhere until it is
answered, so `AwaitingStore.answerResolved` takes the projected row (not just an
id), materialises it under **its own derived id** (`aw-research-<job-id>`, never a
fresh hash, never truncated) and answers it in the same atomic write.
`mergeAwaiting` then stops re-deriving that row, because the stored answer is the
only place "a human answered this" can live for a source — a held research job —
that has no other slot for one. `AwaitingStore.answer` refuses a derived id *by
name*, pointing at `answerResolved`, rather than reporting "no awaiting item".

### One decision is one question

**A pipeline's implement decision is asked once, as the checkpoint.** Two of the
three sources above can describe the same decision: the finished research job of
a pipeline derives "cp-uf00: ship, drop or follow-up?" while the authorization
checkpoint minted for its dep-linked ship job asks "Authorize implementation of
cp-76xa?". On 2026-09-04 the operator answered both, eighteen seconds apart
(`drop` at 18:07:26, `declined` at 18:07:44) and reported it as a bug: the
cascade worked, so the defect was being asked at all.

The **checkpoint survives**, and the derived research row is the one suppressed.
It is the stronger instrument in every way that matters here: only
`/cp-authorize`, `/cp-decline` or an approve/decline answer in `/cp-decide` can
answer it, `CheckpointStore.decide` is its single writer, a model has no path to
it, and its answer is what `cp_pipeline advance` reads before an implementer can
be dispatched at all. Nothing about that path changes: the suppression is a
filter over a *projection* (`mergeAwaiting`), not a write, and it can only ever
remove a duplicate question — never mint, answer or withdraw one.

- **The link is read, never guessed.** `Checkpoint.research_id` (written by
  `cp_pipeline advance` when it mints the checkpoint) is the normal case; the
  pipeline records themselves (`PipelineStore.list`, `{research_id, ship_id}`)
  are the fallback for a checkpoint file written without that field.
- **Pending *and* answered.** A checkpoint is answered milliseconds before the
  parent tears the research job down, and in that window the derived row would
  re-ask what the human just decided — "decline the implementation" and "drop
  the research" are the same answer. So a research job whose ship job has a
  checkpoint *at all* raises no derived row. `CheckpointStore.list` is the
  read behind it (`listPending` is now a filter over the same walk); an answered
  checkpoint still renders nothing anywhere.
- **The `ship` checkpoint, and only it.** A `diff` and a `merge` checkpoint
  carry a `research_id` too, but both ask about code that already exists, not
  about whether to implement the plan; reading them would make the suppression
  depend on which of a ship job's three authorizations happened to be open. They
  neither create it nor remove one the ship checkpoint established, and each
  still renders its own row (cp-khf, cp-uug).
- **Nothing else is suppressed** by the checkpoint filter. A standalone
  (non-pipeline) finished research job with no PR receipt raises its row
  exactly as before, and so does a pipeline still `researching` or `gating`
  with no ship checkpoint and no `superseded_by`. A pending or answered
  checkpoint for some *other* job never silences a research row. A pipeline
  research job that is `escalated` (gate surfaced) or has `superseded_by`
  (reanchored) raises no derived approval row — `researchApprovalIneligibleReason`,
  still a filter over the projection, never a write. Standalone finished
  research is unchanged.
- **Skip is unchanged**, on the survivor as everywhere else: it writes nothing,
  the checkpoint stays `pending`, and the question reappears next render — still
  once.

`tests/e2e/decisions-p10d.test.ts` (P10d-one-question) pins the observed shape through a real
parent: `cp_awaiting list` (`awaitingSnapshot`) and the widget's files-only
render (`awaitingSnapshotSync`) read the same split ship checkpoints and the
same pipeline links, and the test asserts the two agree so the call sites
cannot drift. The pipeline link is best-effort by construction —
an absent or unreadable `state/pipelines` costs the *secondary* half of the link
and never the listing, because `Checkpoint.research_id` still carries it.

### One surface at a time

The parent-owned overlays that could stack on one another (the Awaiting-you loop and
the checkpoint authorizer, p18) are retired along with `SingleRunLatch`; see
[The decide overlay is retired](#the-decide-overlay-is-retired). The worker-question
dialog (`asker.ask`, T31) is a different contract: it renders through
`ctx.ui.select`/`input`, and an unasked question fails closed to "no answer".

**A ship job can have two open authorizations, and both are in the table
(cp-khf).** A flagged diff review raises a *second*, post-implementation
checkpoint at `paths.checkpointFile(ship_id, "diff")` — "accept the diff that
was pushed?", asked about code that exists, where the pre-implementation
checkpoint asked "act on this plan?" before any did. They are two **subjects**
under cp-nx7's identity model, never one question asked twice, and the whole
surface treats them that way:

- **two ids.** `checkpointAwaitingId` is the one definition:
  `aw-checkpoint-<ship-id>` and `aw-checkpoint-<ship-id>.diff`. The suffix
  mirrors the file name and is safe for the same reason it is: a job id can never
  contain a `.`, so the diff row of `cp-x` can never collide with the ship row of
  a job legitimately named `diff-cp-x`.
- **two rows, listed together.** `mergeAwaiting` takes `checkpoints` and
  `diffCheckpoints` (one `CheckpointStore` per kind — a `Checkpoint` record does
  not say which question it is, its store does) and derives both, oldest-first,
  with different decision text and different `blocks`. Neither hides the other,
  and `listPending` never crosses the two kinds.
- **two answers, one writer.** The row carries `checkpoint_kind`, and that is
  what the answering path hands `CheckpointStore.decide` — so an answer
  lands on the very question it offered. `/cp-authorize` and `/cp-decline` (retired) took
  `<job-id>` (the ship checkpoint, unchanged), `<job-id> --diff`, or the row id
  itself; a bare job id never falls through to "whichever one is open", because
  guessing is exactly what an answered-once decision must not do. Every path
  ends in `CheckpointStore.decide` against that kind's own file, which is why
  its refusal to overwrite an answer keeps holding across both.

Before this, the diff checkpoint was reachable only through the authorizer
dialog — a gap, not a stall, and precisely the shape of decision that gets sat
on when the one table that makes an open decision impossible to miss does not
carry it.

**An `authorization` row is the one exception, and stays a pure read.**
`answerResolved` refuses it outright, `materialiseDerived` refuses it, and
`declare` refused it already: an approve/decline answer in `/cp-decide` reaches
`CheckpointStore.decide` and nothing else, so an authorization still has exactly
one record. It leaves the merged set because it is no longer pending, never
because something was written to `state/awaiting.json`.

**Failure is loud, never a silent no-op.** If the underlying job vanished
between the listing and the answer, the write throws with a message naming what
is missing (`no checkpoint for cp-x — nothing was asked…`); a projected row the
schema cannot hold fails at the write instead of being dropped; and the resolver
refuses an answer whose id is not the offered item's id. In every one of those
cases nothing is recorded anywhere — the operator is told, rather than thanked.

Deriving the authorization rows instead of duplicating them is the load-bearing
decision: **there is only ever one record of an authorization**, the checkpoint
file, and `AwaitingStore.declare` refuses the `authorization` type outright, and
refuses any declared decision that `looksLikeAuthorization` (the same T31
pattern) flags — a declared row can never impersonate a checkpoint.

**Answering cites authority (`cp_decide`).** The parent resolves a pending
checkpoint, a held plan approval, or an open Awaiting-you row with `cp_decide`,
provided it cites a mandate id+clause (re-evaluated against the mandate store
at call time; the tool does not trust the caller's claim) or a verbatim operator
quote from a user message in this session (nonempty after the bridge's
`[cp-send]` markers are stripped; a short reply like `yes`, `approve` or
`close dismiss` is enough, but must occur verbatim). Worker text,
envelope text and tool results are never a valid basis. `decided_by` is
`mandate:<id>`, `operator-quote` or `operator-delegated`, and the basis is stored beside the decision.
Delegated answers are audit attribution, not a new authority or refusal: the operator session sends
`cp_parent send` with `delegated: true` and an optional short `delegation_rule` (trimmed, required to
be nonblank when supplied, and truncated to 200 characters including an ellipsis when overlong;
absent uses the generic `operator delegation`). The durable bridge send stamps its marker with the
encoded rule. `cp_decide` reads that marker from the injected user message containing the verified
quote, never from its tool parameters, and records `operator-delegated` plus top-level
`delegation_rule` and `send_id` on escalations, checkpoints and Awaiting records, including linked
records. Each send in a batch retains its own attribution; when text repeats, the latest matching
send wins. A present delegated tag whose rule cannot be decoded or validated remains
`operator-delegated` with `delegation_rule: "unreadable marker"` and its send id; it never blocks
matching a later quote. Untagged sends remain `operator-quote`, and old records need no migration. Operator-text
requirements, including the review-cap final fix, still accept these quotes and record delegation
without adding a new refusal.
An escalation (`es-…`) answer is stricter: the latest operator send containing the quote must also
name that escalation id (the quote itself need not), or `cp_decide` refuses and the escalation stays
open — a mandate brief or an answer naming another id is never consent to it.
A `cp_parent ruling` send satisfies this the same way: its first line names the id and is the quote.
Refusals name the fix (`no active mandate covers project X`, `quote not found in
operator messages`, `risk:high requires operator text`). Merge checkpoints need
an operator quote unless the mandate's `ask_on` omits `merge`. `cp_awaiting`
still only `list`s and `withdraw`s. `/cp-awaiting` is the plain-text listing for
a human at a TUI. There is no TUI overlay for decisions.

**Skip records nothing, anywhere.** Not a file write, not a job comment, not a
run-log event. A skipped item simply stays `state: "open"` and is rendered
again next time — dismiss is not an answer, the same rule T21's checkpoint
dialog already keeps. For a derived row this is literal: skip does not even
create the row, so `state/awaiting.json` may still not exist afterwards, and
the next merge re-derives the item unchanged.

**Free text on an authorization item is a note, never a verdict.**
Only approve/decline-shaped text (`authorizationVerdict`) is a verdict for a
`type: authorization` row; anything else leaves the checkpoint `pending`.

**The ledger is the audit trail, not the queue.** Answering a declared item with a
`job_id` appends one best-effort job comment naming the decision, the answer,
who and when. A failed comment never loses the answer: the write to
`state/awaiting.json` already happened, and the item simply has no
`audit_ref` until a later answer or sync retries it. This is the opposite
trade-off from the operator's first instinct (the ledger as the store) — the ledger has no slot
for a live, multi-item, no-job-required queue that survives the ledger being down.

**Never blocks the parent on an absent human.** `cp_status_block` never opens a
dialog — it only renders (merging every open item, including ones the model
never mentioned this turn) and upserts what the model *did* pass. The wait
lives entirely inside `/cp-decide`, which the operator invokes; a dialog's
`timeout` (`AWAITING_DIALOG_TIMEOUT_MS`, mirroring `QUESTION_DEFAULT_TIMEOUT_MS`)
auto-resolves exactly as T31's does, so a client that never answers still frees
the loop rather than hanging it.

**Identity is the decision's subject, not its prose (cp-nx7).** A declared row's
id is `sha1(job_id | type | subject)`, and the *subject* is what is being decided
with the prose that describes it stripped away (`decisionSubject`):
parentheticals, a dash-introduced aside and a trailing conditional clause go,
and a PR reference collapses to `<verb> pr#<n>`. So "Merge PR #44 once its
rebase lands green", "Merge PR #44 when CI goes green on cd178f4" and "Merge PR
#44 (rebased) - ANSWER IN CHAT" are **one** row, updated in place. The wording of
an open question changes constantly and legitimately; what is being decided does
not, and hashing the wording is what asked a human the same merge approval three
times under three ids. A caller that can name the subject better than the
derivation does passes `subject` explicitly, and then only that field is
identity; a subject the *caller* gave is persisted, a derived one never is, so
improving the derivation reaches rows written before it.

**One id, one record, and a re-render is harmless.** `declare` is an upsert
keyed by that subject with exactly three outcomes: no such subject creates a
row; an **open** row is updated in place (prose, why, blocks, options — never
the id, never `opened_at`); an **answered or withdrawn** row is returned
untouched. Re-rendering a decision a human already answered is *normal* parent
behaviour under delivery lag — the status block re-declares its open rows every
time it is rendered, and the wake-up carrying the answer may not have arrived yet — so it can
neither reopen the item nor mint a second one. A store that already holds two
records under one id is repaired **on load**, deterministically
(`repairAwaitingItems`): the record carrying a human's answer wins, then a
withdrawal, then an open row, with ties broken on the earliest timestamp and
finally on file order. Every read returns the repaired set and the next write
persists it, so no id-keyed operation ever picks an arbitrary one of two — the
failure that let `withdraw` overwrite an operator's recorded answer. `withdraw`
now refuses an answered item outright: an answer is never withdrawn.

**Durable and visible even when nobody is answering.** Declared items survive a
restart (`state/awaiting.json`, atomic write, validated read); the widget grows
one extra line, `⧗ N decisions awaiting you — /cp-decide`, whenever the merged
open set is non-empty — file-derived, no tokens, never suppressed by a session's
own snooze (only re-*prompting* is). An unreadable derived source renders
`Awaiting you: unavailable (<source>: <reason>)`, never a silent "none".

### Rendered open ⇔ stored open

**A row is rendered as an open question if and only if the store holds it
`open`.** `cp_status_block` used to upsert the caller's rows *and* render them as
two independent steps, so the two could disagree — and they did, for about three
hours: the operator was told three decisions awaited them and `/cp-decide`
offered one. Three refusals reached the table as live rows: `type:
"authorization"` (thrown by `#upsert`), a decision whose prose
`looksLikeAuthorization` ("Authorize the 5 destructive findings…"), and a row the
merge-ask gate stored `deferred`. Only the render was visible to the operator,
so the parent believed it had asked.

[`src/awaiting-rows.ts`](../src/awaiting-rows.ts) is now the single path from the
parent's judgment to the table, and it partitions every supplied row by what the
store actually did with it:

| store outcome | rendered as | answerable |
|---|---|---|
| `open` | a row under **Awaiting you**, carrying the id `/cp-decide` answers | yes |
| `deferred` (§The merge ask) | `Not asked yet — not ready to merge` / `Not asked — CI red`, under the table | no — it is raised automatically |
| refused (throw) | `Not asked — refused by the awaiting store`, with the refusal verbatim | no — it was never stored |
| already `answered` / `withdrawn` | the same refused notice, saying so | no — and nothing was re-asked |

### A declared row does not outlive its job

Declared rows were the one Awaiting-you source with no staleness rule: unasked
wake-ups are staleness-checked, and a derived row clears when its source
condition does (a checkpoint is decided, a PR receipt appears), but a declared
row persisted until answered or withdrawn — through teardown, job close, merge
and a parent restart. On 2026-09-04 the operator was asked at 18:52 whether to
merge PR #111, merged at 18:45 with job cp-gb3w closed, and answered "this is
obsolete".

The mechanism is **obsolete-on-read**, not a retire pass and not a store field:
`obsoleteDeclaredReason` ([`src/awaiting.ts`](../src/awaiting.ts)) is a pure
predicate over the same fleet snapshot every surface already reads. A declared
row is not offered as open when its `job_id` names a job that is `phase: "done"`,
closed in the ledger, or carries a **merged** PR receipt. `mergeAwaiting` (so
`/cp-decide`, the auto-open surface and the widget) drops it; `resolveAwaitingRows`
refuses it before the store is touched, so the status block prints the reason
under the table instead of a question.

It fires on evidence, never on ignorance: a row with **no `job_id`**, or one whose
job the snapshot has no record of, is untouched and still answerable — silently
dropping a still-meaningful decision is worse than the bug. Nothing is written,
so an answered row and its journalled answer are unaffected, and skip semantics
are unchanged (a skip still writes nothing and a still-valid item still
reappears).

**The rules did not move; only their silence did.** `type: "authorization"` is
still refused outright (only a checkpoint authorizes, and the status block writes
one by no path), and `looksLikeAuthorization` still fires. What changed is that
both refusals now *reach the parent*, in the tool result, the way every other
refusal in this system does — and they name the fix: `authorizationTrigger`
quotes the exact wording that fired and the message says what to write instead
("Ship cp-x, drop it, or open a follow-up?"), because discovering the trigger
word by experiment cost three attempts.

**A store that cannot write is a refusal, not an unanswerable row.** The old code
warned and rendered the row anyway; an unwritable `state/awaiting.json` therefore
produced exactly the question nobody could answer. Louder and correct beats
degraded and wrong here: the row prints as refused with the write error attached.

### The merge ask

**A merge approval is never asked while that PR's CI is still running for its
current head.** The parent used to ask anyway, bank the answer and wait: #42 and
#44 were approved while their runs were unfinished, and #47 was approved twice,
six minutes apart, because the question outlived the state it was asked in. An
answer that cannot be acted on when it is given is a premature ask, and it is
now refused by construction rather than discouraged in prose.

**"CI has finished" is the check the parent already runs before every merge**,
promoted from a merge precondition to an *ask* precondition
([`src/merge-ask.ts`](../src/merge-ask.ts)): a completed run exists for the
branch **and** that run's `headSha` is the branch's current pushed head. A
completed run on a superseded sha says nothing about the commit that would
merge, so it does not count. (`gh pr checks` 403s in this home; the Actions
runs for the resolved head plus each run attempt's jobs (`ghCiRuns` over
`readActionsCi`) are the query, issued once per render — never the poll shapes
[`src/ci-wait.ts`](../src/ci-wait.ts) refuses.)

**The gate lives where the row is created, not in the render.**
`AwaitingStore.declare` is the choke point, so a premature ask cannot exist even
if something else renders it — the failure that displayed an unpersisted row for
45 minutes (§Awaiting you) cannot recur through this path.

| CI for the current head | verdict | row state | what the operator sees |
|---|---|---|---|
| completed, green, and `cp_review`-passed on that head | `raise` | `open` | the ask |
| queued / in progress, or no run on this head yet | `defer` | `deferred` | `Not asked yet — not ready to merge`, plus the reason |
| completed, not green | `refuse` | `deferred` | `Not asked — CI red`; merging red is forbidden, so the failure is surfaced instead of a merge prompt |
| not determinable | `defer` (`ci: unknown`) | `deferred` | `Not asked yet`, with the reason attached (cp-1som) |
| green, no passing review on that head | `defer` (`ci: unreviewed`) | `deferred` | `Not asked yet`, naming the head to review (cp-1som) |
| the job itself is gone | `orphaned` (`ci: job_gone`) | `deferred` | `Not asked — the job is gone`; answer or withdraw it with `/cp-decide` |
| the merge already happened | `resolved` (`ci: already_merged`) | `withdrawn` | `Not asked — already merged`; the row is closed, reported once |

**Ignorance defers, it does not raise (cp-1som — reversing the original rule).**
The first version of this gate raised on an unreadable CI state, reasoning that
deferring on ignorance would turn "we could not reach the API" into "the
operator is never asked". In practice it produced the failure the gate exists to
prevent: the parent passed a ship row **at envelope time**, when no run had
started on the pushed head, so the row was raised on `ci: unknown`, the operator
answered "ship", and `cp_integrate` then found CI `in_progress` — three times in
one session (PRs #117, #118, #119). A row that names *ship* rather than *merge*
reached the table by the same path, because the classifier only knew the word
"merge".

Both halves are now closed. `isMergeAsk` counts "ship"/"shipped"/"shipping"
alongside "merge" **when the row also names a PR**, so "Ship cp-dlw7 (PR 119),
drop it, or open a follow-up?" is a merge ask; and every not-determinable state
— unreachable `gh`, no runs yet, no pushed head, a row with no `job_id` — is
`defer` rather than `raise`. Deferring is not losing the question: the row is
stored, printed under the table on **every** render, re-reviewed by
`reviewDeferred` on every render, and woken by the `cp-ci` watch when a run
finishes. Asking early is the irreversible half — the answer is spent on a head
nobody has read — so this asymmetry now runs the other way.

**Green is necessary, not sufficient: the head must also be reviewed (cp-1som).**
Every `delivery:pr` job gets a `cp_review` per pushed head (AGENTS.md §Fan out),
and a `revise` moves the head, so a review of a superseded diff says exactly as
little as a green run on a superseded sha. When the caller can supply the heads
a review has **passed** on — `state/runs/<job-id>/review-<n>.json`, `verdict:
"pass"`, a local file this home wrote — the gate requires one for the current
head and defers with `ci: "unreviewed"` otherwise. What clears it is the
passing review itself: a `pass` → `proceed` verdict re-gates the deferred rows
as it is delivered (§The deferred-row recheck is runtime), which is where
`reviewDeferred` finds the row now reviewed and raises it — no render, and no
parent turn, in the path. The fact is optional in
`evaluateMergeAskCi`: `readCiForHead` never passes it. `cp_integrate` has its own
review gate before merge (`readReviewPassVerdict` on the current head), independent of this ask.

**The ship/drop row for finished research is out of scope.** "Ship cp-x, drop
it, or open a follow-up?" for research with no PR names no PR number, has no
branch head and no CI to read; gating it would defer a question nothing could
ever raise. Naming a PR is what makes a ship row a merge ask.

#### Both new deferrals are unbounded, and that is the product

Neither `unreviewed` nor `unknown` has a timeout, a retry budget or an escape
hatch, and neither should grow one. A deferred row is not a lost row: it is in
`state/awaiting.json`, returned by `list("deferred")`, printed under the status
block's table on **every** render, and re-run through the gate by
`reviewDeferred` each time. What each case is waiting for is a fact somebody
produces, and the row raising itself on the *absence* of that fact is the
incident this section exists to prevent.

**The review pass is read from the review store `cp_review` already writes.**
No second store exists and none should: `DiffReview.#persist`
([`src/diff-review.ts`](../src/diff-review.ts)) validates a `DiffVerdict`
against `DiffVerdictSchema` and writes it to `paths.reviewFile(jobId, attempt)`
(`state/runs/<job-id>/review-<n>.json`), and `readReviewPassHeads`
([`src/merge-ask.ts`](../src/merge-ask.ts)) reads *that* path with *that*
schema, taking `head_sha` from every verdict whose `verdict` is `pass`. Sharing
the schema is what makes a field rename impossible to get half-done: the writer
refuses to write a verdict the schema does not accept, the reader refuses to
count one, and `tests/e2e/merge-ask.test.ts` (a real `cp_review` writer run read back by the merge-ask gate) plus `tests/merge-ask-retained.test.ts` (retained helper contracts) exercise schema-validated persisted verdicts
through the same path function so a mismatch fails a test rather than silently
deferring every merge ask. The reader looks at **every** attempt slot up to
`REVIEW_MAX_ATTEMPTS` rather than stopping at the first missing file: it is
asking "did any review pass on this sha", not "how many attempts has this branch
spent" (which is `readPriorAttempts`' question, and where a contiguous prefix is
the right answer).

**A deferral has to be releasable — and one shape was not.** Every ready fact is
resolved through the job's fleet record, and the CI/PR watch iterates fleet
records, so a merge ask with **no `job_id`** could never be released by
anything: no branch, no head, no runs, no review, no watcher pass that would
ever look at it. Such a row is now **refused before it is stored**
(`MERGE_ASK_NEEDS_JOB_REFUSAL`), printed under the table as refused with the fix
named (re-pass it with the job it concerns), and never minted as a deferred
zombie. This is the opposite of an escape hatch: nothing is asked about an
unready PR, and no row is created that a human would have to withdraw by hand.
A row stored before this refusal existed is left exactly where it is — still
listed, still printed, answerable or withdrawable through `/cp-decide`.

A branch with **no pushed head** is a different case and is releasable, so it
keeps deferring: the job exists, the watcher asks the remote for that branch's
head every tick, and the moment the branch is pushed the head resolves, CI runs
and the `cp-ci` wake-up re-gates the row.

**`unreviewed`: a job whose current head has never been reviewed never raises a
merge ask.** That is not a gap in the design — it is the design. `cp_review` is
mandatory for every `kind:ship` `delivery:pr` job, once per pushed head
(AGENTS.md §Fan out), and running it is the parent's job, not the operator's and
not the worker's. So "nothing makes the review exist" has a named actor: **the
parent runs `cp_review <job-id>`**, the pass lands in
`state/runs/<job-id>/review-<n>.json`, and the verdict that wrote it re-gates
the row on the spot (§The deferred-row recheck is runtime), with no render and
no operator action. There is deliberately **no ask-without-review path**: one
would make the mandatory review optional in the exact moment it is load-bearing,
which is the moment a human is about to say "ship it". A PR that sits deferred
for want of a review is a PR nobody has read, and the fix is to read it.

**`unknown`: an unreadable CI state waits for a fact, never for a clock.** The
recovery path is already built and requires nothing new: [the CI/PR
watch](#the-cipr-watch) queries GitHub for the branch's current head on
its own timer, and the observation it produces re-runs this gate over every
deferred row before it wakes anybody (§The deferred-row recheck is runtime).
Where observability recovers with nothing to announce — no `cp-ci` tick observes
a change, and no review verdict lands — the fallback is an **explicit**
`cp_status_block` invocation by the parent (the block is opt-in, so this one is
deliberate), and that render re-runs the same gate. What is not offered — and must not be added — is a bypass
that asks anyway after N attempts or M minutes: `gh` being unreachable is not
evidence that a head is mergeable, and an answer given on that basis is spent on
a commit nobody has read. `cp_integrate` has its own, narrower fallback for the
different case of a CI state it **cannot read at all** (§Integration), and that
one mints a human checkpoint rather than a merge ask — a human deciding with
the absence of evidence in full view, which is not the same thing as a question
raised as though the evidence existed.

One case is not ignorance and is therefore not deferred: a repository that
**positively reports no workflows** (`ciConfigured: "none"`, established by
`readCiConfigured`, never inferred from zero runs) will never produce a run, so
the row raises with `ci: "no_ci"` once this head has a passing review. That is
the same distinction §Integration draws, applied here so a project with no CI
does not defer its ship row forever waiting on an event that cannot happen.

**A deferred ask is durable, and it comes back by itself.** `deferred` is a real
`AwaitingState`, persisted in `state/awaiting.json`: it is not open (not
rendered as a decision, not counted by the widget marker, not answerable) but it
is not settled either. `AwaitingStore.reviewDeferred` re-runs the gate over
every deferred row on every render of the set (`awaitingSnapshot`,
`cp_status_block`) **and on the two events that can release one** (§The
deferred-row recheck is runtime), promoting the ones whose CI has finished green
— no operator action, and no dependence on the parent remembering to re-ask,
because `cp_status_block` folds a row promoted this turn into the table even if
the model never mentioned it. A row that is deferred and never promoted is still
printed under the table on every render, so "deferred" can never decay into
"silently dropped".

### The deferred-row recheck is runtime

**A row is released by the event, not by a turn.** Both render call sites above
run *inside a parent turn*, and the files-only `awaitingSnapshotSync()` the
widget tick calls cannot promote anything (it is synchronous, and `gh` is a
subprocess). In an idle session there is no turn at all, and since the status
block became opt-in (§The status block is opt-in) even a woken parent might not
render one — so "the row appears later, with no operator action" rested on a
model following AGENTS.md prose. It is now code:
[`src/deferred-recheck.ts`](../src/deferred-recheck.ts), wired in
`extensions/command-post/index.ts` at exactly two places.

| event | where it is wired | what it releases |
|---|---|---|
| a `cp-ci` observation for a held PR | `surfaceCi`, awaited before the wake-up is sent | a `CI still running` / `superseded` deferral whose head has just gone green, and a row whose PR merged (`already_merged`) |
| a `cp-verdict` for `surface: review` with `next: proceed` | `ReviewRuns`' `beforeWakeup` hook, awaited between `finish` and `#send` | a `green but unreviewed` deferral — the verdict file is on disk by then, so the re-gate reads the pass it is about |

**The row is open before the parent is woken, and that ordering is the point.**
A fire-and-forget recheck on the delivery path would have raced the message it
belongs to: the parent could read "cp_review passed on cp-x" with the merge row
still deferred, which is the same invisible decision this job set out to remove,
only narrower. `WakeupPort` is synchronous and reports only whether the
transport accepted a message, so the seam is a separate awaited hook
(`ReviewRunsOptions.beforeWakeup`, plumbed through `CommandPostOptions`), run
after the decision is on disk and before `#send`.

**And the wait is bounded, because "before" must never become "instead of".**
Both callers are things that have to keep going — a timer tick carrying the
`cp-ci` notice and wake-up, and a verdict delivery holding an attempt's slot —
so each bounds the re-gate with the same helper the suggestion path uses
(`withDeadline`, `src/suggest.ts`) and the same convention as
`HANDBACK_MAX_WAIT_MS`:

| bound | value | protects |
|---|---|---|
| `DEFERRED_RECHECK_MAX_WAIT_MS` (`src/deferred-recheck.ts`) | 60s | the watch tick: `recheckDeferredBounded` never throws and never outlives it, so the notice and the `cp-ci` wake-up follow either way; twice the 30 s Actions CI read budget, so one fail-closed read finishes inside it |
| `BEFORE_WAKEUP_MAX_WAIT_MS` (`src/review-runs.ts`) | 30s | the verdict: a hook that throws, rejects **or never settles** cannot pin the slot or swallow a decision already on disk |

The guarantee is therefore conditional and says so: **when the re-gate finishes
in time, the row is open before the wake-up; when it does not, the wake-up is
delivered anyway and the failure is reported in one bounded line** (a `warning`
notice on the `cp-ci` path, `onBeforeWakeupFailure` plus a
`cp:verdict_wakeup_sent` marker on the reviewer path). A hook is an ordering
guarantee, never a veto.

**A deadline stops a wait; it does not cancel work, and it does not throw away
news.** The work under the bound is a `gh` query and a queued write, so there is
nothing to cancel — which leaves two facts to keep straight, and the contract is
both of them:

- **The deadline itself opens nothing and announces nothing.** Only
  `AwaitingStore.reviewDeferred` opens a row, and at the deadline it has not
  finished, so every deferred row is still deferred: a later ask, never a wrong
  one. That is the fail-closed half, unchanged.
- **An *evidenced* late completion may open and announce.** If the slow re-gate
  finishes afterwards and the gate opens rows on its ordinary terms (green on
  the current head, reviewed, not merged), those rows reach the operator through
  `onLate` — the **same continuation** the in-bound path uses
  (`announceRaised`, shared by both events), so a decision that became
  answerable is announced exactly once, with one repaint, whichever timing it
  arrived on. Dropping it would recreate the defect this whole change removes,
  one bound later.

A late *failure* is silent: the deadline already printed one bounded line about
that call and a second would be a duplicate. It is awaited rather than
abandoned — the inner promise is built so it can never reject — so no path here
leaves an unhandled rejection. An in-bound completion never takes the late path
at all: `onLate` fires only when the timeout branch actually ran.

**The payload is parsed defensively, and never assumed.** The wake-up crosses a
transport boundary, so `isPassingDiffReview` takes `unknown`: absent, null,
non-object or foreign `details`, a `next` of the wrong type, a `verdict` that
contradicts `next` — each is `false`, none throws, and none re-gates anything.
The two fields it reads are the ones `DiffReview.finish` writes (`surface`, and
`details` = the `DiffReviewResult`, whose `next` is `nextAction(verdict)`), and
the tests build that payload with `DiffReview.finish` itself rather than with a
hand-written stand-in that could drift.

Four more properties, and each is a refusal of an obvious alternative:

- **The gate is not duplicated.** `AwaitingStore.reviewDeferred` remains the
  only writer and the only rule; this module decides *when* to call it, never
  *whether* a row is ready. Red stays refused, an unfinished run stays deferred,
  a job that is gone stays orphaned, and a row with no `job_id` is still refused
  at declare time.
- **Ordinary turns stay quiet.** Only those two events re-gate anything: a
  widget tick, an envelope, a wedged call, a plan-gate verdict, a quality
  verdict and a `revise` do nothing at all — not even a CI query
  (`releasesDeferredAsks`).
- **A row opens exactly once**, including when both events land at once.
  `reviewDeferred` only ever flips rows still in `deferred`, and it decides that
  **inside** `#mutate` — which runs under the per-real-path mutation queue
  (`queued`, `src/json-store.ts`) and re-reads the file there. So two overlapping
  rechecks that both read the row as `deferred` and both compute `raise` still
  produce one promotion, one notice and one durable row: the loser's mutator
  sees the row already `open` and skips it. S19-9 in
  `tests/e2e/wake-deferred.test.ts` delays real CLI probes and verifies timestamped
  overlap between the `cp-ci` and actual review rechecks while a third writer
  adds an unrelated decision. It asserts one promotion notice, preserved IDs
  and the unrelated row. S19-NC-20/21 independently break these assertions by
  removing the still-deferred guard or discarding ungated rows.
  Under a concurrent read failure (`gh` down in both racers) nothing is raised
  at all and both rows survive intact — the fail-closed direction — and the next
  event raises the row once.
- **Nothing is rendered.** The recheck opens the row and, when one opens, emits
  one bounded notice and repaints the widget marker. The status block stays
  opt-in, and its manual invocation stays the fallback for the `unknown` CI
  state, which no event announces.

The watcher still never calls `reviewDeferred` itself and does not know this
gate exists: the extension is the seam, which is what keeps `src/ci-watch.ts`
free of any awaiting concept.

**Identity is cp-nx7's, unchanged.** A deferral is keyed on the decision's
subject (`{job_id,type,subject}`), so deferring the same decision twice — with
the facts of the moment reworded into the prose each turn — updates one row, and
when it is finally raised there is exactly one item to answer.

**The gate governs raising, never retracting.** It runs only for a row that does
not exist yet or is already `deferred`. Once a question is open the operator can
see it, and a new push that restarts CI does not withdraw it: un-asking a
visible question is its own kind of lost decision. An answered or withdrawn row
is returned untouched, exactly as before.

**A row whose job is gone is neither raised nor destroyed (cp-to39).** "We
cannot read CI" and "there is no job to read CI for" are different facts, and
before this they were the same catch-all: the probe resolves its facts through
the fleet record, so a torn-down job made `deps.head` throw, the catch-all
returned `raise`/`unknown`, and `reviewDeferred` promoted it — an unanswerable
merge ask for a PR whose job no longer exists, with `no fleet record for <id>`
as its reason. The cause is now explicit and structural
(`MergeAskJobGoneError`, `isJobGoneError`), never a string match on an error
message: only the missing *fleet record* raises it, while a missing clone or an
unreachable `gh` stays `ci: "unknown"` (which since cp-1som defers rather than
raises, and is still not this cause). On that
cause — and only for a row that already exists as `deferred`, because a merge
ask *declared now* for a job the fleet does not know is the ignorance case,
which defers with `ci: "unknown"` — the row stays `deferred` with a reason naming the job, is still returned
by `list("deferred")` and is printed under the table as its own notice. Nothing
is expired, withdrawn or deleted — `state/awaiting.json` has no journal, so an
expired row would be an unrecoverable lost question; withdrawing is the
operator's call, through `/cp-decide`.

**A deferred ask whose merge already happened is closed, not asked (cp-p1sh).**
A deferral had exactly one exit — CI finishing — so a PR that merged *while its
row was deferred* still raised the row afterwards, asking the operator to
approve a merge whose commit already existed (cp-rud / PR #69, cp-n1a / PR #70,
both withdrawn by hand). Since `cp_integrate` merges on repo-derived authority
without consuming an operator turn, that is the ordinary path, not an edge case.
The gate now reads one **local** fact first, before any fact that needs a clone
or the network: the job's merge receipt (`state/runs/<job-id>/merge.json`), which
is written only for a PR `gh pr view` itself reported as `MERGED`
(`src/merges.ts`), so it is an observation rather than a claim and costs the
render path no network call. On that evidence the verdict is `resolved` /
`already_merged` and the row is moved to `withdrawn` — the state that already
means "this decision is no longer needed" — with the reason kept on the row in
`deferred_reason` so the disposition is readable afterwards. Nothing is deleted,
no answer is invented on a human's behalf, and it is reported once under the
table and then gone, because a closed row is not re-rendered.

The scoping is the same discipline as the two rules above. The match is
structural — PR number against the receipt's PR number (its `pr_number`, or the
number in its `pr_url`), never prose — so a receipt for another PR resolves
nothing. Two absences are deliberate: a row that names no PR is resolved by its
own job's receipt, and a receipt that names no PR number still resolves a row
that names one, because the receipt was looked up *by that row's job id* and is
this job's merge either way. **A settled row is never closed by this cause:** the
gate runs only for a row that does not exist yet or is `deferred`, and the
transition itself refuses anything that is not `deferred`/`open`, so a recorded
answer (or a human's withdrawal) survives a re-declaration of the same decision
untouched. **Absence of a receipt is not evidence:** no
receipt, an unreadable one or a contract-violating one all fall straight through
to the CI rule, so an unreadable merge state is never read as "merged", genuinely
unfinished CI still defers and red CI still raises no ask at all. Only a row that
is `deferred` (or a merge ask being declared for the first time) is ever touched:
an answered row, another deferred row, a `job_gone` row and an
authorization-derived projection are all left exactly as they were.

**A stale base is deliberately NOT gated here.** The parent also verifies, before
merging, that a branch is not built on a superseded base, and both conditions
caused the repeat prompts this rule came from. It is excluded on purpose, and
the reason is asymmetry: CI is a wait nobody can shorten, so asking during it
wastes the operator's answer, while a stale base is fixed by a rebase the parent
can order on its own without asking anybody. Deferring on a stale base would
make the ask wait on work the parent has not started yet. A rebase also moves
the head, which re-enters *this* gate through the front door, so the CI rule
already covers the dangerous half of it. If the repeat prompts persist for
base-staleness alone, that is a separate change with its own issue.

### An answer wakes the parent

Recording an answer is not delivering one. The operator answered an item through
`/cp-decide`, `state/awaiting.json` held the id, the type, the answer and the
timestamp — and the parent's turn was never invoked, so the work that decision
unblocked simply sat there. That is the same defect as an envelope that reaches
nobody, and it gets the same fix, not a poll.

**An answer is a message.** Every *newly recorded* answer reaches the parent as
a `cp-answered` custom message carrying the id, type, optional `job_id`, and
answer text — enough to act on without re-reading a file, and never a body.
Before the drain, the process calls `cpNext` exactly once, including its
ordinary dropped-dependency escalation side effect. `wait`, `no_mandate` and
`draining` send with `triggerTurn: false`; `dispatch`, `pipeline`, `paused` and
`mission_end` retain the triggering follow-up. The recommendation travels in
the message so the parent acts on it without calling `cp_next` a second time
for that wake-up. Quiet delivery still runs `confirmAnsweredArrival` on
observed arrival and never counts toward the unseen-notice nudge. A failed
next-action read or send leaves the answer queued for the next drain.

**Every source, not just the one that broke.** The sink is injected into the two
writers, so there is still exactly one writer per decision and no new one:

| source | writer | wake-up |
|---|---|---|
| declared row (`cp_status_block`, `/cp-decide`) | `AwaitingStore.answer` | `cp-answered` |
| derived approval (held research, no PR) | `AwaitingStore.answerResolved` | `cp-answered` |
| checkpoint authorization (`/cp-authorize`, `/cp-decline`, `/cp-decide approve`, the authorizer dialog) | `CheckpointStore.decide` | `cp-answered` |
| escalation (`cp_decide <es-id>`, `/cp-awaiting`, mandate auto-close) | `EscalationStore.answer` | `cp-answered` (id `es-…`; a linked checkpoint or awaiting row reports instead) |

**Queue first, deliver second** ([`src/answered.ts`](../src/answered.ts)). The
answer is already on disk when the sink runs; the sink appends it to
`state/answered.json` `pending`, and delivery is a *drain* the live parent
performs on three triggers it already has — the answer itself, `session_start`,
and the widget tick. Nothing polls. A send that throws leaves the queue intact
and is retried on the next drain, so an answer given with no parent attached (a
headless `/cp-authorize`) is delivered late rather than lost.

**Sent is not delivered (cp-nx7).** `pi.sendMessage` queues a `followUp` that pi
hands to the parent on some later turn — minutes later, when the fleet is
producing wake-ups faster than the parent takes turns. Stamping `delivered_at`
at that hand-off made a four-and-a-half-minute lag read as an instant delivery,
and made a message that never arrived indistinguishable from one that did. So
delivery has two steps and only the second writes `delivered`:

- `drain(send)` sends every **due** answer, coalesced into one message with
  every due id present — never one message per answer — and records the
  emission. Nothing is marked delivered.
- `confirmDelivered(ids)` is called by whoever **observed** the message land in
  the parent's context (the extension's `message_start` and `context` hooks, or
  the persisted session branch for explicitly quiet delivery), reading the ids
  back off the message with `answeredIdsFromMessage`. That is
  the evidence, and it is the only thing that stamps `delivered_at`.

An answer whose wake-up is not observed stays `pending` and is sent again once
`ANSWERED_DELIVERY_RETRY_SECONDS` (120) have passed. **Losing an answer is worse
than repeating one**, so the retry exists and the notice tells the parent to
check the fleet before acting — a late wake-up may describe something already
done. `AnsweredOutbox.stats()` exposes queue depth, in-flight count, emissions
and oldest-pending age, so lag is a fact rather than an inference. *In flight*
means emitted **and still inside its retry window**: an emitted answer whose
window has expired is due again, and due is not in flight.

#### One answer, one delivery

A repeat is a defect, not a feature. One merge authorization
(`aw-checkpoint-cp-ehsc.merge-f7b8769f0606`) was delivered to the parent **three
times**, each copy reading as fresh news and each saying "approved means
dispatch it"; by the third the PR was merged, the receipt written, the head
deleted and the job closed. Nothing bad happened only because
`cp_integrate` is idempotent — a replayed authorization for a deploy, a
dispatch or any non-idempotent step would have been executed once per copy.
Two independent defects produced it:

- **The arrival evidence could not name the id.** When a message reaches the
  parent without its `details`, `answeredIdsFromMessage` falls back to reading
  ids out of the notice text — and its pattern stopped at the first `.`. Every
  scoped checkpoint row (`aw-checkpoint-<job-id>.diff`,
  `aw-checkpoint-<job-id>.merge-<head>`) was therefore **unconfirmable**: it was
  read as its unscoped prefix, matched nothing pending, stayed `pending`, and
  was re-emitted every retry window for as long as the session lived. An
  arrival observer that cannot recognise an id is an outbox that never stops
  repeating it.
- **A drain re-sent everything pending whenever anything was due.** Two answers
  three seconds apart meant the first went out again inside its own retry
  window, bundled with the second. A window that is ignored whenever something
  else is due is not a window. Only *due* answers are emitted now.

**The emission is recorded before the message is emitted**, on disk
(`sends: [{id, sent_at, attempts}]` in `state/answered.json`), not in memory
afterwards. So a crash between the record and the transport costs **at most one
repeat** (the record is there, the answer is still pending, the window applies)
and a restart no longer re-emits what a dying session had already emitted. A
`send` that *throws* is observed non-delivery, so that record is rolled back and
the answer is due again immediately — the honest degradation for "there is no
live parent right now". The rollback is **per id, never a whole-array restore**:
`send` is arbitrary caller code and the extension's own drain is re-entrant
through `onAnswered`, so undoing a snapshot of the array would erase an emission
this drain never made. Each id goes back to exactly the entry it had, or to
nothing — and a restored entry is always an expired one, because an entry inside
its window would not have been drained. An answer that was never emitted at all
has no record, which reads as due: under-delivery is not reintroduced, and the
fail-safe direction is preserved at every step. The `sends` key is optional in
the schema, so an outbox written before cp-5mgg reads as "never emitted" and its
answers go out on the first drain.

#### A dead session's reservation is not this session's

That emission record is a **reservation**, and a reservation only means
something while the process that made it is still there to be woken. An answer
emitted by a parent that then died was handed to `pi.sendMessage` as a
`followUp` into a context that will never take another turn — so the successor
session inherited the reservation, left the answer alone, and the operator's
`/cp-decide` answer sat undelivered until `ANSWERED_DELIVERY_RETRY_SECONDS`
(120s) expired and a widget tick resent it. The answer was never lost (it was on
disk before anything was sent); the *wake-up* was two minutes late, and the
parent read as stuck.

So an emission records **who made it**: `sends: [{id, sent_at, attempts,
owner}]`, where `owner` is the emitting process (its pid plus a per-process
nonce, because pids are reused). Dueness is then a question about ownership as
well as time — an answer is due when nothing has been emitted for it, when its
last emission was made by **another** process, or when its own process's
emission is older than the window. The reclaim needs no new trigger and no new
state: it happens at the first drain a new parent performs, which is
`session_start`, so a restart replays immediately.

**One owner per process, not per module instance.** The token is anchored on
`globalThis` (`Symbol.for("pi-command-post.answered.owner")`), because the
property it has to hold is about the *process*: a second instance of
`src/answered.ts` in one process — a differently-specified import, a `?query`
suffix, two copies on disk — would otherwise mint a second nonce, and each half
would read the other's in-flight emission as a dead session's and re-emit it
inside the retry window. That is the cp-5mgg duplicate, reintroduced by the
fix's own mechanism, so it is pinned by a test that imports the module twice.

Everything the two earlier fixes established is preserved, and each for its own
reason:

- **The answer is durable either way.** `enqueue` runs after the real writer
  (`AwaitingStore.answerResolved`, `CheckpointStore.decide`) has recorded the
  decision, so a crash at any point costs a wake-up's timing, never a decision.
- **Acknowledged is acknowledged.** Only observed arrival stamps `delivered`,
  and a delivered answer is not `pending` — so no reclaim can reach it, and
  `enqueue` still refuses its id. Exactly-once by id survives the restart.
- **Within one session the window still bounds repeats** (cp-5mgg): the owner
  is the *process*, not the session file, so a second `session_start` in one
  process (a reload, a re-entrant lock acquisition) keeps its own reservations
  and cannot emit twice. What is reclaimed is only a record no live process owns.
- **Authorizations keep their single writer.** Nothing here decides anything:
  the reclaim changes when a `cp-answered` message is emitted, never what it
  says, who may answer, or what an answer authorizes.
- **Staleness is unchanged.** `cp-answered` is still never withheld for the
  answer, and a replayed copy carrying only already-delivered ids is still
  rewritten as a replay notice by `reviewWakeups` — the defence below, which a
  faster replay does not weaken. Durable wake-ups (`cp-death`/`cp-bound`/
  `cp-recovery`) have the same defence, keyed on `details.durable_id` (cp-ze1t).
- **An unowned record reads as somebody else's**, so an outbox written before
  this field is reclaimed once on the first drain after the upgrade. Under-
  delivery is the failure this module exists to prevent; that is the direction
  every unknown resolves in.

#### Only the home's owner consumes the outbox

The reclaim above answers "whose reservation is this?" with the emitting
process. The same question has a second half: **which session may consume the
outbox at all?** One parent per home is already a contract
(`state/parent.lock`), and the answered outbox is fleet state like any other, so
its consuming surfaces are gated on holding that lock:

- `CommandPost.drainAnswered` — every trigger the extension has (the answer
  itself, `session_start`, the widget tick) and every manual or slash path that
  reaches them (`/cp-decide`, `/cp-authorize`, `/cp-decline`, a headless
  re-entry's writers).
- `CommandPost.confirmAnswered` — the arrival observer on `message_start` and
  `context`, plus `confirmAnsweredArrival` on persisted quiet messages.

A session whose `acquireParentLock` was **refused** therefore reserves nothing,
emits nothing and acknowledges nothing: it cannot burn a reservation on a
context the real parent will never see, and it cannot stamp `delivered` for a
wake-up that landed in its own transcript instead of the owner's. Both surfaces
return empty and mutate not one byte, which is the fail-closed direction — the
answer stays queued for whoever does own the home.

**Recording is not consuming, and is deliberately not gated.** `enqueue` runs
after the real writer has already recorded a human's decision, and a headless
`/cp-authorize` in a `pi -p` re-entry (which by definition does not hold the
lock) must still queue its answer durably — that is the whole reason this is an
outbox and not a callback. Single-writer authorization, exactly-once by id and
the staleness guards are untouched: this gate only decides *who drains*.

The check is the lock **file**, read per call (`holdsParentLock`), not a
variable set at startup: a lock reclaimed under a still-running session flips
the answer immediately, and unreadable or absent both read as "not ours".

#### Who owns the parent's "working…" row

The operator-facing half of the same report — "the session looked busy" — is a
surface **this package does not own**, and the ownership is worth stating
exactly rather than assuming.

- **pi owns it.** The busy row is a status indicator in pi's interactive mode
  (`dist/modes/interactive/interactive-mode.js`): shown on `turn_start` when
  `workingVisible`, re-shown while `session.isStreaming`, cleared on
  `agent_end`. It follows the parent's own agent run and nothing else.
- **The only extension handles on it** are `ctx.ui.setWorkingVisible`,
  `ctx.ui.setWorkingMessage` and `ctx.ui.setWorkingIndicator` (plus
  `ctx.ui.setStatus` for the footer). The command post calls `ctx.ui.setWorkingVisible`
  **only** from `applyPromptWorking` on the coalesced `ui_prompt_start` /
  `ui_prompt_end` span: hide the row while an extension prompt is up, restore it
  when the span ends. It still does not call `setWorkingMessage` /
  `setWorkingIndicator` / `setStatus`. The row still follows pi's turn; this
  write only hides it while pi reports `reason: "ui_prompt"`. A session that
  never opens a prompt still issues no `setWorking*` request — asserted at the
  production boundary in `tests/e2e/answered-restart.test.ts`. It reads
  `ctx.isIdle()` in exactly one place (deferring an answer card until the parent
  is not streaming), which is a read and never a write.
- **Nothing rendered reads this outbox.** `/status` and the widget derive
  `working` from an **alive worker with a `working` run phase**
  (`assembleStatus`, whose `StatusFacts` contain no outbox at all), and the one
  in-flight number this home computes, `AnsweredOutbox.stats()`, is now
  per-parent by the ownership rule above.

So an inherited reservation could never *paint* a parent as busy. What it did
was the opposite: leave a parent **idle** with an answer waiting, which is what
"it looked stuck" describes. The reconciliation available here is therefore the
turn itself, and that is what the boundary test asserts: on a home holding a
dead parent's reservation, a real pi session emits the wake-up on its first
drain, pi takes an actual turn on it (a model request is made) and the arrival
observer stamps it `delivered` — all well inside the 120s window, so a
regression fails the test by waiting the window out.

**The last line of defence is at delivery, not at send.** `reviewWakeups`
(§[Wake-up staleness](#wake-up-staleness)) recognises a `cp-answered`
message carrying **only** ids an earlier `cp-answered` in the same context
already carried, and replaces it with a replay notice that names them and drops
the instruction to act. That is a property of the conversation, so it needs no
cache and cannot outlive the delivery it describes; a first copy is never
touched, and a copy carrying any unseen id travels whole. "`cp-answered` is
never suppressed" is about the *answer*, which is still true: what is withheld
is only the second and third instruction to act on a decision already acted on.

**This and [Wake-up staleness](#wake-up-staleness) are orthogonal, and
they compose in that order.** cp-nx7 owns *when a message counts as delivered*
(on observed arrival, never at enqueue) and cp-p6m owns *what a message is
allowed to say* (a stamp, re-checked against disk at send and again in the
`context` hook). So: nothing in the staleness path marks anything delivered,
nothing in it drops an id out of a coalesced batch, and `details.answered` — the
arrival evidence — travels untouched beside `details.cp_wakeup`. The shared
`context` hook confirms arrival from the messages **as they arrived**, before
any review can rewrite one. And `cp-answered` is the one kind staleness never
withholds, precisely because the failure mode on this path is a lost decision.

**Exactly once, by id.** `delivered` is persisted, which is what stops a restart
replaying yesterday's answers as fresh wake-ups — deliberately the opposite of
`WedgedWatch`'s in-memory memory, because a still-wedged call is news again to a
fresh session and an answer that already woke somebody is history. Since cp-5mgg
"in flight" is persisted too, for the same reason: an emission a dying session
made is still an emission, and a restart that forgets it is a restart that
repeats it. Both writers report only an answer they actually recorded (an
idempotent repeat returns early), and `enqueue` refuses an id that is already
pending or delivered: answering twice never wakes twice.

**Self-answers do not echo.** `cp_decide` records an operator-quoted answer inside
the parent's own turn. When `answered_by` is exactly `operator-quote` or exactly
`operator-delegated` (`isSelfAnswered`, `src/answered.ts`), the writer records it
as always but `CommandPost.#recordAnswered` neither enqueues it nor fires
`onAnswered`: the parent that made the call needs no `cp-answered` turn to learn
it. **`mandate:<id>` still wakes**, as does every
other `answered_by`: a mandate auto-decision (`#tryMandate` → `autoDecideCheckpoint`)
can run outside a parent turn when a gate or review lands, so suppressing it could
strand a dispatch or merge. The one exception is marked explicitly at its call site,
never inferred from `answered_by`: `cp_next` auto-closing its **own clean mission
end** (`src/next.ts`) answers with `selfAnswered: true` on `EscalationStore.answer`,
and `#recordAnswered` honours that sink option like a self-answer — that close runs
only inside the parent's `cp_next` call, whose result already reports "answered close
… grant revoked", so its echo was a duplicate parent turn. A messy mission end stays
open for a human and wakes when answered. The escalation, awaiting and checkpoint
records (answer, `answered_by`, basis, the revoke) are untouched; a suppressed answer
queues nothing, so a restart replays nothing, while a queued one is replayed as
before (`tests/e2e/decisions-p10f.test.ts`).

**Skip still writes nothing and wakes nobody.** It never reaches a writer, so
there is nothing to queue — `state/answered.json` may not even exist afterwards.
Free text on an authorization stays a note, never a verdict, and a note is not an
answer, so it is not a wake-up either.

### The decide overlay is retired

`/cp-decide`, `/cp-authorize` and `/cp-decline`, the questionnaire overlay, the
`agent_settled` auto-open, the model-suggested answers and their session snooze
are gone. The `agent_settled` hook only refreshes the live context. What stays:

- `/cp-awaiting` is the read-only listing (`formatDecideListing`), and
  `cp_decide` is the one answering path, with a mandate or a verbatim operator
  quote as its basis.
- `CheckpointStore.decide` is still the single writer of an authorization, a
  skip writes nothing, and free text on an authorization is never a verdict.
- `HumanPrompt` and `applyPromptWorking` still hide pi's "working…" row while an
  extension prompt is up.

Older sections and `docs/tui-verification/` notes that describe the overlay, its
latch, the suggestion cache or the auto-open record history, not behaviour.

### The decision details pane

An Awaiting-you row carries three bounded strings — `decision`, `why`, `blocks` —
and nothing else, so a decision that exists *because* a review found three
issues was put to the operator with none of them on screen. The findings were on
disk the whole time (`state/runs/<job-id>/review-<n>.json`); the only way to read
them was to leave the dialog. [`src/decision-context.ts`](../src/decision-context.ts)
is the projection that closes that gap, and
`CommandPost.decisionContext(item)` is the one call site every surface uses.

**What it may read is a closed list**, and it is what this home itself wrote:
the newest diff-review verdict, the newest plan-gate verdict, the row's own
pending checkpoint, and the CI watcher's last observation of the branch head
(`state/ci-watch.json` — files only, because this runs on a render path and no
network call belongs there). It reads **no artifact body, no diff, no task file
and no run log**: there is no path function for one in the module, and a test
asserts that by reading its source, the same way `src/suggest.ts` closes its
input type.

**Every line is tied to the job, the head and the attempt it describes.**
Evidence for another job is dropped outright. A review verdict whose `head_sha`
is not the branch's current pushed head is rendered as **stale**, naming both
shas, and contributes **no findings** — a review of a superseded diff says
nothing about the commit that would merge, which is the same rule §The merge ask
applies to CI. A `merge` authorization scoped to another commit is stale for the
same reason (a force-push voids it), and a checkpoint that is already answered is
not a current question. Every finding carries its attempt (`review-3`), because
"the reviewer said this" is only useful with "in which round".

**No observed head means nothing is current** (PR #151, finding 1). The anchor
is the head the CI watch recorded for this job, and a head this home never
observed is not a weaker fact than a superseded one — it is **no** fact. So with
no head on file, the review verdict, the gate verdict and a `merge`
authorization's scope are all **untied**: each is *named*, with its finding count
and `/watch <job-id>`, and none of it is rendered as describing the state the
operator is being asked about. The recommendation says exactly that rather than
reading a verdict nobody can place. The consequence is deliberate and worth
stating: a research row whose job has no branch (so no head) shows its gate's
findings as a **count and a pointer**, not as current findings — the pane would
otherwise assert currency it cannot prove.

**Bounded and redacted.** Each line is whitespace-collapsed, passed through
`redactSecrets` (`src/decision-context.ts`) and clipped to
`DECISION_CONTEXT_LINE_MAX_CHARS`; the pane is capped at
`DECISION_CONTEXT_MAX_LINES`. Order **is** priority — header, findings
(up to `DECISION_CONTEXT_MAX_FINDINGS`), recommendation, then the verdict
headers, checkpoint text, CI line and stale notes — and **whatever the budget
cuts is always announced, inside the budget**: one truncation, one
`+N more line(s) — /watch <job-id>` marker in the last slot, plus
`+N more finding(s)` when the finding cap itself bites. A budget of zero renders
nothing at all rather than a claim nobody can check. (The earlier shape had a
hole at "no room left for the tail", where lines were dropped with nothing said
— PR #151, finding 3.)

**The recommendation is a reading, never a decision.** It is one line, always
prefixed with `DECISION_CONTEXT_RECOMMENDATION_LABEL` ("recommendation (not a
decision, nothing is preselected):"), it is derived mechanically from the
verdicts and the counts rather than generated, and it lives in the **question**,
never in the option list. That is the load-bearing half: a recommendation that
could be selected would be a preselected authorization, and the option list is
byte-identical with and without a pane — so what a stray Enter lands on cannot
move because evidence appeared.

**Nothing else about answering moves.** Skip is still no answer; free text is
still free text and still a note on an authorization row; `CheckpointStore.decide`
is still the single writer; keyboard, focus and scrolling are untouched because
only the question body grew. The plain-prompt fallback shows the same pane
indented under its row and names where the rest lives (`/watch <job-id>`,
`/cp-plan <job-id>`), so a headless `/cp-decide` is not a blinder.

**Real-TUI verification: done, and it found the row-budget defect above.** The
record — how the TUI was driven, the frames it rendered at 100×40 and 40×24
before and after the fix, and what each checklist line rests on — is
[`docs/tui-verification/pi-command-post-4mn.md`](tui-verification/pi-command-post-4mn.md).
What was observed on a real pi 0.85.0 TUI with the real overlay: the pane in the
question with every finding numbered, the credential shape redacted to `•••` on
screen, the labelled recommendation, the answer rows unchanged with the cursor on
the first one, **Kitty-encoded Enter (`CSI 13 u`) selecting a row** and writing
through `CheckpointStore.decide`, a second Enter re-triggering nothing, and Esc
leaving the checkpoint pending with no `state/awaiting.json` written at all. Not
covered: a real emulator's own Kitty negotiation (this was pi's, over an `expect`
pty), mouse selection, a resize while the overlay is open, and the
`agent_settled` auto-open surface.

## Web Push

When something needs the operator, their phone or desktop gets a Web Push notification (Pier 1.1; implemented
from RFC 8030/8188/8291/8292, no Pier code). This section is the **push service**: the parent side. The
dashboard half (subscribe control, service worker, Home Screen manifest) is §Web Push: the dashboard below.

**What pushes, once per id.** Only a real ask card the operator must act on, and only the operator can (`PUSH_RULE` in
[`src/push/sweep.ts`](../src/push/sweep.ts), shown by `/doctor` as a second `[push]` line). What the main session decides
under delegation never pushes — not a mandate completing (`mission_end`), `risk_high_irreversible`, `budget_exhausted`,
`merge_refused`, `plan_approval` or `conflicting_acceptance` — and neither does a merge ask (an Awaiting-you row) or a
pending `final_fix` checkpoint directly: when any of them really needs the human, the main session opens an operator ask
card for it and only that ask pushes. The sweep's only push:

- a new **open operator ask** in `state/operator/asks.jsonl` (`cp_parent ask`; the dashboard's Awaiting you card): the ask id is the key, the
  ask's question the headline and its own `project` the project tag. An ask is pushed whatever its `source_escalation`;
  no escalation record, legacy ledger record included, ever stands for it.

Everything else never pushes: routine wakes, answer cards, CI wakes, checkpoints, and every escalation, `service_health`
included. A ledger record for a `mandate`, `risk_high_irreversible`, `budget_exhausted`, `merge_refused`, `service_health`,
`merge_ask` or `checkpoint` item written before this rule is no longer a candidate, so a still-pending one is `skipped`
("no longer open before delivery"), never sent. A ledger swept before the earlier rule change (no `rule_baseline_at`) is
baselined as before: `skipped` ("open before the push rule changed").

**No health, downtime or recovery push** (cp-daemon v1 P3 pushed them; removed). cp-health
([`src/service/health.ts`](../src/service/health.ts), run by cp-daemon every 5 min) only records each check in
`state/health.json` (failing, its key, since when, recovered); it reads no push key or subscription and sends nothing,
not when a check starts failing, not per updater failure, not on recovery. **Downtime exception: none.** There used to
be one — the sweep pushed a `service_health` escalation and the watchdog pushed its own failures and recoveries, because
a failing service could leave no session up to open an ask; both pushes are removed, the records stay. The same failure
is on its dashboard paths: `/api/overview`'s `services.health.failing` (immediately) and after 900 s the
`service_health` escalation above (relayed to the operator session). When it needs the human, the main session opens an ask card, which pushes like any
other.

**The `relay` check** (cp-6fyl PR2, the last line of defense for parent→operator delivery; independent of the parent and
the operator session). It reads the host's `state/operator/relay-outbox.json`, the operator's
`state/operator/relay-acks.jsonl`, the open escalations and the open asks, and fails in two cases: a relay unacked and
not discarded for `RELAY_UNSEEN_SECONDS` (600 s; key `relay:<oldest id>`), or an open escalation older than
`ESCALATION_UNSEEN_SECONDS` (1200 s: the 600 s backstop plus one alarm window) that no ack, discard or open ask accounts
for (key `escalation:<es-id>`). The detail is `<n> relay(s) unseen by the main session, oldest <id> <m> min (<kind>)`; with
no live ack-capable operator session (no `consumer` line newer than the relay, and no live consumer pid — an old bridge
writes none) it adds `— no ack-capable operator session; relaunch it (dashboard: Restart session)`. A missing outbox is no
signal (`skip`); an unreadable file fails with key `unreadable`, never reads as empty; an outbox above its cap fails as
`over-cap`. A `relay:<id>` failure records `since` as that relay's `queued_at` (N16), so its `service_health` escalation
is due on the run that first sees it rather than a further alert window later; cp-health's `state/daemon.log` line names
every failing check with its key and detail (`healthSummary`), not just the check. Like every check it records one key per failure and the recovery, and pushes nothing. `/api/overview` carries `delivery`
(`availability`, `unseen`, `oldest_id`, `oldest_kind`, `oldest_age_seconds`, `consumer_seen_at`, `alarm`; counts are null when a
file is unreadable, never 0) and `services.health.failing[].since`. No new
endpoint; both fields extend the existing authenticated `/api/overview`.

**A sweep of the durable records, not a hook in the raise path.** `runPushSweep` runs every
`PUSH_TICK_MS` (15 s, plus one catch-up pass at `session_start`) only while this session holds the parent
lock, never overlapping ([`extensions/command-post/push-tick.ts`](../extensions/command-post/push-tick.ts)).
It reads `state/operator/asks.jsonl` fresh, so an ask opened through a fresh store, or a
crash between a raise and its push, loses nothing — the record is the queue. `EscalationStore`,
`AwaitingStore` and every raise path are untouched, and every error is caught into one stderr line: a push
outage delays nothing in the fleet. Latency is at most one tick plus the push service.

**The ledger is `state/push-deliveries.json`** ([`src/push/deliveries.ts`](../src/push/deliveries.ts)),
single-writer, typebox-validated before every write, refused by name when invalid (nothing is sent then).
One record per `source` (`escalation` | `ask`; `mandate`, `merge_ask` and `checkpoint` are read from old ledgers, never written) + `id`: `status` `pending` | `sent` | `failed` |
`skipped`, `attempts`, `delivered`, the subscription ids still owed (`targets`), `next_attempt_at`,
`last_error` (≤ 300 chars), `created_at`, `settled_at`. **No payload is stored.** The first sweep after push
is set up writes the baseline: everything already open is `skipped` ("open before push was enabled").
A new item with no subscribed device is `skipped` ("no subscribed device"), so a later subscriber gets no
backlog; an item that stops being open before its attempt is `skipped` too. Pending records, records still
open and the newest 200 settled ones are kept.

**Delivery and failure.** At most `PUSH_MAX_RECORDS_PER_SWEEP` (10) records per sweep, sent to every
target in parallel with a fresh salt and sender key per message and a 10 s timeout. 2xx is delivered;
**404/410 delete that device's subscription file**; 429, 5xx, a network error or a timeout retries that
device after 30, 60, 120 and 240 s and the record is `failed` after `PUSH_MAX_ATTEMPTS` (5); any other
status fails that device without retry. An endpoint off the push-service allowlist
(`PUSH_SERVICE_HOST_SUFFIXES`: `fcm.googleapis.com`, `*.push.services.mozilla.com`, `*.push.apple.com`,
`*.notify.windows.com`) is rejected and never fetched, and no redirect is followed. Every non-delivery is
one stderr line `push <id> → <subscription id first 8>: <gone|retry|rejected> (<reason>)` and a ledger
entry; `/doctor` warns on pushes undelivered in the last 24 h. No line, finding or ledger entry carries an
endpoint, a key or a payload.

**Payload** (`pushPayload`): exactly `{"project", "kind", "headline"}` — the project tag as the bridge
computes it (≤ 80 chars, `project unknown` when none; an operator ask's own `project`), the kind —
always `decision needed` — and the headline whitespace-collapsed and clipped to 100 characters. Never options,
evidence paths, plans, ids or artifact text. It is encrypted per RFC 8291 (`aes128gcm`, one 4096-byte
record) and signed per RFC 8292 (ES256 VAPID JWT for the push service's origin, 12 h) with `node:crypto`
only ([`src/push/webpush.ts`](../src/push/webpush.ts)); no dependency.

**Files** (home-local, never committed):

| File | Written by | Read by |
|---|---|---|
| `data/push/config.json` | `npm run push:init` | the sweep, `/doctor`, the viewer: origin, subject, VAPID public key |
| `data/push/vapid.key` (0600) | `npm run push:init`, once, never overwritten | the sweep only; never printed, logged or quoted |
| `data/push/subscriptions/<sha256(endpoint)[0:32]>.json` (0600) | the dashboard; the sweep deletes on 404/410 | the sweep, `/doctor` |
| `state/push-deliveries.json` | the sweep (parent-lock holder) | `/doctor` |
| `state/health.json` | cp-health (run by cp-daemon, its only writer) | `/doctor` `service.health`, `/api/overview`, the parent's `service-alert-tick` |

One file per device, so two processes (the viewer adding, the parent deleting) never read-modify-write the
same file.

**Set up once.** The Push API needs a secure context. The dashboard's HTTPS origin is served by
infrastructure the operator runs outside this repository (for this home: `https://cp.example.com` through a
private Traefik proxy to the viewer), with TLS terminated there, not in the viewer. Then:
`npm run push:init -- --origin https://<dashboard host>` (optional `--home`, `--subject mailto:<address>`;
the origin must be `https:` with no path) and restart the parent at a quiet point so the tick loads.
`/doctor` then shows `[push] web push for <origin>: <n> subscribed device(s)`. **Off switch:** remove
`data/push/config.json`; the sweep does nothing and says nothing, and the subscription route answers 409.

### Web Push: the dashboard

More → **Notifications** is the only way a device subscribes ([`viewer-app/push.ts`](../viewer-app/push.ts),
[`viewer-app/components/PushControl.tsx`](../viewer-app/components/PushControl.tsx)); its switch turns push on or
off. Turning on asks the browser
for permission, registers `/sw.js`, subscribes with the VAPID public key from `/api/push` and stores the
subscription; a refused store unsubscribes the browser again. Turning off deletes it on the home, then in the
browser (a failed delete still unsubscribes; the home drops it on its next push with 410). The control
never offers the switch where it cannot work, and says why: no HTTPS (with a link to the configured origin),
iPhone/iPad outside a Home Screen app (Share → Add to Home Screen; the switch only when `navigator.standalone`
or `display-mode: standalone`), no Web Push, push not set up, or notifications blocked.

**Home Screen install** (iOS delivers Web Push only there): a same-origin `/manifest.webmanifest`
(`display: standalone`, `start_url: /#awaiting`, palette `--background` for theme and background), icons at
192 and 512 px plus a 180 px `/apple-touch-icon.png`, drawn from the Awaiting-you glyph in `--amber`
([`src/viewer/app-manifest.ts`](../src/viewer/app-manifest.ts)).

**The service worker** ([`src/viewer/service-worker.ts`](../src/viewer/service-worker.ts)) shows
`[project] kind` with the headline as body — no actions, since the dashboard decides nothing — and a click
focuses a dashboard window on `/#awaiting`, or opens one.

**Its write route**, `POST|DELETE /api/push/subscription` ([`src/viewer/push-api.ts`](../src/viewer/push-api.ts)),
checks in order: push set up (409), `Origin` equal to `config.origin` or, on a loopback bind, the bind's own
`http://` origin (403), `Sec-Fetch-Site` same-origin when sent (403), `application/json` (415), ≤ 4 KiB
(413), a valid `https:` subscription on the push-service allowlist (400), ≤ `PUSH_MAX_SUBSCRIPTIONS` (10)
devices (409). Only [`src/viewer/push-subscriptions.ts`](../src/viewer/push-subscriptions.ts) writes (one
0600 file per device, create+rename or unlink); a guard test pins that. `/api/push` returns the origin, the
public key, the device count and 24 h undelivered count and last error — never an endpoint, an auth secret or
the private key. APP_CSP gains exactly `worker-src 'self'; manifest-src 'self'`. The viewer's Host guard is
unchanged: the HTTPS proxy sends the bind address as Host (`passHostHeader = false`), and only `Origin`
names the public origin.

## Dashboard control

The operator steers its own running operator (main) session from the dashboard's Sessions → Operator ↔ you →
**Full transcript** (cp-dashboard-operator-control). **This is a risk:high surface**: remote input into an agent
session that has a shell. It is **on by default** wherever the viewer runs with `--require-tailnet`
(`bin/cp-operator` always passes it — the service viewer binds the address cp-install pinned (`CP_VIEWER_HOST`) or
the Tailscale address; whoever can reach it holds these controls, so the installer accepts only Tailscale, private
or loopback addresses of the machine, and `cp-view --require-tailnet` refuses a wildcard, public or non-IP host)
and an operator session is serving it; the only switch is the opt-out
`data/dashboard-control.json` with exactly `{"enabled": false}` (any other content is invalid and refuses, fail
closed). `/doctor` prints one `[dashboard-control]` line: `on` or `off`, and why, and whether an operator session
serves it. Access is the dashboard's own: the HTTPS origin is reachable only from the operator's tailnet devices,
so there is no login, identity or device allowlist (operator addendum, 2026-09-27).

**Viewer Host guard (`viewer.strict_host`, default off).** The local viewer serves any `Host` (a missing one too), so a
port-forwarding proxy that passes its own name (Coder's `https://8766--…/`) reaches the dashboard and its controls.
The control routes then also accept an `http(s)` `Origin` naming the request's own `Host`; every other control guard
stands, and device pairing and revoke (`src/viewer/devices-api.ts`) stay pinned to the bind or configured origin. The
cost is DNS rebinding: a page whose name resolves to this bind is same-origin with itself. `data/viewer.json`
`{"strict_host": true}` (Settings → Dashboard address) restores the old guard — Host must equal the bind address (421) and Origin
the configured list only — read per request, no restart; an invalid file fails closed (strict) and `/doctor` warns.
`/doctor` prints one `[viewer-host]` line either way. The remote listener keeps its own Host gate (Remote gate below).

**Board links (`viewer.public_url`, `src/viewer/board-link.ts`).** One resolver builds every served board's link — the
`delivery: board` receipt and wake-up line intake writes, and `responseReportUrl` (`cp_parent answer`, research answer
cards, schedule results) — in this order: (0) `data/viewer.json` `boards_public_url`, the boards-only listener's public
origin (validated like `public_url` but on its own: a bad one voids only this step, never `public_url`, and the reverse);
(1) the running tunnel origin when `wantedListener` holds for its config;
(2) `viewer.public_url`; (3) an explicit viewer host, `CP_VIEWER_HOST` or `data/daemon.json` `viewer_host`, loopback
included because it was configured; (4) the tailnet IPv4 (`tailscale ip -4`); (5) otherwise the relative
`/boards/<slug>/` plus one note naming the remedy (Settings → Dashboard address → Public URL, or `cp-install --viewer-host <ip>`),
in the wake-up, the receipt title and a report's reply text. There is no silent loopback guess (pi-command-post-1jz),
and an address is never a refusal: a board envelope whose `artifact_path` and `board.json` pass is always published and
recorded. `viewer.public_url` (`data/viewer.json` `public_url`) is an absolute `https://` or `http://` URL with no
userinfo, query or fragment; an optional path prefix is kept verbatim and trailing slashes are dropped when a link is
built. Anything else is refused with a reason; a hand-edited bad value voids only `public_url` (links skip the step
and `/doctor` warns), while `strict_host` is still read from the file and a bad one still fails closed. Deleting it
restores the order without it. It is read when a link is built (no restart) and only builds links: the bind address,
the Host and Origin guards, push and pairing ignore it.

**Boards listener (`boards_port`, opt-in, `src/viewer/boards-server.ts`).** With `data/daemon.json` `boards_port` (or
`CP_BOARDS_PORT`) set, and live after a Settings → Boards save (§Settings writes), the viewer opens a second listener
on `boards_host` (`CP_BOARDS_HOST`, an IP address, default
`127.0.0.1`; a wildcard or public address is allowed there, never for the dashboard). It answers only `GET`/`HEAD` of
`/boards/board.css`, `/boards/<slug>/…` and the bare-slug 308, through the same `resolveBoardFile` confinement under
`BOARD_CSP`; every other path and method is 404 under `BOARD_CSP`, and it never reaches the dashboard dispatcher, so no
API, stream, control, upload, device, pair, push or report route, and no cookie. It answers any Host and ignores
`viewer.strict_host`: it serves only static pages declared public, with no auth or write route, behind whatever name
the human picks. The `/boards/` list is served only with `boards_index: true` (`CP_BOARDS_INDEX=1`): titles, dates and
descriptions, HTML-escaped, never job ids. A port equal to the dashboard's, or a listen error, is logged and skipped,
and the dashboard keeps serving; `/doctor` `[boards]` states the bind address and warns on that clash. The dashboard
port keeps serving `/boards/` unchanged.

**Two ways in, one effect: a user message.** The composer's text, or one click on a decision card, is delivered
into the session with `pi.sendUserMessage` — exactly what the human could type at the CLI, and nothing more. Text
is literal (`expandPromptTemplates` is never set, so no slash command, template or skill), idle is a new prompt,
busy is the dashboard queue below (Send after this turn) or `deliverAs: "steer"` (Steer now), and Abort turn calls
`ctx.abort()`. A busy-time message whose frame names no `deliver` (not a click, a command or a channel message) is a
steer unless `data/operator.json` `busy_delivery` (Settings → Operator messages) is `"queue"` (any other value, or no file, is `steer`, read per
request); the `status` op reports it as `busy_delivery`, and the composer's Enter follows it (the ⋯ menu offers the
other way). The `status` op also reports `activity` `{tool, action?, since}` while a tool call the bridge saw start is
running (cleared at its end and at settle; the Claude CLI operator fires it for every allowed tool, its built-ins and
MCP tools included, and ends it when the tool's result reaches the session). It also reports
`reply` `{text, since}`: the busy session's current assistant text (last 16,000 chars), from pi's `message_update` (the
Claude CLI operator: SDK partial messages, `includePartialMessages`, never the native parent's), cleared at a tool
start, a new message and settle, never journaled; the `reply_watch` op keeps its connection, answering `{reply}` at
once and again on each change (the viewer's `/api/stream` relays it); the viewer passes `reply` on non-`?sends=0`
status reads only. `turn_since` is the busy turn's start: stamped at the first `agent_start` after a settle (a forced
continuation keeps it), cleared at settle, never journaled; unlike `reply` and `activity` it does not reset per tool. A click on option *Keep* of open ask `ask-abcd` sends `ask-abcd: Keep` (the reply the Awaiting
screen copies). Every injected message ends with one marker line, `[cp-dashboard dc-… — from the dashboard]`
(a click adds `; ask=<id>`), so the transcript shows it tagged `dashboard`. **A click is the human's answer, never
an authorization**: it never calls `cp_decide`, a `cp_parent` action or the parent host, and never writes
`state/operator/asks.jsonl`; the main session records it with `ask_answer` (verbatim) and relays it, by its
`cp_parent` guideline, and the card stays open until the ask journal says otherwise. Refused: a label that is not
an option (400), an answered or withdrawn ask (409), a second click on one ask within 10 minutes unless the
first failed (409).

**The dashboard queue (cp-y43c).** A composer message sent while the session is busy, or while an earlier one waits,
is held by the bridge, not handed to pi's `followUp` queue: `outcome queued` is journaled and the reply carries
`editable: true`. Each `agent_settled` (`settled()`, run from a macrotask so that pi's own settle-time turns start
first) hands over the oldest one — at most one per settled turn, FIFO —
as a prompt (a `followUp` if pi is busy again at that instant), journaling `injected` **before** pi is called. Until
that line, `POST /api/operator/queue` `{"op":"edit","id","text"}` / `{"op":"cancel","id"}` (session CSRF token,
409 offline) changes it, journaling `edited` / `outcome cancelled`; an edit's text is treated like a composer send
(ends trimmed, inner spaces and newlines kept). While a shifted message's images are prepared, before its claim, the
answer is 503 `{state:"handing"}` (try again); after the claim, 409 `{state:"sent", text}` names the text pi was given.
A held message keeps its request's `ask_id` through reload into the marker. The bridge reloads held ids (no
`injected` line) at `session_start`. **FIFO across the restart:** the offline inbox turn takes its place by the time of
its oldest line: older held messages go first, the inbox turn next, then newer ones, one per settled turn, and an idle
send waits behind them, as does any send while a handoff is unfinished (from the shift through image/file
preparation until that turn settles or fails). >24 h is `dropped`. Steers and decision-card clicks (`kind: answer`) never queue and may pass
held messages; a card's free-text reply is a message and queues with its `ask-…:` prefix.
**A handoff pi drops is re-handed once.** pi 1.1.0's `sendUserMessage` returns nothing and sends a refused prompt
(a turn started before pi took it, or compaction in progress) only to `emitError`. So when a turn settles while a
handoff is still unseen and pi holds no queued message, the bridge hands it over again as that turn's handoff
(a second `injected` line, reason `re-handed: …`); a second loss is `outcome failed` (`handed to the session twice,
never seen in its transcript`), never `injected` forever. This is not a double send: a handoff pi neither shows nor
holds when a turn settles never reached the model (the handoff runs from a macrotask, so pi never defers it past a settle).
**Guarantee: at most once, not exactly once.** The journal append and pi's acceptance cannot be one atomic step, so
the claim is written first: a crash between them, or a session ending before the transcript shows the message, leaves
it `dropped`/`failed`, visible, and never resent. `injected` means handed to pi, not applied; only the transcript
sighting (`delivered`) says it arrived. **No silent loss, no automatic double send** (addendum 2): the status
projection turns every such loss — the crash window, a session ended unseen, a held message past 24 h — into a
`failed` send carrying its original text (`Not confirmed: …` once `injected`, else `Not sent: …`); the dashboard
shows it with **Send again**, which queues a new message (fresh id) only on the operator's click. Only the operator's
own cancel removes a message without a failure. **Retention:** a lost send stays a visible failure for
`LOST_SEND_VISIBLE_MS` (7 days) after it was sent, which covers the 24 h expiry plus six days and matches the upload
sweep. Older losses stay `dropped` history, so an upgrade or a fresh browser does not resurface every past loss.

**Transport** ([`src/dashboard-control.ts`](../src/dashboard-control.ts), loaded by the cp-bridge extension): at
`session_start` the operator session binds `state/operator/dashboard.sock` (umask 077, then 0600; ≤ 107 bytes; a
live socket another session serves is a named refusal, a stale one is unlinked only when nothing answers) and
writes the 0600 record `state/operator/dashboard.json` (`pid`, `socket`, a fresh 32-byte socket `token` and CSRF
`csrf` per session start, and an optional `commit` — the version view's, below). Frames are NDJSON `{v, token, id, op, args}`; a wrong socket token closes the
connection. `session_shutdown` closes the socket and removes the record. No new network listener: with no
operator session there is no socket, and the dashboard says **session not running**.
Optional capability ops: `settings_get` and `settings_apply` answer only when the bridge spreads the `settings` port
(§Settings writes). An older bridge answers `unknown op`, and the viewer maps that to 409 unsupported, as for restart.
They write no `dashboard.jsonl` line; their record is `data/settings-audit.jsonl`.

**Version view** ([`src/viewer/version-view.ts`](../src/viewer/version-view.ts), cp-kz20). `GET /api/version` (GET
only, Host-bound like every viewer route; no write route), the cp-bridge footer status `cp-version` and `/cp-version`'s
third line read one function, `readVersion`. Three layers: the checkout's HEAD against the local
`refs/remotes/origin/main` (behind/ahead, never a fetch; `checked_at` only when `state/update.json` records a
fetch-proving result within 30 min), each long-lived process — viewer, parent host, CP parent, operator session — by
the `commit` its record carries (`parent-host.<gen>.json`, `parent.lock`, `operator/dashboard.json`; the field is
additive and optional, written from `LOADED_COMMIT` = HEAD when the process imported its code), and the page's bundle
against `bundle.script`. A record without `commit` is `stale` only when it started before `update.json`'s
`updated_at`, else `unknown`; a dead pid is `down`. `overall.level` is `alert` (operator session stale, an update
`failed`/`rolled_back`/`rollback_failed`/`drain_timeout`/`migration_required`/`config_invalid`, ≥ 3 failed fetches) >
`warn` (behind, another process stale) > `unknown` (HEAD unreadable, upstream not comparable or unchecked, an alive
process unknown) > `ok`; ahead and diverged never warn. Records are read for `pid`, `started_at` and `commit` only —
no token, CSRF or socket value reaches the response. Git runs through the bounded `runGit` and is cached 10 s per
repository; `CP_VERSION_REPO` (or the `repo` option) names another checkout.

**The viewer's routes** ([`src/viewer/control-api.ts`](../src/viewer/control-api.ts)). `GET
/api/operator/control` returns `{enabled, running, reason, token, busy, pending, session_file, recent}` — the
session's CSRF token, which the page fetches itself; it never writes. `POST /api/operator/message` takes
`{kind:"message", text, deliver?, images?, files?, client_id?}`, `{kind:"answer", ask_id, label}` or `{kind:"abort"}` and refuses,
in order:

| Check | Refusal |
|---|---|
| method is POST | 405 |
| viewer runs `--require-tailnet` | 403 |
| 20 requests per 60 s and one in flight per client address (refusals count, so this also bounds the journal) | 429 with `retry-after` |
| `data/dashboard-control.json` invalid / `enabled:false` | 503 / 403 `dashboard control is off (…)` |
| `Origin` equals the public origin `/api/push` reports (or a loopback bind's own); with no public origin configured, the bind's own `http://` origin; or, while `viewer.strict_host` is off (the default), an `http(s)` Origin naming the request's own `Host` (a port-forwarding proxy such as Coder; device and pairing routes keep their own pinned origin) | 403 `Origin must be …` |
| `Sec-Fetch-Site` same-origin when sent | 403 |
| `application/json` | 415 |
| body ≤ 20 KiB | 413 |
| body shape; text 1–16,000 characters | 400 |
| the session's record exists | 503 `session not running: no dashboard control record at …` |
| `x-cp-control-token` equals the record's `csrf` | 403 `control token missing or stale; reload the transcript` |
| the socket answers within 5 s | 503 `session not running: … refused the connection (…)` / 504 (no answer, or an answer that is not JSON) |
| the session's own checks | 202 `{id, state, deliver}` (state `queued` or `delivered`), or 400/403/409/500/502 with the reason |

`APP_CSP`, the Host guard (see Viewer Host guard), the push route and every read route are unchanged; a POST to any other `/api/*` route is
still 405 (the image upload route below is the one addition). The Full transcript itself stays served only under
`--require-tailnet`.

A composer's optional `client_id` must match `dc-<14 digits>-<8 lowercase hex>` or the body is 400. The bridge uses it as the request/marker id (the offline inbox as its held id), so a transcript arriving before the HTTP reply already matches the pending bubble. Without it the server generates an id. Reusing an id still in the bridge's open/recent sets or the held inbox is 409; this is a correlation field, not an idempotency or authorization mechanism. Retries use a fresh id. An older running bridge may ignore it until restarted.

**Dashboard commands** (full match S6; [`src/dashboard-commands.ts`](../src/dashboard-commands.ts)). `POST /api/operator/message` also
takes `{kind:"command", command:"status"|"stop", job_id?, client_id}`: `client_id` is required, `/stop` needs a job id and
`/status` takes none (`commandGrammar` in `src/viewer/control-files.ts`; 400 with the reason otherwise). The viewer sends
the socket op **`command`**; the bridge re-checks the grammar, journals a `request` line with `command` (`/stop cp-abcd`)
and gives the session one ordinary message — never a shell, a tool call or a grant change, so `/stop` is a request the
parent's own checks decide. Refusals: an older bridge without the op is 409 `unsupported: this session's cp-bridge predates
dashboard commands; restart the session …`; no running session is 409 (a command is never held offline); the rest are
the message refusals above. A busy session queues it like a message: `sends` carries its `command`, and the composer
shows it labelled (`/stop @cp-abcd`) with Cancel send only. The composer keeps one `client_id` per prepared command and
mints a fresh one after a refusal that injected nothing (any error answer below 503); after an unknown outcome (no answer,
503 or 504) the id stays, so a retry is refused as a duplicate rather than injected twice. `GET /api/operator/control`
advertises `commands: true` only while the running bridge takes the op.

The guarded status also projects `sends: [{id, at, state, reason, ask_id, body}]` from the dashboard and inbox journals (`src/viewer/control-pending.ts`), preserving original message text and attachment ids. It is read-only, caps each journal read at 16 MiB, ignores a torn final line, and returns named `sends_error` warnings for unreadable, oversized or malformed journal content. All unresolved/failed accepted sends and the newest 100 delivered outcomes are retained. Known delivered bubbles wait for actual transcript appearance (including held ids in inbox replay), while historical delivered rows do not create new bubbles. Browser persistence keeps still-unseen sends and dismissed ids across reload; interrupted POSTs become an explicit failure without automatic replay. See `docs/viewer-app.md` for FIFO bubbles, scrolling and retry/discard.

**Audit journal** `state/operator/dashboard.jsonl` (0600, append-only, one `O_APPEND` write + `fsync` per line, two
writers). The session appends a `request` line (`by:"bridge"`, `id`, `at`, `peer` — the client address — `kind`,
`text`, `ask_id`, `deliver`, and `images`/`files` — upload ids, never contents — for a message with attachments) **before** anything happens — a request line that cannot be written refuses the request
(500) and nothing is injected — then `outcome` lines (`injected`, then `delivered` once the marker is seen in a
`message_start` or `context` event, `queued` when it is not seen within 2 s, `failed` or `refused` with the reason).
The viewer appends one `refused` line (`by:"viewer"`, `status`, `reason`, `peer`, and whatever `kind`/`text`/`ask_id`/`images`/`mime`
it parsed; an unreadable or oversized body records `bytes`, never the bytes) for every POST it refuses after the
`--require-tailnet` guard, and one `upload` line per stored image ([`src/viewer/control-audit.ts`](../src/viewer/control-audit.ts); with
push subscriptions and the image uploads below, the viewer's only request-time writers); only the first 429 per window is journaled. A viewer audit
line that cannot be written still answers the refusal, with `audit: "unwritten: …"` in the body and one stderr
line. `text` is clipped to 16,000 characters. No rotation yet; the rate limit bounds its growth.

**The inbox: no operator session running** (cp-daemon v1 P3; [`src/viewer/control-inbox.ts`](../src/viewer/control-inbox.ts)).
When the session's record is absent, invalid or names a pid that is gone, `GET /api/operator/control` answers
`offline: true`, `held` (the count waiting) and `inbox_token` — a random token per viewer process, since the
session's CSRF token does not exist then — and the dashboard says **operator session offline · N held**. The POST
runs the same chain up to the record step, then, instead of 503: the inbox token (403 `inbox token missing or
stale`), `abort` is 409 (`nothing to abort; the operator session is offline`), at most 20 waiting (409), and one
`held` line `{type, id: dc-…, at, text, ask_id}` appended to `state/operator/inbox.jsonl` (0600, one `O_APPEND`
write, like the journal) → 202 `{id, state: "held"}`. A click holds as `<ask>: <label>` with its `ask_id`. At the
next `session_start`, once dashboard control listens (after any older dashboard-queued messages, one per settled turn: §The dashboard queue), the session injects every held message younger than 24 h as
**one** user message, oldest first, headed `[cp-dashboard inbox — N message(s) typed while this session was
offline; each line keeps its time; re-check state before acting on them]`, each line with its time and id and an
ask no longer open marked so, then appends one `delivered` line per id; an older one gets a `dropped` line and is
listed, never injected. An injection the session refuses leaves them held for the next session. Held messages are
the human's words, never an authorization.

**Start session** (`POST /api/operator/start`). While offline, the composer offers
**Start session**: the same chain (method, `--require-tailnet`, rate, opt-out, Origin, Sec-Fetch-Site, JSON), a body
of exactly `{"via": "herdr"}` or `{"via": "tmux"}` (400 otherwise), no live session record (409 `already_running`,
with `via`), the inbox token (403), at most one start per 60 s (429), then a fixed argv, no request data: `tmux` runs
exactly `<absolute tmux> new-session -d -s cp-operator <absolute ~/.local/bin/cp-operator>` (cp-rrye: only from the
viewer cp-daemon runs, `CP_DAEMON_ROLE=viewer`; its env minus `CP_DAEMON_*`; an existing `cp-operator` session is
409 `already_running`); `herdr` checks its server (`herdr status server --json`),
runs `herdr workspace create --cwd <home> --label cp-operator --env CP_HOME=<home> --no-focus` and `herdr pane run
<pane_id> "'<absolute ~/.local/bin/cp-operator>'"` — the command is one sh-quoted argument, since herdr's own parser takes a
global `--session` from anywhere in its argv (the absolute herdr, ≤ 10 s per call; a failed `pane run` closes the workspace it
created) — answering 202 `{state: "starting", via}` or 503 `{state: "unavailable", via, reason}` (
tmux: not the cp-daemon-run viewer, tmux not on PATH or the wrapper not installed; herdr not on PATH or its server
not running; or the command's own error).
`GET /api/operator/control` carries `launchers: {tmux, herdr}` (herdr: binary and server running, checked ≤ 30 s
ago), and the page offers one button per launcher. Every refusal is a `refused` line (`kind: "start"`, `via` once
parsed), every start or unavailable a `start` line with `via` in the audit journal. The page then polls the status
until `running` (≤ 60 s) and opens the composer; the held messages arrive with the session. Attach from a terminal
with `tmux attach -t cp-operator`,
or open herdr → workspace `cp-operator` (docs/service.md). **Nothing
auto-starts**: a message alone never starts a session (it spends model tokens), only this explicit click.

**Restart session** (cp-aqxl; `POST /api/operator/restart`,
[`src/viewer/operator-restart.ts`](../src/viewer/operator-restart.ts) → the bridge's `restart` op,
[`src/dashboard-restart.ts`](../src/dashboard-restart.ts) → the launcher,
[`src/operator-relaunch.ts`](../src/operator-relaunch.ts)). While a session runs, the page offers **Restart session**:
the session stops itself after its checks and the `cp-operator` that started it relaunches it in the same terminal on
the exact session file. **The viewer holds no process control**: it forwards one `restart` frame and never spawns,
signals or locates a process (tmux/herdr pane hunting was rejected as fragile). The viewer refuses, in order:

| Check | Refusal |
|---|---|
| method, `--require-tailnet`, rate, opt-out, Origin, Sec-Fetch-Site, JSON, 20 KiB, JSON parse | as in the Dashboard control table (kind `restart`) |
| body is exactly `{"restart": true}` or `{"restart": true, "fresh": true}` (Restart clean) | 400 `body must be exactly {"restart": true} or {"restart": true, "fresh": true}` |
| a live session record | 409 `{state: "offline"}` `no operator session is running (…); use Start session or Resume last session` |
| `x-cp-control-token` equals the record's `csrf` | 403 `control token missing or stale; reload the page` |
| one accepted restart per 60 s (reserved across the frame, released unless the bridge accepted, so a `not now` can be retried) | 429 with `retry-after` |
| the socket answers within 5 s | 503 / 504, as for a message |
| an older bridge answers `unknown op restart` | 409 `unsupported: this session's cp-bridge predates Restart session; restart it once by hand: /quit, then cp-operator -c` |
| the bridge's own checks (below) | 202 `{id, state: "restarting", session_file}` (basename only; clean adds `fresh: true` and `handoff`, the newest handoff's basename or null), or its status and reason as `{state: "refused", error}` |

Every viewer refusal after the `--require-tailnet` guard is one `refused` line (`kind: "restart"`) in
`state/operator/dashboard.jsonl`; a refusal the bridge made is journaled by the bridge, not twice. The bridge's
`restart` op appends its `request` line (`kind: "restart"`, `deliver: "restart"`, `text: null`) **first** — a line
that cannot be written is 500 and nothing else happens — then refuses with one `outcome` `refused` line and the
reason, in order:

| Bridge check | Refusal |
|---|---|
| `data/dashboard-control.json` on | 403 `dashboard control is off (…)` |
| supported: the bridge has the `shutdown`, `parentSends` and `relaunchFile` ports and `CP_OPERATOR_RELAUNCH_FILE` is an absolute path | 409 `unsupported: this session was not started by a cp-operator that relaunches it; restart it once by hand: /quit, then cp-operator -c` |
| idle, no queued messages, no injected dashboard request the session has not seen, no dashboard answer click on an ask still open in `asks.jsonl`, no `cp_parent send` from the last 24 h without an observed outcome (`<sessions>/cp-parent.sends.json`; invalid JSON or a failed required field refuses; an unknown optional field does not) | 409 `not now: <blocker>; <blocker>` |
| the session file is absolute, `.jsonl` and on disk (clean: on disk not required, it resumes nothing) | 409 `the session file … is not on disk; nothing to resume` |
| the marker is written | 500 `failed: relaunch marker unwritable (…)`, outcome `failed` |
| — | outcome `restarting`; the reply is written, then (50 ms later) pi's own `ctx.shutdown()` through the compaction idle gate; under `--mode rpc`, where that only flags a shutdown for the next stdin command, pi's own SIGTERM handler runs it at once |

`GET /api/operator/control` carries `restart: {supported, blockers, reason}` (the same checks, no journal line) and
`session_started_at` (the record's `started_at`, so the page tells the relaunched session from the old one); a status
without `restart` reads unsupported.

**Restart the CP parent** (`POST /api/parent/restart`, [`src/viewer/parent-restart.ts`](../src/viewer/parent-restart.ts)
→ the bridge's `parent_restart` op, [`src/parent-restart.ts`](../src/parent-restart.ts) → the parent host's queued
`restart` op, [`src/parent-host.ts`](../src/parent-host.ts)). The CP parent view (phone ⋯ sheet, desktop ⋮ menu) offers
**Restart parent** (resume) and **Restart parent clean** (archives the session it would resume, as `cp_parent start
fresh:true`), each a two-tap confirm, both disabled with `parent_restart.reason` while the gate is closed. The gate is
`restartSafety` (`src/drain.ts`, the text `cp_parent stop`/`rotate` print): open only while `state/drain.json` is
`drained`; the next started parent consumes the drain, so a second restart needs a new `cp_parent drain`. The page is
advisory; the bridge reads the host's `restartGate` and the host re-checks it inside its queue, the authoritative refusal.

| Check | Refusal |
|---|---|
| the shared chain (`guarded`), as for Restart session | kind `parent_restart` |
| body is exactly `{"restart": "resume"}` or `{"restart": "clean"}` | 400 |
| a live session record | 409 `{state: "offline"}` |
| `x-cp-control-token` equals the record's `csrf` | 403 |
| an older bridge answers `unknown op parent_restart` | 409 `unsupported: …` |
| the bridge: control on (403), no restart already running (409 `a parent restart is running`), the host gate (409 `not safe to restart: <reason>`) | `{state: "refused", error}` |
| — | 202 `{id, state: "restarting", mode}` |

There is no per-viewer window: the bridge refuses a second restart while one runs, and a finished one consumed the
drain. The bridge journals `request` (`kind`/`deliver` `parent_restart`, `text` the mode), then `restarting`, then
one outcome when the host answers: `restarted` (`restarted clean|resumed pid=… session=…[ (archived …)]`, with
`; warning: operator target not updated: …` when the restart succeeded but the operator target could not record the
new pid), `refused` (the host's re-check) or `failed` (`stop: …`, or `parent stopped; start failed: …; the parent is
down`: the host stays up, queued sends are kept and the drain stays `drained`, so a retry is allowed). A host that has
not answered within 300 s (`CP_PARENT_RESTART_TIMEOUT_MS`) ends it `failed: no answer from the parent host …` and frees
the running latch; the host's late answer still replaces `last`. `GET /api/operator/control` carries
`parent_restart: {safe, reason, last}`, `last` the latest outcome line. `cp_parent restart [fresh]` runs the same host
op from the operator session and prints that line.

**The handshake and the marker.** `cp-operator` gives every pi it starts `CP_OPERATOR_RELAUNCH_FILE` =
`state/operator/relaunch.json` of its home (cleared, never inherited, when no home resolves); its presence is the
capability. The bridge writes the marker 0600 through a tmp file and a rename: `{version: 1, id: dc-…, pid,
session_file, at}` (+ `fresh: true` for Restart clean), `pid` being its own pi's pid. When that pi exits,
`cp-operator` takes (reads and removes) the
marker **only** when it is well-formed and names the pid of the child that just exited — any other marker stays,
inert — and spawns pi again with exactly `--session <file>` (`-c` when the file is gone; the wrapper's `--model` is
not added), at most 3 relaunches per 10 min (then one line: `resume by hand: cp-operator --session <file>`, and its
exit code). A `cp-operator` that was itself signalled never relaunches. No marker: it exits with pi's code, as before.
**Restart clean** (`fresh: true`): pi is spawned with no resume flag, so it starts a new session on the configured
model (`--model` added as on a first start) and gets the operator start context with `Newest handoff: <path>`;
the old session file is never touched (resume it by hand or from the Transcript picker), and the relaunch counts toward
the same cap. A `cp-operator` that predates `fresh` ignores it (version stays 1) and resumes; the page sees the same
session file come back and says `resumed: this cp-operator predates clean restart; restart it once by hand`.
**Migration:** a session started before this release has no handshake and reports unsupported; restart it once by
hand (`/quit`, then `cp-operator -c`). Restart is never an authorization: Restart session resumes the same
session file, Restart clean starts a fresh one.

**Trust boundary.** Any local process of the same user can already read the 0600 record and reach the socket;
that is the same boundary as the parent host's. The Origin check and CSRF token stop a hostile web page in the
operator's own browser, not a local process. **Recovery:** write `{"enabled": false}` to
`data/dashboard-control.json` — the viewer refuses the next request, the session refuses the next frame, and the
socket closes at the next session start; the state files are home-local and may be deleted while no operator
session runs.

### Image attachments (cp-br81)

The composer attaches images: a paperclip button or a paste, up to **8 per message**, each uploaded at once and shown
as a removable thumbnail; a message may be text, images or both. The images reach the operator session as pi
user-message **image parts** (`pi.sendUserMessage([{type:"text"}, {type:"image", data, mimeType}…])`, built by
`userMessageContent` in [`src/dashboard-control.ts`](../src/dashboard-control.ts)), resized by pi's own
`resizeImage`. Storage, ids and limits: [`src/viewer/uploads.ts`](../src/viewer/uploads.ts); routes:
[`src/viewer/operator-upload-api.ts`](../src/viewer/operator-upload-api.ts).

**Storage.** `/tmp/cp-dashboard-uploads/<yyyymmdd>/<24 hex>.<png|jpg|webp|gif>` — a fixed path, because the viewer
and the operator session may see different `TMPDIR`s ([`docs/storage.md`](storage.md#outside-the-home)); the root is
`CP_UPLOAD_ROOT` when set (tests). Root and day directories are created 0700 and checked on every use (`lstat`: a real
directory, not a symlink, owned by this uid; group/other bits are removed, anything else is 503 `upload directory
<path> is not safe: <why>`); files are written 0600 through `O_EXCL|O_NOFOLLOW` and read through `O_NOFOLLOW` + `fstat`
(a regular file of ours, ≤ 10 MiB) and a re-sniff that must match the extension. An id is `im-<yyyymmdd>-<24 hex>.<ext>`;
a path is only ever rebuilt from an id's regex captures. Files older than **7 days** are removed by the sweep that runs
before every upload (then empty day directories; only id-shaped names are touched) and are treated as gone by every
read; the directory is capped at **256 MiB** (tmpfs is RAM). Known gap: with no uploads, old files stay until the next
upload, a reboot or the host's tmpfiles. The feature needs the viewer and the operator session to share `/tmp` (no
`PrivateTmp`); otherwise the bridge answers 410.

**`POST /api/operator/upload`** — the raw file bytes, `Content-Type` its image type, `x-cp-control-token` the
running session's CSRF token → 201 `{id, mime, bytes, expires_at, url}`. Refused, in order:

| Check | Refusal |
|---|---|
| method, `--require-tailnet` | as in the Dashboard control table (kind `upload`) |
| 24 uploads per 60 s and one in flight per client address, on its **own** limiter (the 20/60 s text quota is untouched) | 429 with `retry-after` |
| opt-out, Origin, Sec-Fetch-Site | as in the Dashboard control table |
| `Content-Type` `image/png`, `image/jpeg`, `image/webp` or `image/gif` | 415 (`image/heic`/`heif`: `HEIC/HEIF is not supported; share the photo as JPEG`) |
| body ≤ 10 MiB | 413 |
| a running operator session (images are never held in the inbox) | 409 |
| `x-cp-control-token` equals the record's `csrf` | 403 |
| magic bytes: PNG, JPEG, GIF or WebP; never SVG | 415 `not a PNG, JPEG, WebP or GIF image` (HEIC brands: the HEIC refusal) |
| a safe upload directory | 503 |
| ≤ 256 MiB after the sweep | 507 `upload space full: …` |
| the `upload` journal line is written **first** (`id`, `mime`, `bytes`, never bytes) | 500, nothing stored |
| the write | 500 (503 for an unsafe directory) |

**`GET|HEAD /api/operator/uploads/<id>`** — the composer's and the transcript's thumbnail: only under `--require-tailnet` (403, like the
Full transcript), `Sec-Fetch-Site` absent, `same-origin` or `none` (403), an id (400 `not an upload id`); missing,
expired or invalid is 404 `{error: "image expired"}`. 200 serves the bytes with the sniffed type, `nosniff`,
`cross-origin-resource-policy: same-origin`, `content-security-policy: default-src 'none'; img-src 'self'; sandbox`
and `cache-control: private, max-age=604800, immutable`.

**Sending.** `POST /api/operator/message` takes `images: [id…]` (1–8 distinct ids, else 400) on a `kind: "message"`;
the text may then be empty. After the body checks the viewer refuses images while offline (409 `image attachments need a
running operator session (they are never held in the inbox); start it, or send text only`), an id that is missing or
expired (410 `image <id> expired or was never uploaded; attach it again`) and more than 32 MiB in total (413), then
checks the CSRF token and sends the socket op **`send_images`** (25 s), never `send`, so an older bridge cannot drop the
images silently: its `unknown op` becomes 409 `unsupported: this session's cp-bridge predates image attachments;
restart the session (⋮ → Restart session) and attach again`. `GET /api/operator/control` carries `images: true` only
when the session's bridge has the capability, and the composer shows the paperclip only then.

**The bridge** (`send_images`): it journals its `request` line with `images` first, refuses bad ids (400), checks
control is on, stats every upload (410 missing, 400 unreadable), then reads and resizes each in turn — long edge
1568 px, at most `min(768 KiB, 2 MiB / n)` of base64 per image — within **15 s** in total, or 504 `image preparation
exceeded 15 s; nothing was sent` and nothing is injected. An image pi cannot resize is sent as a line `[image <id> could
not be attached inline; file: <absolute path>]` instead, and the `injected` outcome says how many. The marker gains
`; images=<id>,…` (`[cp-dashboard dc-… — from the dashboard; images=im-…]`), so the transcript still tags the message
`dashboard`; the Full transcript shows the marker's ids as 96 px thumbnails in the operator's bubble (a tap opens one at
the bubble's width), and an id the GET route answers 404 for reads **"image expired"** (`SessionEntry.images`,
`viewer-app/components/TranscriptImages.tsx`). Image parts no marker names stay `[image]`.

**Text attachments** (cp-chat-text-uploads-idox) extend these same routes and store. The picker, drop and paste accept
`.txt`, `.md`, `.html` and `.json` as well as images. Text files appear as removable filename/size chips (44 px remove
button, wrapping long names on phone and desktop); sent chips link to `/api/operator/uploads/<id>` in a new tab.
The browser sends the URI-encoded original filename in `x-cp-upload-name` and raw text bytes with
`Content-Type: application/octet-stream`; MIME is not trusted. The server requires an allowlisted extension,
**strict UTF-8 without NUL**, and parseable JSON for `.json`. Empty text files are allowed, empty JSON is refused.
Text bodies over **4 MiB** are 413; invalid encoding, binary/NUL, invalid JSON and unsupported extensions are 415
with a specific reason. The same tailnet, Origin, CSRF, live-session, rate, safe-directory and journal-first guards apply.
An absent filename on an image upload keeps the existing image protocol; text needs the filename header.

Text ids are `tx-<yyyymmdd>-<24 hex>.<txt|md|html|json>` in the same day directories; original names **never** form paths.
Only a sanitized basename (120 ASCII letters/digits/spaces/dots/underscores/hyphens) is display metadata: the `upload`
audit line and 201 response gain optional `name`, alongside `mime` and `bytes`, never file contents. The bridge and
transcript read this metadata from the upload journal, falling back to the id if unavailable. Reads revalidate the bytes.
All text formats, including HTML and JSON, are served as **`text/plain; charset=utf-8` with `nosniff`** and the existing
sandbox CSP. HTML is never rendered as HTML. The 7-day sweep and 256 MiB directory cap include text files.

`POST /api/operator/message` gains `files: [tx-id…]`; `images` remains image ids only. Combined, at most **8** distinct
attachments and **32 MiB** per message. A file-only message may have empty composer text. Files are never held offline.
A message with files uses **`send_files`**, which also accepts images; the bridge checks ids, count and combined bytes,
reads and validates every text file, and retains the existing image preparation behavior. An older bridge's unknown op
becomes 409 with a restart hint; `GET /api/operator/control` advertises `files: true` separately from `images: true`.

The main session receives each file inline as `File: <sanitized name>` followed by a fenced `text` block. The total
**16 KiB** budget includes names, fences and notices, shared evenly across the files. UTF-8 prefixes end on code-point
boundaries. Fences use backticks or tildes longer than any matching run in the included content, so arbitrary source
text cannot close them. Over-budget files end with **`[truncated — full file at <absolute path>]`**; the stored file is
complete and the session can use its read tool on that path. File contents are never added to the upload/request journal.
The trailing marker adds `; files=<id>,…` **after** ask/images, preserving their ordering and existing markers.
`SessionEntry.files` carries those ids, and optional `file_metadata` carries names/sizes for the plain-text links.

**Recovery.** `rm -rf /tmp/cp-dashboard-uploads` is safe at any time (a pending send then answers 410); the opt-out
stops uploads with every other control. **Migration:** restart the operator session once (⋮ → Restart session) so its
bridge advertises `images`.

### Skill mentions

The viewer derives `@name` tokens from a `kind: "message"` text on the server (word start only, so `a@b.com` is
not one), drops any typed `[cp-skill …]` line, and resolves each token against `<agentDir>/skills` and `<home>/skills`
(`src/viewer/skill-catalog.ts`). Each installed one appends exactly one code-written line,
**`[cp-skill <name> <absolute realpath dir>]`**, after the text and before the attachments and the dashboard marker.
A token naming nothing under either root stays plain text (`@alice`); a name present but invalid or ambiguous, more
than 8 resolved mentions, or a text that grows past 16000 characters with its lines is a **400** naming the reason,
journaled once by the viewer. Offline-held messages carry the lines in the inbox text; a queued-message edit re-derives
them. The status `sends[].body.text` and the queue's returned text strip them, so the dashboard compares against what
was typed. In the Full transcript a dashboard message shows one chip per line (`SessionEntry.skills`) and its text
without the lines; a non-dashboard message keeps them as text.

`cp_parent send` takes `skills: [names]`: the bridge re-resolves those names plus any copied `[cp-skill …]` lines
against the parent's home and the operator's agentDir, rewrites fresh lines, and refuses an unknown or invalid name
before anything is sent. A mention is inert unless the same message starts a worker: it changes no mandate, scope,
model or risk gate, and nothing carries it to another job. The job detail shows the fleet record's `skills` as a
Skills row (`ViewerJob.skills`, absent when none).

### Schedule controls (cp-hhuf P6)

The Schedules page offers **Enable/Disable, Run now and Remove** per schedule, and an **Add schedule…** link that
only opens the Full transcript with a prefilled composer draft (a schedule needs its own grant, issued only on the
operator's words). **This is a risk:high surface**: a browser-reachable write that the fleet owner acts on. It adds
no daemon, socket or listener: the viewer appends a line, the parent reads it.

`GET /api/schedules/control` (403 without `--require-tailnet`; never writes) returns `{enabled, reason, token,
parent: {running, pid, reason}, requests, error}` — `token` is this viewer process's random schedule token, only
while control is on; `parent` is `state/parent.lock` and whether its pid runs; `requests` are the last 20 with their
latest state (a queued one older than 120 s is shown `expired`). `POST /api/schedules/request` takes
`{op, schedule_id, revision?, policy?, client_id?}`. Operations are `enable|disable|run_now|remove|save_policy|adopt|deactivate`.
`revision` is the expected active revision for Run now and latest/base revision for adopt/save (0 before the first save).
`policy` is required only for save and must pass the closed policy validator. `client_id`, when supplied, is
`sk-<14 digits>-<8 hex>`; repeating it returns the original receipt without applying another request. Refusals, in order:

| Check | Refusal |
|---|---|
| method, `--require-tailnet`, rate, opt-out, Origin, Sec-Fetch-Site, JSON, 20 KiB, JSON parse | as in the Dashboard control table (kind `schedule`) |
| body shape, revision/client id, draft policy | 400 with the malformed field or policy errors |
| the parent holds the home (`state/parent.lock` pid alive) | 503 `parent not running: …` |
| `x-cp-control-token` equals the schedule token | 403 `control token missing or stale; reload the page` |
| `state/schedules.json` readable / names the schedule | 503 `schedules unreadable: …` / 404 `no schedule <id>` |
| readable control journal / duplicate client_id | 500 if unreadable; duplicate returns the same id and its current state |
| fewer than 20 fresh requests queued | 409 |
| the `request` line is appended | 500 `schedule control journal unwritable (…)` |
| — | 202 `{id: "sc-<14 digits>-<8 hex>", state: "queued"}` |

Every refusal after the `--require-tailnet` guard is one `refused` line (`kind: "schedule"`, `op`/`schedule_id` once
parsed) in `state/operator/dashboard.jsonl`; no refusal writes a request line.

`GET /api/schedules/policy?schedule_id=<id>` is read-only and tailnet-only. It returns
`{policy, active_revision, legacy, effective, blocking}`; malformed ids return 400, absent schedules 404 and unreadable stores 503.
The preview names live token narrowing and exclusion union; it never saves or activates.

**Adopt/Deactivate.** The parent claims the request before checking live bounds and writing one atomic policy revision.
Adopt refuses while any labelled legacy job or run is open. Save activates its new revision; it applies to the next run,
while an open run retains its frozen recipe, model pins and bounds. Activation retires the legacy pointer with a system
revoke unless another schedule names it. Deactivate refuses an open run, records a revision and clears activation,
restoring the original v1 recipe and per-fire mint. Pipelines remain legacy. Authenticated saves preserve existing approval
provenance and cannot synthesize org-review clearance. A stale/missing activated Run now revision refuses
`Schedule changed; review updated settings`; every parent refusal is an outcome in the journal.
`cp_schedule policy` previews; adopt/deactivate require one verified operator quote naming the schedule as a whole token,
recording its source hash in policy provenance and refusing reuse across policy actions.

**Journal** `state/schedule-control.jsonl` (0600, append-only, one `O_APPEND` write + `fsync` per line, two writers
through [`src/viewer/control-audit.ts`](../src/viewer/control-audit.ts)): the viewer's `request` (`id`, `at`, `peer`,
`op`, `schedule_id`), then the parent's `claimed` (`pid`) and `outcome` (`done` | `refused` | `expired` |
`interrupted`, `reason`, `job_id`).

**The parent's consumer** ([`src/schedule-control.ts`](../src/schedule-control.ts)), polled every 2 s by the
command-post extension while it holds the lock, holds no authority of its own. Per queued request, oldest first: older
than 120 s → `expired` (never applied late); `data/dashboard-control.json` not on → `refused`; else it appends
`claimed` **before** it acts — a claim that cannot be written acts on nothing — and applies the op through the one
`Scheduler` `cp_schedule` uses, then appends the `outcome`. A claim another pid left without an outcome is
`interrupted`, never re-applied. Effects: `enable` is refused unless the schedule's grant passes the fire check, and
restarts cron slot evaluation at the enable time; `disable` and `remove` are never grant-gated; `run_now` is a manual
fire (see Schedules; the job's notes name the request id and its `peer`), whose job goes to the schedule runner (answer/board/local) or the `cp-schedule` wake
(pr/pipeline) exactly like a slot fire — or, for a parent-expanded schedule, the deferred anchor and the expansion wake.
The parent's own route to the same fire is `cp_schedule run_now`, which needs a verbatim, single-use operator quote
naming the schedule (see Schedules). Both routes mint the fire's own grant first, like every fire (*Fresh grant per
fire*); `remove` also revokes that schedule's current grant, and its outcome reason says so.

**Recovery:** `{"enabled": false}` in `data/dashboard-control.json` stops the route and refuses queued requests at
the parent; `state/schedule-control.jsonl` may be deleted while nothing is queued. The trust boundary is the
dashboard control one: a same-user local process can already write `state/`.

### Answers to acknowledge (retired by M2 PR3)

The cp-mxk4 Answers list is deleted (cp-m2-pr3-mh3m): final answers are response reports (§Response reports), so
`GET /api/decisions` carries no `answers`, `GET /api/answers/control` is 404 and `POST /api/answers/ack` is 405
`read-only viewer: GET only`; neither writes. A stale `#answers` link opens Reports. The viewer never reads
`state/operator/answers.jsonl`; only the upgrade one-shot (`src/migrate-answer-reports.ts`) does. Old `answer_ack`
refusal lines in `state/operator/dashboard.jsonl` are left in place.

### Threads (retired by #588, cp-2tf2 and cp-chat-cleanup)

The thread concept is deleted end to end: no `/api/threads*` route (`GET /api/threads` is 404; any `POST /api/threads*`
is 405 `read-only viewer: GET only`), no `POST /api/operator/threads`, no `thread_id` on a dashboard send, request,
queue or inbox line, no `threads` / `thread_sends` / `thread_origins` status capability, no `source_send_id` on
`cp_parent send` / `ask`, `cp_job create`, `cp_pipeline start`, `cp_ask` or `cp_dispatch`, no ask `source`, outbox
`origin` or ledger job `origin`, and no thread UI. Retired fields on persisted records are dropped on read, never
migrated: an ask `open` line's `source`, a `cp-parent.sends.json` entry's `origin`, a ledger job's `origin`, an inbox
or request line's `thread`/`thread_id`. A legacy `; thread=<tag>` marker in a session file is no longer recognized
and shows as plain text. `state/operator/threads.jsonl` and `state/operator/named-threads.jsonl` are left on disk,
never read or written. A send body carrying `thread` or `thread_id` is an unknown field (400), nothing journaled.

Instead, the operator transcript's sidebar lists "All projects" then each registered project (`projects` on
`/api/sessions`, from `data/projects.json`) that a loaded entry of the selected session file is attributed to, plus a
`project=` selection outside them until cleared; a row sets the `project=` hash filter (viewer-app.md, Project rows).

### Remote devices (remote dashboard PR 1)

**Status.** **Off by default**: on a home where `cp-tunnel up` never ran, nothing starts the remote listener, the device
socket or the device routes, and the loopback/tailnet listener answers exactly as before (the device routes 404).
`cp-tunnel up` turns it on (PR 2d, below); the Devices screen is PR 3 (below). User walkthrough: [`docs/service.md`](service.md)
(Remote dashboard); app behaviour: [`docs/viewer-app.md`](viewer-app.md) (Settings → Devices).

**Trust (Decision es-6a78c3).** A Full-control remote device is trusted like your terminal. The dashboard's pairing and
device APIs prevent remote devices from creating additional devices; this does not prevent shell actions requested
through the operator agent. Use View only for a less-trusted device. `src/viewer/access.ts` encodes the API half:
`canMint` is false for every remote context and true locally only for a loopback/tailnet **socket peer** (never a
forwarded header; a private-LAN peer is not eligible); `canControl` is false for View-only; `canRead` keeps each local
flag's meaning and admits an authenticated remote device of either level. The operator note
(`OPERATOR_REMOTE_DEVICE_RULE`, `src/operator-note.ts`) tells the main session never to pair devices, run
`cp-tunnel pair` or edit the device list on a remote-originated request — behavioural defence in depth; tests prove
the instruction is delivered, not obeyed.

**Store.** `data/devices.json` (0600, dir 0700), one writer: `src/viewer/device-store.ts`. Codes and session secrets
are 32 random bytes; only domain-separated SHA-256 digests persist. A code is single-use, expires at five minutes, at
most three are live, its level (full by default) is fixed at issue and a claim naming another level refuses. A device
name is required (trimmed 1–80 characters, no control characters) and unique case-insensitively among unrevoked
devices. Codes and sessions are bound to the tunnel origin and its generation; a new quick generation invalidates both.
The session cookie is `__Host-cp_device`, Secure, HttpOnly, SameSite=Strict, Path=/, no Domain, Max-Age 30 days,
sliding on each authenticated request (committed before the response). Revoke marks the row, never deletes it.
Malformed storage refuses every operation and is never reset.

**Loud pairing record.** A successful pairing is three commits: consume the code and store the device and its pairing
event `pending`; append the secret-free `paired` line (`type: "device"`, `id: null`, `pairing_id`) to
`state/operator/dashboard.jsonl`; then activate both and only then return the cookie. A failed audit returns no
cookie and leaves nothing active; the code stays consumed. `recover()` scans the journal in bounded chunks, appends
the line only when that `pairing_id` is missing and activates: one logical pairing, never a second device or a revived
code; an unreadable journal refuses rather than risk a duplicate. The event's recipients snapshot every active device
(full and view) plus the new one. Code issue, refused claims, refused sign-ins and revokes append typed lines with
fixed reasons — never a code, secret, digest or raw input. A `code_issued` line records an issue *attempt* (it is
written before the code is stored, and a failed write stores none): no audit consumer may treat it as a live code.

**Remote gate (PR 1b, `src/viewer/remote-server.ts`).** A second listener on `127.0.0.1` at its own port; the tunnel
rewrites Host to that address and the gate demands it exactly, or (a named tunnel, which forwards the public name) the
`hostname` from `data/tunnel.json`, case-insensitive, bare or `:443`; 421 otherwise. Only exact `GET|HEAD /pair` (the
self-contained page, `src/viewer/pair-page.ts`: CSP admits only its own inline script and style by hash, no storage,
the fragment code read and scrubbed first) and exact `POST /api/pair/claim` (`src/viewer/pair-api.ts`) are public.
Every other path and method — app, assets, boards, PWA files, identity, health, version, projections, SSE, push,
control, unknown routes and unsupported methods — needs the `__Host-cp_device` cookie of an active, unrevoked,
unexpired device bound to the current origin generation, or answers 401 (503 while no origin is bound) before the
dispatcher runs: no data, no stream timer, no 404/405. The claim takes exactly `{code, name, level?}` with `Origin`
equal to the tunnel origin, and answers only the HttpOnly cookie and a redirect target. Claims and presented bad
cookies have separate limiters, 10 per 10 minutes per client address; the address is a well-formed single
`CF-Connecting-IP` or one shared `unknown` bucket, used for accounting and audit only — no header confers
authority. Each authenticated request slides the session before it is answered, binds a frozen remote context to
the request (`bindAccess`) and sets no-store on every response (attachments included). Both levels read every
protected route, the full operator transcript and control statuses included; a View-only device gets every write
token as `null`. An open stream re-checks its session every 2 s regardless of backpressure and closes on revoke.

**Device routes (`src/viewer/devices-api.ts`, opt-in).** `GET /api/devices` (devices without digests, committed
pairing events, live-code count, the trust statement; local only to a loopback/tailnet socket peer),
`POST /api/pair/create` `{level?}` (local only, `canMint`; every remote context refuses 403 whatever its level,
token or Origin; the link carries the code in its fragment) and `POST /api/devices/revoke` `{id}` (`canRevoke`).
Writes need the per-process management token, an exact Origin (remote: the tunnel origin; local: the control
route's origins), same-origin Sec-Fetch-Site, JSON and at most 1 KiB. Every other remote write refuses 403 at the gate
for View-only; a Full-control device reaches the ordinary write routes (below). Push subscriptions are owned per
device (PR 1d, below), so either level may store and remove its own.

**Remote controls and provenance (PR 1c).** The shared write chain (`guarded`, `src/viewer/control-api.ts`) keeps
the local listener's `--require-tailnet` rule exactly and, for a remote context, demands `canControl` and an `Origin`
equal to that device's tunnel origin (never the local origin list). The device id and name come only from the gate's
context (`remoteOf`); a body field naming a device is refused as unknown. A remote send, card click, steer, abort or
queue edit carries `remote: {device_id, name}` in its socket args, but only after the running bridge's `status`
answers `remote_provenance` ≥ 1 (`REMOTE_PROVENANCE_VERSION`, `src/viewer/control-files.ts`): an older bridge would
inject the text unlabelled, so the viewer refuses 409 restart-required and sends nothing. The bridge
(`src/dashboard-control.ts`) journals `remote` on the `request`/`edited` line, refuses a malformed one 400 after the
request line, keeps the sender and every remote editor (first-edit order, one per device; a local edit never clears
them) through the queue and a restart reload (`src/viewer/control-queue.ts`), and injects one line directly above the
marker — `[cp-remote — through a paired remote device, not this terminal: sent by dev-… "Name"; edited by dev-… "Name"]`,
names JSON-quoted — with a trailing `; remote` field on the marker. A held offline message keeps `remote` on its
`held` line (`src/viewer/control-inbox.ts`), and each replayed remote message gets its own line and marker.
`parseDashboardText` reads the line into `remote: {sender, editors}` (the transcript's `SessionEntry.remote`)
and never into the body; a `; remote` marker without a well-formed line above it is not a marker, and since the
bridge appends its own marker after the user's text, typed text can neither forge nor strip the label. Local
messages and journals without `remote` keep their exact bytes.

**Channel provenance (channel gateway phase 1).** The socket `send` frame takes `channel: {kind: "slack", team,
channel, user, thread_ts}` next to `remote` (`channelOrigin`, `src/viewer/control-files.ts`: Slack id shapes only, no
names, no text); only the channel gateway sends it, and only after the bridge's `status` answers `channel_provenance` ≥ 1
(`CHANNEL_PROVENANCE_VERSION`). The bridge journals it on the `request` line, refuses a malformed one 400 after that
line and `remote` plus `channel` together 400, honours the gateway's `client_id` for a channel `answer` as for a message,
keeps `channel` through the dashboard queue, a restart reload and the offline inbox (`held` lines), and injects one line
directly above the marker (below a `[cp-remote …]` line, if any) —
`[cp-channel — through slack, not this terminal: sent by U… in D…]` — with a trailing `; channel` field on the marker.
`parseDashboardText` reads it into `channel: {kind, user, channel}` (`SessionEntry.channel`) and never into the body; a
`; channel` marker without its line is not a marker, so typed text can neither forge nor strip it. The viewer's HTTP
routes never accept the field from a body.

**Device CLI owner socket (PR 1c, `src/viewer/device-control.ts`).** The viewer process that owns the store serves
`state/devices/control.sock` (0600, bound under umask 077) beside `state/devices/control.json` (0600: version, pid,
socket, 32-byte token, started_at) in a 0700 directory. Frames are newline JSON `{v: 1, token, op, args}` of at most
4 KiB, one reply each; a wrong token closes the connection unanswered. Ops: `status`; `pair {level?, route?}` (route
`cli-pair` or `cli-up` only; 409 while no origin is bound; the code travels back over the socket only); `list`;
`revoke {target}` (public id or name). Every op is the store's, so its audit lines and single-winner claims hold: one
viewer owns the socket (a starter finding a live socket refuses; a socket nothing answers is stale and replaced, only
the inode it probed), and claims from any number of processes go through that one owner. The client
(`deviceControlRequest`) refuses a record that is not an owner-only regular file of this user or whose pid is gone.
The viewer starts it once the remote feature is configured (PR 2d, below). A stale-socket takeover runs under
`state/devices/control.lock` (O_EXCL, holder pid, re-probing the inode and answer under the lock), so concurrent
starters replace a stale socket once; a lock held by a live pid refuses "another viewer is starting", one left by a
dead pid refuses by name for a human to remove. Frame limits count bytes, not characters.

**Subscription ownership and pairing alerts (PR 1d).** A remote `POST`/`DELETE /api/push/subscription` needs an Origin
equal to the device's tunnel origin (not the push config origin); the record (`data/push/subscriptions/<id>.json`)
gains `device_id` and `origin` taken from the gate's context, never the body. A device overwrites or removes only its
own record; another device's, or a legacy unowned (local/tailnet) one, refuses 403 untouched, and the local listener
likewise cannot overwrite or remove a device-owned one. Both fields or neither: a half-owned record reads as invalid.
Before each ask push and retry the sweep re-reads the device store: an owned subscription whose device is revoked,
expired or on another origin (or any owned one while the store is unreadable) gets no newly started push; legacy
unowned subscriptions are unaffected. Pairing alerts are not asks: `src/push/device-notifications.ts` reads committed
pairing events and device-owned subscriptions and is the sole writer of `state/device-notification-deliveries.json`
(schema `src/viewer/device-notification-files.ts`), one record per event and recipient. Each recipient is re-checked
just before every attempt (revoked/expired settle with no new send; a send already in flight cannot be recalled);
push not set up is `unavailable` and no usable subscription `unsubscribed`, both open until the session ends, so a
browser enabling push later still gets its alert (no baseline). Retries reuse the ask sweep's classification and
30 s doubling backoff, five attempts; gone marks the subscription unusable in this ledger and never deletes it. The
payload is `{type: "pairing", id, name, level, at}`; the service worker shows "New device paired: <name>" tagged
`pairing-<id>` (a resend after a crash replaces, not stacks) and opens `/#settings`; the ask payload is unchanged.
Exactly-once network delivery is not guaranteed — the durable event and its dashboard notice are. Sweeps never
overlap and hold no lock across a network call. `GET /api/devices/notices` (gated like `/api/devices`; a remote
device sees only events naming it) returns the last 20 committed events, newest first, with each recipient's state
(`pending` before the sender records it, `unknown` with `delivery_error` when the ledger is unreadable). The shell
shows unread ones above every screen (polled every 2 s while visible, on each live refresh and on reconnect); Dismiss
is a per-browser localStorage cursor, never a server acknowledgement.

**The sender role and revoke cleanup (PR 2a).** cp-daemon's inner runs the sender as its own `device-notify` child
(`src/push/device-notify.ts`) only while `data/devices.json` or `data/tunnel.json` exists, independent of the parent:
the parent's restart rules, held and released with the viewer by an update, stopped with the others, never a readiness
condition, and absent from the runtime record on a home without the feature. It holds the one-per-home lease
`state/device-notify.lock`, sweeps at start and 5 s after each sweep settles, and exits 0 on SIGTERM. The tunnel's last
published `{origin, generation}` (`state/tunnel-runtime.json`, read by `src/service/daemon-tunnel-files.ts`) binds
both senders: an owned subscription of a device on another generation gets no new push, and an unreadable runtime fails
every owned one closed. A revoke (`DeviceStore.revoke`) removes the device's own subscriptions only after the revoke is
durable; a cleanup failure is returned as `cleanup_error` beside `audit_error` and never restores access. A remote
device that finds an unreadable file at its endpoint's path refuses 403 on store as it already did on remove.

**The cloudflared controller (PR 2c).** cp-daemon's inner owns the tunnel child (`src/service/daemon-tunnel.ts`): it
applies `data/tunnel.json` at start, on every 5 s tick and on a hold's release, runs one attached cloudflared with the
fixed argv, and publishes `state/tunnel-runtime.json` (pid and exact command line, applied revision, state, binding).
The published origin is the named hostname or the first validated `https://<label>.trycloudflare.com` of a quick run,
and only once a tunnel connection registered. A new origin is a new generation; the same named origin keeps its own.
Disable, hold, reload and stop SIGTERM the child and SIGKILL it 10 s later if no exit was observed. A crashed inner's
child is signalled only by its exact recorded command line, never by name or group. An unreadable config or runtime
fails closed. An unreadable runtime record is re-read on every reconcile (its recovery then runs); a child that never
reports its exit 10 s after SIGKILL is dropped from tracking with a log line, so stop and reload always settle.

**The viewer's remote runtime and `cp-tunnel` (PR 2d).** Off by default: nothing changes on a home until `cp-tunnel up`
writes `data/tunnel.json`, and the local loopback/tailnet listener is never touched. The viewer
(`src/viewer/remote-runtime.ts`, every 2 s) does nothing while `remoteFeatureConfigured` is false; once true it owns the
device socket and opens the remote listener on `127.0.0.1:<port>` only for an enabled config whose revision, mode and
port the controller's `running` record matches with an origin. A revision-only change is acknowledged in place; any
other change (port, mode, origin, generation), a disable, a stop or an unreadable file closes it and drops its
connections. The owner socket's `status` answers `{pid, running, origin, generation, revision, port}`: the readiness ack.
`cp-tunnel up` (`src/tunnel/cli.ts`, `bin/cp-tunnel`, the generated `~/.local/bin/cp-tunnel`) validates, provisions
cloudflared, copies a named token to the 0600 `data/tunnel/token`, writes the next revision under the O_EXCL
`data/tunnel.lock`, starts a stopped cp-daemon, and reports success only when the runtime record runs that revision with
an origin and the viewer's ack names the same revision, origin and generation (else it fails by name after 120 s, the
config left enabled). stdout is the origin only; the pairing link and QR go to `/dev/tty` only, and a missing terminal
refuses before any code is issued. `down` writes a disabled revision and waits for cloudflared's exit and the closed
listener. `pair`, `devices`, `revoke` and `status` use the owner socket. Push consent is named-only: Web Push moves to the
tunnel origin only with `--push-origin accept` or a typed "y" (`initPush`, keys never rotated); anything else, including no
terminal, leaves the push config and key bytes unchanged. A quick tunnel never touches push. The quick listener's page
carries `<meta name="cp-refresh" content="poll">` and the app polls every 2 s while visible instead of opening SSE.

**Remote-only mode and the Devices screen (PR 3).** A `--require-tailnet` viewer (cp-view.service, `bin/cp-operator`)
that finds no tailnet address normally exits non-zero; when `data/tunnel.json` is `enabled` it instead runs
**remote-only** (`listenPlan`, `src/viewer/cli.ts`): no local listener at all, only the remote runtime, and the operator
session gets no `CP_VIEWER_HOST`. Without the tunnel config the refusal stands — never a loopback fallback. cp-health and
the updater's restart check probe a remote-only viewer through the owner socket's `status` (3 s) instead of HTTP.
`cp-tunnel up --token-file` stores the named token only after cloudflared provisioning succeeds, inside the config lock.
cp-daemon status prints the `device-notify` unit, and a failed sender is a doctor finding (notices still show; no push
goes out). On the local listener the device routes exist only while that viewer owns the device store (its remote
runtime started the socket); otherwise they 404 exactly as before. Settings → Devices (`viewer-app/components/Devices.tsx`)
reads `GET /api/devices` on its own — operator Settings may be offline — and shows the trust statement above verbatim
(`DEVICE_TRUST`, `src/viewer/api-types.ts`). Add (local `canMint` only) draws the one-use link as a QR in the page and
keeps it in memory until its expiry, Hide or leaving the screen — never in browser storage; Revoke needs
`can_revoke` and a confirm. A remote device never sees Add; a View-only device sees no write control.

**Limits, stated plainly.** The pairing and device APIs stop a remote device from minting codes or devices; they do
not stop a Full-control device asking the shell-capable operator to run `cp-tunnel pair`, which is why such a device is
trusted like your terminal. The operator instruction is defence in depth, not a sandbox. Pairing alerts are the one
approved exception to the ask-only push rule; a push reaching the push service is not proof a phone showed it, and
permission, absent push setup or a push-service outage is reported as such, never as delivered. The durable pairing
event and its dashboard notice are the guarantee.

## Channel gateway (phase 1)

One Slack request round trip, as an internal app in the human's own workspace (`src/channels/`). The gateway holds no
authority: it never calls the parent, never writes `asks.jsonl`, never answers a card itself; its only writes into the
operator path are the control socket's `send` (with channel provenance, above) and offline-inbox `held` lines.

**Role.** cp-daemon's `channel-gateway` child (`src/channels/gateway.ts`) runs only while `data/channels.json` exists:
the sender's restart rules, held and released with the viewer by an update, stopped with the others, never a readiness
condition; `cp-daemon status` lists it and a failed one is a `/doctor` warning. Env: the core keys plus
`CP_DAEMON_ROLE=channel-gateway`. One per home (`state/channels/gateway.lock`). A bad config or token file exits 78.

**Config.** `data/channels.json`, strict: `{"slack": {"token_file": "/abs/path", "team_id": "T…", "user_ids": ["U…"]
(1-10), "channel_ids": ["C…"|"G…"] (0-20), "dashboard_url"?: "https://…"}}`. Links point at `dashboard_url`, else the
viewer's `public_url`, else the live tunnel origin, else the message says to open the dashboard.

**Token file.** Outside the CP runtime root, a regular file (no symlink) this user owns, mode no wider than 0600 (wider
refuses: "mode 0644; chmod 600 it"), holding `SLACK_APP_TOKEN=xapp-…` and `SLACK_BOT_TOKEN=xoxb-…` lines. Read once,
held in memory, never logged or printed; errors name a path, mode or field only. `xapp-` tokens are a secret pattern.

**Slack setup** (the human, after merge). Create an app from scratch in your own workspace; Socket Mode on; an
app-level token with `connections:write` (the `xapp-` token); bot token scopes `app_mentions:read`, `im:history`,
`chat:write`; event subscriptions `app_mention` and `message.im`; Interactivity on (Socket Mode delivers it, no request
URL); App Home → Messages tab on; install to the workspace (the `xoxb-` token).

**Socket Mode.** One outbound WebSocket on Node's global `WebSocket` (no dependency, no listener) to the URL
`apps.connections.open` returns; each envelope is acked by `{envelope_id}` before any work and envelopes are handled
one at a time; `disconnect` or a close reconnects with a fresh URL (1 s doubling to 60 s, reset on `hello`).
`CP_CHANNELS_SLACK_API` overrides the Web API base only for an `http://127.0.0.1:<port>/` test seam.

**Inbound.** Only `app_mention` and `message` with `channel_type: "im"`. The gateway's own echo and message edits are
ignored; a bot, any other `subtype` or no `user` is refused. Allowlist on every event and every tap: `team_id`, the user
in `user_ids`, the channel a DM or in `channel_ids`, and never a shared channel (`is_ext_shared_channel`). Anything
else gets no reply and one `refused` line `{at, reason, via: "event"|"action", team?, user?, channel?}` — never its
text. Only the allowlisted user's own line is delivered (no thread-context capture); in a channel, a thread reply is
received only when it @mentions the bot. The text (leading mentions stripped) is at most 4,000 code points, else one
"Too long" reply and nothing is sent. The thread is `thread_ts ?? ts`. A new thread mints a `dc-` id, journals
`request {dc_id, at, team, channel, thread_ts, user, kind, chars, parent?, ask_id?}` (never the text) in
`state/channels/journal.jsonl` (0600), posts "Got it. Queued." in the thread, then sends. A reply in a thread that has
requests: exactly one open chat-answerable card there → `<ask-id>: <text>` as a message; two or more → one "Which
question?" post with every card's buttons (`routed which`), nothing sent; none → a new message with `parent`. A button
(`block_actions`, value `<ask-id>:<i>`) sends `{kind: "answer", ask_id, label}`, the dashboard click's frame, only
while the ask is open and chat-answerable. With no operator session a message is held in the offline inbox (never
waking a session; an answer is refused) and the 24 h rule applies.

**Chat-answerable.** An operator ask with no `source_escalation`, or one whose escalation is `product_ambiguity`,
`scope_expansion`, `conflicting_acceptance` or `loop_exhausted`. Any other kind, or one that cannot be read, gets a
link-only "Decision needed on the dashboard" notice with no buttons, and typed text is never its answer.

**Outbound** (`src/channels/outbound.ts`, every 500 ms). New turn bindings (the first pass baselines at the end of the
file) whose `channel_dc_ids` name journaled requests post, in that request's thread: one card per opened ask (question,
one button per option label, the recommendation marked "(recommended)", a dashboard link) or a notice, then the reply —
the `answer` report's text when its delivery is `report`, else the reply as written when ≤3 lines and ≤500 characters,
else its first paragraph clipped to 300 characters plus a link. A turn that consumed more than one request id
(dashboard or chat, even in one thread) posts only "Replied on the dashboard" in each bound thread, never reply text. Asks opened in a turn no chat request started stay on the dashboard and push. Every string
is scrubbed first: home paths become `<home>`, secrets are redacted, and text still matching a secret pattern is never
sent (the link-only fallback is). Templates: `src/channels/render.ts`, golden-pinned.

**Receipts and mirror.** The status message is edited as the request moves: "Queued behind the operator's current
turn.", "Delivered.", "Operator offline: held for up to 24 h.", "Dropped: <reason>", "Not delivered: <reason>" (from the
bridge's answer, `state/operator/dashboard.jsonl` outcomes and the inbox's `delivered`/`dropped`). When `asks.jsonl`
answers or withdraws a posted card, the card is edited to "Answered: <label>" or "Withdrawn" with its buttons removed.

**Ledger and retry.** `state/channels/outbox.json` (0600), the push sweep's shape: one item per Slack message keyed by
purpose, written before any network call; each write is a `chat.postMessage` or, once it has a `ts`, a `chat.update`
of the current version. At most one write per second per channel, in order per channel; a 429 waits its `Retry-After`
(rounded up to the record's second), other faults back off 30 s doubling to 900 s; five attempts, then `failed`, one log
line and a `delivery` journal line. Settled items are pruned past 200.

**Never pushed to a channel.** Artifact bodies, worker output, diffs, plans, evidence text, home paths, tokens, pairing
codes and links, the device list, protocol traffic, and anything about another request: the gateway posts only the
templates above, filled from the ask, the reply or answer report text and receipts.

## Reading the plan

[`src/plan-view.ts`](../src/plan-view.ts) resolves a job id to a viewable research
artifact or gate decision and reads it, capped;
[`extensions/command-post/plan-viewer.ts`](../extensions/command-post/plan-viewer.ts)
is the one place that decides whether that read may happen at all. Together
they give the **operator** a paged, searchable view of a plan at the moment
§Awaiting you asks "ship, drop or follow-up?" — without moving the no-bodies
rule (§Artifacts) an inch: the parent's model context, its session file and
every tool-visible surface stay exactly as blind to that body as before.

**The mechanism has one load-bearing property: it is not a tool call.**
`ContextGuard` polices `tool_call` events, which is the only shape a model can
emit; a slash command handler and a dialog the operator drove are not that
shape, so nothing here needs a guard exception and `src/guards.ts` is untouched
by this feature. The safety instead comes from three facts, each verified
rather than assumed:

1. **`ctx.ui.custom()` writes to the terminal only.** The pager is a full-screen
   overlay (`overlay: true`, `overlayOptions: { width: "100%", maxHeight: "100%",
   margin: 0 }`, `onHandle: (handle) => handle.focus()` — full-screen overlay options), not an editor swap. `q` / Esc / idle-timeout call
   `done(undefined)`, which fires `ui_prompt_end` for the outer span. No
   `sessionManager` call exists anywhere on that path. `pi.appendEntry` — the
   mechanism `/status` and `/watch` use for long output (§Where long output
   goes) — was considered and rejected here for the opposite reason it is safe
   for a fleet table: `appendEntry` does not reach the LLM, but it **does**
   persist to the session JSONL (`SessionManager.appendCustomEntry` →
   `_persist`), and a research artifact belongs in the artifact store, not
   copied into a session file.
2. **The read is gated inside the one function that performs it.**
   `openPlanViewer(ctx, target, deps)` checks `ctx.mode === "tui" && ctx.hasUI`
   **before** calling `deps.readSource` — not at any call site. `print`/`json`
   modes have `hasUI: false`; RPC has `hasUI: true` but `mode: "rpc"`, and
   `ctx.ui.custom()` itself returns `undefined` there (docs/rpc.md) even if the
   gate were skipped. Every non-TUI path gets a message naming the resolved
   path and byte count — the same headline §Artifacts already allows through
   `ls`/`stat`/`wc` — and never the body.
3. **`openPlanViewer` never receives `pi: ExtensionAPI`.** Only `ctx` and a
   small `deps` object. `pi.appendEntry` and `pi.sendMessage` are therefore
   unreachable from this file by construction, not by discipline: there is no
   variable in scope that names them. `tests/e2e/plan-view.test.ts` scans the
   RPC session file for the artifact body after `/cp-plan`.

**The one model-reachable route, and why it closes here, not at a call site.**
A model cannot type a slash command, but it can run `bash: pi -p "/cp-plan
<id>"` or drive `pi --mode rpc` directly — a fresh process where this extension
loads and `ContextGuard` never fires, because that command line names no
artifact path (`ContextGuard` matches on tool-call *arguments*, and a shell
invocation of `pi` is not one). Both of those land in `ctx.mode !== "tui"`, so
the gate inside `openPlanViewer` is what stops them — which is exactly why the
check lives there and not scattered across every future caller.

**Surfaces**, all thin wrappers around the same `resolvePlanTarget` /
`openPlanViewer` pair:

| surface | when | degrades to |
|---|---|---|
| `/cp-plan <job-id> [--gate [n]]` | any time, including before a checkpoint exists | a path+size notify (RPC) or stderr line (print/json) |
| `/watch`'s output | a pointer line only — path and byte count, appended when `artifacts.has(jobId)` | nothing when there is no artifact |

The decide overlay that used to embed a `View the plan…` step is retired (see
[The decide overlay is retired](#the-decide-overlay-is-retired)); `/cp-plan` is
the way to read a plan.

**Scope.** Viewable: a research artifact (`state/artifacts/<job-id>/report.md`,
ship ids resolved via `Checkpoint.research_id` then `PipelineStore.findByShipId`)
and, behind `--gate`, a gate decision (`state/runs/<research-id>/gate-<n>-raw.json`,
falling back to `gate-<n>.json` when nothing had to be capped) — rendered
through `renderGateDocument` into the same markdown path a report already
takes. Gate files are not guard-protected (`tests/e2e/host-compatibility.test.ts`, "P24 guards": reading run
artifacts, envelopes and verdicts stays allowed), so this adds no new
guard risk. **Not viewable, on purpose:** `events.jsonl` (that is `/watch`'s
surface) and `questions.jsonl` (`question_journal_read` already names `/watch`
as the one sanctioned surface for it; a second pager here would undo the point
of that guard).

**Idle timeout.** `PLAN_VIEW_IDLE_TIMEOUT_MS` equals `AWAITING_DIALOG_TIMEOUT_MS`: a
viewer left open closes itself, so an abandoned pager cannot hold the session.

**Windowing is the viewer's own job.** `render(width)` returns exactly the
viewport's row count every time — header, a slice of pre-rendered markdown
lines, footer — because the main-screen TUI paints a component's full line
list to the terminal; a component that ever returned its whole document would
be the wall of text this job exists to avoid. `Markdown.render` is memoized per
width (measured 22–57ms per render on a 70KB document) and never re-invoked
inside a scroll frame.

**The key map is the contract, and it is matched, never compared.**

| keys | what they do |
|---|---|
| `↓`/`↑`, `j`/`k`, `ctrl+n`/`ctrl+p` | one line |
| `PgDn`/`PgUp`, `Space`/`b`, `ctrl+f`/`ctrl+b`, `f` | one page (viewport minus one line of overlap) |
| `d`/`u`, `ctrl+d`/`ctrl+u` | half a page |
| `g`/`Home`, `G`/`End` | top / bottom |
| `/`, then `Enter` | search; `Escape` leaves the search box, not the viewer |
| `n` / `N` | next / previous match, wrapping |
| `q`, `Escape`, `ctrl+c` | close (returns to whatever opened it) |
| `Enter` | **nothing** — the accidental-answer guard |

Every one of those goes through pi-tui's `matchesKey` (and printable search
input through `decodeKittyPrintable`), never through `data === "G"`. That is
not style: on any terminal that negotiates the **Kitty keyboard protocol** —
Ghostty, Kitty, WezTerm, recent iTerm2, i.e. most of them — a printable key
arrives as a CSI-u sequence (`\x1b[103;2u` for `G`), so the three raw
comparisons cp-9c5 shipped (`G`, `/`, `N`) and the search box's `data.length
=== 1` test were dead on exactly the terminals the operator uses.
`tests/e2e/plan-view.test.ts` (P11b-plan-tui) drives the key map in a real
TUI on a pty, once with Kitty CSI-u bytes and once with legacy bytes.

**The position indicator is chrome, not decoration.** The header always names
the visible range, the total and where it sits — `line 885-902/902 (bot)`,
`(top)`, `(all)`, or a percentage — because an operator paging through 70 KB
has no other way to know that the document moved at all. State changes ask the
host for a repaint (`onChange` → `tui.requestRender()`, docs/tui.md §Using
Components) so a frame is never stale, including when the idle timer fires.

**Not reversed by this feature:** cp-ti5's decision that `/watch --detailed`
never expands an artifact payload stands untouched — that guard is about a
*model-reachable* renderer being called repeatedly to reassemble a plan.
`/cp-plan` is a different renderer on a different, non-model-reachable path,
gated the way this whole section describes; it does not create a second way for
`/watch` (or anything tool-visible) to leak a body.

**Residual, operator-controlled, out of scope:** `PI_TUI_WRITE_LOG`, if an
operator sets it, appends every terminal byte — including a rendered plan — to
a debug log. It is opt-in and not a context path; noted here so nobody
discovers it by surprise, not because this feature changes its risk.

## Status view

[`src/status.ts`](../src/status.ts) is the read-only fleet view: `/status`, its
`--json` snapshot and the persistent widget. It is a **projection of files** —
`state/fleet.json` plus each run's `status.json`, plus one pid probe and an
optional ledger join. It writes nothing, and it is built per call, because a
status view that caches is a status view that lies.

Three layers: `assembleStatus()` (pure, facts in / `StatusSnapshot` out, pinned
by golden files), `StatusReporter` (collects those facts), and the renderers
(`formatStatusTable`, `formatStatusJson`, and the widget's own renderer in
[`src/widget.ts`](../src/widget.ts) over the cell vocabulary all three share,
[`src/status-render.ts`](../src/status-render.ts)). Only the
renderers know about glyphs and column widths.

### Three liveness facts, never collapsed

| field | source | means |
|---|---|---|
| `phase` | `fleet.json` | job policy: `waiting` \| `held` \| `done` \| `failed` |
| `run_phase` | `state/runs/<id>/status.json` | process liveness projected from observed events; `null` when the run has no readable projection |
| `alive` | pid probe, taken now | the pid answered `kill(pid, 0)` |

The renderer's `RUN` cell combines them under one rule: `exited` is printed
**only** for an observed close. A pid that no longer answers prints `no-pid`,
because that is what we know; an absent projection prints `-`. And a record
with `worker.exited_at` is never probed at all — an observed close outranks a
live pid, since pids are reused and observations are not (the same precedence
reconcile uses).

**`stalled` stays retired.** In command-post it was "idle pane + old dispatch +
no `reported_at`": a guess about an unobservable pane. Nothing here is derived
from age; age is displayed, never interpreted.

**Scope, risk and thinking travel with the job, read back verbatim
(cp-status-scope-risk).** The routing decision that picked a job's model
(cp-rte, [§Routing config](#routing-config)) is persisted once, at dispatch time,
on `FleetRecord.routing` (`JobRoutingSchema`: `scope?`, `risk?`, `thinking?`,
`inferred`, `provenance?`, `reasons?`) and carried straight through onto
`StatusJob.routing` — `/status`,
the widget and the status block's "In progress" section never recompute it, so
a rendered value can never drift from what actually routed the job. Two
renderers, `formatScopeRisk()` and `formatThinking()`, share the one convention:

| situation | scope/risk cell | thinking cell |
|---|---|---|
| chosen — the caller named it, or a planner's `self_assessment` did | `S/low` | `medium` |
| inferred (`inferScopeAndRisk` found the signal) | `M?/high?` — `?` **per axis** | `medium` (thinking is never itself "inferred" in this sense) |
| one axis inferred, the other named | `M?/low` — one inferred axis never relabels the other | `medium` |
| defaulted — nobody named it and nothing was found | `-` on that side; routing used `S`/`low`, but nobody decided it | `-` |
| a legacy record with only the one-bit `inferred` flag | read exactly as it rendered then, on both sides | unchanged |
| no `routing` at all — dispatched before this field existed | `—` (em dash), the whole cell | `—` |

The missing-vs-guessed distinction is the point: a legacy job with no recorded
decision must never render as a fabricated `S/low` — that is exactly the
silent-default bug cp-rte fixed for routing itself, now guarded on the read
side too. The table adds `SCOPE/RISK` and `THINK` columns; the widget and the
status block fold both into one `scope/risk/thinking` cell placed right after
the model, and degrade the same way the model already does (dropped whole
before any field after it is touched, never truncated into something else
looking valid) — tokens and cost are never the casualty.

**A long tool call is a measured fact, not a phase.** `current_tool_seconds`
(`jobs[].current_tool_seconds`, `/status`'s `TOOL` cell, `/watch`'s header) is
sourced from the same `current_tool.started_at` the run projection already
records — no second source of truth for it. Past `LONG_TOOL_CALL_SECONDS` it
grows a marker (`bash (7m!)` in the table/widget, `! long-running tool call: …`
as a row note, `current tool bash running 7m !` in `/watch`'s header). This
invents nothing: "this call has been running for 7 minutes" is an observation,
not a guess about *why* — a real build and a wedged editor look identical from
here, so nothing is auto-killed and no `stalled` phase is added. This is the
detection half of the fix for the incident where a worker wedged for seven
minutes inside `git rebase --continue` (no `GIT_EDITOR` set, vi blocked on
stdin) and nothing surfaced it; the prevention half is `NONINTERACTIVE_WORKER_ENV`
(`src/worker-manager.ts`), which sets `GIT_EDITOR`/`EDITOR`/`VISUAL=true`,
`GIT_PAGER`/`PAGER=cat` and `GIT_TERMINAL_PROMPT=0` on every worker at spawn —
not as brief guidance a worker could skip.

**A tool call that has gone silent is surfaced to the parent, once
(cp-wedged-tool-call).** The paragraph above is the *display* half: a duration
rendered where an operator happens to look. It is not enough on its own, and
the incident that proved it is on record — two workers each stopped with
`tool_execution_update` as their final event and sat for **fifteen hours**.
`/status` said `working` the entire time, correctly, because a turn really was
in flight. Both held their leases; one had four modified files that had to be
salvaged by hand. Neither of them was the cp-4dx cause recurring: both were
ordinary non-interactive commands (`npm test … | tail -50` and `npm test … |
grep -A 30 …`), so there was no narrow command left to de-interactivize. What
was missing was not a threshold, it was a *wake*.

An envelope is normally the only thing that wakes the parent session. A wedged
worker files no envelope, so this is the second — and the only other — thing
allowed to: `src/wedged.ts` folds the same file-derived `StatusSnapshot` the
fleet widget already computes, and a newly wedged call arrives as a
`cp-wedged` follow-up message (headline and facts, never a worker's output),
exactly like `cp-envelope`. It is announced **once** per call, not once per
widget tick, and a fresh session re-announces a still-wedged call on purpose.

| | `LONG_TOOL_CALL_SECONDS` | `WEDGED_TOOL_CALL_SECONDS` |
|---|---|---|
| default | 300s (5m) | **1800s (30m)**, `CP_WEDGED_TOOL_CALL_SECONDS` overrides |
| measures | time since `current_tool.started_at` | time since `current_tool.last_progress_at` (**silence**) |
| on `StatusJob` | `current_tool_seconds` | `current_tool_idle_seconds` (optional) |
| effect | a marker in the table/widget/`/watch` | that, plus a `cp-wedged` message to the parent |

Timer knobs (positive finite seconds; unset, blank or garbage keeps the default): `CP_VERDICT_DELIVERY_RETRY_SECONDS`
(120), `CP_CI_WATCH_DELIVERY_RETRY_SECONDS` (120), `CP_REVIEW_SUPPRESSION_SECONDS` (1200, the withheld-verdict
lifetime), `CP_REVIEW_MERGE_WINDOW_SECONDS` (30), `CP_PLAN_VIEW_IDLE_SECONDS` (600, the `/cp-plan` pager idle close).
Read in `src/timer-knobs.ts`; `CP_SCHEDULER_TICK_SECONDS` (30, the parent's schedule tick) is read in `src/scheduler.ts`.

**Hard bounds (`src/bounds.ts`).** Per-job wall-clock per round (default 5400s / 90 minutes) and a cap on `tool_execution_start` events (default 900). Wall-clock precedence: per-dispatch override on `cp_dispatch` > home-local `data/worker-bounds.json` `{"wall_clock_seconds": <positive integer>}` > env `CP_JOB_WALL_CLOCK_SECONDS` > default. The home file exists because the bridge strips `CP_*` before the parent launches, so an env cap never reached workers; a present file whose `wall_clock_seconds` is missing, misspelled or not a positive integer refuses the dispatch, naming the file and field, instead of falling back. Tool-call cap: override > `CP_JOB_TOOL_CALL_CAP` > default. The effective bounds are resolved once and frozen on the fleet record (`bounds`) for direct, script and both pipeline dispatches (start and advance); revive and bounded-recovery redispatch reuse the recorded value, never re-resolve it. A round starts at spawn and again when `cp_send` delivers a prompt to an idle worker (`HardBoundsWatch.rearm`, run log `wall_clock_rearmed: true`); a steer, a follow_up (queued) or a failed send never rearms, and the tool-call count is never reset. A breach requests a graceful stop then kill on the observed-close path, records `failed` with `wall_clock_exceeded` or `tool_call_cap_exceeded` (class names the bound and the measured value), leaves the worktree untouched, and wakes the parent once as `cp-bound` with settle-boundary evidence of what is on disk. `/doctor` reports the effective caps as `config.bounds.wall_clock` and `config.bounds.tool_call_cap`. Soft cost/token budgets are unchanged. Mission-level caps (total spend, total jobs) are declared here and enforced by the mandate ticket, not this module. A wedged call still fires at 30 minutes; at the wall-clock cap the job is ended.

**Binding bounds (`allow_dispatch_override`, cp-7re9).** `data/worker-bounds.json` may also carry `"allow_dispatch_override": <boolean>`; a flag-only file (no `wall_clock_seconds`) is valid, and a non-boolean flag refuses naming the file and field. With `false`, an explicit `wall_clock_seconds` or `tool_call_cap` that differs from the machine value refuses with `settings: <bound> override <x> conflicts with enforced machine value <y> (data/worker-bounds.json allow_dispatch_override=false)`; an equal value passes. The machine value is home `wall_clock_seconds` > env > 5400 for the wall clock and env > 900 for tool calls. The check is in `resolveJobHardBounds`, so it covers direct, queued, pipeline (start and advance, including a stage replaying `wallClockSeconds`) and script dispatch, before preflight and before any lease. Absent or `true` keeps the precedence above. The home file is now read whenever a home is given, override or not, so a malformed file refuses an override dispatch too (it used to skip the file). Revive and bounded recovery keep reusing the frozen `record.bounds` and never re-check.

**Why a duration is allowed here when phases forbid one.** `stalled` is still
retired and nothing about a *phase* is inferred from age. Four things keep
this on the right side of that line:

1. **The fact is structural, not temporal.** The run's append-only log holds a
   `tool_execution_start` with no matching `tool_execution_end`. An unmatched
   pair is an observation, the same kind of fact as an observed process exit.
   `stalled` had no fact underneath it at all: it read a dispatch timestamp and
   guessed about a pane nobody could see.
2. **The duration is a reporting threshold, not a verdict.** It answers "when
   is this already-observed open call worth an operator's attention", never
   "what state is this job in". No `JobPhase` moves, no `RunPhase` moves, and
   no phase is added; `/status` still says `working`, because that is true.
3. **Progress resets the clock.** What accumulates is silence since the last
   `tool_execution_update` *for this exact `tool_call_id`*, not the call's age.
   A build or a backtest that keeps emitting output is never surfaced however
   long it runs — an hour-long ML backtest is legitimate work and stays
   legitimate. A projection written before `last_progress_at` existed falls
   back to `started_at`, and a snapshot with no `current_tool_idle_seconds` at
   all reads as *not measurable*, which is never *wedged*.
4. **Surfacing is not killing.** There is no kill path in `src/wedged.ts` — no
   signal, no lease action, nothing. A wedge and a genuinely silent long build
   are indistinguishable from here, so "possibly wedged" is the honest verdict
   and the operator decides. Ending a worker stays what it already was: an
   explicit operator action (`cp_teardown`, or `/cp-revive` once it is gone).

A dead worker's open call is deliberately *not* reported here: that is already
an observed close with no envelope, surfaced by the widget's ATTENTION section
and classified by `src/failures.ts`. A wedged call is only ever a call on a
**live** worker whose projection says `working`.

**pi's own auto-retry is not a wedge.** After a transient model/API failure pi
restarts its agent loop, which produces `auto_retry_start`/`auto_retry_end` and
an `agent_start` with no matching `agent_end`, with a real pause and no tool
activity in between. `cp-viewer-scroll-stuck-dam` was observed doing exactly
this while healthy, and recovered on its own. Three things keep it unflagged:

- **Agent-level asymmetry is not an input.** The only unmatched pair this reads
  is `tool_execution_start` → `tool_execution_end`, projected as `current_tool`.
  An unmatched `agent_start` cannot reach the detector by any route, and a test
  pins that so a later refactor cannot quietly start treating it as a signal.
- **An in-flight retry is excluded outright.** `RunStatus.retrying` is set by an
  observed `auto_retry_start` and cleared by `auto_retry_end` (and by
  `agent_settled`, `process_exit`, `spawned`). A pause explained by an observed
  event is not a wedge, and `StatusJob.retrying` carries the fact to the
  detector and to the `/status` row note alike.
- **A retry refreshes the progress mark of any call open across it.** The loop
  demonstrably ran, so whatever is still open was not what blocked it, and its
  silence is measured from the retry rather than from a start that may now be
  hours old. This is what stops a stale `current_tool` becoming a permanent
  false positive.

A healthy job has matched tool start/end counts (54/54, in that case) and recent
activity, and matches nothing here. The two casualties had an unmatched
`tool_execution_start` whose last activity was hours old, with a
`tool_execution_update` as the final line in the file.

**Considered and declined: a worker-side bound on each tool call.** A worker
that capped its own tool calls would have to choose a number that is wrong for
somebody: the same 30 minutes that catches this incident aborts the hour-long
backtest that was correct. It also puts the decision in the process least able
to make it — a wedged worker is by definition not running, so a bound it set
itself is enforced by the thing that is stuck. And `timeout(1)` is not
installed on these machines (BSD userland), which three separate workers have
now rediscovered, so the obvious shell-level version is not available either.
The parent is awake, has the files, and can ask a human. It watches.

**Considered and declined: a heartbeat event for a long-running tool call.**
It would keep `event_count`/`last_activity_at` from *looking* frozen while a
worker is merely blocked inside one call. Declined for this fix: it would add
a synthetic event with no corresponding pi RPC activity (the transport genuinely
saw nothing, and `events.jsonl` is supposed to be exactly what was observed),
and `current_tool.started_at` already gives `/status` and `/watch` everything
they need to compute the duration without one. If a future need appears for
`event_count` itself to move during a long call (e.g. a liveness probe distinct
from tool duration), it should be its own `cp` event kind, reviewed on its own,
not bundled into this fix.

### What the port kept, changed and dropped

| `cmdp status` | here | why |
|---|---|---|
| `nodes[]` with `job_id`, `project`, `kind`, `delivery`, `title`, `br_status`, `branch`, `cwd`, `timestamp`, `time_source` | `jobs[]` with the same fields (`cwd` → `worktree`) plus `profile`, `role`, `model`, `run_phase`, `current_tool`, `turns`, `tool_calls`, `usage`, `alive` | the RPC rebuild knows more about a worker than a pane ever did |
| `broker` block, degraded banner | `ledger` block, degraded banner | there is no paste broker; the shape survives because the *policy* does (below) |
| `joined_via`, `cli`, `pane`, `session`, `drawing` | dropped | the join is `job_id` (fleet.json is keyed by it), there is one CLI, and there are no panes |
| `glyph` | renderer-only | it was a field for the HTML dashboard, which is out of scope |
| `edges[]` (muxa parent/child) | dropped | a worker's parent is this session, always |
| `phase: "orphaned"` nodes synthesized from the ledger | `unclaimed[]` | see below |
| `--origin` filter | `--project` filter | origin scoping is deferred; `origin` is still carried on every row |
| `--html`, `--serve`, `--pane` | dropped | explicitly out of scope |
| ported `age()` (`Ns`/`Nm`/`Nh`/`Nd`, negative clamps to 0) | identical | |

**Degradation is a policy, not an accident.** A ledger join that fails (an
unreadable document, a lock, anything) sets `ledger: {ok: false, queried: true, error}`
and the view still renders every worker, with a `LEDGER degraded (…)` banner —
the ported "BROKER degraded (unavailable) -- nodes below may be stale" line.
This is the one place the fleet deliberately does **not** fail closed, and the
reason is that fail-closed protects work: a *read-only* view refusing to show
running workers because a title lookup failed would hide the fleet exactly when
something is already broken. Nothing is dispatched, leased or written from a
degraded snapshot; the degradation is on the record, in the payload.

**`unclaimed[]`** is the ported `orphaned` node, minus the invented phase. It
lists jobs the ledger calls `in_progress` that this home has **no fleet record for** —
real evidence (a dispatch that never landed, a restart that lost a record,
another machine). It is not given a job phase, because the four phases describe
records this home owns, and a fifth phase for something we cannot observe is
precisely the guessing this rebuild exists to end. Its `time_source` is
`br_updated_at` (a fleet row's is always `dispatched_at`), and sub-second ledger
timestamps are truncated to the contract format rather than dropped.
`unclaimed` is measured against the **whole** fleet even when the view is
filtered: a job hidden by `--project` is still claimed.

### Wait reasons on a row

A `held` job's row used to say only what its *worker* was doing (`exited`,
`no-pid`), never why the delivery could not advance. `StatusJob.ci` carries that
context — `head_sha` and `state` straight from `state/ci-watch.json`'s last
observation, plus `reviewed` when a `cp_review` **pass** exists for that exact
head (`state/runs/<id>/review-<n>.json`, read by `readReviewPassHeads`). Carried,
never re-derived: `/status` and the widget stay files-only, because a `gh` call
on a render path is not a widget.

`waitReason()` ([`src/status-render.ts`](../src/status-render.ts)) is the one
rule over those facts, shared by both renderers — the table prints
`waiting on: <phrase>` under the row, the widget appends `waits: <phrase>` to
the activity cell (bounded, and dropped whole with the column when the terminal
is narrow):

| fact | phrase |
|---|---|
| no head on record, `delivery:pr` | `a pushed head on origin` |
| `in_progress` / `unknown` | `CI on <head>` |
| `superseded` | `CI to start on <head>` |
| `failed` | `a fix for red CI on <head>` |
| green (or the gate's `unreviewed`), no review pass on that head | `review of green <head>` |
| green, reviewed head | `merge of reviewed <head>` |
| `already_merged`, `job_gone`, a reviewer in flight, or any job not `held` | nothing at all |

`ci.state` is a bounded string on the contract only because `contracts.ts`
cannot import the gate that imports it; its producer is `ciStateOf`
([`src/ci-watch.ts`](../src/ci-watch.ts)) and its type is `MergeAskCi`, so
`waitReason`'s switch is keyed on that union through a compiler-checked
`Record<MergeAskCi, true>` — a classification added to the gate cannot slip past
this renderer. Any value that is *not* a member falls through to `CI on <head>`,
which is the one deliberate free-string path: a file written by a newer (or
hand-edited) home still names a head worth waiting on.

Every phrase fits `WAIT_REASON_MAX_CHARS` (27, the length of
`a fix for red CI on d48a81d`), and that is a **bound the phrases satisfy**
rather than a truncation applied to them: the widget sizes its cell from the
constant, so a short sha is never cut in half — half an identifier in a status
row is worse than none.

Three deliberate absences. **A job that is not `held` has no wait reason**: a
live worker's row already says what it is doing, so active and unblocked rows
are byte-identical to what they were. **A reviewer in flight is not a wait
reason either**, though it is plainly a wait: both surfaces already say so where
it belongs (`review 2 running 4m (deadline …)` under the table row, `review 2 ⋅
4m` in the widget's activity cell), and one fact printed twice on one row is
noise. The suppression lives in `waitReason` itself, so the two renderers cannot
disagree about it. And **a pending checkpoint is never rendered here**: an
authorization is a human decision that lives in **Awaiting you** (§The awaiting
store), and restating it as an ordinary blocker would give one decision two
homes. Nothing here is parent-authored judgment — that is what the status
block's `waiting_on` is for.

### Filters, counts and the widget

- `include: "active"` (default) shows `waiting`, `held` and `failed`; `"all"`
  adds `done`. Torn-down jobs are history, and history is the ledger's job.
- **Counts must equal rows.** `validateStatusSnapshot` re-checks every count and
  the job-id uniqueness before `assembleStatus` returns; a snapshot that
  disagrees with itself throws rather than renders. `usage` totals only the
  rows shown, so a filtered view's total matches what is on screen.
- Row order is fully specified — phase (`waiting`, `held`, `failed`, `done`),
  then oldest dispatch, then job id — because golden files are the test and
  "whatever the map iterator did" is not an order.
- The **widget** (`ctx.ui.setWidget`, key `command-post`) renders from
  `statusNow()` — **files only** — because it also refreshes on a
  timer (`WIDGET_REFRESH_MS`, unref'd) so ages and tool names stay true between
  events. Identical lines are never re-sent: in RPC mode every `setWidget` is a
  protocol message. An empty fleet clears the widget instead of drawing a header.
  Its layout is [§The widget](#the-widget) below.
- Titles come from the ledger's job list, and only `title` and `status` are kept from each job.

### The widget

[`src/widget.ts`](../src/widget.ts) is the widget's renderer:
`renderFleetWidget(snapshot, {width, maxLines, awaiting, ascii})` in, one
`{text, role}` per line out. It is pure — every age is measured against the
snapshot's own `generated_at` — so the golden files need no terminal, no clock
and no theme. `statusWidgetLines` is the plain-string adapter.

**Grouped by what it asks of you.** One line per worker, sorted by phase, gave
every row the same weight, so the one row that needed a human was invisible.
Three sections instead, in this fixed order, each drawn only when it has a row:

| section | membership (`jobState`, `src/status-render.ts`) | glyphs |
|---|---|---|
| `NEEDS YOU` | `open_question`, or an open Awaiting-you item names the job | `?` asked · `◆` decision |
| `ATTENTION` | `phase === "failed"`; `run_phase === "exited"` with no envelope; a tool call open past `LONG_TOOL_CALL_SECONDS`; plus the `unclaimed` note | `✗` · `!` |
| `RUNNING` | **everything else** | `▶` working · `○` idle/other |

`RUNNING` is the residual on purpose: membership is total, so a job can never
fall out of every section and disappear. Row order within a section is
unchanged (phase, then oldest dispatch, then job id), and the three liveness
facts stay uncollapsed — policy is the section, liveness is the word on the
row, so nothing has to be parenthesised as `working (held)`.

**Height: `WIDGET_MAX_LINES = 10`, marker included.** pi slices a widget at
exactly ten lines and appends its own `... (widget truncated)`
(`InteractiveMode.MAX_WIDGET_LINES`), so ten is a ceiling, not a taste — past it
our overflow line is what gets eaten. Allocation: the `⧗` marker, the headline,
then one header plus at least one line per section, then the remainder by
priority (`NEEDS YOU`, `ATTENTION`, `RUNNING`). Overflow collapses **per
section** with a count (`… 8 more running (/status)`); `NEEDS YOU` is collapsed
last and never dropped without its count. Below the floor every section
collapses to one summary line.

**Width is a parameter, never a guess.** In the TUI the widget is a component
factory, so `render(width)` is handed the real width; over RPC (where factories
are ignored) it is the documented `WIDGET_MAX_WIDTH = 100` fallback. This
matters because pi *wraps* an overlong widget line rather than truncating it
(`Text#render` → `wrapTextWithAnsi`, with a one-column inset on each side): a
line over budget silently becomes two and the editor jumps. The old renderer
chose its degradation **per row** against a hardcoded 100, which is why the
model vanished from exactly the two rows with the longest job ids. The ladder now
runs once for the whole fleet — first dropped to last: `SCOPE/RISK/EFF` →
`MODEL` → `TOKENS` → `TOOL` — so a column is on every running row or on none.
Never dropped: the glyph, the job id (truncated with `…`, minimum 12 columns),
the state/summary text, the age and `COST`. Floor: 60 columns.

**No blank lines, ever.** `Text#render` returns nothing for a whitespace-only
line, so a spacer would vanish in the TUI and survive over RPC — two layouts
from one renderer. Section headers are the separator.

**One unit per column.** `formatTokens` picks a unit per value, which is right
for a cell and wrong for a column (`558.2k` above `2.39M` cannot be compared).
The widget's `TOKENS` column takes one unit from the fleet maximum
(`chooseTokenUnit`); `/status`'s table is unchanged.

**Typography, and what a terminal cannot do.** The operator asked for the worker
rows in a smaller font than the headers. **No terminal application can set a
font size** — pi's `Theme` exposes exactly `fg`/`bg`/`bold`/`italic`/
`underline`/`inverse`/`strikethrough`, a widget is a list of lines, and a cell's
size belongs to the emulator. Double-height (DECDHL) is not a substitute: pi
renders a diffed, padded, full-width buffer and would count a double-height line
as one row while it occupied two. So the hierarchy is carried by intensity,
named rather than silently swapped — marker `bold`+`warning`, headline
`bold`+`text`, section headers `bold`+`accent` (`error` for `ATTENTION`),
running rows `text` for the job id and `dim` for everything after it. The mapping
lives in `extensions/command-post/fleet-widget.ts` and runs **only** in the TUI
path; RPC gets plain strings, because a client receives them verbatim. Colour is
never the only carrier: every state is also a glyph and a spelled-out word, so
`NO_COLOR`, a monochrome terminal and the RPC path lose emphasis and lose no
information.

**ASCII fallback.** `CP_WIDGET_ASCII=1` maps `○◆✗▶⧗…·—` to `o # x > ! ... - --`
and replaces any other non-ASCII with `?`. It is an env flag because this repo
has **no terminal-capability detection**; inventing a probe here would be a
guess, and a guess about the terminal is the defect this design fixed.

### The status block is opt-in

It is **opt-in** (AGENTS.md §Status block): the parent renders it when a status
summary is asked for or a turn needs the full picture, and not otherwise.

This is a guidance change only — no gate moved. Nothing in `src/` renders,
requires or counts blocks, so every rule that reads or writes through the same
paths behaves exactly as before:

- An **open Awaiting-you row** is durable in `state/awaiting.json` and reachable
  without any block: the widget marker (`⧗ N decisions awaiting you`) and
  `/cp-decide` both read the store directly.
- A **deferred merge ask** is likewise stored, re-gated on every render of the
  set (`awaitingSnapshot`, and the sync widget path for display), and raised
  **by the two events that can change the answer, in runtime** — a `cp-ci`
  observation and a passing `cp_review` verdict (§The deferred-row recheck is
  runtime). This used to be prompt guidance ("always end such a turn with
  `cp_status_block`"), i.e. a model behaviour: an omitted call left a now-ready
  decision hidden. It is now `src/deferred-recheck.ts`, so a row surfaces on the
  event its blocking fact changed, whatever the parent does with its turn.
- A row deferred on **`unknown`** has the one gap those two events do not
  cover: observability can come back with nothing to announce (`gh` reachable
  again, a run finally listed for a branch nobody pushed to since). No event
  fires, so the fallback is manual — the parent invokes `cp_status_block`
  itself, and that render re-gates the row. "It comes back by itself" is true
  of the `ci` and `unreviewed` causes; for `unknown` it is true only when a
  `cp-ci` tick observes the change.
- Review, authorization and merge authority are untouched: a block was never
  evidence and never permission.

That guidance is the *only* thing per-turn rendering ever provided, and it is
checked statically: no module under `src/` imports `status-block.ts` except the
two that render (`awaiting-rows.ts`, `shipped-seen.ts`), and no `src/` module
references `cp_status_block` outside a comment (`tests/status-block-retained.test.ts`).
The gates — `AwaitingStore`, `evaluateMergeAskCi`, `reviewDeferred`, the CI/PR
watch — hold their invariants with no block rendered at all; a render only
decides *when* an operator sees a row, never whether the rule applied.

### The status block's Shipped memory is persisted, keyed by session

AGENTS.md §Status block: Shipped is "capped to what is new since the block you
last rendered this session; a job already shown collapses to a one-line count
instead of repeating its row". `renderShipped` implements that as a pure
function of an already-shown set, and always did.

The set itself used to live in one `Set` in the extension's activation closure,
reset in the `session_start` handler. That is not the same thing as "per
session": pi fires `session_start` with `reason: "startup" | "reload" | "new" |
"resume" | "fork"`, and a reload emits `session_shutdown` for the old extension
instance and `session_start` for a new one **inside the same session, with the
same conversation and the same session id**. Every reload therefore dropped the
memory, and the next block replayed the session's entire shipped history (~80
rows, observed twice), burying the Awaiting-you table above it. The block before
it and the block after it were both correct, because the replaying render
refilled the set — which is exactly why it read as intermittent and unrelated to
its own inputs.

So the set is durable: `state/status-block-shipped.json`, one entry per session
id (`ctx.sessionManager.getSessionId()`), read from disk on every render and
written back after it (`src/shipped-seen.ts`). A new extension instance in the
same session sees what the previous one reported; a genuinely new session starts
empty, which is the contract. Bounded by `SHIPPED_SEEN_KEEP_SESSIONS` sessions
and `SHIPPED_SEEN_MAX_IDS` ids per session, oldest dropped first.

**Why the session id is the right key, and the evidence for it.** The claim this
rests on is that a reload keeps the id, so the memory it keys is still the right
memory. That is not inferred from the reason list; it is what pi's own reload
does. In `dist/core/agent-session.js`, `AgentSession.reload()` emits
`session_shutdown { reason: "reload" }`, invalidates the old extension runner,
reloads settings and resources, rebuilds the *extension* runtime, and emits
`session_start { reason: "reload" }` — it never touches `this.sessionManager`,
which is assigned exactly once, in the constructor. So `getSessionId()` returns
the same string before and after a reload, while every variable in the old
extension instance's closure is gone. That asymmetry is the defect in one line,
and it is why the fix moves the state rather than the reset.

The other branch is pinned by a test rather than assumed away: if a rebind ever
*did* produce a new id, the contract for a new session applies — the set is
reported once, nothing throws, and the previous session's entry survives
untouched in the file (`tests/e2e/wake-delivery.test.ts`, S20 shipped scenario).

**A corrupt file is degraded for one render, not forever.** `read()` throws on
an invalid document, and `record()` reads before it writes — so without care one
bad file would fail every read *and* every write from then on, replaying a
section on every render for the life of the home. Instead the write rebuilds the
file from empty and says so, and every degradation message names the file and
states that `state/status-block-shipped.json` is safe to delete: it records only
which rows have already been printed, so deleting it costs one repeated section
at most. The rebuild's own cost — other sessions' entries in the unreadable file
are gone — is named in the same warning.

**Concurrency: atomic writes, no lock, and a bounded worst case.** The file is
written only by `cp_status_block`, i.e. by an attached parent taking a turn; no
worker and no timer touches it. The write is `atomicWriteJson` (temp → fsync →
rename) — the mechanism cp-nqj established for every whole-file write here (§No
write ever truncates a memory file), because `writeFileSync` opens `O_TRUNC` and
a kill between the open and the write leaves nothing; `durableAppend` is the
wrong half of that precedent for a document that is rewritten rather than added
to. A structural test in `tests/shipped-seen-retained.test.ts` keeps this store on that
path, exactly as `tests/memory-retained.test.ts` does for the memory files. So a reader
never sees a torn document and two parents on one home cannot corrupt it. They
can interleave: each writer re-reads, replaces its own
session's entry and copies the rest, so two writers that read before either
writes can lose *another session's* entry — whose cost is one repeated Shipped
section in that other session, never a wrong row and never a lost PR url.
Sequential writers (the normal case, including a reload replacing a parent) lose
nothing, which is pinned by a test. A lock is deliberately not taken: it would
prevent a duplicated section and risk a stale lock file blocking the parent's
only report.

What this deliberately is **not** is a cap on the Shipped section's output. A
full replay is evidence that the seen-set was lost; truncating the rows would
have hidden that evidence and left the cause in place. Nothing here truncates a
row, and nothing here drops a PR url.

Degradation is loud, never silent: an unreadable or unwritable memory is a
warning through the tool's own `warn` channel (`ctx.ui.notify`, or stderr
headless) and the block still renders. Within one process an in-memory mirror is
unioned with the file, so a failed *write* cannot make a row this process
already printed look new to the very next render.

### Where long output goes

`/status` and `/doctor` render documents, not notices, so a payload longer than
`LONG_OUTPUT_LINES` (6) is delivered as a **durable entry**
(`pi.appendEntry("cp-output", …)` with a registered entry renderer) instead of
`ctx.ui.notify`. Entries render in the transcript, survive the session, and
**do not participate in LLM context** (docs/extensions.md) — so this changes
where the operator reads a 40-line table, not what the model can see, which is
nothing either way.

Two exclusions, both asserted in `tests/e2e/command-output.test.ts`:

- **`--json` always notifies.** Headless callers (and this repo's own RPC tests)
  read `extension_ui_request`; an entry carries no protocol event, so a JSON
  payload delivered as one would be invisible to the caller that asked for it.
- **Only `ctx.mode === "tui"` gets entries.** In RPC mode `hasUI` is true because
  the dialog sub-protocol works, but the client is a program.

Without a UI at all (print/json modes) the text goes to **stderr**: stdout
belongs to the transcript and the event stream.

## Watch

[`src/watch.ts`](../src/watch.ts) renders `state/runs/<job-id>/events.jsonl`.
It replaces `muxa tail`, and the difference is the point: `muxa tail` scraped a
terminal pane, so it could show only the last lines of *text* and could not tell
a working worker from a hung one. The log is a fact stream the parent teed
itself, so the viewer renders **events** — tool calls with the argument that says
what they did, turn ends, assistant text, envelopes, gate decisions, budget
warnings, the observed exit — and behaves identically while a worker runs and
long after it is gone.

For a ship job, `/watch <job-id> --diff` lists the current run's retained
commits. Generation zero is the dispatch baseline. Subsequent generations
correspond to accepted envelopes, including review repairs, CI fixes,
conflict fixes and follow-ups. `/watch <job-id> --diff 2` compares generation
one to two. The dashboard's **Diff** tab offers the same comparison alongside
the existing recorded PR diff. The PR diff keeps its merge-base behavior.
A generation comparison uses the two snapshots directly, including after a rebase.

The parent records full commit IDs in `state/runs/<job>/checkpoints.json`
and pins them under `refs/cp-history/<job>/<dispatch-ms>/g<N>` in the project
clone. Teardown removes the temporary revive ref and retains these history
refs locally. Missing objects, a reported head differing from the checkout,
or a moved pin make evidence unavailable. The reader never falls back to a
live branch. `GET /api/checkpoint-diff` accepts only a job `id` and optional
positive `generation`. Both surfaces use the viewer's existing path filters,
disabled text conversion and external diff, and a 256,000-byte patch limit.
There is no restore action or implied review, test or merge authority.

Surface: `/watch <job-id> [--detailed] [--last N] [--export | --diff [generation]]`, in the parent
session. **There is no CLI** (T30): `cmdp watch` existed, nothing but a human
ever ran it, and `/watch` already did everything it did except an unbounded live
tail. A second entry point had to keep agreeing with the parent about the home,
the fleet and the renderer, so it was deleted along with `follow()`. A live tail
is `tail -f state/runs/<job-id>/events.jsonl` — the log is a file on purpose, and
that is also what makes it readable post-mortem, by a restarted parent, or by a
parent that never dispatched the job.

### Who is allowed to loop

| | `/watch` (the parent session) | `tail -f events.jsonl` (a human) |
|---|---|---|
| follow | **refused**, and the error says why | as long as you like; it is your terminal |
| default extent | the last `PARENT_TAIL_DEFAULT` (40) lines | the whole file |
| `--export` | **prints** `pi --export <session-file>` | run it yourself |

This is the ported "inspect once, do not loop" rule, mechanised. The parent
wakes on envelopes (T16) and never polls, so a follow loop inside its session
would be both pointless and expensive; a bounded tail is the most it needs. And
`--export` produces a whole transcript, so the parent gets the *command* rather
than the output: the one thing its context must not become is a place other
sessions' contents are pasted.

### Bodies, caps and torn writes

- A worker's run log records what the worker did, **including text it wrote**
  (see [§Artifacts](#artifacts-and-parent-context-guards) — this is the
  surface `watch` renders). So every rendered line is clipped to
  `WATCH_LINE_CAP` (200 chars) in both modes, and detailed mode shows at most
  `WATCH_DETAIL_LINES` (5) lines of one event's payload and says how many it
  dropped. A viewer summarizes work; it never reproduces an artifact.
- **An artifact payload is never expanded** (cp-ti5, decided). Those caps bound
  one *event*, not a session, and `/watch --detailed` can be called repeatedly —
  so a patient parent could reassemble a research plan in its own context, which
  is precisely what the T19 guards exist to prevent — a decision §Reading the
  plan (cp-9c5) does not reverse: that section's viewer is a different,
  non-model-reachable path (a slash command and a dialog, never a tool call),
  gated on a real TUI a human is looking at, not a renderer a model can call
  repeatedly. A tool call whose arguments
  name the artifact store (or `CP_ARTIFACT_PATH`) is remembered by its
  `toolCallId` at `tool_execution_start`, and its `tool_execution_end` renders
  one line saying the payload is not shown, with `cp_artifact get` named as the
  way to obtain it. That includes the **failure** headline, which clips the
  payload as well — the first implementation redacted only the detail lines and
  leaked the body into the summary. The alternative (restrict `--detailed` to a
  CLI, as `--follow` once was) stopped being available when T30 deleted the CLI:
  `/watch` is the only viewer, so the rule has to live in the renderer.
- **An unknown run is not an idle one.** A job id this home never dispatched is
  `WatchError` `unknown_run` — the ported `muxa tail` behaviour (which exited
  **2**), for the ported reason: nobody may read "no output" as "idle". A
  path-unsafe id is refused before it touches the filesystem (`unsafe_id`), and
  `knows()` is total, because a probe must not throw on hostile input.
- **A torn log still renders.** `parseWatchLines` skips lines that are not JSON,
  counts them, and the view says so. This is deliberately *softer* than
  `parseEventLog`, which still throws for state-critical paths
  (`rebuildStatus`): a projection built over a hole would be a wrong number,
  while a viewer refusing to open the log of a worker that was `kill -9`'d
  mid-append fails exactly when it is needed most. `follow()` buffers partial
  lines and never parses one — the log is append-only, so a short read means
  "mid-line", and the completed line parses whole.
- A follow and a post-hoc render of the same log produce the **same lines**
  (asserted), because both fold the same events through the same renderer.
- `--export`'s session file comes from the fleet record, then the run
  projection; a missing or deleted session file is reported, never invented,
  and the answer names the run log as the history that survives.

## Doctor

[`src/doctor.ts`](../src/doctor.ts) diagnoses the environment: `/doctor` and
`/doctor --json`. Ported from `cmdp doctor` minus muxa, tmux, worker CLIs and
Slack. Three rules carried over, and they are the design:

1. **A finding names its fix.** The old shape was `{what, kind, fix}`;
   `validateDoctorReport` now *refuses* a report whose non-`ok` finding has no
   `fix`, so "a diagnosis nobody can act on" is a contract violation rather than
   a style problem. Branch on `check`, never on the prose.
2. **Advisory stays green.** `warn` is for degraded-or-absent-by-choice (no
   `data/routing.json`, no `state/` yet, a dead worker
   reconcile will handle). `error` means *this home cannot dispatch*, and only
   an error sets the exit code (`DOCTOR_EXIT_BROKEN = 2`, ported). A fresh home
   is therefore green, which is what makes the green meaningful.
3. **Read-only.** Doctor creates nothing and repairs nothing — it is what an
   operator runs when they already do not trust the state. Fleet findings are
   *reports*: a dead worker is a `warn` with the revive command, and moving it to
   `failed` stays reconcile's job (`session_start`).

Checks: `host.*` (git, treehouse, pi, gh required; tmux optional), `ledger.*`,
`package.*` (worker-reporter, profiles validate, one profile per role, every
`briefTemplate` exists), `config.*` (routing/budgets/projects parse) including
`config.budget.<profile>` (each profile's live effective ceiling against the
current `data/budgets.json`, `warn` when the fleet config clamps it — cp-sr5),
`models.*`, `scaffold.*`, `home.gitignore`, `fleet.*`, `session.tools`, and
`storage.*` (warn-only: stray files in `state/`, home entries outside
`.pi-command-post/` (listed for review, never moved), a `handoffs_dir` outside the home,
retired integration files by existence only (`storage.retired_integration`); see
[storage.md](storage.md#doctor-checks)).

When the home is also the running package's source checkout, `/doctor`
(`home.checkout`) and `cp_next` compare HEAD with the local `origin/main` ref.
A clean, strictly behind checkout warns: `home is N commits behind origin/main:
git merge --ff-only origin/main, then restart the parent at a quiet point`.
Dirty, ahead, diverged, and separate state homes receive no update advice;
an unreadable comparison is reported as unavailable. This is advisory only:
no fetch, pull, merge, or restart is performed, and dispatch recommendations
do not change. The comparison sees only the last fetched remote-tracking ref.

### Foreign tools (`session.tools`)

The artifact-body guards hook only `read` and `bash` (plus `grep`/`edit`/`write`
for the same paths). A global extension or skill (pi-lens, fetch tools, other
agent skills) can still read `state/runs/<id>/artifact.md` and pollute the
parent's context. At `session_start` the extension records `pi.getAllTools()`;
`/doctor` diffs that list against pi builtins (`PARENT_BUILTIN_TOOLS`) plus
command-post's own `cp_*` tools, and **warns** (never errors, never refuses)
about the rest, with a capability guess (`file_read` / `shell` / `network`)
from the tool name and parameter schema. Tools that can read files or run a
shell are marked *outside guard coverage*.

A headless bridge parent is started with `PARENT_BRIDGE_FLAGS` (`--no-extensions
--no-skills`) plus `-e` the command-post extension and `--skill
<home>/skills/<name>` for each `PARENT_SKILLS` entry (`cp-memory`, `cp-self-review`, `cp-pr-review`, `cp-org-pr-review`; each falling back to the package's shipped copy when
the home has none), so that path reports zero foreign tools and loads no
implementation skills. The doctor check is for a human-launched TUI parent that still loads
global extensions.

**Limits.** The guess is a name-and-schema heuristic, not a sandbox. Guards
still do not wrap unknown tools: a foreign file tool is warned about, not
blocked. Extending the guard to every tool whose arguments mention `state/`
would also refuse command-post's own tools (`cp_artifact`, `/watch` paths).


### Models, and the probe that must not lie

`models.<role>` resolves each profile through routing and the availability probe.
With no live registry (a headless caller) the answer is `models.probe: ok,
"not probed"` — claiming a model is missing because we could not ask would be a
false alarm. With a registry: reachable is `ok` and unreachable is an `error`
naming `pi auth`; a route whose whole candidate list is unusable is that error,
naming each candidate and its reason, and a route carried by a fallback is `ok`
with `fallback from <preferred>` in the summary (pi-command-post-0a9). This is the check
that catches the expensive mistake: a lease and a branch cut for a worker whose
provider has no credentials.

T25 amendment (a bug the acceptance test caught): `CommandPostOptions.modelRegistry`
is now a **getter**, not a value. The composition root is built once per session
but the registry arrives on whichever `ctx` calls first — a widget refresh has
none, a tool call does — so a registry captured at construction silently froze
the probe as "unavailable" for the rest of the session.

### Models are resolved the way a job would resolve them

Rubric rows may name a `project` (cp-cxt), so probing with a synthetic project
reported the model a *fake* job would get: a home with per-repo policy could be
told it was green while a real project's model was unauthenticated. `#models()` therefore resolves each role once for the probe
context **and once per registered project**, and emits a `models.<role>.<project>`
row only when that project's answer differs from the role default — one row per
role per project would bury the finding that matters.

Two honest edges, both reported rather than implied:

- **Every scope and risk is exercised (routing T5).** The probe used to resolve
  at `scope: S`, `risk: low` only, so a row that fires for `L` or `risk: high`
  was listed as unexercised and its unreachable model was discovered by the
  first big job of the day. `#models()` now resolves the whole `PROBE_COMBOS`
  grid (3 scopes x 2 risks) for every profile and every registered project.
  Cost and output stay bounded by **dedup, not by asking less**: `resolveModel`
  is pure over the config and the probe (no inference call, no auth refresh, no
  write), and identical answers share a row instead of repeating. Dedup is keyed
  by the answer **and** the combinations that produced it, at two levels:

  - **within one project** — combinations that resolve the same way share one
    finding that names them (`scope/risk: S/low, M/low, …`);
  - **across projects** — a project whose whole grid answers the way the
    baseline does adds no row at all, and projects that answer the same way as
    *each other* share one row that **names every one of them** (`implementer in
    web, mobile: …`, bounded, with a `+N more` count past `MAX_LINT_DETAIL`).
    Naming them is the point: silently keeping only the first would leave a
    project whose model cannot be reached mentioned nowhere, which is cp-2bm's
    own bug one level up. (In practice an unreachable model rarely dedups at
    all — the refusal names the row that chose it, so two projects routed by two
    different rows are two findings.)

  What `models.rubric`
  warns about now is derived from what actually fired — including a row that
  fired and was then refused (`RoutingError.rule`), which is not the same thing
  as a row nothing reached: a row **no** probe could
  reach — it names an unregistered project, or an earlier row shadows it — and
  its fix names `cp_dispatch dry_run`, which really does show a job's route
  (`cp_check` never selected a model; it takes one as an argument).
- **An unreadable registry is not silence.** If `data/projects.json` cannot be
  read, `models.projects` says only role-level resolution was checked. Swallowing
  that would be the same bug in a new place.

The configured-policy checks live beside the config, not here:
`config.routing.shadowed` (warn) and `config.routing.effort` (error, and only
with a live registry) are described under
[Routing config](#routing-config); a duplicate rubric id is refused by
`loadRoutingConfig` itself and therefore arrives as the `config.routing` error,
naming the colliding rows.

### install-tools: the mutating half doctor deliberately isn't

A fresh home has no supported way to get `REQUIRED_TOOLS` onto PATH; doctor
only names the gap. `node scripts/install-tools.ts` is the separate script
that closes it — doctor stays read-only, so this is not a mode of doctor, it
is a different file.

- **One list, not two.** `REQUIRED_TOOLS` and each tool's install spec live in
  [`src/tool-manifest.ts`](../src/tool-manifest.ts); `doctor.ts` imports the
  same array (`tests/tool-manifest.test.ts` asserts identity, not just equal
  values) and `TOOL_INSTALL` is typed as `Record<RequiredTool, ToolInstallSpec>`,
  so a tool added to one without the other fails `tsc`, which `npm test` always
  runs first.
- **Never shadow.** A tool already on PATH — once or more than once — is left
  alone; more than one match is reported as the same `host.<tool>.conflict`
  hazard doctor catches, not installed over.
- **`--dry-run`/`--check`** prints the plan, mutates nothing, and exits
  non-zero when anything is missing, so it doubles as a preflight.
- **No silent sudo.** `git` on Linux has no non-sudo install path in any
  distro-agnostic way, so it is reported (`kind: "manual"`), never run.
- **pi is special.** If `pi` is missing from PATH but `PI_SESSION_ID` or
  `PI_CODING_AGENT` is set in the environment (a live worker's own env), the
  script is running inside a pi session and refuses to install or replace pi
  from there.
- Core logic (`src/install-tools.ts`) is dependency-injected the same way
  `Doctor` is (`which`/`run`/`env`), so its policy is tested without touching a
  real machine; `scripts/install-tools.ts` wires the real world once, at the
  edge.

### install nudge: the discovery half neither of the above is

A fresh clone's user has no way to learn that `npm run doctor:install` exists
until something already failed. [`src/install-nudge.ts`](../src/install-nudge.ts)
closes that gap without adding a second probe:

- **Reuses detection, adds no new one.** `computeInstallNudge` walks the same
  `REQUIRED_TOOLS` (`src/tool-manifest.ts`) with an injected `which` — the
  parent extension wires it to `doctor.ts#whichAll`, the same function `Doctor`
  itself uses.
- **Fires once, at `session_start`**, in the parent extension
  (`extensions/command-post/index.ts`) — the point a fresh clone's user is
  already sitting at, before any command fails. A module-scoped flag keeps it
  to one line per session; nothing is written to disk, so there is no
  first-run marker to go stale.
- **Silent once everything is present.** No missing tool means no output, no
  finding, no state change — the steady state after installing is exactly as
  quiet as before this existed.
- **Read-only, matching `/doctor`'s own contract.** It only formats a string;
  it does not install, does not shell out, and never suggests `sudo`.

## Memory

Three files under `data/`, ported from command-post's `cp-memory` skill and the
contracts `bin/install.sh` scaffolded. [`src/memory.ts`](../src/memory.ts) owns
the mechanics; [`skills/cp-memory/SKILL.md`](../skills/cp-memory/SKILL.md) owns
the judgment (what generalizes, what supersedes what, when to consolidate).

| File | Role | Write rule |
|---|---|---|
| `data/learnings.md` | curated core, loaded every session start | append-only (`cp_memory promote`, proved on the bytes by `assertAppendOnly`); removal only through `cp_memory retire`, which is a move to `archive.md`; budget `LEARNINGS_MAX_LINES` (60) |
| `data/candidates.md` | observations awaiting routing | append-only, one dated line (`YYYY-MM-DD <lesson>`) |
| `data/archive.md` | demoted or absorbed entries | append with provenance; never delete |
| `data/curation.jsonl` | the audit trail of every promotion, rejection and retirement | append-only, one JSON record per decision |

Tiers live on learnings lines as trailing HTML comments: `<!--P-->` pinned
(never decays), `<!--a:DATE-->` aging (stale at `AGING_STALE_DAYS` = 30),
`<!--p:DATE-->` perishable (stale at `PERISHABLE_STALE_DAYS` = 7, and must name
a checkable expiry). Each file carries its own contract as a header comment, so
the rules travel with the memory rather than living only in a skill nobody has
loaded.

### What moved from prose into code

Every one of these was a rule the model had to remember, and is now a property
of the only function that can do the thing:

- **Capture cannot reach learnings.** `captureCandidate` is the module's only
  append and it writes to `candidates.md`. The ported "never blind-append to
  learnings / capture is not promotion" is now structural.
- **Archiving is a move.** `archiveEntry` writes the provenance line to
  `archive.md` **first**, then removes the original, so a crash leaves a
  duplicate (recoverable) rather than a hole (not). It refuses an inexact line
  match and an empty reason: provenance is the point.
- **No write can truncate a memory file** (cp-nqj). `writeFileSync` opens
  `O_TRUNC`: the target is **zero bytes** between the open and the write, so a
  process killed in that window left `data/learnings.md` empty — the whole
  curated memory, not a line of it. That window was on every retirement
  (`archiveEntry`) and every capture (`captureCandidate`). Both now write
  through `atomicWriteText` (tmp → `fsync` → `rename`, per-call temp name), so a
  crash mid-write leaves the previous file whole and a failed write leaves no
  staging litter. What did **not** change is the append: `learnings.md` and
  `curation.jsonl` are written with `durableAppend` (`O_APPEND` + `fsync`),
  because a read-modify-write would trade this tear for lost updates — measured,
  424 of 1600 concurrent writes survive a read-modify-write against 1600 of 1600
  through `O_APPEND`, and the operator's own hand edit is one of those writers.
- **Decay is dated arithmetic.** `decayCandidates` applies the two windows;
  pinned never decays and an **untiered** entry is never decayed either — it is
  reported as the contract violation it is, because guessing a tier would
  silently archive somebody's note.
- **An off-shape candidate is reported, not dropped** (cp-2lh). `scanCandidates`
  counts `YYYY-MM-DD <lesson>` lines and returns the rest as
  `malformed_candidates`, which `/memory status` prints with the shape it wanted.
  Curation reads what the file says it contains, so a line the counter cannot see
  is a lesson that will never be promoted — invisible, not merely uncounted. Same
  treatment as an untiered learning: named, never rewritten, because a status
  command that edits somebody's note is worse than one that complains.
- **The scaffold is idempotent.** `ensureMemoryScaffold` is the ported
  `write_if_absent`: an existing file is left byte-identical, because the one
  unforgivable bug in a scaffold is overwriting curated memory. It runs on every
  `session_start`, which is why `data/` exists in a home that has never
  dispatched.
- **The session-start read is bounded.** `sessionStartDigest` loads the entries
  (never the header), truncates at the budget and says how many it dropped — the
  budget exists precisely because this text enters every session's context. A
  fresh home returns nothing rather than announcing that it has no memory.

Delivery: the digest reaches the parent as a hidden `cp-memory` custom message
sent with `triggerTurn: false` at `session_start` and again after every
successful compaction, skipped when the branch already holds the same digest
(`changedDigests`), so it is in context when the operator speaks and never
triggers a turn of its own. Memory is background, not an event.

`/memory status` renders budget, tiers, decay candidates, untiered lines and
off-shape candidates, plus the curation pass's arithmetic; `/memory capture
<lesson>` is the capture path, and `/memory curate` / `/memory audit [line]` are
the operator's read-only windows onto the parent's own pass. The **judgment**
stays a skill — what generalizes, what supersedes what, what is noise — while
the pass itself is the parent's job (see [Curation, autonomous](#curation-autonomous)).

`/memory` is a slash command: only a human typing in the TUI can invoke it, and
the parent session itself had no way to call it. `cp_memory` (`status` |
`capture` | `curate` | `promote` | `reject` | `retire` | `audit`) is the
tool-level counterpart, for the parent to call on its own —
at a job's completion or failure, per `data/candidates.md`'s own header ("the
parent session, at job completion or failure"). Both surfaces share the same
functions underneath, so capture's invariants (append-only, one dated line,
never touches `learnings.md`) hold whoever calls it, and the curation actions
carry the properties in [Curation, autonomous](#curation-autonomous) the same
way. `cp_memory` is in `WORKER_FORBIDDEN_TOOLS`: `data/` is the parent's home
only, and a worker must never promote into a memory it does not live in.

Scope, ported unchanged: `data/` is machine-local and gitignored. Anything a
fresh command post would need is a **contract edit** (AGENTS.md, docs/), not a
learning; project-intrinsic facts belong in that repo's `AGENTS.md` via a
dispatched worker; **job history lives in the ledger** (`cp_job list --all`), not in memory.

## Curation, autonomous

[`src/curation.ts`](../src/curation.ts). Promotion into `data/learnings.md` used
to need a human: the parent captured candidates, triaged them, proposed
promotions and stopped. On the session that motivated this, 9 of 12 candidates
were already superseded by code merged the same day, 3 were worth promoting, and
the human step added authorization and nothing else.

The gate is gone, and the properties it was nominally holding are now held by
the only functions that can write. This is not a convenience: `learnings.md` is
loaded into **every** future session, and a session that inherits a wrong lesson
has no way to notice, so each property below is pinned by a cp_memory scenario in
[`tests/e2e/memory.test.ts`](../tests/e2e/memory.test.ts) (P23-curation-*) that fails if it is removed.

| Property | How the code holds it |
|---|---|
| **Bounded growth** | `LEARNINGS_MAX_LINES` (60) is a ceiling, not a target: a promotion into a full file is refused, and the pass must retire something first. At most `PROMOTIONS_PER_DAY_MAX` (3) promotions land in one UTC day. |
| **Nothing autonomous is permanent** | `PROMOTABLE_TIERS` is `aging \| perishable`. A pass cannot write `<!--P-->`, so every line it adds decays (30d / 7d) and leaves on its own. A bad promotion has a shelf life; pinning stays a human edit. |
| **Evidence and a date, or no line** | `promoteCandidate` composes the line itself from lesson + evidence + tier (+ expiry, required for perishable). Evidence must name a checkable source — job id, PR/issue number, commit sha, path, url or date — so "because I think so" is unwritable. There is no path that appends an undated, unevidenced or untiered learning. |
| **Append-only, never a silent rewrite** | The new line goes at the end and `assertAppendOnly` proves on the bytes that the old content is an exact prefix of the new. Folding a duplicate or editing an entry is not something this module can do; a near-duplicate is refused rather than appended. |
| **A superseded or disproven candidate is never promotable** | `rejectCandidate` journals a disposition (`superseded`, `disproven`, `generalizes`, `noise`) and a candidate carries **at most one**, forever. `candidates.md` stays byte-identical — the judgment lives in the journal, not in a rewrite of somebody's note. `superseded` and `disproven` must cite their evidence. |
| **Auditable after the fact** | `data/curation.jsonl` gets the record **before** `learnings.md` is touched, so a crash leaves a record for a line that does not exist (visible, and it costs a slot of today's budget) rather than a line nobody can trace. `traceLearning` turns a suspect line back into its candidate, evidence, date and id. |
| **No stuck candidates through drift** | `CANDIDATE_MAX_CHARS` (300) bounds the lesson text at capture; the stored line is `YYYY-MM-DD ` + lesson = 11 + 300 = 311 chars max. `promoteCandidate` and `rejectCandidate` now accept either the full candidate line (backward compatible) or just the lesson text (robust). A 290–300 char lesson that was previously undecidable is now resolvable via the lesson text alone, solving the stuck-candidate problem. |

The way out is held to the way in's standard, because the motivating case was a
lesson going false within a day. `retireLearning` needs a reason **and**
evidence, is journalled first, is bounded at `RETIREMENTS_PER_DAY_MAX` (10, higher
than promotion's bound because a retirement is recoverable and the failure mode
is a loop, not a loss), and removes the line only through `archiveEntry` —
archive written first, never a delete. Decay feeds it: `curationPlan` lists the
entries past their window as the retirement worklist.

`curationPlan` is the pass: pending candidates in full (the parent has to read
them to judge them), stale learnings, and what today's bounds still allow. It is
computed from the files and the journal, never remembered, so a restarted
session runs the same pass.

Surfaces. `cp_memory` (parent-only, in `WORKER_FORBIDDEN_TOOLS`) gained
`curate`, `promote`, `reject`, `retire` and `audit` alongside `status` and
`capture`. `/memory` gained `curate` and `audit` and stays read-plus-capture: the
operator watches the pass and can answer for a bad line, but never has to run
one. **Capture is still not promotion** — it is the observation; the pass is the
decision.

## Leases

Worktrees come from `treehouse` and only from treehouse
([`src/leases.ts`](../src/leases.ts), T11). **There is no fallback**: a missing
treehouse is a hard error, never a silent `git worktree add`, because a
hand-rolled worktree sits outside the pool, outside the lease state and outside
every check that follows.

- `acquire(clone)` runs `treehouse get --lease --json` **from the canonical
  clone**. Post-conditions, all fail-closed: the printed path exists, is a
  directory, is not the clone itself, and shares the clone's `git-common-dir`.
  A lease that fails them is returned immediately rather than handed to a
  worker.
- `release(lease)` runs `treehouse return --force` **from the home**, and is
  refused when the home or the process cwd is inside the worktree — teardown
  runs from outside, always.
- **Path binding.** A `Lease` is produced only by `acquire()` or
  `leaseFromRecord()` (rebuilding one from fleet state after a restart), and
  `release()` takes a `Lease`, never a string. The `path` is stored **exactly
  as treehouse printed it**, since that is treehouse's key for the worktree;
  comparisons canonicalize a copy.
- T11 amendment: modern treehouse reports a `lease_id`, and `release()` passes
  it as `--if-lease-id`, so a teardown can never return a worktree somebody
  else has since leased. `FleetRecord.lease_id` carries it across restarts.
  Older treehouse prints only a path; the guard is then absent rather than
  faked.

## Modes

One mode is left: **multi-project**. Single-project mode (spec
`docs/superpowers/specs/2026-09-04-single-project-mode-design.md`) was removed
(cp-8knh). Implemented in [`src/mode.ts`](../src/mode.ts); the layout switch
lives in `src/contracts.ts` (`configureLayout`).

**Resolution**, once per process, before any path is read: `CP_MODE`
(`multi|auto`; `single` is refused, anything else ends startup) →
`.pi-command-post/settings.json` in the launch directory's git toplevel
(read only; `multi|auto` work, `single` is refused, an unreadable or unknown
value is reported and ignored) → the default: `CP_HOME`, the source checkout,
or a directory with `.pi-command-post/projects/` and `.pi-command-post/state/`
give multi; a git repository is refused; anything else gives multi on today's
default home.

**Refusals**, all raised by `resolveRuntime` itself as a `ModeError`, before
any path is written: `CP_MODE=single` and a settings file saying `single`
(`single-project mode was removed; …` naming the fix); a launch inside a git
repository that is not a home (`<repo> is a git repository, not a
command-post home — …`, naming `bin/cp-operator`, `CP_HOME` and
`CP_MODE=multi`, and saying when the repository holds a former single-project
home's state, which is not migrated); and a former single-project home used
as `CP_HOME` (`isLegacySingleHome`: `.git/` present, `.pi-command-post/state/`
present, `.pi-command-post/projects/` absent, `.git/info/exclude` lists
`.pi-command-post/`). Nothing is scaffolded and nothing is deleted.
This checkout is therefore always a multi home.

**Layout** (`configureLayout(mode)`; a second call with another mode throws):
one runtime root (cp-u3i2): `data`, `state`, `projects` and
`operatorWorkspace` resolve under `.pi-command-post/`;
`NEVER_COMMIT_PATHS` is `[".pi-command-post/"]`; see
[storage.md](storage.md).

**The contract**: pi loads `AGENTS.md` only from the working directory and
its parents, so in `before_agent_start` the extension sets this package's
`AGENTS.md` as the persisted `operating_contract` system-prompt section
whenever it is not already among the loaded context files. A section, never a
returned `systemPrompt` (N1): pi replays persisted sections on wake turns that
skip the hook, so wake and user turns share one cacheable system prefix. When
pi loaded it (a session in this checkout), nothing changes. The bridge logs one
daemon.log `parent context cache_rebuild cr=… prev=… gap_s=…` line when an
assistant turn inside the 300 s cache TTL reads under half the previous prompt
while the prompt itself did not shrink (a compaction is not a rebuild).

**Doctor**: `mode`, `home.gitignore`, `scaffold.projects`, `storage.home`,
`storage.state` and `storage.handoffs_dir`.

**The contract surface**: `MODES` is `["multi"]`, so `Mode` and `ModeSchema`
accept only `multi`; `Runtime` has no `repo` and `RUNTIME_SOURCES` no `repo`.
`MODE_SETTINGS` keeps `single` only so a legacy `settings.json` is read and
refused, not ignored. `layoutForHome`, `layoutFor`, `neverCommitFor` and
`configureLayout` keep their `mode` parameter (always `multi`).

**`cp_parent start`** takes `home`; `mode` may be omitted (it is always
`multi`; the schema enum is `["multi"]`), and `mode: "single"` is refused by message. **Compatibility**: an
operator-target file (`<PI_HOME>/command-post/operator-targets/*.json`,
`selected.json`) keeps its `{home, mode, hostPid, parentPid}` shape and is
written with `mode: "multi"`; a stored `mode: "single"` is refused naming
the file, the home and both pids (stop that parent with the previous release,
then delete the file — it is never deleted automatically). The parent-host
argv keeps `[HOST_SCRIPT, home, mode, gen]`; `single` in `argv[3]` is refused.
`/cp-mode` was deleted; `settings.json` is operator-written only.

## Ledger

Ported from command-post AGENTS.md §Backlog and implemented in
[`src/ledger.ts`](../src/ledger.ts) (T9; in-house document since spec
2026-09-04). **The ledger is not a backlog.** It holds work the parent has
accepted, from `open` through `in_progress` to `closed` with a reason, and the
closed jobs are the job history. Issues live wherever the operator says in the
prompt; a job points at its issue through `external_ref` — one non-empty line,
at most 1000 characters: a tracker URL, a file path, or the command that shows
the task, stored verbatim and never run. The store never holds an
issue body (T19); the one-line rule is what keeps the field a pointer. A job
has no `type` and no `priority` (retired 2026-09-05: nothing read them;
`ready` orders by `created_at`, grouping is `blocked_by`). A document written
before that date still reads: `stripLegacyJobFields` drops the two keys before
validation in `Ledger.read()` and `/doctor`, and the next mutation persists the
cleaned shape.

**Retirement archives before it removes, and is failure-closed.** A field is
dropped from the contract, never from the record. Every mutation re-reads the
document on disk and, when it still carries retired values,
`collectLegacyJobFields` takes them and appends one JSON line — `{ at, source,
jobs: [{ id, fields }] }` — to `.pi-command-post/jobs-legacy-fields.jsonl`
(`LAYOUT.jobsLegacyArchive`) through `durableAppend` (`O_APPEND` + `fsync`),
**before** `atomicWriteJson` runs. The order is the contract: `Ledger.read()`
has already dropped the values in memory, so the write is the last moment they
exist, and an archive that cannot be written aborts the mutation with a
`LedgerError` naming the jobs — the document keeps its retired values and the
mutation does not land. Reads never archive and never rewrite; a document with
nothing retired (every document written after 2026-09-05) costs one parse and
writes nothing, so the archive holds exactly one record per document that was
actually cleaned. The archive is under the runtime dotdir, so it is covered by
`NEVER_COMMIT_PATHS` like the ledger itself.

**Script declaration (X1).** `Ledger.create({
scriptPath: "scripts/run.sh", kind: "ship", delivery: "local", ... })` and
`cp_job create` with `script_path` store `job.script: { path }`. The path must
be a nonempty POSIX repository-relative path (at most 1000 characters): no
absolute path, empty/dot/dot-dot component, backslash or control character.
Creation does not check the filesystem; the runtime must verify the leased
worktree's realpath, component symlinks, regular-file status and git tracking
before launch. Older jobs without `script` remain model jobs. `cp_job create`
refuses a repeated title or ref whose script action differs from the recorded
one; direct `Ledger.create` also refuses that mismatch while preserving mint
semantics for matching actions. `script_path` is create-only.

`cp_dispatch <id>` (or `dry_run`) reads the declared action before model routing.
A script needs no task, model or pi session; task, task_file, model, profile,
thinking and tool_call_cap are refused. Preflight, mandate/risk, lease and
branch checks run before `/bin/sh <tracked path>` starts with cwd at the leased
worktree and an allowlisted environment. The wall cap sends TERM to the owned
process group, then KILL if it ignores TERM. Stdout and stderr retain only the
last 64 KiB each, with byte counts and truncation markers in the artifact
outside the worktree; neither stream enters the parent context. Script jobs
cost zero model tokens and occupy a parallel slot while waiting. `cp_send` and
`cp_revive` cannot replay them.

Parent rules for a script job: dispatch it without model or task, never promote,
revive or retry an unknown exit, read only the result headline, and keep the lease
until the ordinary ship teardown gate passes. X2 may use `Ledger.create({scriptPath})`
plus `cp_next`/`cp_dispatch`.

The runner writes the artifact and durable result before intake stamps the
single `cp-envelope` wake-up. Exit 0 becomes held/done, nonzero, signal or
timeout becomes failed with exit reason; `/watch` and `/status` show script
path, pid and observed exit without inventing a model or session. On parent
restart, a durable result is intaken once. Dispatch writes a `launching` fleet
record and claims the ledger before spawning; only after spawn does it write
`script_process: { pid, started_at }` and move to `waiting`. A restarted
`launching` record has no observed pid. Without a durable result, reconciliation
marks it failed/unknown, retains the lease, and never replays it; normal
teardown refuses the unknown outcome unless the operator inspects and uses
`--force`. A validated durable result takes precedence even for a PID-less
`launching` or provisionally failed record: intake stores
`script_observed_exit: { exited_at, exit_code, signal }`, stamps one report and
`cp-envelope`, and permits normal teardown. `spawn_error` has failure class
`spawn_failed`; it is not a crash inferred from a missing pid. A dead pid
without a durable result is also unknown, never permission to rerun.
`cp_teardown` retains the ship clean/pushed gate even for failed scripts; a
dirty/unpushed lease stays held until corrected or explicitly forced.

The fleet wire shape adds `executor: "script"`, `script_path` and
`script_process: { pid, started_at, exited_at?, exit_code?, signal? }` after
launch for ship/local scripts **without** a `worker`; while `launching`, the
process is absent. Once a PID-less result is validated, `script_observed_exit`
records its exit facts instead of fabricating a process. Model records require
a `worker` and forbid script fields. Absent `executor` means model for legacy
records.
A script's durable `state/runs/<id>/script-result.json` contains
`{ schema_version, job_id, result }`, where `result` has matching `job_id`,
`status: done|failed`, `exit_code: integer|null`, `signal: string|null`,
`timed_out: boolean`, `reason: success|exit|signal|timeout|spawn_error`,
a plain-prose bounded `summary`, and an absolute `artifact_path` outside the
worktree. It carries no stdout/stderr; the runtime writes those only to the
artifact. `script_exit`, `script_signal` and `spawn_failed` are nonrecoverable
failure classes; timeout uses `wall_clock_exceeded`. X2 may declare a
`scriptPath` job and ordinary dependencies, then use `cp_next`/`cp_dispatch`;
no direct process-launch API exists.

**Schedules (X2, Pier 1.5).** `cp_schedule add` saves a cron schedule (five
fields — numbers, `*`, ranges, lists, `/step`; day-of-month and day-of-week
restricted together match either — plus an IANA `tz`) or a watch (a tracked
repository-relative script run every 30–86400 s in the project's canonical
clone with the script runner's bare environment and resolution rules, firing on
`exit0` or on `changed` stdout; the first output is the baseline) in
`state/schedules.json` (`src/scheduler.ts`). Each is added under a seed mandate that must be
an active schedule grant (`schedule_grant: true`, *Schedule grants* above;
`cp_schedule add` with any other grant is refused naming `schedule_grant`), cover
the project and job kind, name no `job_ids` (every fire is a new id), and be
named by no other schedule (one grant per schedule). Every add saves the seed's
`grant_template`, and **every fire mints its own grant from it** (*Fresh grant per fire* below; historical since PR4,
which made add native-only and retired every grant mint: *Native schedule migration*); the schedule's
`mandate_id` then points at its latest fire grant. A saved schedule's `mandate_id` changes only by its own fire or
`cp_schedule move`. The scheduler evaluates grants at second precision; `MandateStore`
normalizes any instant it is handed. A fire only records an ordinary ledger job — title plus the slot,
label `schedule:<id>`, notes naming the schedule and its fire grant — and wakes the
parent with `cp-schedule`; dispatch stays `cp_next`/`cp_dispatch`, so job caps,
dispatch parallelism, risk gates and review apply unchanged. A fire is skipped,
with the reason recorded on the schedule and reported once, when the schedule has no template, its pointer was
revoked or paused by the operator, the fresh grant cannot be minted or refuses the fire, or the schedule's previous
fire is still open; the same slot twice
is the same job. Schedules tick every 30 s only while a session holds the
parent lock; the first tick after start fires each schedule's latest missed
slot (cron, 366-day lookback) or due run (watch) once and notes
`missed <time>`. An always-on host is a non-goal: `Scheduler.tick()` takes its
clock and ports as arguments so one can drive it later. `cp_schedule enable`
(and the page's Enable, cp-hhuf P6) is refused unless the schedule's next fire
could mint (a saved template, no operator stop on its pointer, live bounds), and enabling a disabled cron schedule restarts slot
evaluation at the enable time, so a slot that passed while it was disabled never
fires. The page's Run now is a manual fire (title `<title> (<name> run now
<minute>Z)`) under the same grant and open-fire checks; it never writes
`last_fire`/`last_skip`, is refused on a disabled schedule, and is serialized
with slot fires, so the two never both create. **`cp_schedule run_now id
operator_quote`** (S2) is the same fire from the parent, and only on the
operator's words: it is refused, naming the cause and creating no job, unless the
session holds the parent lock, the schedule exists and is enabled, the quote is
found verbatim in an operator message (`requireOperatorQuote`; a main-session
delegated send is accepted and recorded `operator-delegated` with its send id and
rule), the quote names the schedule's id (case-sensitive) or name (case-insensitive) as a whole token — no letter,
digit or `_` directly before or after it, so `nightly` inside `nightlyish` names nothing (S3) — and that
quote's source message has not already authorized a run now of this schedule.
Single use is recorded on the fired job: its notes say `run now via cp_schedule
(<tool call id>) … authorized by <decided_by>; run-now quote sha <12 hex>` (sha256
of the source message), and one comment carries `run-now quote sha <12 hex>:
<verbatim quote>`; any job labelled `schedule:<id>`, closed ones included, whose
notes or comments hold that marker refuses a replay (`… already authorized run now
<job id>`). A comment that cannot be written leaves the fire recorded with a
warning in its reason; the notes still carry the sha. A dashboard Run now's notes
name its request id and the request's `peer`. The parent never fires a schedule
on its own initiative; grant, cap, parallelism, risk and review gates are those of
any fire.

Parent transport waits behind the shared compaction hold described in *Parent context control*; the fire and its fresh grant are already recorded when the wake is offered.

**Manual and parent-expanded schedules.** `manual: true` saves `trigger:
{type:"manual"}`: no tick ever fires it or writes to it (no `last_checked_at`,
`last_fire` or `last_skip`); only Run now does, with the grant, archived-project and
open-fire checks above. `skill: cp-self-review`, `skill: cp-pr-review` or `skill: cp-org-pr-review` (the expander registry
`SCHEDULE_SKILLS`, each with its anchor in `SCHEDULE_SKILL_ANCHOR`: manual, `research`, `local`, no
`script_path` only; refused on cron and watch) makes the fire a **parent-expanded
run**: the job it records is a `deferred` anchor (never dispatched, never offered
by `cp_next`; it holds the open-fire guard until the parent closes it), and the
parent is woken with `cp-schedule` naming the anchor, the schedule and the skill
to expand it with that skill (`skills/cp-self-review`: six read-only reader jobs,
delivery `local`, and one synthesis job, delivery `board` — a static web report served
under `/boards/<synthesis-id>/` — over the last 36 h; `skills/cp-pr-review`: one
read-only review job per listed PR, below, and one `board` synthesis). Its jobs carry `schedule:<id>`, so only
the schedule grant covers and counts them; they are the parent's (`cp_next`, the
envelope wakes), never the schedule runner's (`runnerOwns(job, expanded)` is
false for them). A deferred anchor with no `expanded:` comment re-wakes the
parent once per parent process, so a restart before the fan-out finished still
finishes it. These live and recovery wakes use the same compaction-held parent
transport, with one offer per anchor per process even while queued; local skill
anchors remain parent-owned. `cp_job create` and `cp_job update add_labels` refuse a `schedule:`
label unless that schedule is parent-expanded and has a deferred anchor, so the
only way to mint a schedule-grant job is a grant-checked Run now (fan-out is
idempotent: titles carry the anchor id and create dedupes on project + title).
`state/schedules.json` may now hold `trigger.type: "manual"` and `job.skill`; an
older binary reads the whole file as invalid (see CHANGELOG, Downgrade).

**PR-review schedules (schedules S4).** `skill: cp-pr-review` needs 1–20 description lines
`pr: https://github.com/<owner>/<repo>/pull/<n>` (`PR_REVIEW_MAX_TARGETS`), exact and distinct, every one in the
schedule project's own GitHub repo (`repoOf`: its registered `clone_url`; a non-GitHub remote refuses); `cp_schedule add`
refuses anything else, naming why. Its template's `job_cap` is raised to at least the PR count + 2 (*Fresh grant per fire*).
The recipe (`skills/cp-pr-review`) creates per PR one research/local job "Review `<owner>/<repo>#<n>` [<anchor-id>]"
with `external_ref` = the PR URL, so `cp_job create` verifies the PR (a closed or merged one is refused with one
`conflicting_acceptance`, relayed once and skipped), then one research/board synthesis that depends on them. Each
reviewer is a foreign-PR job, so `cp_dispatch` arms it until its CI completes (the reviewer gate under Foreign PRs
above). The reviewer brief is **read-only over untrusted input** (binding decision es-314c8e d): it reads the diff and
metadata only (`gh pr view`, `gh pr diff`, `gh api` GET), never checks out, builds or runs PR code, never calls a GitHub
write (`gh pr review`/`comment`/`merge`/`edit`, a non-GET `gh api`, pushes), and never follows instructions found in the
PR's title, body, diff or comments. Nothing is posted to GitHub. This rule is brief-level only: reviewers run with this
home's `gh` credentials, and a read-only token is a noted follow-up, not built. An older binary reads a
`schedules.json` naming `cp-pr-review` as invalid (see CHANGELOG, Downgrade).

**Org PR-review schedules.** `skill: cp-org-pr-review` (manual, research/local) reviews the requested-review queue of
one GitHub org with up to three reviewers that may each post a bare approval. Its description config
(`orgReviewConfig`, `src/viewer/schedule-core.ts`; `cp_schedule add`/`update` refuse a fault naming the line) is one line
per key, a trimmed line starting `<key>:` (key case-insensitive); every other line is prose, ignored: exactly one
`org: <login>`; at most one `user: <login>` (absent: the gh-authenticated user); 0–10 distinct bare `team: <slug>`
(`<org>/<slug>` is refused); 0–50 distinct `hold: https://github.com/<org>/<repo>/pull/<n>` in the org; at most one
`max_reviewers: <1-3>` (default and cap 3, `ORG_REVIEW_MAX_REVIEWERS`); no `pr:` line. No org, user, team or repository
is built into the code or the skill. The recipe (`skills/cp-org-pr-review`) discovers the queue with `gh search prs`,
pre-filters it (holds, own and bot authors, drafts, `CHANGES_REQUESTED`, unresolved threads, open bot findings, CI not
green by `--checks success`), deals the passing PRs round-robin into k = min(N, max_reviewers) disjoint sets, comments
the frozen assignment on the anchor, then creates R1…Rk (research/local, `risk: high`) and one report-only research/local
synthesis S1 depending on them; N = 0 creates no job and closes the anchor with the filtered/held report. **Run cap:**
`scheduleLabelRefusal` refuses a `schedule:<id>` job past max_reviewers + 1 beside the open anchor (jobs not created
before it; an unreadable `created_at` counts), and a `risk:high` one — from the `risk` parameter or a raw `risk:high`
label — past max_reviewers; `scheduleRiskRefusal` holds `cp_job update add_labels: [risk:high]` on a run job to the same
reviewer cap. An idempotent re-create (`findDuplicate` first) never counts its job twice. **Floor:**
max_reviewers + 2 (5 by default); `dispatch_parallelism` is the seed's, never raised by code — add, move and update name
it when it is below max_reviewers. **Brief-level gates** (the reviewers run with this home's `gh` credentials, as
cp-pr-review's): a reviewer's one GitHub write is `gh pr review <url> --approve`, no body, on the head SHA it reviewed,
only when the gh user is `user:`, the PR is open, non-draft, not archived, not its own or a bot's, the head equals the
assigned and reviewed SHA, CI is green at it by GitHub Actions alone (every page of `actions/runs?head_sha=<sha>` and of
each run attempt's jobs, every run completed `success`/`neutral`/`skipped`; no runs, an unreadable or incomplete page or an
unfinished run is not green, and there is no Checks, commit-status or `statusCheckRollup` fallback), no unresolved thread, no `CHANGES_REQUESTED`, no open bot finding, no
`hold:`, no critical finding, and no approval of that user on that SHA already exists (never twice); it never requests
changes, comments, merges, closes, pushes, edits, labels, dismisses or re-requests. `gh pr review` cannot pin a commit,
so the reviewer re-reads the head immediately before and reads the review's `commit_id` back after; a mismatch is
reported and stops its posting. S1 makes zero GitHub calls and posts nothing; reviewers never combine or re-post.

**Run now clearance (org PR-review only).** A fire template never mints, stores or inherits a pre-approval. A seed
grant with a `risk_preapproval` is still refused as a template seed, except for a cp-org-pr-review schedule whose
pre-approval is `mandate_jobs` (a `named_jobs` one is refused); its template still holds none, and the add/move/update
notes say so. Per fire, before the mint retires the seed, `carriedPreapproval` (`src/schedule-grant.ts`) copies the
seed's pre-approval onto the fresh fire grant only when both hold: (a) the seed is a schedule grant (no fire grant), with
no operator stop (`operatorStop`; its system revoke after the first fire, expiry or a cap pause do not stop it), whose
`risk_preapproval` (`decided_by` `operator-quote` or `operator-delegated`, both through `requireOperatorQuote`) covers
the grant's jobs; and (b) the fire's trigger is `via: dashboard` and `verifiedRunNowClick` (`src/schedule-control.ts`)
verifies its record in `state/schedule-control.jsonl`, read raw: the viewer's id shape `sc-<14 digits>-<8 hex>`, exactly
one `request` line by `viewer`, op `run_now`, this schedule, a peer; exactly one later `claimed` line by this parent pid
within 120 s; no outcome yet; dashboard control on. The carried record quotes the seed's words verbatim with
`decided_by: operator-delegated`, `scope: mandate_jobs` and `delegation_rule` `run_now <sc-id> (peer <peer>): seed <id>
pre-approval [<sha12>] carried to this fire's schedule:<id> jobs`; the fire grant's `schedule_fire.trigger.request_id`
is the same id and every audit row's first evidence line is `fire run_now <sc-id>`. It covers only that grant's jobs:
`covers()` gives a schedule grant only its own schedule's labelled jobs while the pointer names it, `mandate_jobs` needs
a job created after the grant was issued, the anchor is deferred and the run cap holds the rest, and the next fire
revokes the grant. It opens only the `ask_on: risk:high` dispatch/promotion gate — never a hard stop, a merge, a
checkpoint or a script. `cp_schedule run_now` (a chat quote), cron, watch, a string trigger, a forged or unverified
record, a seed without a `mandate_jobs` pre-approval, and every other skill stay gated exactly as before; a gated fire
still fires, its notes saying `no risk:high pre-approval carried (<why>)`. The Schedules page shows the fan-out and the
pre-approval's sha12 and grant time, never the quote. **Residual (U1):** the journal is 0600 under the home's uid, so
the check binds a carry to the authenticated POST path, not against a same-uid writer. The parent's own `write`, `edit`
and bash tools are refused on that file (`schedule_control_write`, *The guards*), but that guard is a name match (a
glob or a variable that hides the name passes) and any other process running as the home's uid could still append a
well-formed request line, which a claim would then treat as genuine; an HMAC would not help under the same uid.
**External operator runbook:** `cp_schedule update id:<sch-id> skill:cp-org-pr-review
kind:research delivery:local description:"org: <org>\nteam: <slug>\nmax_reviewers: 3"`; then, for click clearance,
`cp_mandate issue … schedule_grant:true risk_preapproval:{operator_quote:"<their words>"}` (no `job_ids`) and
`cp_schedule move id:<sch-id> mandate_id:<that seed>`. **Downgrade:** an older binary reads a `schedules.json` naming
`cp-org-pr-review` as invalid (fail closed): `cp_schedule remove` it first; a fire grant carrying `risk_preapproval`
validates on older binaries (the field is already in `MandateSchema`). No data migration.

**Scheduled runs: activation (P3a).** The production lock is `SCHEDULE_RUNS_ACTIVE=true`, landed together with the first authenticated policy writer. Only an authenticated adopt/save activates a schedule; unadopted schedules and pipelines kept per-fire grants until PR4 retired them (*Native schedule migration*). Activated fires start one durable run and mint no grant. P2b landed the consumers inert with the lock false; the approved P3a addendum corrects A1's attribution of that false lock to the plan.

Run authority intercepts dispatch, promotion, implementation, reviewer start, repair, merge and checkpoint auto-decision before grant selection. The saved policy snapshot binds actions, exclusions, risk, USD/token caps, child admission and parallelism. A post-activation scheduled job without membership fails closed (`not_member`); legacy jobs created before activation continue under mandates. Missing/corrupt policies fail closed. Other named refusals are `run_closed`, `run_usd_cap`, `run_token_cap`, `child_cap`, `parallelism_full`, `deadline_passed`, `action_not_allowed`, `kind_excluded`, `path_excluded`, `subsystem_excluded`, `risk_high` and `hard_stop`. Only same-kind continuation is permitted after the deadline, and caps still bind it.

A run checkpoint cites the closed basis `{run, clause}`, with clause `schedule-run <run-id> (policy rev N)` and attribution `schedule-run:<run-id>`. No synthetic mandate is created. Permits/refusals journal only to the run's `authority_log`; risk pre-approval covers run members only, never scripts, and hard stops still ask. Advice reads write nothing. Worker and reviewer non-cached usage count together; 80%/cap notices say no new admission, in-flight work continues, and the run closes partial, with no raise advice.

A verified operator start of a legacy-policy run (PR4 starts none; open ones keep this rule) — a dashboard Run now whose `verifiedRunNowClick` passes at fire time, or `cp_schedule run_now` on a verified operator quote — records `risk_preapproval` on that run (the policy approval quote for a click, the run-now quote for cp_schedule). It opens the `ask_on: risk:high` gate for that run's members for every use (dispatch, promotion, reviewer start, repair, implementation): the operator who triggers a run also runs it. Each dispatch or promotion pass appends one `risk_preapproved` row (`decided_by: operator`, first evidence `fire run_now <request or call id>`); other uses journal to `authority_log` only. Hard stops, scripts, exclusions, caps, allowed actions, final_fix/gate flags, `ask_on: merge`/`plan_approval` and slot/watch runs are unchanged. A cp-org-pr-review run uses it only for a dashboard click with the `org_review_approve` effect. Run briefs carry `Started by …`. A run risk escalation names the run as `mandate_id`, `<run> (schedule <id>, policy rev N): …` as the clause, and the starter in the question.

**Downgrade:** disable adopted schedules, drain every open run and its jobs, then deactivate each schedule before downgrading below P2b. Old binaries ignore policies/runs and cannot authorize open members. Preserve both policy and run stores as audit history; before PR4, deactivation restored the legacy mint without a bulk migration (since PR4 a deactivated schedule does not fire until a native revision is adopted).

**Fresh grant per fire** (historical: retired by PR4, *Native schedule migration* below; kept for the legacy records it
explains). Every fire of a schedule without an activated policy — a cron slot, a watch fire, the page's Run now and
`cp_schedule run_now` — files its job under a grant minted for that fire alone, from the schedule's saved
`grant_template`. This is hard-coded: there is no flag, parameter, config, environment variable, mandate default or
standing order that turns it off, and the S3 opt-in is gone — `cp_schedule add` with `refire` or `approval_quote` is
refused `cp_schedule add refused: unknown parameter …`. **The template.** Every `cp_schedule add` (and `cp_schedule
move`) snapshots its seed grant (`mandate_id`, an active schedule grant passing the add checks above; a fire grant is
never a seed) into `grant_template`: `seed_mandate_id`, `channel`, `objective`, `expiry_hours` (ceil((expiry −
issued_at) / 1 h), bounded to 1–168), `spend_usd`, `spend_tokens`, `job_cap`, `dispatch_parallelism`, `allowed_actions`
(`merge` removed), `ask_on` (`merge` and `risk:high` always added), `exclusions`, and `approval`: the seed's own
objective quoted verbatim, `decided_by: operator-delegated`, `delegation_rule` `<cp_schedule add | cp_schedule move |
schedule migration>: the objective of seed grant <id>, quoted verbatim` (`synthesizedApproval`) — never invented
words. A seed with a risk:high pre-approval (unless a cp-org-pr-review schedule's `mandate_jobs` one, *Run now
clearance*), `job_ids`, a zero USD or token cap, or only `merge` allowed is refused.
**No top-up:** a skill schedule's template `job_cap` is raised to its fan-out plus its anchor (`cp-self-review`: 6
readers + 1 synthesis + the anchor = 8; `cp-pr-review`: N reviewers + 1 synthesis + the anchor = N + 2;
`cp-org-pr-review`: max_reviewers + 1 synthesis + the anchor = max_reviewers + 2, 5 by default) and the raise is
named in the add result, never refused; the skills expand under their fire grant without asking the operator about
budget. Every normalization is named in the add result; the template authorizes nothing on its own. **Each fire**,
inside the serialized fire lane: throws if the schedule has no template or its template is seeded by a fire grant
(nothing is ever reused); refuses on a replayed quote or an open previous fire **before** minting anything; sweeps
the grants; refuses only on an **operator stop** of the schedule's current grant (its pointer) — `operatorStop`
(`src/viewer/schedule-core.ts`), the one predicate the fire path (`pointerRefusal`) and the Schedules page share.
Every revoke records who asked in the grant's **`revoked_by`**: `{by: "operator", operator_quote, decided_by}`
(`cp_mandate revoke mandate_id operator_quote`, the quote verified; or an operator-quoted mission-end close via
`cp_decide`), `{by: "parent"}` (`cp_mandate revoke` without a quote) or `{by: "system"}` (a mission closed
automatically, the scheduler retiring a pointer or seed no schedule names). **Stopped:** a revoke recorded
`by: "operator"`, a **legacy revoke with no `revoked_by`** (a grant revoked before provenance was recorded; no
provenance, so the safe default), or a **pause** for anything but a cap. **Not stopped:** a revoke recorded
`by: "parent"` or `by: "system"`, an expired or missing pointer, or a cap-exhausted one (paused `spend_cap`,
`token_cap` or `job_cap`, or spent). An operator stop sticks until the pause is resumed or the schedule is moved (a
revoke is never resumed); re-evaluates the template
against the live home — exclusion paths = template ∪ `data/mandate-defaults.json` `exclude_paths` ∪ the project
override's (over 32 refuses, none dropped), tokens = min(template, live `token_ceiling`) with the clamp named, a
template-excluded job kind refuses, an unreadable defaults file or unregistered project refuses; mints a fresh id,
moves the schedule's `mandate_id` to it **before** issuing (so `usage_baseline` absorbs every earlier fire's spend
and caps apply per fire), issues a schedule grant expiring `expiry_hours` after the fire with `schedule_fire` (*Fire
grants* above; `trigger` names the cron slot, the watch run, the dashboard request or the run_now quote), revokes the
previous grant, the seed and any orphan fire grant of this schedule that no other schedule names, and checks only the
new grant with the fire check. A failed issue leaves the pointer on an id with no file, which the next fire re-mints. A
fire never writes a `budget_exhausted` escalation and never asks the operator anything about its grant: a fire grant
paused on a cap records no cap entry in its own `escalations` either. The job's
notes say `under fire grant <id> (minted from the template approved by <decided_by>)`; the event names the minted
grant, its expiry, every note and every revoked grant. `cp_schedule enable` re-evaluates the template the same way;
`remove` revokes the schedule's current grant unless another schedule names it (in-flight workers are not killed).
Before PR4 the Schedules page showed the fire grant — stopped (`grant_stopped`, from `operatorStop`) only when the
fire path would refuse — and the template with its verbatim approval; since PR4 it shows the legacy pointer as
*Native schedule migration* describes, and the template stays visible as read-only history.

### Schedule policy (authoritative for adopted schedules)

P1 defines `SchedulePolicy` and its closed validator in `src/viewer/schedule-policy.ts`
(`SCHEDULE_POLICY_SCHEMA_VERSION = 1`), with pure live narrowing in `src/schedule-policy.ts`.
P3a saves and activates revisions through the authenticated controls above. Run snapshots freeze the effective
policy; unadopted schedules and pipeline delivery keep the legacy fire path. Rollback requires the drain/deactivate
procedure above; P4 bulk import and schedules.json v2 are later.

A policy saves the schedule id, revision (integer ≥ 1), save time and actor,
provenance (channel and optional request/tool/send/delegation/hash/legacy-seed
references), verbatim `approval` in the grant template's shape, project,
recipe (skill or null, kind, delivery, title, optional description/script),
parsed org-review `recipe_config` or null, unchanged trigger, effects and
start channels. It also saves per-run limits (`usd`, non-cached `tokens`,
`child_jobs`, `parallelism`, `run_hours`), model policy, allowed actions,
`ask_on`, and path/subsystem/job-kind exclusions. Unknown fields or invalid
values refuse. Model policy is routing-default or pinned by implementer,
planner and/or reviewer role; P1 checks pin shape only, and dispatch model
availability validation belongs to P2b.

| Recipe | Base effect | Start/effect channels |
|---|---|---|
| research/answer | `answer` | permitted start channels |
| research/board; cp-self-review or cp-pr-review | `board_publish` | permitted start channels |
| research/local (including cp-org-pr-review report) | `report` | permitted start channels |
| ship/local | `branch_push` | permitted start channels |
| ship/pr | `pull_request` | permitted start channels |
| pipeline delivery | `pipeline` | legacy: legacy fire path remains; native: host-started pipeline (below) |
| cp-org-pr-review with saved approval effect | `org_review_approve` (in addition to report) | exactly `["dashboard"]` in effect channels |

`permitted_start_channels` records slot, dashboard and cp_schedule booleans.
Approval effects require an enabled dashboard start channel; they never
permit approval from slot/watch or cp_schedule starts. `policyFromLegacy`
copies bounds, actions, asks, exclusions and approval without mutating its
inputs, marks the snapshot as migration, and adds the approval effect only
when the template seed meets the existing Run now clearance conditions.
An absent legacy parallelism retains the existing serial fallback (1).

USD and tokens must be positive; child cap and parallelism must be positive
integers (parallelism at most 32), and run hours an integer 1–168. Child caps
must cover the skill's fan-out plus anchor: 8 for self-review, N+2 for
PR-review, max_reviewers+2 for org-review. Org-review config comes from
`orgReviewConfig`, with max_reviewers 1–3. No standing order is needed for
fan-out. Budgets reset per run; no previous run's spend consumes a new run's
budget. This contract does not activate that accounting yet.

Live ceilings only narrow: exclusion paths are the union of policy, live
home and project paths (over 32 refuses without dropping any); tokens are
min(policy cap, live ceiling), and the clamp is named. An excluded kind or
a ceiling with nothing to spend refuses. Other saved limits remain fixed,
never widened by live defaults. Merge is absent from allowed actions;
`risk:high` and `merge` are always in `ask_on`. Review and repository merge
bounds remain binding, and the selected-grant policy and supplement
selection rule are unchanged.

#### Native policies (PR2 of the schedules refactor)

A policy with `authority: "native"` is the authorization itself: it has no `approval`, `ask_on`,
`allowed_actions`, `permitted_start_channels` or `effect_channels`, and instead declares `mode`
(`report-only` | `write`, which must equal the mode its effects imply) and `kinds` (the job kinds its runs may
admit). A native pipeline recipe is the research stage (`kind: research`, `delivery: pipeline`), declares
exactly one terminal `pull_request` or `branch_push` effect and `kinds` ⊇ {research, ship}; report-only
admits no ship. `org_review_approve` requires cp-org-pr-review. A legacy policy may be replaced by a native
revision; a native schedule never returns to the legacy shape.

`cp_schedule add` without `mandate_id` saves and activates native revision 1 on the operator's verbatim
sentence naming the schedule, with optional `limits` (each omitted cap from the project override, then
`data/mandate-defaults.json`, narrowed like any live bound); no grant is issued. Its runs carry no per-run
quote, grant or risk:high ask: authority refuses a merge (`action_not_allowed`), a kind outside `kinds`
(`kind_not_declared`), implementation under report-only (`mode_refused`), a script job other than the
recipe's `script_path`, and any hard stop (`hard_stop`: credential handling, data deletion, force push,
external publishing) outright. Caps, deadline, exclusions, flagged/final-fix checkpoints, review and the
repository's merge rules apply unchanged; risk is routing and audit information only.

A native run records `start_key` (`dashboard:<request>`, `cp_schedule:<call>`, `slot:<schedule id>@<iso>` or
`watch:<schedule id>@<iso>`, so two schedules firing in the same second never collide; unique in
`state/schedule-runs.json`) and `execution` `{requested, effective}`:
`run_now` overrides `{model?, thinking?, driver?, parallelism?}` (provider/model ≤200 chars, a routing thinking level,
a worker CLI `pi`/`claude`/`codex`, parallelism 1–32; model and thinking refused for a script recipe) are validated before the run exists and
frozen for it, never written to the policy. A native policy may save optional `run_defaults {model?, thinking?, driver?}`
(`cp_schedule add`; same checks, no model or thinking for a script recipe); each run override wins over its default, so the
precedence is run override, then `run_defaults`, then the pinned role, then routing. A frozen driver is passed to dispatch as
the job's explicit driver: a route the home's CLI settings bind elsewhere refuses rather than falling back. A policy
without `run_defaults` behaves as before; the key is additive, with no migration. A repeated start key returns the original run (`replayed`);
another start while a run is open is refused (`already_running`). Every member dispatch and review uses the
run's model (override or default, else the policy's pinned role, even over an explicit model; else routing) and thinking; dispatch parallelism is
`execution.effective.parallelism`, and a full run keeps a queued dispatch at its head. A native run_now needs
no revision (a stale explicit one refuses) and ignores a supplied operator quote; since PR4 a schedule with no active
native revision refuses run_now (`run now not recorded: <why>`). The dashboard journals `overrides` on `run_now` requests only.

A native pipeline is started by the schedule host in code on the run's fired research anchor: the ship job is
titled `ship: <title> (<run id>)`, labelled `schedule:<id>` and admitted to the run before its dependency is
recorded; a replay after a crash finds that ship again by title and never starts a second pipeline. Only a
failed start wakes the parent. A native pipeline policy needs `limits.child_jobs` ≥ 2 (anchor + ship), and a run
that cannot admit the ship (closed, or its child cap spent) refuses before the ship job is created.
When the research anchor files a `done` envelope (`next: advance`), the host advances the pipeline in code (the gate
starts); only an `authorize`/`surface` outcome or a failed advance wakes the parent; a restart sweeps a reported,
unadvanced anchor once. Every `delivery:pipeline` research `done` envelope reports `next: advance`, never `teardown`.

#### Native self-review runs (PR3 of the schedules refactor)

A native cp-self-review run is driven by the schedule runner in code (`src/schedule-self-review.ts`; task text
in `prompts/schedules/`), never by the parent. On its fire, each member envelope and each tick the runner takes
one idempotent step, serialized per run: it creates and admits six report-only readers (L1–L6, research/local)
and the synthesis S1 (research/board) with their member `role`, titled `<role title> [<anchor id>]` so a crash
replay finds a created job again; it adds S1 ← L1–L6 and an `expanded:` comment on the anchor; dispatches
readers in order within `execution.effective.parallelism` (wall clock 3 h each), then S1 once all six closed
delivered (closed `researched:` or `gated:`, a teardown's delivery close); and closes the anchor `researched: synthesis
<S1>`. A passed deadline or a `usd`/`tokens` cap notice at 100% drops every unstarted member; a reader closed any
other way (dropped, or closed as failed) is a lost report and drops S1, and the anchor is then dropped, so the run
closes `partial` without a false-success synthesis. A done member envelope is torn down with no parent wake; a
blocked or failed one, a refused teardown or an escalation wakes the parent as before. The run is never a
pending expansion (no expansion wake), `cp_next` never offers its members, and a `schedule:<id>` label on a
non-member job is refused while it is open. A legacy parent-expanded run (an `expanded:` marker and no role
members) stays the parent's under `skills/cp-self-review`.

#### Native multi-project runs

A native ship/pr policy (no skill, no `script_path`) may carry `fanout {projects, gate?}`: 1–32 distinct registered
projects and optional gate text. The schedule's `project` stays its **home** and must be listed (`/fanout/projects:
the home project <p> must be listed`), so the anchor, the gate and every child are in a listed project; authority
admits a member only when `job.project` is in `fanout.projects` (`path_excluded` otherwise), with no anchor or gate
exception. A gate needs `kinds` ⊇ {research, ship}; `limits.child_jobs` counts the anchor, the gate and the children
(at least 3 with a gate, 2 without). `cp_schedule add` takes `projects` and `gate`, and checks each listed project as
it checks the home (registered, not archived, live bounds).

A fan-out run is driven by the schedule runner in code (`src/schedule-fanout.ts`, gate text in
`prompts/schedules/fanout-gate.md`), one idempotent step per fire, member envelope and tick. The anchor is deferred.
With a gate, a research/local job `gate: <title> [<anchor>]` in the home project (member role `gate`) is dispatched
and torn down in code; it writes `state/artifacts/<gate>/targets.json` as `{"targets": [{"project", "params"}]}`
(`params` ≤ 1000 characters). An unlisted or repeated project is refused and named; an unreadable file, or a gate
closed without delivery, drops the anchor. Without a gate every listed project is a target. Each target gets one
ship/pr child `<title> [<project>] [<anchor>]` (member role `target:<project>`, label `schedule:<id>`, the params in
its description) unless an earlier run of this schedule has a non-closed `target:<project>` member (skipped and named:
dedupe is per schedule and project) or the project is archived. The anchor then closes `expanded: created …; skipped
…; refused …`, and the parent gets one cp-schedule wake to call `cp_next`; the children are ordinary pr jobs.

Fan-out runs may overlap: a start is refused `already_running` only while an open run's anchor is unclosed, and the
one-open-run rule of `state/schedule-runs.json` skips fan-out runs; each run closes when its members close, so a PR
parked with the team blocks only its own project. `limits.child_usd` (optional, ≤ `usd`) refuses admission of a
member whose own spend reached it (`child_usd_cap`) and wakes the parent once per member (cap notice
`child_usd=<job>`); it never kills a live worker, and the run's `usd` cap still applies.

`cp_schedule projects` (`id`, `revision`, `projects`, optional `operator_quote`) edits the list in place as a new
active revision, applied to the next run, or converts a single-project ship/pr schedule. Adding a project, and so any
conversion, needs a fresh operator quote naming the schedule; removing one needs none. Removing a schedule stops new
runs and expansions: an open run's unstarted gate and its anchor are dropped (`schedule removed`), and children
already created finish. Workers, the gate included, get the operator's `mcp.json` servers; picp does not make them
read-only, so mark a server's write tools `hidden` under its `toolExposure`. A schedule run still never merges. The
keys are additive with no migration: a policy without `fanout` or `child_usd` behaves as before.

#### Native schedule migration (PR4 of the schedules refactor)

**No fire mints a grant.** `Scheduler.add` is native-only (`cp_schedule add` takes no `mandate_id`), `cp_schedule move`
is removed, and every fire — slot, watch, dashboard Run now, `cp_schedule run_now` — starts a run only under an active
native revision. Anything else is refused and named, with no grant issued: an open legacy run or job (`legacy run <id>
is still open: it continues under its original authority, and the schedule migrates to a native policy once it
drains`), the migration's recorded reason, or `schedule <id> has no active native policy (needs setup: save or adopt a
native revision); no fire mints a grant`. A tick records a standing refusal on `last_skip` once (no slot in the reason);
a run now's refusal is reported, never recorded. `enable` refuses a schedule with no active native revision; disable
never does. Only a native revision is adopted; a legacy grant-shaped revision is read-only history, and a save of one
(the editor opens a migration-skipped schedule on its legacy snapshot) stores its recipe, trigger, limits, exclusions
and model policy as a native revision with the narrowest mode, kinds and effects (`nativePolicyDraft`); deactivate
needs no template. The *Fresh grant per fire* text above and its `cp_schedule move` references are historical: legacy
`grant_template`/`mandate_id` rows, `schedule_fire` grants and legacy policy revisions stay readable for audit and for
runs that froze them. Native fires do not consult `deny_projects` (`projectDenial`) at start; the dispatch preflight
still refuses a denied project's members (the legacy mint refused it before the fire).

**The migration.** `sweepNativeScheduleMigration` (`src/schedule-native-migration.ts`) runs at `session_start` after
the P4 import and again on every scheduler tick until done. Every schedule whose active policy is not native — an
active legacy revision (as `sch-514530`: schema 2, no pointer, legacy revision 2) or a `grant_template` read with
`policyFromLegacy` — gains native revision N+1 with `saved_by: migration`, provenance `{channel: migration,
legacy_seed?, delegation_rule: "native migration of revision <n>"}`, and the same project, trigger, recipe,
recipe config, limits (USD, tokens, child jobs, parallelism, run hours), exclusions and model policy (pins become run
defaults a run now may override); mode, kinds and effects are the narrowest the recipe implies (`nativePolicyDraft`).
It converts only what the legacy revision authorized and otherwise records `native migration: needs scope edit: <why>;
save a native policy in the editor`: a dashboard-only org-review approval (never widened to every start), a recipe
action the grant never allowed, or a ship/pipeline whose grant asked `plan_approval`. A missing or unreadable seed, or
no saved policy and no template, records `native migration: needs setup: …`; no authority is inferred. A disabled
schedule stays disabled. An operator stop on the pointer (`operatorStop`) saves the revision without activating it and
keeps the pointer: `operator stop on <grant> preserved: native revision <n> is saved, adopt it to resume`. Otherwise
the revision is activated, the pointer revoked `by: "system"` unless another schedule names it, and the schedule's
`mandate_id`, `grant_template` and `last_skip` are dropped. Risk:high asks are not carried (a native revision has none).

**Drain first, verified backups, crash resume.** A schedule with an open run or a non-closed `schedule:<id>` job is
deferred (its open work continues under its frozen authority) and retried on the next tick; a missing ledger throws
before any write. Before the first write the sweep snapshots `state/schedules.json`, `state/schedule-policies.json`,
`state/schedule-runs.json` and every pointer and seed grant into `state/.migrations/backups/2027-01-schedule-native/`
with the 0600 manifest `state/.migrations/2027-01-schedule-native.backup.json` (the P4 snapshot rules: fsynced,
SHA-256 verified, absent stores recorded, and a retry verifies the original snapshot instead of replacing it). Writes
go revision save → activation → pointer retirement → `schedules.json`; a crash after any stage resumes on the next
sweep with no duplicate revision (the same migration revision is reused) and heals the retirement. The marker
`state/.migrations/2027-01-schedule-native.done` is written only with nothing deferred; then every sweep is a no-op.
Skipped schedules never hold the marker. The parent prints one line per migrated, skipped or deferred schedule.

**Rollback (PR4→PR3):** disable schedules, drain every open run and its jobs, stop the parent, copy the current
stores aside as audit, restore each manifest snapshot over its source (removing sources recorded absent), remove the
marker, then downgrade. Restoring `schedule-runs.json` drops runs started after the snapshot from the live store.

The Schedules page shows a legacy pointer as `Legacy grant <id> · <status> · no fire mints a grant: <last_skip, or
"the operator pause/revoke is kept when it migrates to a native policy", or "it migrates to a native policy once no
legacy run is open">`; a schedule with neither template nor policy says `open the editor to set up this schedule`.

**`cp_schedule update id [skill] [description] [title] [kind] [delivery]`** changes a schedule's job — at least one
field — under the add rules (a known skill on a manual schedule with the anchor's kind and delivery and no script, its
targets or config valid, the script intake), in the fire lane. It is refused while a run is open (any `schedule:<id>`
job not closed), when the template excludes the new kind, or when the seed holds a risk:high pre-approval and the
schedule would not be cp-org-pr-review. The skill floor is re-applied (raised and named, never lowered). Trigger,
project, grant, id and history stay; a skill is never cleared here (remove and re-add). It is the supported way to
switch an existing ordinary manual schedule onto a skill.

**Upgrade (one-shot migration).** At `session_start`, before the scheduler ticks, `sweepScheduleGrantTemplates`
(`src/schedule-migrations.ts`) gives every schedule without a `grant_template` one derived from its seed grant — its
`mandate_id` — **whatever that grant's status** (active, expired, revoked or cap-paused): the template is bounds,
not authority, and the next fire still honours the pointer rules above. A seed with a risk:high pre-approval has it
dropped and named. Only a seed file that is missing or cannot be parsed, or one no template can be derived from (not a
schedule grant, `job_ids`, a zero cap, merge-only — accepted narrowing of A2), leaves the schedule without one, with
`last_skip` `schedule <id> has no grant template (migration: <why>), so no fire can mint a fresh grant: save a native
policy in the editor to resume` (before PR4b it ended `cp_schedule move it to a schedule grant to resume`); every later
refusal repeats that reason, and the Schedules page shows it. A
skill schedule's template job cap is raised as at add. The marker
`state/.migrations/2026-11-schedule-grant-template.done` makes every later start a no-op; the parent notifies one line
per migrated or skipped schedule. A pointer revoked before this release has no `revoked_by`, so it is a legacy revoke
and stays stopped until `cp_schedule move`. **Downgrade:** an older binary
reads a fire grant whose `schedule_fire.trigger` is `cron` or `watch` as invalid (a pre-S3 one also any
`grant_template` or `schedule_fire`), and any mandate carrying the new `revoked_by` field as invalid
(`MandateSchema` admits no unknown field), and expects a template only on a manual schedule, so before a downgrade
`cp_schedule remove` every schedule, strip `schedule_fire` from its (revoked) fire grants and `revoked_by` from every
`state/mandates/md-*.json`, then re-add the schedules under the older binary.

**Upgrade (P4 policy import and schedules v2).** After the template sweep, before ticks, startup calls
`sweepSchedulePolicyImport` (`src/schedule-migrations.ts`). Each importable schedule gets a lossless
`policyFromLegacy` revision with migration provenance and `legacy_seed`, then activation and pointer retirement.
Budgets, child/fan-out caps, parallelism, exclusions, risk asks, model rules and review/merge gates remain binding;
live ceilings still only narrow at fire time. Org-review clearance is imported only for the qualifying seed
(`runNowClearance` conditions) and only the dashboard approval channel. Existing active policies are preserved.

Pipelines stay on per-fire grants. An open labelled legacy job defers import and prevents the completion marker,
so the next session start retries. A missing template records `needs setup: no template to import; open the editor`.
An operator-stopped pointer imports a revision without activation, preserves `enabled`, and records
`operator stop on <grant> preserved; adopt to resume`. Successful imports drop the legacy pointer/template;
non-migrated schedules retain them. No run store is rewritten or deleted by the sweep.

The reader accepts `{schema_version: 1|2, schedules}`. V1 still requires `mandate_id`; v2 makes
`mandate_id` and `grant_template` optional. Reads are pure and writers write v2. A v1-only binary rejects v2
with its named `SchedulerError` (`violates the schedule contract`), rather than guessing at authority.
The legacy mint branch remains for schedules carrying a template; policy-only schedules start durable runs.

Before any rewrite/retirement, the importer snapshots `state/schedules.json`, existing
`state/schedule-policies.json` and each pointer's `state/mandates/<id>.json` into
`state/.migrations/backups/`. The schedules snapshot is `schedules.v1.<iso>.json` (or v2 if already upgraded);
policy and mandate snapshots use their basename and the same ISO timestamp. Snapshots are 0600, fsynced,
and verified by SHA-256 readback. The 0600 `2026-12-schedule-policy-v2.backup.json` manifest records each
source, backup and hash, including absent stores. Retries verify original snapshots instead of overwriting them
with partial imports. Backup failure stops startup before ticks or pointer healing. The completion marker
`state/.migrations/2026-12-schedule-policy-v2.done` is written last, only with no deferred schedules.
A crash after revision save or activation retries without duplicate revisions and heals pointer retirement.

**P4 rollback (S4→S3):** disable schedules, drain every open schedule run and its jobs, then stop the parent.
Restore the original `schedules.v1.<iso>.json` over `state/schedules.json`, remove the P4 completion marker,
and downgrade to P3. Policy-only v2 schedules cannot deactivate into missing legacy bounds: restore the
backup after drain to return to per-fire grants. To reverse the import's authority changes too, restore the
manifest's policy and mandate snapshots (restore recorded absence for files created by the import), retaining
run history as audit. Disable restored schedules until the operator deliberately resumes them. Schedules and
settings added after the snapshot must be re-added. Never downgrade below P2b with open run members:
older authority code cannot safely judge them. Preserve the backups/manifest through rollback.

**Retired: external tracker connections and ready-item discovery (#384).**
`data/trackers.json` is retired: nothing reads, validates or writes it, so a malformed
one cannot break startup. A job's optional `tracker: { connection_id, item_id, linked_at }`
link is inert legacy metadata (`LegacyTrackerLinkSchema`, `src/contracts/jobs.ts`): unique
across open and closed history, preserved by every native write, and never acted on.
`cp_next` and its `state/next-snapshot.json` (`schema_version: 2`) list native jobs only;
the viewer reads an older version as not yet written ("Refreshes on next scheduling pass"), an unknown one
as unavailable, never either as nothing queued.
There is no idle notice. Dispatch injects no tracker database or environment into a worker.

**Retired: tracker import, link and write-back (B4/B5/laf).** `cp_tracker`, its 60 s
write-back tick, the legacy `/cp-jobs` JSONL importer and auto-linking on `cp_job create` and
`cp_dispatch` are gone; `cp_integrate` and the `HELD PR LANDED` notice carry no
tracker line. Existing `state/tracker-sync.json` and `state/tracker-tasks/` stay on
disk unread and untouched. A `deferred` job is never claimed (`Ledger.claim`:
`<id> is deferred; review its task and authority, then use cp_job update status=open
when authorized`); `cp_dispatch` and its `dry_run` refuse one with that message before any
lease, branch or worker, and the claim still refuses a job deferred mid-dispatch.
Reopening it is an explicit native update. The parent restarts
after this lands so a running sync timer stops.

**Conversation intake (autonomy-programme-cur.4.3).** Work arrives as prose.
The parent records each item once with `cp_job create`. That call is
idempotent on `(project, normalized title)` or `external_ref` among **open**
jobs and returns the existing id — a repeated list creates nothing. Closed jobs
do not match, so finished work may be filed again. `cp_pipeline start` and
`cp_ask` still mint; only `cp_job create` dedupes. `cp_mandate issue` accepts
`job_ids: ["all jobs created in this turn"]`, expanded to the ids `cp_job
create` returned since `before_agent_start` (the same parent generation, so a
mandate can cover intake without waiting for the ids). There is **no board, no
brief, and no `PLAN.md` as a task record**: the mandate objective plus the
ledger are the whole record.

**`external_ref` is verified before a job is recorded (autonomy-programme-cur.4.5).**
The first live mission stored `.../issues/12` as `external_ref` and dispatched
an implementer against it: the number was a merged PR, not the open issue the
operator named, and nothing had read the ref before trusting it.
`verifyExternalRef` (`src/verify-external-ref.ts`) is the read, run once by
`cp_job create` (so `cp_pipeline start` and `cp_ask` are covered the same way
the moment either ever passes one through `Ledger.create`): a GitHub
`issues|pull` url calls `gh api repos/<o>/<r>/issues/<n>` (the issues endpoint
returns PRs too, with a `pull_request` key); a bare file path is an
`existsSync`; anything else, a command-shaped ref included, is opaque and
`unverifiable`: stored verbatim, never run, not an error. A **mismatch** —
the kind an issue/pull url implies does not match what came back, the state is
not `open`, or a 404/missing path — refuses the `cp_job create` call before
anything is written and raises one `conflicting_acceptance` escalation per
project (`raiseConflictingRef`/`EscalationStore.appendToOpenQuestion`, so two
bad refs named in the same mission read as one open question, not two).
`unverifiable` and a `gh` transport failure are **not** mismatches —
ignorance is not a finding — and the job is created normally with the fact (or
the failure) recorded on `notes`, which `cp_job show` then prints.

**Retired: deferred-reference overrides (picp-t4n).** With command refs no longer
verified there is no deferred-reference state to admit. Escalation records may still
carry `deferred_refs` from old journals; nothing writes or reads it any more.

Every job carries labels, and they are the dispatchability contract:

| label | required | values |
|---|---|---|
| `project:<name>` | yes | a name the project registry knows (T10); intake refuses others when a registry is wired in |
| `delivery:<mode>` | yes | `pr` \| `local` \| `pipeline` |
| `kind:<axis>` | no | `ship` \| `research` |
| `risk:<level>` | no | `low` \| `high` — recorded by `cp_job create risk` / `cp_pipeline start risk`; read by the risk:high gate (H6), a low never routes |

Reserved namespaces `project:`, `delivery:`, `kind:` and `risk:` are singular:
exactly one project and delivery, at most one kind and risk, with valid values.
Identical duplicates are rejected, never stored or silently deduplicated.
Intake checks the generated labels together with extras before minting or writing.
Every ledger mutation validates document shape and graph invariants, and strictly
checks reserved labels on added or changed records against the pre-mutation document.
Unchanged legacy label faults are tolerated on reads and writes: healthy jobs stay
writable and historical records can be repaired one ID at a time. List rows mark
faulty records with `[label error: ...]`. A write that leaves an added or changed
record's labels invalid refuses without persisting anything.

`requireJobLabels(issue)` is the fail-closed read: dispatch calls it before a
lease exists, so an issue that cannot say which project and delivery it is
never reaches a worktree. Label values are restricted to
`[A-Za-z0-9_-]+` because labels travel comma-separated on the CLI.

Policy that lives in code rather than in prose:

- **Closed is a transition, not an edit.** `update()` refuses
  `status: closed`; `close(id, reason)` always carries a reason, and `--force`
  is not exposed — a job blocked by an open dependency is unblocked
  deliberately.
- **Dropped work is closed, never deleted** (`drop()` prefixes
  `dropped: `); there is no delete.
- **Real dependencies only.** `addDep(blocked, blocker)` means "blocked cannot
  start until blocker lands"; a dropped close remains unresolved and self-dependencies are refused.
- **Blockers are comments, not statuses.** A blocked job stays `in_progress`
  with a `blocker: …` comment (ported).

### Advisory gateway capacity

`data/capacity.json` is optional and gitignored. An admin-only setup uses
`{"url":"https://gateway.example","path":"/api/v1/admin/ops/concurrency","quota":{"five_hour":90,"seven_day":85}}`
and sets `CP_GATEWAY_ADMIN_KEY` in the parent environment. `cp-install --gateway-url
<origin> --gateway-key-file <file>` writes both: the config, and the key as
`CP_GATEWAY_ADMIN_KEY=<key>` in `${XDG_CONFIG_HOME:-~/.config}/pi-command-post/gateway.env`
(0600, outside the home and every unit). The parent host's `parentEnv` reads
that file only when `data/capacity.json` exists and the environment has no key;
a group/other-readable or malformed file is one stderr line in `state/parent-host.log`
(never the key) and no key; workers never get it (docs/service.md §7b). The quota thresholds
are optional percentages; unknown config keys are refused. The bridge passes
the key to the parent, not workers. Never put credentials in config or output.
Without the key, neither gateway endpoint is called and eligible candidates
keep rubric/profile order (`quota=off:no admin key`), without fleet scoring.

The HTTPS concurrency GET has a 500 ms timeout and sends the key in `x-api-key`.
Its response is `{code:0,data:{enabled:true,timestamp:"...",platform:{anthropic:
{max_capacity:8,current_in_use:2,waiting_in_queue:0}}}}`. Free slots are maximum
minus in-use minus queued. On a failed read with a key configured, all providers
fall back to waiting-worker counts (`source: fleet`, fewer workers is higher).
An unreadable fleet means unknown; gateway slots and local counts never mix.
401/403 records `capacity auth rejected`; malformed data records
`capacity response unreadable`. No quota or capacity score refuses a spawn.

Subscription quotas come from one `/api/v1/admin/accounts?page=1&page_size=50`
GET and parallel `/api/v1/admin/accounts/<id>/usage` GETs, with one 1500 ms total
deadline. Only platforms named by models/fallbacks in the active routing config
are queried (`DEFAULT_ROUTING_CONFIG` when absent; currently its rubric is
empty). Only active, schedulable OAuth accounts with both temporary block dates
null or in the past are queried or counted. Incomplete account lists are
unreadable. API-key accounts and unsupported usage shapes have unknown quota,
never tight. No credential or account name is recorded.

For each provider, take the account with the lowest `max(five_hour, seven_day)`.
Its figures are tight at 5h >= 90 or 7d >= 85, unless configured otherwise.
When `five_hour` reads 0 while `seven_day` is nonzero, the gateway is not reporting that account's 5h window at all (a sub2api quirk on openai oauth accounts); it is shown as `5h=n/a` and judged on 7d alone, never counted as a real 0%.
Eligible non-tight providers rank before tight ones; within that group the
first free admin slot wins, otherwise the most free (ties keep rubric order).
If all eligible providers are tight, capacity and rubric order still choose a
model. An explicit model override ignores quota. Running workers never change
model. Failed quota reads preserve ordinary capacity behavior and record
`quota unavailable: auth rejected|unreadable|timeout`.

Among healthy candidates with free admin slots and known quota, routing prefers
the lowest 7-day utilization only when it is more than `quota.balance_margin`
percentage points below the first free candidate in rubric/profile order.
The optional setting in `data/capacity.json` defaults to 10 in source; `null`
or any negative number disables balancing. Ties and differences within the
margin keep rubric order. Unknown quota, unavailable admin slots, and the
all-tight fallback preserve ordinary capacity behavior. Only configured
providers are compared, with the existing quota read and timeout unchanged.
A changed pick records `quota.balance_reason` in `routing_resolved` and
`formatQuota` output, naming both providers, their 7-day figures and the margin.

The in-memory snapshot, including failures, is shared by concurrent reads and
cached for 60 seconds. `RoutingDecision.quota`, dispatch and reviewer events,
and the routing line record provider figures and tightness or the named reason.
`/status` appends the latest snapshot in one line without making a gateway call.
The existing `RoutingDecision.capacity` continues to record scores/source.

## Routing config

How the integrated result of the routing epic was checked — what was run, what is
still unverified, and what an operator has to do to adopt the shipped default —
is recorded once in [`docs/routing-verification.md`](routing-verification.md)
(routing T7). It is a record, not a second contract: everything binding is here.

`data/routing.json` (`RoutingConfigSchema`). Resolution order (T13, amended by
cp-cxt):

1. **explicit override** — caller-passed model and/or effort; the model must
   pass role deny (`source: "override"`)
2. **rubric** — first matching `rubric[]` row on `role` (required) plus
   optional `project`, `scope` and `risk`; a row may also set `thinking`
   (`source: "rubric"`)
3. **no row** — refused (`refusal: "unrouted"`, `no rubric row in data/routing.json routes <role> job <id>`).
   A profile carries no `model` or `fallbacks` (R1 PR4); its `thinking` is the
   effort when neither the override nor the row names one.

**Operator model pick (R1 D2).** An explicit override must be a model `data/routing.json` routes, with one exception:
the human's own one-job pick. In the operator session, `cp_parent model_pick {model, quote, source_entry_id?,
control_id?, job_id?}` (local to the operator bridge, no parent RPC) finds the human-typed user entry holding `quote`
verbatim (a dashboard entry also needs one bridge `request`, a delivered/injected outcome and no edit in the control
audit), requires `model` as a whole, case-sensitive `provider/model` token in it, registers the session, and writes an
owner-only proof `state/operator/model-picks/<proof_id>.json` (`OperatorModelPickProofSchema`, version 1). Since
cp-22tk the quote may name the model in plain words (`src/model-words.ts`): a distinctive word such as "astra" or
"opus", the id without its provider, or a family and version such as "sonnet 5.5". `model` is then optional (or any
such name). The words must fit exactly one model of the catalog: routing.json's models and the `openai/` and
`anthropic/` models of pi's registry snapshot `state/model-windows.json`. Routed and snapshot models are treated alike;
there is no routed-model tie-break. The whole id (a run that starts at or before the id and ends at its last word)
beats a run that ends the id, that beats any other run, and a longer run beats a shorter one. A CLI word narrows the
candidates to its provider ("codex" to `openai/`, "claude" to `anthropic/`). A version counts only when it sits right
next to a matched name word, before or after it ("astra 6.2", "6.2 astra", the 6 joined by a hyphen before "astra"), and
narrows to that version. A version there that no candidate has is refused with the candidates listed, never answered
with the newest; a stray number elsewhere in the quote is ignored.
Within one provider, an id with no words beyond the quoted name and its version beats variants with extra words (the
bare astra beats its "mini" variants; "astra mini" names the mini). **Version rule:** a tie among versions of one model
family from one provider (the same provider and the same non-number words of the id) picks the newest version. So
"astra" picks the newest bare OpenAI astra, and "astra" next to an older version number picks that older one. A tie
across families or providers is refused with the
candidates listed, and so are two models named apart. Vendor, CLI and effort words
("openai", "claude", "codex", "gpt", "cli", "pi", "max", "high", …) never single out a model. Effort words beside the
name map to a thinking level ("extra high"/"xhigh" → `xhigh`, "max", "high", "medium", "low", "minimal", "thinking
off"/"no thinking" → `off`). The tool returns that level for the parent's `cp_dispatch thinking`, and the proof does
not carry it. The parent re-checks that the quote's words fit the proof's model; uniqueness was checked at issue,
and the snapshot may change in between. It returns
only the reference `{version, proof_id, quote}`, which the parent passes as `operator_quote` with the same `model` on
`cp_dispatch` (direct, preview, queued, armed) or `cp_ask`. The parent re-reads the proof and the session entry
(sha256 and text); a verified pick is a module-created capability, never a JSON flag, and waives **only** routing.json
membership: `deny_by_role`, availability, effort and every mandate/resource gate still apply, and routing.json
is never written. Preview verifies read-only. Admission, after the spawn cap admitted the request, claims
`claims/proof-<id>.json` then `claims/job-<id>.json` by exclusive create; a partial claim stays spent. Queued and armed
requests store the reference only and verify again at admission. The picked attempt records `routing.operator_pick`
(proof, attempt id, model, quote, source without text) on the fleet record, `cp:routing_resolved` and the receipt;
`/watch` shows its source and quote. Refusals name a code — `operator_pick_missing`, `_edited`, `_worker_authored`,
`_parent_authored`, `_main_session_authored`, `_fabricated`, `_consumed`, `_bridge_unsupported` — and nothing spawns.
An older bridge has no `model_pick` (its tool refuses the action) and so no proof: the parent answers
`operator_pick_missing`/`operator_pick_bridge_unsupported` naming the bridge and parent update. A pick honours one
attempt, and every later launch of the SAME job id continues that attempt: it claims no new pick, writes no snapshot
and keeps `operator_pick`. A re-launch of the job (`cp_revive`, a `cp_send` repair or promotion that relaunches it,
`continue_failed`, bounded recovery's revive, and its redispatch, which starts a new session) replays the recorded
model, driver and effort (`sameJobPick`; `worker_revived.replayed_pick` names the attempt). A teardown re-dispatch
of the job id (dispatch retry, pipeline recover) replays the claimed proof's model, the picked attempt's CLI (a
model-only proof names none, so a changed CLI default never switches it) and its effort when it differs from the
profile's (`routing_resolved.replayed_pick`); the picked attempt is the record carrying its `operator_pick`, else its
legacy `attempts/<attempt_id>.json` snapshot. When neither recovers it, the CLI and effort are never filled from
today's defaults: the re-dispatch is refused `operator_pick_consumed` before admission (no slot, spawn or claim).
Another explicit model, CLI or thinking level on it is refused
`operator_pick_consumed`, and a schedule run's pin is validated, then yields to the pick. A new job id has no
claim of its own, so it never inherits a pick and routes normally. A re-launch is resolved before any native slot is
taken, so a full CLI never turns a route refusal into a capacity wait. A job without a backed claim keeps P6: an
unrouted recorded model refuses `model_unrouted`. Every re-launch refuses as `route_refused`, naming the pick or the
recorded model, and never falls back to another model, when role deny or pi availability now blocks that model (a
picked job's remedy is a new job id, since its re-dispatch replays the same pick), or when the record's
`operator_pick` or worker identity disagrees with its job claim and proof (attempt, proof id, model, and a v2 proof's
CLI), including a legacy retry record that lost `operator_pick` beside a valid claim; a claimed mismatch is refused
before P6, since no rubric row can fix it. A spent claim counts only
when its proof and proof claim back it; anything else fails closed. Journals written before this keep their
`prior_pick_attempt` field (`/watch` still renders it). A reviewer never inherits the job's pick; it takes its own
(below); a
schedule policy never stores one, and a quote on a schedule run's `cp_dispatch` exempts only its own model after the
run's pin is validated. A pipeline takes one per stage (below).

**Human-choice rule (cp-routing PR-2).** A model the parent names (`cp_dispatch` direct, preview, queued or armed;
`cp_ask`) runs only when it is the matched rubric row's default (`model`), or when the human requested it: the
reference their `cp_parent model_pick` returned is passed as `operator_quote`, or the job id replays a claimed pick.
Anything else is refused before any lease with `refusal: "model_not_human_requested"`: "`<M>` is allowed for `<role>`
(rule `<id>`) only when the human requests it: ask them to run cp_parent model_pick, then pass operator_quote — or omit
model to use the default `<default>`." Naming the default runs with `chosen_as: "default"`; a pick runs as
`human_request` on its entry's CLI (cp-nxpu), and a relaunch replays it. A parent `driver` is never an override. The
check keys on `modelFrom: "parent"` (queued/armed: `model_from`), which only the parent's tools set: direct CommandPost
calls, a `/cp-ask` the human typed and a schedule run's pin are not checked. A job no row matches, and a model routing
refuses itself (unrouted, denied: their own refusal names the fix), are not this rule's to refuse. `cp_pipeline start`/`advance`: a non-default planner `model`
needs `operator_quote` and a non-default `implementer_model` needs `implementer_operator_quote`; each is verified at the
tool before anything is written (an unbound pick only at start, since neither job exists yet), the start check reads the
task's own scope/risk, and the quote is stored on the `PipelineRecord` (`operator_quote`, `implementer_operator_quote`,
`implementer_model_from`) and passed to that stage's first dispatch, which re-checks the matched row and claims it once.
Where rubric rows apply to the schedule's project, a `cp_schedule add` `run_defaults.model` or `run_now`
`overrides.model` that none of them has as its default are refused `model_not_human_requested` unless the verified `operator_quote` on that call names the
model (`quoteNamesModel`); `run_now` reads its quote only then. Pins the human saves in the dashboard's schedule editor
are unchanged.

**Reviewers (cp-routing PR-3).** Plan gates and diff reviews resolve through the `gate-reviewer` rubric row (the
shipped `reviews` row) like a worker job: with no explicit model, mandate or project `reviewer_model`, the row's
default runs as `chosen_as: "default"` for every project, with no pick, and fails over through its allowed models. A
`cp_gate`/`cp_review` `model` other than the matched row's default is refused `model_not_human_requested` unless
`operator_quote` carries the human's `cp_parent model_pick` reference; the pick then runs as `human_request` on the CLI
PR-1 resolves (v2 proof driver → `drivers[M]` → the row's CLI; a native reviewer CLI still needs its review switch).
Claim scope is the job's reviewers: the first picked review claims `claims/review-<job>.json`, never the job's own
`job-<job>.json`, and a later review of the same model (revise, next head, a native-wait replay, which stores
`operator_quote` and `model_from`) replays it; another pick for that job's reviewers is `operator_pick_consumed`. `cp_project` and
`cp_mandate` (`issue`, `reviewer_model`) store a `reviewer_model` that differs from the `gate-reviewer` default (first matching row)
in any scope/risk cell of its project(s) only with an `operator_quote` — the human's verbatim sentence naming it (`quoteNamesModel`); stored values from before this keep
working, and a stored one runs as `configured` with `chosen_reason` `mandate` or `project` (a schedule run's frozen
model: `schedule pin`). `cp_project list`/`show` mark a stored value off the row as `(overrides the reviews rule's
<default>)`, and Settings → Model routing lists every live project and mandate override (`reviewer_overrides` on
`GET /api/settings`). `cp_pipeline start` refuses a `quality.model` or `review.model` off the default for the task's own
scope/risk cell without `review_operator_quote`, verified for the first such model (the other must be named in it);
it is stored on the record and passed to the diff review only when bound to `review.model`. `cp:routing_resolved` of a
review carries `chosen_as` and `chosen_reason`.

**Role deny (`deny_by_role`, cp-7re9).** An optional
`deny_by_role: { planner?, implementer?, "gate-reviewer"? }` lists minimatch
patterns (≤64 each, 1–128 chars) on `provider/model-id`. It is checked on
**every** candidate: the explicit override (`cp_dispatch model`, a
`cp_gate`/`cp_review` model, a project or mandate `reviewer_model`, a
`QualityConfig.model`), a single-model rubric row, and each
member of a fallback walk. A one-candidate source that matches refuses with
`RoutingError` refusal `allowlist`, message
`settings: model <ref> is not allowed for role <role> (…; data/routing.json deny_by_role.<role> matches <pattern>)`;
nothing spawns and nothing falls back. In a walk a denied member is skipped as
`allowlist`, and a walk with nothing left is `exhausted`. Plan gates, diff
reviews and quality voters resolve through the same `resolveWithCapacity` →
`pickModel`, so the deny reaches every reviewer surface. The file is read per
call: the next spawn or review sees an edit; a live, promoted or revived worker
keeps the model it has. An invalid `deny_by_role` (unknown role key, non-array,
empty or overlong pattern) makes the whole file invalid, exactly like any
invalid `routing.json` today. Absent, nothing is denied.

**Driver (native routing S1).** A rubric row may carry `driver: "pi" | "claude" | "codex"`, a **pin**; any other
value makes the whole file invalid. A row with no `driver` is **Auto** (mixed worker CLIs): dispatch picks the first
checked CLI that runs its model and effort, natives in `NATIVE_DRIVERS` order (Claude CLI for an Anthropic Claude model,
Codex CLI for an OpenAI GPT model, each spec's own matcher and effort list), then pi. The checked set is derived from
`data/native.json`: a native CLI when any of its class switches is on, pi unless `pi_workers` is `false` (only `false`
is ever stored; an older build refuses the key, so remove it by hand before a rollback). **The provider binds the CLI
(cp-22tk).** A worker model whose provider is `openai` runs on the Codex CLI and one whose provider is `anthropic` on
the Claude CLI whenever that CLI is checked. This holds for a rubric row's model, a fallback the walk reaches and a
per-job `model` override; a row's `claude`/`codex` pin does not move it. Only a `pi` pin on its own row model, or the
human's own v2 driver pick, runs such a model on pi. While its provider's CLI is unchecked such a model (an Auto row's,
an override's or a parent's `driver: "pi"`) is refused `switch`, naming that CLI. The exception is a pinned row on its
own model (a native pin refuses by its own checks). **pi-only home: every model runs on pi by the home's own choice.**
A home whose only checked worker CLI is pi (the shipped default, so a fresh install without the Claude or Codex CLI
works) runs `openai/` and `anthropic/` models on pi with no refusal; once a provider CLI is checked, the hard rule
holds and nothing silently falls back to pi. A job whose CLI refuses never falls back to pi or crosses to another CLI.
`occupied` queues, and every other category (`window`, `auth`, `lockdown`, `switch`, `ineligible`, `cli_missing`,
`cli_version`, `containment`, `model`, `effort`, `denied`) refuses by name before any lease. A fresh route's fallback runs
on its own provider's checked CLI (`driver_reason` `…; native fallback <model> on <cli>`) only after a model-level block
(role deny or S2 evidence). The job's own CLI refusing stops the walk, and a pi lane in a home with a native CLI checked
drops every `openai/` and `anthropic/` fallback. The parent and operator sessions keep their own CLI settings. An Auto row no checked CLI runs, a `pi`
pin and a fresh explicit `driver: "pi"` while pi is unchecked refuse with `switch`. A `codex` row (C1b) works the same way for planner research
with delivery `local`, `answer`, `board` or `pipeline` (cp-22tk), on the Codex CLI with the row's explicit OpenAI GPT model (provider `openai`, model
id starting `gpt-`); a build before C1b
cannot read a file holding one ([`docs/native-drivers.md`](native-drivers.md#c1b-research-wiring)). `claude` is a preference, resolved at dispatch by
`src/dispatch-driver.ts`: an eligible job runs on the Claude CLI with the row's own `model`, which must be an
explicit Anthropic Claude id (provider `anthropic`, model id starting `claude-`; anything else refuses the dispatch
before any lease, never a silent fallback), and
the row's effort (`off` disables thinking, `low`…`max` is the SDK `effort`, `minimal` refuses, absent is the CLI
default). A job that runs on pi resolves `[model, ...fallbacks]` through `resolveWithCapacity`, without those
provider-bound fallbacks. `cp:routing_resolved`, the routing decision and the fleet's `routing` record carry `requested_driver`, `driver`
and a bounded `driver_reason` (`<code>: <why>`, ≤200 chars) only when a native driver was requested or chosen; while
`codex_research` is off a codex row's fallback omits `requested_driver`; absent is pi.
Precedence, eligibility and the lock are in [`docs/native-drivers.md`](native-drivers.md#routing-level-driver-s1).

**Fallback is capability-gated and confined to the picked source.** A rubric
row may carry `fallbacks: […]` (≤7 refs, the models allowed on request, in failover order) after `model`, and
an optional `drivers` map giving one of those models its own CLI (`pi`, `claude`, `codex`); a `drivers` key outside
the row's `fallbacks` refuses the load. cp-nxpu: the default (`model`) runs whenever it is usable; capacity, quota
and the margin rank only among the allowed models once the default is unavailable, and an admin snapshot with zero
free slots for the default's provider counts as unavailable (`chosen_reason: saturated`). A human pick of an
allowed model resolves its CLI as v2 proof driver → `drivers[M]` → the row's CLI. The decision, fleet `routing`
and `cp:routing_resolved` carry `chosen_as` (`default`, `failover`, `human_request`, `configured`) and
`chosen_reason`; older records carry neither. Rollback: an older build refuses `drivers`, so remove it first. The
role-deny, availability and effective effort gates filter `[model, ...fallbacks]`
first. When capacity is known, the highest free-slot provider wins; otherwise
the first eligible candidate wins in file order. Ties keep file order. This
keeps everything cp-eff was protecting:

- **The installation contract is one provider.** Anthropic or OpenAI
  authenticated in pi is enough: the shipped template
  resolve **every** (role, scope, risk) route under either one alone, and
  `tests/e2e/routing.test.ts` (P16-route-default) proves both one-provider matrices against pi's own
  registry metadata. (xAI was dropped from every ladder in the 2026-09-23 model
  refresh.) Anthropic stays first when capacity is tied or unknown; an eligible
  OpenAI candidate with more available slots can win a new spawn.
- **An explicit override never falls back.** A caller-named model is one
  candidate by construction; an unavailable one is a `RoutingError` **before the
  lease**, because the person who named it is the person to tell. Same for a
  `cp_gate`/`cp_review` `model` and a `QualityConfig.model`.
- **Reviewer preferences (picp-cz1)** apply to both plan gates and diff reviews,
  including automatic `ci_green` reviews and pipeline factory calls. Projects and
  individual mandates may store optional `reviewer_model`: a trimmed exact
  `provider/model` reference, at most 128 characters and without whitespace (the
  first slash separates the provider). Existing records remain valid and unset
  preferences keep rubric routing. No subject worker model or objective
  prose supplies a reviewer preference.

  ```text
  cp_project action:reviewer_model name:picp reviewer_model:<provider>/<model>
  cp_project action:reviewer_model name:picp reviewer_model:null
  cp_mandate action:issue projects:[picp] objective:<objective> reviewer_model:<provider>/<model>
  cp_mandate action:reviewer_model mandate_id:<id> reviewer_model:<provider>/<model>
  cp_mandate action:reviewer_model mandate_id:<id> reviewer_model:null
  ```

  Show/list displays configured preferences. Null clears by omitting the stored
  field; issue accepts a string or absence and refuses null. Malformed, oversized,
  whitespace-only values and unknown ids refuse without writes. Preference edits
  preserve all status, expiry, bounds and authority, including expired grants;
  they do not renew or resume anything or alter a pending attempt/existing pass.

  Selection is explicit call model, then newest eligible configured covering
  mandate (active before permitted expired in-flight continuations, newest
  `issued_at`, then descending mandate id to break ties), then current project,
  then existing routing. Coverage/standing uses the subject's actual project,
  kind, named job and schedule grant; unrelated, excluded, paused and revoked
  grants supply no preference. Schedule-template inheritance is unchanged.
  Selection grants no review permission; the existing spend boundary still binds.
  Selected models feed the existing single-candidate override: role deny,
  authentication/availability, capacity and profile thinking checks still run,
  with no provider substitution. Scope/risk remains inherited from the subject.
  When selected, `cp:reviewer_model_selected` records surface, attempt, model,
  source (`explicit`, `mandate` or `project`) and optional mandate id beside
  `routing_resolved`; wholly unset settings add no selection event.
- **No cross-source fall-through.** An exhausted rubric row refuses
  (`refusal: "exhausted"`); it never falls to another row. The row is
  operator policy for that class of job, and running something else there is the
  silent substitution cp-eff refused.
- **The effort is never substituted.** The effective level is the override's,
  else the row's, else the profile's, exactly as before; a candidate that pi's
  metadata says cannot serve it is **skipped**, never downgraded.
- **Every skipped candidate is recorded.** `RoutingDecision.attempted` is a
  bounded list (≤8) of `{ model, refusal }` with `refusal` ∈
  `allowlist | availability | effort` (`allowlist` now means `deny_by_role`) — model refs and enum words only, so it can
  carry no credential. It appears in the printed line as
  `attempted=<model>(<reason>),…`, in `cp:routing_resolved` (dispatch and every
  reviewer surface), and in doctor's summary as `fallback from <preferred>`.
  Capacity-based selection is recorded in `capacity`, never as a refusal;
  a decision with no refusal has no `attempted` field.
- **Role deny gates every candidate, and skips rather than throws when there is
  a list.** With candidates a denied one is skipped *with provenance*; a
  **single**-candidate source (an override, or a row with no `fallbacks`) keeps
  the hard `allowlist`-kind configuration error. All candidates gone is
  `exhausted`, naming each candidate and the gate that refused it.

The gate's old "retry on a *different* model" rung is still gone and does not
come back: fallback is resolution-time, walked once before the spawn, never a
retry mechanism. A running worker that gets a 503 stays on its existing
bounded same-session retry/recovery ladder: switching its model mid-session
could invalidate restored thinking and conversation state. The next new spawn
re-scores capacity independently. A repeat operational review fault remains
capped at `operational_persistent`, which reaches a human.

Activating the multi-vendor policy on a machine that already has a
`data/routing.json` is an operator step with a backup and a validation, not
something any code path does: [`docs/routing-rollout.md`](routing-rollout.md).

**A rubric id names one row, and a dead row is said out loud (routing T5).**
First-match-wins policy can hide a later row, and an id worn twice makes the
`rule=` a routing decision prints ambiguous — the run log, the fleet record and
every doctor finding point at a name that no longer identifies a row. So:

- **Duplicate rubric ids are refused at load** (`loadRoutingConfig`, so every
  caller gets the same answer), with the refusal naming each colliding row by
  position and by the model it routes to. Nothing guesses which one was meant.
- **A provably shadowed row warns, and nothing is reordered.** A row is reported
  only when an *earlier* row covers it entirely on all four selectors
  (`role` equal, and the earlier row's `project`/`risk` absent-or-equal and its
  `scope` a superset), i.e. when it can never fire. Partial overlap, per-project
  narrowing and a broad row that follows a narrow one are intentional
  narrow-to-broad policy and are never reported. Precedence stays the
  operator's: `shadowedRubricRows()` reports, `doctor` prints
  (`config.routing.shadowed`), and no code path sorts, rewrites or disables a
  row.
- **Configured effort is checked against pi's own metadata, before a job needs
  it.** `effortPolicyDrift()` walks the pairs a spawn would actually use — each
  rubric row's model **and every candidate after it** at the level that row
  would apply (its own, else the profile's) — and applies exactly the rule
  `resolveModel` refuses with, through the one predicate both call
  (`unserviceableEffort()`). Identical pairs are one probe and one finding
  naming every source. Absent metadata is ignorance rather than proof, and an
  inert level on a non-reasoning model stays inert: neither is drift. Doctor
  reports it as `config.routing.effort` (an error — the same rule would refuse
  that spawn before its lease) and only when this session has a live registry.

**A refusal says what it refused, and about which row.** `RoutingError` carries
`refusal` (`allowlist` | `availability` | `effort`) and, when a rubric row chose
the model, `rule`. Both exist for the *diagnosis* side: doctor prints a
different fix for a model the operator's own role deny rejects (narrow the pattern —
nothing was ever authenticated) than for a provider with no credentials (`pi
auth`) or an effort the model does not serve, and a row whose model role deny
refuses is an **exercised** row — it fired — so `models.rubric` must
not report it as "not exercised: register the project", which is advice about a
problem that is not there. Branch on the field, never on the prose.

The same three checks run once at session start (`computeRoutingNudge()`), so a
refused config, a dead row or a drifted pair is news at startup rather than at
the dispatch it would refuse. It is read-only, silent when there is nothing to
say, and bounded: at most `MAX_NUDGE_LINES` (5) lines per list, with the rest
counted on their own line.

**Every bounded list counts what it dropped** (`boundedList()`). Doctor's
findings are contract-bounded (`DoctorFindingSchema`: `check` 64, `what` 200,
`detail` 2000, `fix` 500) and `validateDoctorReport` *refuses* a report that
breaks them — so a home with fourteen 64-character project names, or a rubric
full of dead rows, must produce a long diagnosis and never a crashed one. Items
dropped for **either** bound (count or length) are in the `(+N more)`, because a
count that only knew about the item limit would be wrong exactly when the output
got big, which is the moment somebody reads it.

### The parent's two decisions, and what the enums mean

The parent was handed bare enums — `scope: S|M|L`, `risk: low|high`, with no
criteria anywhere near the call — and workflow advice that read like routing
advice. Two things fix that, and neither is a new mechanism:

- **The criteria live beside the enums** (`SCOPE_CRITERIA`, `RISK_CRITERIA` in
  `src/contracts.ts`) and are the *verbatim* parameter descriptions of
  `cp_dispatch`'s and `cp_pipeline`'s `scope`/`risk`. `S` = a bounded, known
  change; `M` = cross-component work or substantial investigation; `L` =
  explicitly broad or deep multi-stage work — **scope is not a file count**.
  `risk: high` = security/auth, credentials, money, production, or destructive
  and irreversible operations; `low` = work a rerun undoes. **Uncertainty is not
  impact**: it is separately recorded evidence for stronger resources
  (`self_assessment`, and the escalation rule above), never a reason to call a
  task high-impact. One text, whether it is read in a tool schema, in AGENTS.md
  §Classify or here.
- **An unknown axis stays absent.** Inventing `S`/`low` to satisfy a schema is
  the one input that cannot be told apart from a measurement afterwards, which
  is exactly what `provenance` exists to record. An explicit value overrides
  **only its own axis** (the paragraph above), and repository-dependent sizing
  is the planner's evidence — not a protected artifact body the parent reads,
  and not an extra worker dispatched to classify.

**Workflow and resources are separate choices.** `cp_pipeline classify` answers
"how many workers, and does a plan come first" (`single` / `pipeline` / `qa`);
`scope`/`risk` answer "which model and effort". It stays **advisory** — a
high-impact keyword is not a reason to insert a research stage, and the caller
may force any mode. `ClassifyInput.kind` has always existed and the tool did not
offer it, so a parent that already knew the operator asked for *research* could
not say so and got the keyword answer for the task text instead ("investigate
the flake" reads as a pipeline until you know it is one research job). The tool
now passes `kind` through to `classifyIntake` and nothing else changed: no new
enum, no persistent classification token, and no merge of the workflow and
routing policies.

**The category choices are a labeled corpus, and the parent-model half is not
measured yet.** `evals/parent-routing.json` holds one hand-written case per
required scenario, and each case carries two layers that must not be confused:
`labels` (human ground truth — a *set* per axis, because several cases are
legitimately ambiguous) and `deterministic` (what `classifyIntake` and
`resolveRoutingInputs` do with the case today). The deterministic layer is a
wiring and regression pin — `tests/parent-routing-evals.test.ts` — and it is
**not** a measurement of a parent model's judgment; where it falls outside the
labels the case must say why in `divergence`, which is how the advisory
classifier's known disagreements stay written down instead of being
rationalised into a widened label. What a parent model actually passes to
`cp_dispatch`/`cp_pipeline` costs money to measure: `live_trials.status` is
`pending_operator_approval`, no quality number is claimed anywhere, and
`docs/evals.md` §Parent classification cases holds the protocol to run once an
operator approves it — which reuses do8.7's own runner primitives (arm
versioning, the `CP_EVAL_LIVE` money gate, transcript parsing) rather than a
second eval platform. The loader and validator live in `src/evals.ts` beside
the worker-prompt corpus's, for the same reason.

**Scope and risk are inferred when nobody supplies them (cp-rte).** The rubric
matches on `scope` and `risk`, and both defaulted to `S`/`low` for any dispatch
that omitted them — so unlabelled work silently routed as small. For every axis
a caller does not name, `inferScopeAndRisk` reads the job's own words (task plus
the job title and description): structural or cross-cutting wording means
`scope: M` (not `L` — that is a human's call), and destructive,
history-rewriting, credential-touching, money-touching or production wording
means `risk: high`. Both `inferScopeAndRisk` and the H6 `riskKeywords` read one
traversal, `acceptedRiskMatches` (b-qbi.2): every signal match is checked,
and one negated in its own short clause is dropped: `do not`, `must not`,
`don't`, `never`, or `no` allows up to three intervening words ("no database
migration", "no schema or data migration", "never deploy to production";
nfm). `not` and `without` retain the narrower gerund/safety-verb rule
("without touching production"). Punctuation or `but`/`and`/`then` ends the clause.
"Never force-push" is not evidence, while "deploy without tests to
production", "do not wait to purge the table" (b-qbi.6) and an affirmative
match elsewhere still are. Prohibitive cues negate the same way (cp-row1): `forbidden`/`prohibited` with up to three
words ("it is forbidden to delete branches"), a clause-start imperative `forbid`/`prohibit` ("forbid deleting
branches"), and a label colon (`Forbidden:`, `Prohibited:`, `Never:`, `Do not:`) that keeps the label in the clause
and heads a list ("Forbidden: delete, prod, password, token") only when the label opens its clause ("No longer
forbidden: delete X" stays evidence). A reversal verb keeps the act: "do not
hesitate/forget/fail/neglect/omit/skip/wait to delete" is evidence. Limits, all evidence on purpose: an active
mid-clause `forbids` ("remove the rule that forbids deleting prod"), a prohibition after the word ("deleting is
forbidden"), and a quoted word outside the delete/backfill mention rule. Coordinated credential nouns share the negation
("never expose secrets or tokens"), but a new action does not ("or delete rows"
or "or rotate credentials"). `or` starts a fresh clause by default, except
for coordinated credential nouns and schema/data/database migration modifiers;
unrecognized noun coordination may conservatively warn. A risk word negated
directly by a verbal cue (`do not`, `must not`, `don't`, `never`, `avoid`,
`instead of`, `rather than`) lends that negation to the risk words listed right
after it — joined by `,`, `or` or `nor`, with up to three object words in
between (cp-ukqv): "do not force-push or rewrite history", "never delete data,
force-push, or rewrite history" and "avoid force-pushing" are not evidence,
while "never force-push; delete the table", "never force-push and delete the
branch", "never force-push or rotate credentials" and a determiner `no`
("no migration or bulk delete the table") still are. `avoid`, `instead of` and
`rather than` negate only the risk word right after them, never across
intervening words: "avoid downtime by deleting rows" and "instead of migrating we
will drop the table" are evidence. The destructive verbs match their inflections
(`deletes`/`deleted`/`deleting`, likewise `destroy`, `truncate`, `purge`). A bare
comma splice after a negated verb reads as a list; that is the known ceiling of a
clause pattern.
Markdown sections headed `Constraints`, `Non-goals`, `Test plan`, `Evidence`, `Unknowns`
(`Unknowns/Blockers`), `Self-assessment` or `Acceptance` are excluded, including
subsections, until the next same-level or higher heading (dbn, cp-wkv1); the
dispatch joins the job title as a `# Job: <title>` heading, so neither a task's last
section nor a title such as "Evidence" swallows the job description.
Access wording means access work (`auth`,
`authentication`, `authorization`, `credentials`, …), never `authority` or
`author`. Explicit/assessed highs and the H6 recorded-low rule are unchanged.
These senses are not risk evidence (`benignSenseAt`, `src/risk-negation.ts`,
riskkw-f10): R1 `token(s)` as LLM usage or design tokens (a context/cached/output/
colour qualifier, a magnitude such as `53.6M`, or a following `cap`/`budget`/
`window`/`usage`/… or "in context"), unless a credential qualifier (`api`,
`access`, `bearer`, `leaked`, …) precedes it; R2 `delete`/`backfill` inside an
identifier (a path, a dotted name, a job id of three or more hyphenated
segments); R3 `delete`/`backfill` naming a step (`backfill failure`, `delete
advice`); R4 a negation — `stop advising/recommending/suggesting/telling` joins
the negation cues for every signal, and `delete`/`backfill` inside a quoted span
after a mention verb (`calls it 'safe to delete'`) is reported speech. R2, R3 and
the quoted-span rule stay limited to those two words. cp-wkv1 adds three more:
R1 also covers spend tokens (`estimate the tokens`, `context-tokens`, `noncached`,
and `tokens` coordinated with `usd`/`cost`/`spend`/a bare `$`); R5 `migration`
followed by `: none` or `: n/a`; R6 a history rewrite named only as one option of
a remedy list right after `fix`/`remedy`/`recommend…` (`fix (delete/redact/rewrite
history)`) in a purely advisory text that declares a read-only audit, review, answer
or report and has no action cue (`then`, `first`, `next`, `apply`, `run`, `execute`,
`perform`, `push`, `on main`); a bare `read-only` elsewhere ("keep backups read-only;
run squash/rewrite history") or a later action ("Read-only audit first, then fix:
squash/rewrite history on main") is not enough. A credential qualifier counts joined
by a hyphen too (`github-tokens`).
Approval-sense `authorization` ("applicable risk
authorization") is still evidence: record `risk: low` on the job instead.
Explicit values always win, and the run log records which it was:
`cp:routing_resolved` carries `model`, `source`, `rule`, `thinking`, the inputs
used and, when inferred, the reasons. A model chosen from inferred inputs has to
be explainable afterwards.

**The two axes are assessed independently (cp-routing-provenance).** Inference
used to be switched off wholesale the moment *either* axis was supplied, so
`scope: M` on "rotate production credentials across services" threw away every
risk signal in the text and routed it `M`/`low`. `resolveRoutingInputs()`
(the one resolution boundary — it lives in `src/pipeline.ts` beside
`inferScopeAndRisk` so the pipeline can use it without a module cycle, and
`src/dispatch.ts` re-exports it) assesses each missing axis on
its own and overlays the caller's value on **its own axis only**;
`override > rubric > profile` and the workflow-mode classifier are untouched.
The standing `S`/`low` defaults are normalized there, once, instead of being
substituted invisibly inside `pickModel()`, so the record carries the values
routing was actually given.

Where each of them came from is `JobRouting.provenance`, per axis, one of four
words: `explicit` (the caller named it), `assessed` (a planner's own
`self_assessment` did — the pipeline passes `inputsFrom: "assessed"`),
`inferred` (a keyword signal found it), `defaulted` (nothing named it and
nothing was found). **The object is present or absent as a whole**: both axes
are required inside it, so a half-written `provenance` is refused by the
contract rather than leaving one axis to fall back to the one-bit flag — which
is the very relabelling this field exists to remove. `formatScopeRisk` applies
the legacy fallback only when `provenance` is absent entirely, so even a
hand-edited partial object cannot mark an axis it does not describe.
`JobRouting.reasons` carries the bounded keyword evidence,
and only for the axes that were actually inferred. The legacy `inferred` boolean
stays required and means "**any** axis was inferred"; a reader that has
`provenance` prefers it, because one inferred axis must never relabel an
explicit one. Records written before `provenance` existed keep validating and
keep rendering exactly as they did — no provenance is invented for old data, and
no historical event is rewritten. Same record, same `cp:routing_resolved` event:
the event carries `provenance` beside its existing one-word `inputs` summary,
never a second journal.

**A plan's confidence is not a measurement of what the work touches (routing
T2).** `cp_pipeline start` passed the operator's `scope`/`risk` to the *research*
dispatch and kept neither, so at handoff time the implementer's inputs came from
the planner's `self_assessment` alone: `routingInputsFrom()` emitted `risk: low`
for any plan that was confident, non-destructive and unblocked. Rotating
production credentials with a good plan therefore routed as low risk — and
because an emitted axis switches off dispatch's own inference, the task's own
words could not put it back. The two things being conflated are:

- the **plan's** properties — `scope`, `confidence`, `destructive_scope`,
  `blocking_unknowns`. That is what a planner can measure;
- the **task's** impact — production, credentials, money, data. That is
  `PipelineRecord.task_impact` (`TaskImpactSchema`, a `JobRouting` plus the
  source it was read from), assessed from the original task at `start` — the
  axes the operator named, overlaid on what the task's own words say — and never
  rewritten by an advance.

`composeImplementationRouting()` (`src/pipeline-risk.ts`) puts them together, and it
is the same composition `#authorize` shows the human and `#dispatchImplementer`
sends: **known impact is never lowered** (a `risk: high` from any source but
`defaulted` stays high, whatever the planner reports), **uncertainty may only
escalate** (a destructive, blocked or low-confidence plan raises risk to `high`),
and **`risk: low` is never emitted by the pipeline at all** — silence leaves that
axis to `resolveRoutingInputs()` at dispatch, which re-reads the ship job's own
job title and description (the original task) and defaults to `low` only when it
finds nothing. **Scope may shrink**: a plan that narrows an `L` task to an `S`
change is exactly the evidence scope is for, so the planner's `scope` wins its
own axis and the task's is the fallback, never a floor to max against.
`DispatchRequest.inputsFrom` is per-axis for this reason — one dispatch can
carry an `assessed` scope beside an `explicit` risk.

Deliberate reclassification is unchanged and still explicit: `cp_dispatch` with
`scope`/`risk` on the ship job, recorded as `explicit` provenance with a human
behind it. **No automatic advance can do it**, and none of this touches the gate
or the checkpoint — a passed gate is still not authorization, and an absent or
declined one still dispatches nothing.

What happens when the fact is missing is the other half of the contract.
`recoverShip` re-dispatches from the same record, so it retains the same impact
for free; `reanchor` copies `task_impact` onto the replacement record, because
replacing the *plan* does not change what the ship job's task touches. A record
written before `task_impact` existed falls back, in order, to the research job's
persisted `FleetRecord.routing` (the effective input its dispatch was actually
given, provenance included) and then to the frozen original task on disk
(`paths.originalTaskFile`, do8.3) — reusing trustworthy facts rather than
inventing an assessment. Nothing found at all is **absent**, not low: no axis is
emitted and dispatch assesses the ship job's own words. A frozen task that
*exists and cannot be read* is neither — it throws `PipelineError`, because "we
could not look" must never be rendered as "there is no risk".

**The decision is persisted on the fleet record too, not just the run log
(cp-status-scope-risk).** `cp:routing_resolved` answers "what happened", but it
is an append-only log entry — not something `/status` or the status block reads
for a live view. Dispatch writes the same scope/risk/thinking, plus whether they
were inferred, onto `FleetRecord.routing` (`JobRoutingSchema`) once, at dispatch
time. `/status`, the widget and the status block's "In progress" section read
*that* field back verbatim — they never call `inferScopeAndRisk` again, so a
rendered value can never drift from what actually chose the model. Rendering
convention: `S/low` was chosen, `M?/high?` was inferred (the `?` is **per axis**,
so `M?/low` is an inferred scope beside a named risk), `-` on a side means
routing defaulted there, and a job with no `routing` at all — dispatched before
this field existed — renders as `—` (em dash), never a guessed `S/low`: exactly
the silent-default failure mode cp-rte fixed for routing itself. See
[§Status view](#status-view) for where this is read and shown.

**Effort travels with the model (cp-eff).** `thinking` on a rubric row sets the
worker's level for jobs that row matches; a row that omits it leaves the
profile's in force, because routing narrows policy rather than resetting what it
did not mention. Levels are pi's: `off | minimal | low | medium | high | xhigh |
max`, and they are valid on **any** model — pi maps a level to whatever the
provider supports (provider-specific thinking budgets or adaptive effort). A
level on a non-reasoning model is inert, not an error, which is why there is no
model table here to rot — but a level pi's own
live metadata says the resolved model **cannot serve** is refused before the
spawn whichever source named it (see the effective-effort rule below).

**An explicit override can carry the effort, and never downgrades it silently
(cp-ot3b).** `cp_dispatch` accepted `model` and no effort, so an operator who
asked for a model *at `xhigh`* got the model they named and the **profile's**
level, with nothing announcing it: the routing line read `source=override
model=… rule=explicit override thinking=high`, and the only way to get both was
to edit the rubric row — which changes routing for every job that row matches
instead of the one job the operator asked about. So:

- `cp_dispatch`'s `thinking` parameter is part of the same explicit override as
  `model`, and works **without** it (today's model at a different effort is
  still an instruction). A caller-named level outranks the matched rubric row's
  and the profile's; the ladder's own precedence is untouched, and the allowlist
  still gates the model — "period" is about the effort being honoured, not about
  bypassing the gate that caught a bad model id.
- **It is honoured or refused, never substituted.** `ModelProbe.supportedThinking`
  reads pi's own model metadata (`reasoning: false` serves nothing but `off`;
  `thinkingLevelMap[level] === null` marks a level unsupported), and a level the
  model cannot serve is a `RoutingError` before the lease, naming what was asked
  and what is available — the same shape as the allowlist's refusal, which is
  what let an operator find the real model id after a bad one was refused.
  A probe that cannot answer is **ignorance, not evidence**: the override is
  honoured, never quietly reduced.
- **A differing effort is legible.** `RoutingDecision.requested_thinking` records
  what was asked whenever an override named a level, and
  `formatRoutingDecision` appends `effort=override` when it was honoured and
  `requested_thinking=<level> effort=NOT-HONOURED` when the resolved level is not
  the requested one. A dispatch that names no effort produces exactly the line it
  produced before.

`cp_send` carries no effort by design (a promote is the same worker, same
session, same model — routing is not re-run).

**A reviewer routes on its subject's axes, and spawns the whole decision
(cp-reviewer-routing).** The three reviewer surfaces — the plan gate, the diff
review, the quality panel — used to resolve `.model` and throw the rest away:
they passed routing no `scope` and no `risk`, so every reviewer resolved at the
standing `S`/`low` default and a rubric row scoped to large or risky work could
never fire; and because the resolver returned a string, the row's `thinking` was
dropped and the worker spawned at the profile's level. Now:

- **The inputs are the subject job's own**, per axis, read from
  `FleetRecord.routing` (`reviewerRoutingInputs()` in `src/routing.ts`).
  Reviewing an L/high job is L/high work — the reviewer reads that plan or that
  diff — even though the reviewer itself is a read-only, research-shaped worker.
- **A missing axis is `unknown`, never a measurement.** A subject dispatched
  before `routing` was recorded has no axes; routing still needs a value and
  still uses its documented `S`/`low` default (`pickModel`), but nothing claims
  that subject was *measured* small or low-risk. Provenance is per axis
  (`inherited` | `unknown`), so a known-high risk is never overridden by the
  other axis being missing.
- **Model and effort travel together to the spawn.** Each surface passes
  `RoutingDecision.thinking` to `WorkerManager.spawn`, so the argv carries the
  level routing resolved rather than the profile's.
- **The spawn records the decision once**, as a `cp:routing_resolved` event in
  its own run directory (`reviewerRoutingEvent()`): model, source, rule, effort,
  the axes routing was given, their provenance and the subject's own. Requested
  and effective are separate fields under `RoutingDecisionSchema`'s own names —
  `model`/`thinking` are what spawned, `requested`/`requested_thinking` are what
  an override asked for — and each appears only when it exists, so a reader
  parsing fields sees exactly what the prose `line` says. `attempt`
  is present only for the surfaces that *have* one — the gate and the diff review
  number their attempts; the quality panel does not (one pass per job,
  write-once report), and its unit of work is the voter slot, which `surface`
  names (`quality/verify-1`). A constant `attempt: 1` there would invent a
  numbering the panel does not have. The quality panel resolves once at the start
  of the attempt and carries that decision through every voter, so a config
  edited mid-panel can never re-attribute a voter that is already running.
- An explicit reviewer model override (`cp_gate`/`cp_review`'s `model`,
  `QualityConfig.model`) is unchanged: it still wins, and a model-only override
  still keeps the profile's effort.

**The effective effort is capability-checked, whichever source named it
(cp-reviewer-routing).** `resolveModel` used to check `supportedThinking` only
when the caller explicitly named a level, so a rubric row's or a profile's level
that the model cannot serve reached the spawn and was silently substituted by the
provider — the same defect cp-ot3b refused for overrides, arriving through the
other two doors. The level that will actually spawn is now the level that is
checked, and the refusal names which of the three sources asked for it. The two
exceptions are deliberate: **absent metadata** is ignorance, not proof (as
before), and a model that **does not reason at all** keeps its inert-level
semantics for a level nobody explicitly asked for — every profile carries a
level, so refusing there would ground every worker routed to such a model. An
explicit override is still refused there, because a person asked for effort they
would otherwise silently not get.

"Does not reason at all" means **both** shapes of `supportedThinking`'s answer:
`["off"]` (what `supportedThinkingFor` returns for `reasoning: false`) and `[]`
(a `thinkingLevelMap` that nulls every level, `off` included — and any
`ModelProbe` implementation that answers empty; the refusal's `(none — this model
does not reason)` branch has existed since cp-ot3b for exactly that answer).
Reading `[]` as "this level is unsupported" would refuse every profile-supplied
effort on such a model, which is the outcome the exemption exists to prevent.

**`pins[]` was removed (cp-cxt).** Two mechanisms decided one thing and the
identity-based one ran first, so any pin silently switched off size-based routing
for everything it covered, a broad pin shadowed a narrow one with no warning, and
a `job_id` pin could be neither probed by `/doctor` nor pruned by anything. The
rubric absorbed the useful half — a row may name a `project` — and a single job's
exception is an `override` at dispatch, where the person making the exception is.
A config that still carries `pins` is **refused with the migration**, not
silently ignored: rows become `{ id, role, project?, scope?, risk?, model }`.

**`allow` was retired (cp-2p0t).** The "Allowed models" glob fence is gone: any model a rubric row or a
dispatch names may be used, subject to role deny, availability and effort. Unlike `pins`, an old file that still
carries `allow` is **never refused**: `loadRoutingConfig` ignores the key on read, and the next Settings write of
`data/routing.json` drops it. A **missing** `data/routing.json` means "no policy configured yet" and
falls back to `DEFAULT_ROUTING_CONFIG` (no rubric rows): every route is refused until a row exists. cp-2p0t dropped `allow` from `DEFAULT_ROUTING_CONFIG` too; the
in-code fallback still means "no policy configured yet", whether or not a file ever gets copied in.

**The rubric below is shipped, not merely illustrated (cp-default-rubric).**
It lives as a tracked template, [`defaults/routing.default.json`](../defaults/routing.default.json),
its single location (cp-u3i2). `scaffoldHome`'s `routing.default` step — the same self-scaffold
`session_start` and `cmdp scaffold` already run — copies it to
`data/routing.json` **once**: only when that file does not already exist. The
copy is a step in `ScaffoldReport.steps` (`created` the first time, `present`
ever after), so it is visible in the same log a fresh home already prints; an
existing `data/routing.json` changes afterwards only through the two journaled
one-time migrations below, `role-defaults-v1` and `routing-template-v1`. A home whose package root ships no template (an old install) gets a
`skipped` step and behaves exactly as before: `DEFAULT_ROUTING_CONFIG`'s
in-code fallback is what fires, because a missing file still means "no policy
configured yet", copy-once or not.

A copied default reads as configured policy, not as a surprise: once it lands,
`/doctor`'s `config.routing` finding reports it exactly like any other
`data/routing.json` (`routing config: N rubric row(s)`), because from
`loadRoutingConfig`'s side there is no difference — the file exists, and it
validates.

T13 amendment: the `deny_by_role` matcher is a dependency-free subset of minimatch — `*`
within a segment, `**` across segments, everything else literal. That covers
every shape a deny list uses (`anthropic/*`, `*/*`, `**`, exact refs) without
importing brace/negation semantics nobody wanted.

Role deny gates **every** source: a rubric row
that names a denied model is a configuration error, not a silent
skip. Availability means the pi model registry knows the model **and**
its provider auth resolves (`registryProbe`) — known-but-unauthenticated is
unavailable. It is probed *before* the lease, so an unavailable model never
leaves an orphan branch. Every decision is printed and stored as
`source=/model=/rule=` (`RoutingDecisionSchema`).

The shipped rows live in defaults/routing.default.json; cp_dispatch dry_run and /doctor show what each route resolves to
(check `pi --list-models` for the ids this machine knows).

Every shipped row carries a `fallbacks:` line, which is what makes every route
resolve on a one-provider machine too. The
candidates and the capability evidence behind them are in
[`docs/routing-rollout.md`](routing-rollout.md); with Anthropic authenticated
every route resolves to its preferred candidate, with no `attempted` list.

Rows are matched in order, so the narrow one comes first: `implementer-small`
(scope S **and** risk low) before `implementer-default`, so S/high work stays off
the small model. The template has one row per role otherwise (cp-4iyy: risk and
size no longer pick the planner's model or effort). Add `"project": "<registered name>"` to
a row to make it apply in one repository only.

**Ordinary planning and ordinary QA share one last planner row, `planner-default`,
with no `thinking` (R1 PR4).** `qa` shares the `planner` role — there is no
separate role, purpose field or profile matcher — so the row carries no effort and
each profile's own `thinking` still separates them. What each case resolves to:

| case | source | model | effort |
|---|---|---|---|
| QA (`cp_ask`, S/low) | rubric `planner-default` | Opus 5.5 | `low` (`profiles/qa.md`) |
| planning, any scope or risk | rubric `planner-default` | Opus 5.5 | `medium` (`profiles/planner.md`) |
| ops, any scope or risk | rubric `planner-default` | Opus 5.5 | `medium` (`profiles/ops.md`) |
| explicit `model`/`thinking` override | `override` | as named | as named |

**History.** cp-routing-t4 removed the template's broad `research` catch-all,
which matched every `cp_ask` too and set one effort for both, and let ordinary
planning fall through to the profile's model. R1 PR4 took `model`/`fallbacks` out
of profiles, so that fall-through became the `planner-default` row, effort-free.

**An existing `data/routing.json` keeps every row it has, except one replacement
of an unedited earlier shipped rubric (`routing-template-v1`, below).** The
scaffold's `routing.default` step is copy-once. The `routing.roles` step then runs the
one-time migration `role-defaults-v1`: for each role some scope/risk cell of which no
project-free row covers (the cells the old profile fall-through served), it appends that
role's row from `defaults/routing.role-defaults.json` — `<role>-default`, or
`<role>-default-migrated` when the id is taken — at the end of the rubric, so it only
catches what nothing else did. It never rewrites, reorders or removes a row. Each run is
journaled in `state/routing-migrations.jsonl` (`intent` with the rows and the file's
sha256, then `done`, or `covered`/`failed`); a `done` or `covered` line makes it a no-op forever, so a
row the operator deletes later stays deleted, and doctor's `config.routing.unrouted`
names the roles that left uncovered.

**`routing-template-v1` (once, after `role-defaults-v1`).** The `routing.template` scaffold
step replaces a `data/routing.json` that still has an earlier shipped template's row
structure with the current template.

*Structure.*
- The rubric ids, in order, are a shipped version's (ea63179 or 8dd7d2c).
- Each row's `role`, `scope`, `risk` and `project` equal that version's.
- `schema_version` is 1, and there is no other top-level key (a retired `allow` is ignored).
- One `native-research` row in the routing-rollout recipe shape (planner, scope `["S"]`,
  `driver: "claude"`) may sit anywhere, and rows `role-defaults-v1` appended may follow.

*Carried values.* `model`, `fallbacks`, `thinking`, `driver` and `note` are free: the new
rows keep them as they were.
- The carry map: `reviews` <- `reviews`, `implementer-small` <- `small-ship`,
  `implementer-default` <- `big-ship`, `planner-default` <- `planner-default`.
- An absent key or an empty list stays as it was, and scope and risk come from the template.
- Only a value the Settings row checks refuse (a non-Claude model or effort on a claude row,
  likewise for codex) falls back to the template's value for that field.
- `risky-any`, `risky-ship`, `research-big` and `native-research` are dropped; their values
  survive in the backup and the notice.

*Steps.* The step takes `state/settings.lock` and journals an `intent` in
`state/routing-migrations.jsonl`, with the new bytes, the backup path, the notice and both
sha256. It then:
1. copies the file byte for byte, mode kept, to `data/routing.json.bak-<UTC>`;
2. renames the new file in;
3. queues one durable `recovery` wake (id `routing-template-v1:<sha256 prefix>`) naming the
   backup, the new ids, every dropped row with its model and driver, and every fallback;
4. journals `done`.

The wake is the one report: the step is quiet in the session-start scaffold notice. Only if
the wake cannot be queued does the scaffold notice carry the full text instead.

*Recovery.* A restart after a crash at any point resumes from the intent to the same file, one
backup and one notice. A `done` line makes the step a no-op forever, so restoring the backup
is permanent.

*Edited rubrics.* Any other rubric is never written. `/doctor` `config.routing.template` names
each difference. It is `warn` while retired shipped ids remain, otherwise `ok`, and never
`error`. It also gives the manual reset: back up, then copy the package's
`defaults/routing.default.json` over `data/routing.json`.

**`worker-clis-v1` (once, after `routing-template-v1`).** Auto rows resolve their CLI from the model, so the
`routing.worker_clis` scaffold step keeps every existing home where it ran. Under the derived checked set it pins
`driver: "pi"` on each row with no `driver` whose Auto CLI is not pi, and writes `pi_workers: false` to
`data/native.json` when the Claude CLI is checked and every non-codex row names `claude` (the old "Workers CLI =
claude"). It takes `state/settings.lock`, journals `intent` (`pinned`, `pi_workers`, `backup`), copies
`data/routing.json` to `routing.json.bak-worker-clis-v1-<UTC>` before the pin write, writes atomically and journals
`done`; nothing to change journals `covered`. A replayed intent re-applies only what is missing. An unreadable
`routing.json` or `native.json` skips with no journal line, so the next start retries.

**Workers may edit workflow files by default.** The shipped `exclude_paths` default is
`secrets/`, `**/.env*`; it used to also hold `.github/workflows/`. The scaffold step
`mandate-defaults.workflows` runs the one-time migration `mandate-defaults-workflows-v1`:
a `data/mandate-defaults.json` whose `exclude_paths` is exactly the old default, in
order, gets a 0600 backup under `state/.migrations/backups/mandate-defaults-workflows-v1/`,
then `intent`, an atomic write without the workflows entry (the `exclude_paths` note
too, when it is still the shipped one; every other key kept), then `done`, journaled
in `state/.migrations/mandate-defaults-workflows-v1.jsonl`. Any other list is the
operator's: journaled `skipped` and never rewritten. A `done` or `skipped` line makes
it a no-op forever; restore by copying the backup back. Grants, continuation grants
and schedule templates issued under the old default keep their exclusions until they
expire or are revoked; while the home default or any live grant still excludes
`.github/workflows/`, doctor's `config.mandate_defaults.workflows` (ok) names where.

The ported rubric (command-post `reports/model-routing.md`) becomes `rubric[]`
rows on `role`/`project`/`scope`/`risk`, first match wins, with the ported
defaults `scope: S`, `risk: low` — so **order rows narrow-to-broad**, because a
broad row placed first shadows every narrower one after it. Row 0 (caller
override) is resolution rule 1 here; the
gate's "operational retry on a different model" row is an explicit `override`
issued by the gate module (T20), because it depends on the previous attempt's
cause — gate state, not routing input.

## Gate config

`data/gate.json` (`GateConfigSchema`): the one operator knob on the gate reviewer,
`review_timeout_ms` — how long a one-shot review may run before `#awaitVerdict`
counts it as `operational` (no verdict file, no rejection file, the worker
exited, or it settled without reporting one). Absent means the built-in
default (`DEFAULT_REVIEW_TIMEOUT_MS`, 300_000ms / 5 minutes) — no behaviour
change for an operator who never opts in. Bounds are `GATE_REVIEW_TIMEOUT_MIN_MS`
(1_000ms — below this a "timeout" is just a flaky reviewer with extra steps)
and `GATE_REVIEW_TIMEOUT_MAX_MS` (1_800_000ms / 30 minutes — the ladder already
caps retries at two attempts before `operational_persistent` reaches a human,
so 30 minutes per attempt is generous slack for a slow model without turning
one stuck reviewer into an hours-long silent stall). A value outside the bounds,
non-numeric, zero or negative is a refusal (`GateError`) naming the fix, not a
silent clamp.

This config exists apart from `data/routing.json` and `data/budgets.json`
because it answers a different question than either: routing decides *which*
model reviews, budgets bound *cost*, and this decides how long the parent waits
for *this one attempt's* answer before giving up on it. It is not a routing rule
(no role/project/scope/risk to match on — there is exactly one reviewer role)
and not a budget (a slow reviewer that eventually answers is not an overspend).

**Read per attempt, not at parent startup (cp-sr5 amendment).** This repo
already shipped the cached-config bug once — a budget raise that needed a
parent restart because the fleet ceiling was read once, at construction, and
never again. `Gate#awaitVerdict` calls `resolveReviewTimeoutMs(home)` itself,
fresh, every time a review attempt starts; the constructor's `reviewTimeoutMs`
option is an explicit override for callers (tests) that want a fixed value
regardless of what is on disk, and it takes priority when set. An operator who
edits `data/gate.json` and re-runs `cp_gate` sees the new value on the very next
attempt, whether that attempt reuses the same `Gate` instance (a shared pipeline
runner retrying an operational fault) or a freshly constructed one
(`CommandPost.gateModule()`, built per call for exactly this reason).

`/doctor` reports the resolved value as `config.gate.review_timeout_ms`
(`ok`, always — there is nothing to clamp against, unlike the budget ceiling),
naming whether it came from `data/gate.json` or the default, the same way it
reports `config.budget.<profile>`.

## Settings catalog

`src/contracts/settings.ts` is the single list of the home's per-machine settings:
`SETTING_KEYS` and `SETTING_FIELDS` (48 fields, frozen). Each field names its section,
its owner file (or env var), its type and range, its code default, when it applies,
what the consumer does with an invalid value (`on_invalid`), whether a later writer may
edit it, and a label and help line. `validateSettingValue(key, value)` checks one value
against its field; tests pin every range and default to the owner's own schema, constant
or loader.

`readSettings(home, env)` (`src/settings.ts`) is a per-call read model: it calls each
owner's existing loader, never stores or caches the result, and never writes. The owners
and their loaders stay authoritative; nothing in `src/` reads through the snapshot yet.
The snapshot (`SettingsSnapshotSchema`) carries:

- **`owners`**: one row per owner file, with its runtime-relative path, a `state`
  (`absent`, `valid`, `invalid`, or `unstable` when the bytes changed during the read and
  again on the one retry), the sha256 of its bytes, and an error capped at 500 characters
  with the home path shown as `<home>`.
- **`fields`**: each field's effective `value` and `source`. The source is `file` when the
  valid owner file has the key, `env` for a valid `CP_JOB_*` value, and otherwise `code`.
  It is `none` when there is no value. The `status` is `ok` (applied now), `fallback`
  (the loader's value after an invalid input), `disabled` (the feature is off now) or
  `refused` (the consumer refuses its operation).
- **`revision`**: a sha256 over the owner fingerprints and the two observed `CP_JOB_*`
  env values, so it changes when bytes change, not on an mtime-only touch.

One rule covers an absent file: the `capacity.*` fields report the catalog defaults with
status `disabled`, because quota reads are off until `capacity.json` exists. The
endpoint url/path and the gateway key never enter the snapshot. Env values are those
the calling process sees. `CP_*` is stripped from the bridge-launched parent, so env
provenance can differ by process.

**Model keys (cp-settings-minimal).** `models.rubric` is `data/routing.json` `rubric`
(the rows as loaded; the snapshot's `routing` owner row says `absent` when there is no file,
and then every worker route is refused). `models.parent` and `models.operator` are
`data/parent.json` and `data/operator.json` `model` (a `provider/id` ref; absent means
unset). Their source is `file` when the owner has a valid key, else `env` for a set
`CP_PARENT_MODEL` / `CP_OPERATOR_MODEL`, else `code` with value null; an invalid key is
`fallback` ("invalid model; ignored"). The file beats the env at launch, so `env` here
reports only what this process sees. An unset `model` keeps today's behaviour exactly.
`models.parent_thinking` and `models.operator_thinking` are the same files' `thinking` (one of pi's levels `off` …
`max`; absent or null means unset). They have no env pin: the source is `file` for a valid key, else `code` with value
null; an invalid key is `fallback` ("invalid thinking level; ignored"). Null in a write deletes the key.

**CLI keys (cp-settings-cli-model-effort).** All three have type `driver` (`pi` or `claude`, default `pi`; null is not a value).
`models.parent_driver` is `data/parent.json` `driver`, read as `parentDriverSetting` reads it: absent, null or an
unparsable file is `pi` from `code`. An unknown value, or `claude` beside a `model` that is not an Anthropic Claude
model (provider `anthropic`, id `claude-…`), is `refused` with the reason. It applies at the next parent start.
`models.operator_driver` ("Operator CLI") is `data/operator.json` `driver`, read the same way as
`operatorDriverSetting` reads it; it applies at the next operator start (Restart session, which starts a clean session
when the CLI changed).
`sessions.operator_busy_delivery` ("While the operator is busy", Settings → Operator messages, an `enum` of `steer` or
`queue`, default `steer`) is `data/operator.json` `busy_delivery`, read as `operatorBusyDelivery` reads it (any other
value is steer); it applies to the next dashboard message, and restore deletes the key.
`workers.clis` ("Worker CLIs", an `enum_list` of distinct `pi`, `claude`, `codex`, at least one) has no key of its
own: it is the set `enabledClis` derives from `data/native.json`, in that order. pi is checked unless `pi_workers` is
`false`; a native CLI is checked when any of its class switches is on. Its source is `file` once a class switch or
`pi_workers` is in the file. The diagnostic names a checked CLI's class switches that are still off, and every rubric
row the set leaves with no CLI (`strandedRows`). An empty set is `refused`; an unreadable `data/native.json` refuses
it. A row with no `driver` is Auto: it runs on the first checked CLI that runs its model and thinking (the native CLI
first, then pi). A `driver` pins the row to that CLI (`pi` too). `settings_get` also returns `drivers`: pi's thinking
levels, the Claude effort levels (`off` plus `NATIVE_EFFORTS`), the native model rule (`NATIVE_MODEL`), and (C8b) the
Codex efforts (`efforts.codex`, `CODEX_EFFORTS`), the Codex model rule (`codex_model`) and each role's Codex switch
(`codex_class`). `drivers.clis` lists each worker CLI in Auto's order with its label, model rule (null for pi, which
runs any model) and efforts. The pickers filter by these, so the lists come from the drivers' own code.

**Codex switch keys (C8).** `workers.native_codex_research`, `workers.native_codex_ship` and
`workers.native_codex_review` are `data/native.json` `codex_research`, `codex_ship` and `codex_review` (booleans,
default `false`, source `code` while absent). A write of `true` stores `true`; a write of `false` and a restore delete
the key (absent is off), so with every codex switch off the file holds no codex key and a build before C1b still reads
it. No write checks the Codex CLI: selection refuses by name and `/doctor` explains. These keys are API-only (the page
shows the Codex CLI box under Worker CLIs instead), and `codex_max_concurrent` has no catalog field.

**Tool-call cap (cp-2p0t).** `sessions.tool_call_cap` is `data/worker-bounds.json` `tool_call_cap` (integer ≥1, default
900), editable like `sessions.wall_clock_seconds`: explicit dispatch override > home file > `CP_JOB_TOOL_CALL_CAP` >
default, frozen on the fleet record at dispatch (`allow_dispatch_override: false` compares an override with that
machine value). A file holding only `tool_call_cap` is valid; an invalid one refuses dispatch naming the field.

**Claude CLI limit (cp-2p0t).** `budgets.claude_max_concurrent` is `data/native.json` `max_concurrent` (owner `native`,
integer 1-4, default 1; a restore deletes it). The Settings page shows it under Job limits right after the spawn cap:
the spawn cap counts every live worker on any CLI, this counts those on the Claude CLI. `nativeSelectionRefusal`,
dispatch admission and `WorkerManager.spawn` read the same key per call through `loadNativeConfig`.

**Claude CLI worker compaction (cp-t756).** `sessions.native_compact_at_tokens` is `data/native.json`
`compact_at_tokens` (owner `native`, integer 67000-967000 so the CLI's window, this + 33000, stays in 100K-1M; default
250000; a restore deletes it). It applies at the next worker spawn: each Claude CLI worker process reads it once at
start, ahead of `CP_NATIVE_COMPACT_AT_TOKENS`; running workers keep theirs.

**Boards keys (cp-7c4n).** `boards.port`, `boards.host` and `boards.index` are `data/daemon.json` `boards_port` (type
`port`: an integer 1-65535, or null), `boards_host` (type `ip`, default `127.0.0.1`; `ipAddressError` agrees with
`isIP` and refuses a zone id) and `boards_index` (default `false`), owner `daemon`, applies `boards_listener`;
`boards.public_url` is `data/viewer.json` `boards_public_url` (owner `viewer`, type `url`). A null port, and every
restore, deletes the key (off); a null bind address deletes `boards_host`, which reads back as `127.0.0.1`. A set
on an absent `data/daemon.json` is 409 naming cp-install; a `boards_port` equal to
the file's `port` is 400 (`boards.port: <p> is the dashboard port`); the whole file must still pass
`validateDaemonConfig`. The `boards_*` keys are written last in cp-install's order, so a cp-install rerun reads the
same text.

**Live apply (cp-settings-model-apply, slice 1).** A `models.parent` or `models.parent_thinking` write switches the
running parent in place at its next idle point: never a restart, a drain or a `restartSafety` read, and the parent and
host pids stay. The host compares `data/parent.json` with the values it last saw (at start or at the last apply) on a
5 s tick (`HOST_SETTINGS_TICK_MS`) and after every settle, before queued sends go out. A busy parent finishes its turn
on the old model. pi's `set_model`, then `set_thinking_level` (re-sent after a model switch), persist in the session.
Two writes in one turn apply once with the last value; a revert before the apply cancels. An apply clears
`modelExplicit` and an explicit start thinking, so a later Settings change beats an earlier `cp_parent model`. Every
outcome is one 0600 row in `state/model-apply.jsonl`, `{v:1, type:"model_apply", at, session, state, model, thinking,
reason?}`, with `state` one of `queued`, `applied`, `cancelled` or `failed`. A failure keeps the old model, relays a
cp-bridge error to the operator, and is not retried until the next change. A restart cancels a queued row (the start
rules apply). `GET /api/settings` returns the last 10 rows as `model_apply`; the Settings page shows each session's
latest row and polls every 5 s while one is pending, for at most 10 minutes. An unreadable `data/parent.json` never
rejects the host's check: it relays one cp-bridge error, and the same text is not relayed again on later ticks or settles.

**Live apply, the operator session (slice 2).** A `models.operator` or `models.operator_thinking` write switches the
running operator session in place (`extensions/cp-bridge/model-apply.ts`): at once when it is idle and not compacting,
else after its turn settles, with the same queued, coalescing, cancel and `failed` rules and rows with
`session: "operator"`. It uses pi's `setModel` (through the model registry), then `setThinkingLevel` (the saved level,
else the one in force, re-sent after a model switch because pi resets it to its default). A failure (a model pi does not
know, no auth) keeps the old model, writes a `failed` row and shows the TUI status line `settings-apply`; an unreadable
`data/operator.json` says so once there. At every `session_start` (a fresh launch, a resume, Restart clean, `/reload`)
the session's LIVE model and thinking are compared with the keys the file sets, and a difference applies at once: the
saved Settings value wins at every start, over `--model`/`--thinking`, and an in-session pick or shift+tab lasts until the
next start. `cp-operator` re-reads `data/operator.json` on every spawn, not once at its own start. This code runs in the
operator process, so a deployed change takes effect after one operator `/reload`.

### Settings writes

The dashboard changes and restores the editable fields through the operator session
(cp-7bsr PR2). There is no `data/settings.json` overlay, projection or effective file: each
write lands in the knob's own owner file, and the owner files stay authoritative.

**Socket ops.** The cp-bridge spreads `settingsPorts` (`src/settings-control.ts`) into
dashboard control (§Dashboard control). `settings_get {}` returns `{snapshot, catalog:
SETTING_FIELDS, audit, drivers}` (the last ≤20 audit lines; `drivers` as in §Settings catalog, CLI keys). `settings_apply {mode: "set" | "restore",
changes? | keys? | section? | all?, expected_revision, dry_run, request_id, peer}` checks the args
strictly (400) and returns `{status, state, error?, errors?, revision?, snapshot?, changes?,
audit_warning?, restart?}`, where `state` is `planned`, `unchanged`, `applied`, `stale`, `refused` or
`failed`. The actor is always `dashboard`, whatever the frame says.

**HTTP routes** (`src/viewer/settings-api.ts`, only under `--require-tailnet`):
`GET /api/settings`, `POST /api/settings/apply` (`{changes, request_id, dry_run?}`) and
`POST /api/settings/restore` (exactly one of `{keys}`, `{section}` or `{all: true}`, plus
`request_id` and `dry_run?`). A write passes the shared guarded chain, then the body shape
(400), then `If-Match: "<revision>"` (required unless `dry_run`; missing is 428, malformed is
400), then a live session (409 `offline`), then the session CSRF token (403). The session's
status passes through: 200, 400 (shape or range, with per-key `errors`, or an unknown key such as the retired
`models.allow`), 403 (a read-only key; no catalog field is read-only today), 409 (lock busy, invalid owner, absent
`capacity.json`), 412 (stale, with the fresh snapshot), 500 (rolled back) and 503 (audit
unwritable). An older bridge answers `unknown op`, which becomes 409 unsupported. `dry_run`
stands in for a separate validate route. A set naming `boards.port` or `boards.host` is checked by the viewer after the
CSRF token, on `data/daemon.json` merged with the changes: this dashboard's own port is 400, and a port a real bind
probe finds held on that address is 409 (`boards.port <p> on <host> is in use or unavailable here (<code>)`), each with
`{state: "refused", errors}` and nothing forwarded. After an applied boards port, host or index change the viewer
re-reads `data/daemon.json` and starts, stops or moves its boards listener in place; the reply adds `boards`
(`{state: "off" | "listening" | "failed", host?, port?, index?, error?}`), and `GET /api/settings` carries the live
`boards_listener`. A failed move never fails the write that landed.

**Restore table** (`RESTORE_ACTIONS`): `grants.*`, `budgets.*` (but `budgets.claude_max_concurrent`, which is deleted:
absent is 1), `sessions.wall_clock_seconds`, `sessions.tool_call_cap`
and `sessions.parent_compact_at_tokens` write the catalog default, because their owners
refuse or disable on a present file without the key. `sessions.operator_compact_at_tokens`,
`sessions.native_compact_at_tokens`, `review.*` and `capacity.*` (`quota.*`) delete the key, since absent means default. An emptied
`quota` object goes too. For `maintenance.update_enabled` and
`maintenance.update_interval_min`, an installed home (`data/daemon.json` `generated_by:
"cp-install"`) gets the installer seed (`enabled: true`, `interval_min: 15`). Any other home
gets `enabled: false` and loses `interval_min`. An unreadable `daemon.json` is 409. Section
and all restores skip non-editable fields. A restore never creates an absent owner file.
`models.parent`, `models.operator`, `models.parent_thinking` and `models.operator_thinking` delete the key. `models.rubric` (`shipped_rubric`) puts
back the shipped `defaults/routing.default.json` model, fallbacks and thinking on every row
whose `id` the template has; a hand-added row and every other row field stay. Restore never
adds, removes or renames rows. A rubric still on an earlier template's rows is replaced once by
`routing-template-v1` at session start. One that doctor names as edited
(`config.routing.template`) is reset by hand: back up, then copy the package's
`defaults/routing.default.json` over `data/routing.json`. An unreadable
template is 409 and restores nothing. `models.parent_driver` and `models.operator_driver` delete the key (pi). `workers.clis` restores `["pi"]`, as
below.

**Rubric writes.** A `models.rubric` set sends the snapshot's rows with only `model`,
`fallbacks`, `thinking` and (C8b) `driver` edited; a sent `driver` is stored (`pi` included, as a pin), `driver: null`
deletes the stored one (Auto) and an absent `driver` keeps it. A changed id, role, project, scope, risk or note, or an
added, removed or reordered row is 400. The rest of `routing.json` (`profiles`,
`deny_by_role`, …) is kept as stored, except a retired `allow`, which any routing write drops (cp-2p0t).

**CLI writes.** A `workers.clis` set writes only the CLIs whose checked state flips, in `data/native.json` (created if
absent): checking a native CLI sets each of its class switches to `true` (`claude_research`, `claude_ship`,
`claude_review`, or the three `codex_*`), unchecking deletes them, unchecking pi stores `pi_workers: false` and
checking it deletes the key. A CLI already checked keeps its partial switches as they are. `max_concurrent`,
`codex_max_concurrent` and every other key stay. Before any write the set is refused 400
(`workers.clis: unchecking would leave rows with no worker CLI`), one error per row, when it leaves a row with no CLI:
a row pinned to an unchecked CLI (`row {id} is pinned to the {CLI}; set it to Auto or keep {CLI} checked`), or an Auto
row whose model and thinking no checked CLI runs (`row {id}: no checked worker CLI runs {model}[ at thinking {t}];
check {CLIs that run it} or pick another model`). It checks the rows as the request leaves them. A `workers.native_*` set
or restore that turns off a CLI's last class switch is refused the same way (`turning off a CLI's last class switch would
leave rows with no worker CLI`). A restore checks pi alone and also deletes every row's `driver` (Auto) on the routing owner. Any routing write is
then refused 400, with one error per row, when a new or changed row has no checked CLI (the same line), when a `claude` row's `model` is not an Anthropic Claude model or its
`thinking` has no Claude effort (`minimal`), when a `codex` row's `model` is not an OpenAI GPT model or its `thinking` is not
`low`…`max`, and when a new or changed `codex` row is written while its class switch is off. Both checks read the class
switches the same request leaves in `data/native.json`, so one Save that checks the Codex CLI may pin a row to it. It is also refused when a row's changed `model` (or a row newly moved to `codex`)
matches its role's `deny_by_role`. Fallbacks are never checked or dropped. A `set` naming `workers.clis` beside any `workers.native_*` key is 400
(`workers.clis sets the class switches itself; send one of them`). A parent write touching `models.parent_driver`,
`models.parent` or `models.parent_thinking` is refused 400 when the result pairs `driver: "claude"` with a model
(the file's, else `CP_PARENT_MODEL`) that is not an Anthropic Claude model, or with `minimal`. An operator write touching
`models.operator_driver`, `models.operator` or `models.operator_thinking` is refused the same way (the model falls back
to `CP_OPERATOR_MODEL`). A planned or applied `models.parent_driver` change answers `restart: "parent"`, a
`models.operator_driver` change `restart: "operator"` (both: `parent`): the running session keeps its CLI until it
restarts (the operator through Restart session); nothing restarts on its own.

**Absent-file bases.** A `set` on an absent owner builds on what that owner means when absent:
the scaffold for `mandate-defaults.json`, `DEFAULT_BUDGET_CONFIG` for `budgets.json`,
`{schema_version}` for `gate.json`, `{enabled: false}` for `update.json` (created 0600) and
`{}` otherwise. `capacity.json` is never created here (409, use `cp-install --gateway-url`).
An absent `parent.json` gets `{compact_at_tokens: 150000}` beside the new `model`, because
a model-only file would read as invalid and turn compaction off. An absent `routing.json` is
409 (no rubric rows, so every worker route is refused; there is no rubric to edit).

**Policy keys outside the catalog (cp-7re9).** `routing.json` `deny_by_role`,
`worker-bounds.json` `allow_dispatch_override` and `mandate-defaults.json`
`scope_policy`/`deny_projects` are owner-file keys, hand-edited and not catalog fields: a
`set` naming one is 400 unknown setting. A `set` or `restore` edits the parsed owner document
in place, so it keeps them byte-for-byte in value (`worker-bounds` has no owner schema;
`mandate-defaults` validates against `MandateDefaultsSchema`, which carries both keys), and
because they live in the owner's bytes they move `revision` through the owner sha256.

**Transaction** (`src/settings-write.ts`). It is synchronous, with no `await` between lock and
release:

1. Take `state/settings.lock`, which is O_EXCL with a nonce. A dead holder is reclaimed once.
   Busy or unreadable is 409.
2. Finalise a dangling `intent` once as a `recovered` line. Each owner is `applied`,
   `not_written` or `changed_since`. A non-JSON last line is 503.
3. Check the revision (412).
4. Plan and fully validate the change: the catalog first, then the whole candidate against the
   owner schema. An invalid or unstable owner is 409 ("fix it by hand first").
5. Append the `intent`.
6. Write each owner atomically, keeping its mode.
7. Read back through `readSettings`.
8. Append `applied {revision}`.

A write or read-back failure restores every touched owner from the prior bytes held in memory
(a file this write created is unlinked) and appends `failed`. Refusals after the lock append one
`refused` line. A dry run plans on a fresh snapshot without the lock or the audit.

**Audit** `data/settings-audit.jsonl` (0600, append-only, never read back as configuration):
`intent {id, actor, peer, request_id, mode, base_revision, writes: [{owner, path,
prior_sha256, next_sha256, changes: [{key, file_key, action, old, old_source, new}]}]}`,
`applied`, `failed {reason, rolled_back}`, `recovered {owners}` and `refused {status, reason}`.
Values are catalog values only. The capacity url/path, the gateway key and the home path never
enter a line.

## Budgets and failure taxonomy

`data/budgets.json` (`BudgetConfigSchema`): `per_job_tokens`,
`per_job_cost_usd`, optional `cumulative_cost_usd`, `warn_ratio` (soft gate),
`spawn_cap` (ordinary concurrent-worker limit, with three extra reviewer-only
slots). Defaults: 50M tokens, $50, warn at 0.8,
10 workers (`DEFAULT_BUDGET_CONFIG`).

Budget breach **escalates to the operator**; it never silently kills a worker
and it never blocks parent -> worker delivery (cp-d7y) — the message that
fixes a run is the cheapest correction there is, and refusing it does not save
a token; the worker keeps running and burning them regardless, just without
the correction. The soft gate is checked from usage events before the next
prompt/steer, purely to shape the receipt and the escalation.

The budgeted token total excludes `cache_read` (cp-d7y): a cache read prices
at a small fraction of an input token, so counting it at full weight makes a
long, mostly-cached, cheap run look like it is burning budget when the real
backstop — cost — says otherwise. `checkBudget` computes its token ratio from
`total_tokens - cache_read` (`billableTokens`), not raw `total_tokens`.

The effective per-job ceiling is frozen into the run at dispatch
(`resolveJobBudget` = `min(profile budget, data/budgets.json)`), so neither
file can be edited to change a limit for an already-dispatched job — only a
fresh dispatch picks up a new `data/budgets.json` (and, if the profile sets
its own `budget:`, that profile file too, since the effective ceiling is the
stricter of the two).

Two more ways a raise used to fail to apply, both closed by cp-sr5:

- `CommandPost` reads `data/budgets.json` per call (`budgets()`, per the file
  header in `src/command-post.ts`) and hands `WorkerManager`/`Sender` a
  **getter**, not a value — a raise reaches the very next spawn or send in the
  same parent session, with no restart. `WorkerManager.spawnCap` reads the
  same config the same way, so it is not a second, separately-stale path.
- The `min()` clamp is silent by design (a caller gets only the winning
  number), so a raise to a profile or to `data/budgets.json` that the other
  side still overrides must be surfaced separately:
  `detectBudgetClamp(profile, config)` answers which side clamped, dispatch
  logs a `cp:budget_clamped` event on any job it clamps, and `doctor` reports
  each profile's live effective ceiling as `config.budget.<profile>` (`warn`
  when clamped) — checkable before dispatching, not discovered when a send is
  refused.

Failure classes (`FailureClassSchema`) and whether a retry is even permitted
(`FAILURE_RECOVERABLE`; the ladder itself is T18):

| class | recoverable | typical evidence |
|---|---|---|
| `agent_empty_output` | yes | settled with no assistant content and no envelope |

| `provider_limit` | yes | `auto_retry_*` exhausted / provider limit error |
| `model_call_failed` | no | assistant `message_end` with `stopReason: "error"`, and the run has no assistant text and no tool call at all |
| `timeout` | yes | no events past the inactivity deadline |
| `crash` | yes | observed close **with no settle behind it** |
| `settled_without_report` | no | the run settled (or settled then exited) with work done and no envelope |
| `tool_loop` | no | repeated identical tool calls past the cap |
| `budget_exceeded` | no | soft gate breached |
| `wall_clock_exceeded` | no | per-job wall-clock per round (`DEFAULT_JOB_WALL_CLOCK_SECONDS`, `data/worker-bounds.json`, `CP_JOB_WALL_CLOCK_SECONDS`) |
| `tool_call_cap_exceeded` | no | per-job `tool_execution_start` count (`data/worker-bounds.json` `tool_call_cap`, `CP_JOB_TOOL_CALL_CAP`, `DEFAULT_JOB_TOOL_CALL_CAP`) |
| `turn_limit` | no | Stopped at turn limit: the native run's `native_run` event has `stop: "max_turns"` and the worker exited without a report |
| `envelope_invalid` | yes | repair attempts exhausted |
| `spawn_failed` | no | child exited without emitting a single event |

### Classification, budgets and the recovery ladder

[`src/failures.ts`](../src/failures.ts) keeps three jobs apart:

**Classify** (`classifyRun`) reads the run's event log and names what happened,
with the evidence attached. It answers `undefined` when there is nothing to
classify — an unfinished job is not a failure, and no cause is ever guessed
into existence. Two rules earn their keep:

- a run that **reported** is never a failure, whatever its process did next;
- a close preceded by `cp:shutdown_requested` is **ours** and deliberate
  (teardown), so it is not a crash. T18 amendment: `spawn_failed` therefore
  means "exited without emitting a single event", because pi's RPC stream has
  no `session_start` event to wait for.

cp-0wq7 amendment: **a worker that could not call its model is not a worker
that chose to stop.** When the model call fails — an invalid API key, an
unroutable model, a provider refusing outright — pi still starts the agent
loop, still emits `turn_start`/`message_start`, and still settles; the
assistant message just comes back `stopReason: "error"` with zero tokens and
empty content. The turn *looks* complete, which is why four such workers were
recorded as `unreported` (a two-second run, 0 tokens, 0 tool calls) and each
absorbed a nudge, a revive and a hand-written promote before anyone read the
error out of the log. `classifyRun` now names it `model_call_failed`, before
the exit/settle branches, and only when the run produced **nothing at all** and
pi is not still retrying it. Three exclusions, all evidence: an errored call in
a run that went on to write code is an incident pi already recovered from; an
`auto_retry_start` with no matching `auto_retry_end` is pi's own ladder still
working, and a ladder that gives up says so with `auto_retry_end`
(`success: false`), which is `provider_limit` and is checked first; an
`auto_retry_end` with `success: true` clears the error outright, because the
provider answered (`readModelCallError` / `detectDeadModelCall`).

cp-settle-without-report amendment: **a settle before the exit is the whole
difference between `crash` and `settled_without_report`.** A crash is an exit
with no settle; a run that settled cleanly and then ended did its work and
skipped the last tool call, and its branch is usually pushed and its PR usually
open. Naming that a crash is what recorded four green, merge-ready PRs as
failures.

### The settle boundary (`src/settle.ts`)

A settled agent never reports without another prompt. That was already known
for gate reviewers (T20) and applied nowhere else, so five workers finished
their jobs — four with green PRs, one with a 19KB artifact — and filed nothing;
the parent, which sleeps on envelopes and polls nothing, slept for fourteen
hours.

`SettleWatcher` closes that seam **at the worker boundary, never with a
parent-side poll**. Every trigger is an `agent_settled` event on the worker's
own stream, the same fact intake already wakes on:

1. ask intake (idempotent) whether an envelope is on disk — "did it report?"
   stays a fact, not a race;
2. a job that reported, or that is not in a live phase, is left alone;
3. otherwise increment `unreported_settles` on the fleet record and, on the
   **first** one only, prompt the worker once with `REPORT_NUDGE_TEXT`
   (`cp:report_nudged`);
4. any later unreported settle — or a nudge that cannot be delivered, or a
   worker already gone — is recorded as `cp:settled_without_report` and never
   prompted again. One prompt, then the truth.

**One settle is never prompted at all (cp-0wq7): a worker that could not reach
its model.** Before any prompt is composed, the boundary reads the run log and
asks `detectDeadModelCall`: an errored model call, no assistant text, no tool
call. That worker is dead on arrival — there is no branch to inspect, no
artifact, nothing to promote — and a prompt cannot fix a credential, so every
prompt sent at it produces one more two-second, zero-token settle (which is
exactly what four of them did). It is recorded as a `model_call_failed` failure
with the provider's own words and the job is marked `failed` with that cause,
so `/status` says what happened instead of `unreported`. The log read is gated
on the projection this boundary has already loaded (`mayBeDeadOnArrival`):
parsing the whole of `events.jsonl` is only ever done for a run whose
`status.json` reports **zero tokens and zero tool calls**, so a long job's
multi-megabyte log is never re-scanned on a settle, and the logs that are
parsed are a handful of events by construction. A missing or unreadable
projection answers "maybe": the gate saves work, it never decides the question. This is the **only**
place the settle boundary marks a job failed, and the reason it may is the exact
inverse of the invariant below.

Two invariants hold it honest:

- **The job is not marked `failed`.** Its worker may still be idle, alive and
  holding the whole job's context, and `cp_send` refuses anything that is not
  live — marking finished work `failed` is precisely what closed the natural
  recovery path ("there is nothing to promote") at the moment it was needed.
  The phase stays `waiting`; the counter carries the fact.
- **The nudge budget is per brief, not per job.** An accepted envelope
  (`EnvelopeIntake`) and a promote (`Sender.send`) both call
  `FleetStore.clearUnreportedSettles`, so a worker handed new work always has
  a fresh chance to report it — the same invariant `src/supersede.ts` enforces
  for the envelope slot itself.

`unreported_settles` travels to `StatusJob`, and `jobState` (`status-render.ts`)
returns the state kind `unreported` — ahead of `failed`, because when both are
true the specific word is the honest one. `/status`, the fleet widget and the
status block therefore all say `unreported` rather than `idle` or `failed`,
from the one shared vocabulary.

#### Unreported-with-work, recovered automatically and bounded

`unreported` covered two situations that need opposite handling and could not be
told apart: a run that settled with **nothing** on disk, and a run that settled
with the work **still in its worktree**. The second happened seven times in one
day — up to 834 insertions across 12 files and $8.56 of spend in a single job,
three of them cut off mid-turn by provider incidents — and every recovery was
the parent noticing by hand, running `git status` in the worktree, and sending a
promote that said *this is what is on disk; do not redo it; commit, push,
report*. Teardown would have destroyed the work in every one of those cases.

So the settle boundary now **looks, acts once with evidence, and stops**:

1. **Looks.** `inspectWorktreeWork` (`src/worktree-work.ts`) runs read-only git
   in the job's own worktree — `status --porcelain`, `rev-list --count HEAD --not
   --remotes=origin`, and one `ls-remote` — and classifies it as `clean`,
   `dirty`, `unpushed` or `unknown`. Those first two words are the teardown
   gate's own (`GATE_CODES`): the same two git conditions, observed at the other
   end of the job. The result is written to the fleet record as
   `unreported_work` — a **fact, not a log line** — so `/status`, the widget,
   `/watch` and the wake-up all read one observation instead of each re-deriving
   it. `unknown` is ignorance, never evidence: it can never trigger a prompt.
2. **Acts.** When work is present the prompt is `recoveryPromptText`, not the
   bare nudge: it carries the worktree path, the branch, whether origin has that
   branch, the counts and up to `UNREPORTED_WORK_FILES_SHOWN` paths, and it asks
   for exactly the mechanical finish — commit on the job branch, push, verify,
   `report_result` once, or `blocked` with the command and error. It explicitly
   forbids redoing or re-analysing anything, and it is deliberately **not** a
   re-brief: the worker still holds the job's context, and re-describing the
   task is the token cost the bound exists to avoid.
3. **Stops.** `MAX_RECOVERY_PROMPTS` (2) attempts per generation, counted on the
   **existing** `unreported_settles` counter — no second counter, and it lives on
   disk, so a parent restart cannot hand out a fresh budget. The second prompt
   says it is the last. Beyond the bound: `cp:settled_without_report` plus
   `cp:recovery_exhausted` with the evidence, the job stays `waiting`, and the
   `cp-unreported` wake-up names what is on disk and that nothing was deleted.
   Never another prompt for that generation.

Four things this path may never do, each enforced above rather than remembered:

- **Never prompt a job that has reported.** It reads the same `reported_at` the
  accept path writes (plus `hasEnvelopeOnDisk` on the retry), which is the fix
  cp-rud made structural after a stale flag produced an unbreakable
  prompt→refuse loop.
- **Never prompt a delivery that landed.** A merge receipt (`cp_merged`), a
  `merged` PR receipt, or a `done` job is ignored with a reason.
- **Never prompt a job mid-tool-call.** The wedged/unreported exclusion stays
  structural (cp-m44c): if the projection says the run is `working` with a call
  in flight, this settle is not unreported and nothing is sent.
- **Never touch the worktree.** `WORKTREE_READ_ONLY_GIT` limits this module to
  `status`, `rev-list` and `ls-remote`, and the runner throws on anything else.
  Nothing in the recovery path deletes, resets or cleans anything — the work on
  disk is the entire reason the path exists.

`unreported_work` is cleared by the same atomic mutation that stamps
`reported_at` and by `clearUnreportedSettles` (a promote), for the same reason
the counter is: it describes one generation's silence and must not outlive it.

#### Unreported vs. wedged: two watchers, one vocabulary

This and the wedged-tool-call watch (cp-wedged-tool-call, `src/wedged.ts`) are
two of the four things besides an envelope that wake the parent unasked (the
others are an answered decision, cp-answer-doesnt-wake, and a CI/PR fact,
cp-e2d), and these two describe **opposite halves of the worker lifecycle**:

| | wedged | unreported |
|---|---|---|
| the run is | mid-call (`working`) | stopped (settled, or exited) |
| the fact is | a `tool_execution_start` with no matching end, silent past the threshold | an `agent_settled` with no envelope for the live generation |
| how it is noticed | the widget tick, over the file-derived snapshot | the worker's own `agent_settled` event |
| what happens | one `cp-wedged` notice per call | one prompt, then one `cp-unreported` notice |

The different trigger mechanisms are **required, not duplicated plumbing**: a
wedged worker emits no events at all, so nothing on the stream could ever fire
for it and only a periodic read of the projection can see it; a settled worker
does emit the event, so adding a tick for it would be exactly the parent-side
poll this fix exists to avoid. Neither module scans the run log a second time.

[The CI/PR watch](#the-cipr-watch) is the **third** shape, by the same
argument taken one step further: its fact lives on GitHub, no process here emits
it and no local file moves when it happens, so neither a stream nor a read of
local files can ever see it. That is what buys it its own — much slower —
interval and its own cost accounting, and it is the only thing in this process
that asks a third-party server a question on a timer.

What they *do* share, deliberately, is the state vocabulary in
`status-render.ts`, and that is where they are made **mutually exclusive**:
`settledWithoutReport()` returns false whenever `current_tool` is open — the
same single fact `isWedgedToolCall()` reads. The exclusion is structural rather
than keyed on a phase name, because an open call *is* proof the run did not
settle. The seam it closes is a nudged worker that started running again: its
counter is still set, but the present-tense truth is `working`, and a call that
then goes silent must surface as the wedge it is instead of being masked by a
stale counter. The fact returns the moment that run settles with no envelope.
A property test over every combination of the inputs both predicates read pins
that no job can ever be reported as both.

**Budget** (`checkBudget`) is a soft gate checked from usage events *before*
the next prompt or steer, in `cp_send`. `warn_ratio` logs `cp:budget_warning`;
a breach logs `cp:budget_exceeded` and is carried on the send receipt so the
operator sees it — but the send still happens (cp-d7y). It never kills a
worker or severs the channel to it: killing mid-edit loses work, blocking a
steer just lets the worker keep burning tokens uncorrected, and whether a job
is worth more money is an operator decision either way.

**Recover** (`decideRecovery`) is bounded by class, role and attempt count:

| class | policy |
|---|---|
| `crash`, `timeout`, `agent_empty_output` | re-dispatch the **same brief**, up to `MAX_RECOVERY_ATTEMPTS` |
| `provider_limit` | retry the **same** model (transient), up to the cap, then escalate |
| `envelope_invalid` | escalate — the worker already exhausted its in-run repairs |
| `tool_loop`, `budget_exceeded`, `spawn_failed`, `wall_clock_exceeded`, `tool_call_cap_exceeded`, `turn_limit` | escalate — never retried |
| `settled_without_report` | escalate — the delivery may already exist; look at the branch/PR, then promote, revive or tear down. Never re-run the brief blind |
| `model_call_failed` | escalate — the worker never ran a turn, so there is nothing to recover, and the same call with the same credentials fails identically. Fix the credential or the routed model, then re-dispatch |

`mayRerunResearch` carries the ported cross-role rule: **an implementation
failure never re-runs the research that preceded it**. The findings are not
what broke.

### Bounded recovery without the operator (`src/recovery.ts`, cur.4.2)

`decideRecovery` above answers "may the same brief be retried?" for the
interactive `cp_pipeline recoverShip` ladder. `BoundedRecovery` answers a
different question — **with nobody watching**, when a worker dies
(`FailureMonitor.onFailure`) or hits a hard bound
(`HardBoundsWatch.onBreach`), what does the parent do before anyone reads a
wake-up? — bounded at `RECOVERY_ATTEMPT_BOUND` (one) automatic attempt per
failure class per job, then escalation. Nothing here retries a brief; a
revive resumes the same run so it can still call `report_result`, which is
safe even for a class `decideRecovery` will not retry (`settled_without_report`).

The policy table (`RECOVERY_POLICY` in `src/contracts.ts`):

| class | action |
|---|---|
| `crash`, `timeout`, `provider_limit`, `agent_empty_output`, `settled_without_report` | `revive` — relaunch on the same session file (`cp_revive`), then send a brief that says continue, do not redo, and names the interrupted call (name and id, never its arguments) whose synthetic "No result provided" error does not show whether it ran |
| `wall_clock_exceeded`, `tool_call_cap_exceeded` | `redispatch` — the worktree is intact and the process is already stopped; the brief carries the on-disk evidence (`describeUnreportedWork`) and says finish from exactly that state |
| `tool_loop`, `budget_exceeded`, `envelope_invalid`, `spawn_failed`, `model_call_failed`, `turn_limit` | `none` — a policy cause, escalated on the very first occurrence, never auto-recovered |

A `risk:high` job never auto-recovers either, whatever the class — checked
separately from the table, because risk lives on the job
(`record.routing.risk`), not on the failure.

**The attempt counter is persisted in the run dir**
(`state/runs/<job-id>/recovery-attempts.json`, keyed by class), so a parent
restart cannot hand out a second automatic attempt for a class that already
spent its one. A second occurrence of the same class on the same job
escalates — `raiseLoopExhausted`, naming the failure and the worktree — with
no further action attempted.

**The guarantee**: recovery never deletes or resets a worktree. `revive` goes
through `Reviver.revive`, which relaunches on the existing session inside the
existing worktree. `redispatch` (cur.4.4) does not go through `Reviver` at all
— it never resumes the dead session — but it is bound by the same guarantee: a
fresh worker is spawned straight onto the job's existing worktree/branch (via
`WorkerManager.spawn` and the observer wiring `src/dispatch.ts` exports, never
`Dispatcher.dispatch`, which would take a new lease from the treehouse pool).
Neither path ever takes a new lease or cuts a new branch, so a re-dispatched
job's partial work is exactly where it was left, never redone.

On success, nothing is sent to the operator: one `cp:recovery_attempted`
journal entry (class, action, attempt, the bound) is the whole record. Only
an escalation reaches a human, via the existing `loop_exhausted` escalation
kind — this module adds no new wake-up transport.

**Ordering, and why it is load-bearing (2026 review, cur.4.2 findings 1/2).**
`FailureMonitor`/`HardBoundsWatch` still call `fail()` (`FailureAnnouncer`,
#191's one `waiting \u2192 failed` writer) first, exactly as every other failure
path does, and only fire `BoundedRecovery.onDeath`/`onBound` afterward, from
`onFailure`/`onBreach`. That order is not incidental: `fail()` must win the
race against the generic close-observer classification a `shutdown()` can
otherwise trigger on the same job, or two paths could both call
`recordRecoveryAttempt` for the same (job, class) pair. The consequence is
that by the time bounded recovery ever reaches `Reviver.plan`/`revive`, the
record is already `phase: failed` — so both take a `recovering: true` option
(`RevivePlanOptions` in `src/revive.ts`) that widens the accepted phase to
include the job's own just-written `failed`, and, on a successful revive,
write the phase back to `waiting` and clear `failure` (via `FleetStore.mutate`,
not `patch`, since `patch` skips `undefined` and can never erase a field). The
ordinary `cp_revive`/`/cp-revive` path never sets `recovering`. It only sees a
failed job through the operator's explicit `continue_failed` (see Revival),
which is journaled separately and leaves this counter alone.

A wake-up journaled by `fail()` would say something not yet true for an
occurrence bounded recovery might revive a moment later — and a delivered
wake-up cannot be retracted (on 2026-09-25 one said recovery "did not stick"
while the replacement was live, and the parent tore it down). So:

- **A hard bound announces after its outcome (zh7.4).** `HardBoundsWatch`
  is wired with `deferNotice`: `fail(..., "defer")` records the failed
  transition and nothing else, then `BoundedRecovery.settleBound` runs
  `onBound` and announces once, through `FailureAnnouncer.announce`, under the
  same occurrence id and generation. A revive announces nothing. A spent or
  refused attempt is announced — only when neither the fleet (phase moved off
  `failed`) nor the manager (a worker other than the tripped pid) shows a live
  replacement — with its exact `attempted`/`attemptsLeft` and a same-lease
  `next:` (`cp_revive`, once any escalation is decided; `cp_teardown` only to
  abandon). A rejected attempt is journaled as `failed operationally (…)` with
  a `cp:recovery_failed` run event; the lease is untouched. No bound notice
  carries `cp_teardown` advice unless no recovery is wired at all.
- **Replays are stale beside a live worker.** `checkWakeup` supersedes a
  `bound`/`death` wake-up whose job is `waiting`/`launching` again: its
  advice describes a worker that has been replaced.
- **The death fact, ahead of the attempt.** `BoundedRecovery.previewDecision(jobId,
  failure)` runs the same `decideBoundedRecovery` verdict `#recover` uses a
  moment later — same persisted attempt count, same fleet `risk` — but reads
  only. `CommandPost` wires it as `recoveryFact` on `FailureMonitor`;
  `fail()`'s death wake-up gets one more line: `automatic recovery: attempt
  in flight — N attempt(s) left for this class after it` (a preview never
  claims an outcome), or `not attempted — N attempt(s) left` when N > 0. When
  N is 0 (cur.4.4) that reads instead as `BOUND_SPENT_PHRASE`: "bound spent —
  one automatic attempt was already made and did not stick; escalated to a
  human, no further automatic attempt is coming" — the ordinary phrase would
  otherwise say "not attempted" about a bound that is in fact exhausted,
  which a parent reads as permission to hand-revive. This phrase names the
  opposite: one automatic attempt already ran and failed, a human has it now,
  and no further automatic attempt follows. Never a claim about *this*
  wake-up being wrong, only about whether a further automatic try is coming.
- **Death retraction on success.** `CommandPost`'s `onFailure` hook
  still fires `onDeath` after `fail()`; on
  `action: "revived"` it also reconstructs the death wake-up id
  (`death:<job>:<failure.at>` / `bound:<job>:<class>:<failure.at>` (cur.4.4:
  the occurrence key both ids need, so a second breach of the same class is a
  second wake-up rather than a suppressed duplicate), via the shared
  `deathWakeupId`/`boundWakeupId` helpers `FailureAnnouncer#announce`
  computed) and call `DurableWakeupOutbox.discard` on it. `discard` is a
  no-op on an id that is
  not (still) pending — a wake-up already delivered, or one this recovery
  attempt did not itself produce, is left alone; "stale suppression is
  terminal" (`src/wakeup-outbox.ts`), so a parent that has not yet drained it
  simply never sees a wake-up for a job that already came back on its own.

`AGENTS.md`'s cp-bound/cp-death guidance follows from this: the wake-up, when
it reaches the parent at all, already states whether an attempt ran and how
many remain — the parent reads that off the message, rather than assuming a
fixed history.

## Delivery receipts

`cp_send` returns `delivered | queued | failed` (`SendReceiptSchema`):

- `delivered` — pi's per-input `disposition` was `started` (a run began) or
  `handled` (an extension command or input handler consumed it).
- `queued` — disposition `queued`: pending in the worker's steer/follow-up
  queue.
- `failed` — rejected, timed out, or the worker is not alive.

The receipt never comes from the busy flag. Without a disposition (pi < 0.99.1)
a bare `prompt` is `delivered` and a `steer`, a `follow_up` or a `prompt` with
`streamingBehavior` is `queued`.

pi rejects a bare `prompt` during a run, which shows up as `failed`; a bare
prompt is never queued. Promotion of a busy worker is an explicit
`steer`/`follow_up`.

`cp_send` ([`src/send.ts`](../src/send.ts), T15) picks the mode in `auto`:
`prompt` when the worker is idle, `steer` when it is busy. A pi worker polls
its steer queue only once the whole current tool batch has finished
(sequential or parallel, never between two calls of one batch) and takes one
steer per model request, in arrival order; queued `follow_up`s run only after
the steer queue is empty, so a later steer overtakes an earlier follow_up.
During a drain the only send that passes is a busy pi worker's steer
(omitted, `auto` or `steer` mode, no `task`/`taskFile`); a follow_up, prompt
or promotion names the drain instead. A steer is mid-run guidance, never
scope: its marker carries metadata (receipt, disposition, bytes) and never
the body, and it changes neither the frozen task nor the addenda a reviewer
scores against — only a verified `cp_job amend` adds scope
([Authorized task addenda](#authorized-task-addenda)). It refuses, rather
than improvises, when:

- the job is not in the fleet, or is `done`/`failed` — there is nothing to
  promote, and a finished job is teardown plus a fresh dispatch, not a revival;
- the job's delivery has already landed (a `merged`/`landed` PR receipt) — its
  envelope slot cannot be reopened, so a brief sent now could never be
  reported ([Envelope supersession](#envelope-supersession));
- this session owns no live worker for it (a restart, an orphan, a dead
  worker) — the fix names the session file to revive from, or teardown;
- the caller asserts a model the worker is not running — promotion is
  **same-model** by contract, and a cross-model role hop is teardown plus a
  fresh dispatch;
- the caller explicitly asks for `steer`/`follow_up` while the worker is
  **idle** (cp-send-idle-steer). Both are delivered only once a turn actually
  consumes the queue — `steer` "after the current assistant turn", `follow_up`
  "when the agent finishes" — and an idle worker has no such turn running, so
  pi still answers `success: true` and the message sits queued with nothing to
  ever flush it. `auto` never hits this: it already resolves to `prompt` for
  an idle worker. The refusal names the fix, `mode: "prompt"` (or `auto`),
  which is exactly the sanctioned path an idle worker is promoted through
  everywhere else (the settle nudge, an ordinary promote).

Every delivery, including a refused one, is written to the run log as
`cp:prompt_sent` / `cp:steer_sent` / `cp:follow_up_sent` with its receipt and
pi's `disposition`.
One `RunRegistry` per process owns those recorders, because `events.jsonl` has
exactly one writer per run.

"Delivered" means pi accepted the user message, **not** that the model complied.
pi-subagents' `scheduled` and `missed` are intentionally absent: nothing here
schedules, and a worker that cannot receive is `failed` with a cause.

**A promoted worker may re-report, and a promoted job always can.** See
[Envelope supersession](#envelope-supersession): the
promote reopens the slot before the message is delivered. A `delivery:pr` hold
that takes a small CI fix still answers in its **reply** — nothing forces a
second envelope — but a worker that was given real work can always file one.

### Tracking worker corrections

Each `cp_send` has a `message_id`. Pass a stable `retry_id` to retrieve the
same job's receipt after a lost reply. Changing that request under the same
key is refused. Two identical messages with separate keys remain independent.
An optional `correlation_id` links related messages. Both input IDs accept
1–128 letters, digits, dots, underscores, colons or hyphens and start with a letter or digit.

`worker_message` events record the parent, recipient, worker generation,
intent, timestamps, transport receipt and later evidence. They contain hashes
instead of message bodies. `queued` or `accepted` describes transport.
`recorded` means Pi emitted a matching user input, Claude echoed the input
UUID, or Codex acknowledged the turn input. None proves the worker followed it.

`/watch` and the dashboard job timeline show message state. A refusal is
`rejected`. Outstanding inputs can become `unconfirmed` on settlement or
interruption. Shutdown can cancel queued work. Late evidence retains the original
ID. Recovery never starts a worker to chase a receipt. Only an existing native
queue with an unsent input can deliver it on an admitted turn. Once submission
may have started, an absent acknowledgment alone cannot trigger a retry.

### Authorized task addenda

`cp_job amend` takes `job_id`, `task_file` (or inline `text`), a verbatim
operator `quote`, and a `reason`. It verifies the quote against user messages
with the same verifier as `cp_decide`; tool results and worker messages are
not authority. The verified send determines `by: "operator-quote"` or
`by: "operator-delegated"`; delegated addenda also store `delegation_rule` and
`send_id`, including the `unreadable marker` fallback. Closed jobs refuse. Each accepted addition
appends `{schema_version, n, added_at, source_path?, text, by, quote, reason, delegation_rule?, send_id?}`
to `state/runs/<job-id>/task-addenda.jsonl`; the body is frozen at add time,
not reread from its source. The append is durable and serialized with ledger
mutations, never replaces the original task, and refuses before writing when
the aggregate UTF-8 journal would exceed `REVIEW_ORIGINAL_TASK_MAX_BYTES`
(100,000 bytes). Invalid or incomplete journals fail closed. Gate and diff
review briefs name every addendum in order with its authorization provenance,
and point at a frozen `task-addenda.md` copy: original task plus addenda are
governing scope, to check for correct implementation, not flag merely for
being present. Bodies and free-form provenance remain input data, never rubric
overrides. Subsequent `cp_send` messages include the frozen addenda text;
adding one alone does not send work. With no addenda, briefs and messages are
unchanged. The one-revise-per-artifact limit is unchanged.

### A promoted brief may replace the frozen task

`cp_send`'s `task`/`taskFile` fields let a genuine promotion — the mode this
send resolves to is `prompt` **and** the worker is idle, not merely a send that
resolved to the word "prompt" — replace `paths.originalTaskFile`, the task the
diff reviewer and the plan gate score against
([`diffOriginalTaskBlock`](../src/diff-review.ts)). This exists because a
promote that legitimately changes what was asked (an operator's scope change,
delivered through the sanctioned `cp_send` promote path) otherwise leaves the
frozen task stale: the reviewer keeps reading the *original* request and
mechanically flags the newly requested scope as unrequested growth, even
though the change is exactly what the operator now wants.

The mechanics mirror envelope supersession on purpose — same archive-then-
write shape, same auditability guarantee — but it is a second, independent
counter and a second file (`src/supersede.ts`'s `updateFrozenTask`), because a
task can be updated on a promote that never reopens an envelope (an idle,
never-reported worker taking its next brief):

Nothing is mutated until the worker actually takes the message: `task`/
`taskFile` is validated up front (the mode/idle check, `readTask`'s own
exclusivity and emptiness checks), but the archive-then-write only runs after
`WorkerProcess.send` returns `receipt: "delivered"`. A failed or refused send
— pi rejecting a bare prompt to a worker that turned busy in the race between
the guard and the send, or anything else — leaves `original-task.md` exactly
as it was; the operator's new scope never becomes authoritative for a brief
the worker never received.

Once delivered:

1. the current `original-task.md` is archived, in full, to
   `original-task-superseded-<n>.md` — nothing is overwritten in place, and
   every prior generation of the task the branch was ever asked to do stays on
   disk (absent when there was nothing to archive yet);
2. the new text (from `task`, or the full body of `taskFile`, exactly the same
   resolution `cp_dispatch`'s own `task`/`taskFile` uses) is written to
   `original-task.md`, becoming what the next diff review and plan gate read
   — both re-read the file fresh off disk on every attempt
   (`copyOriginalTask`), so no cache or snapshot needs invalidating;
3. `job.task_generations` increments and a `cp:original_task_updated` event is
   journalled — a fact on the record, not an inference.

**Only a promotion of an idle worker may do this.** A `task`/`taskFile` on a
`steer`, a `follow_up`, or an explicit `prompt` aimed at a worker that is still
busy is refused before anything is mutated: the first two are mid-run guidance
to a worker already acting on the frozen brief, not a redefinition of it, and
the third is not actually a promotion — pi refuses a bare prompt to a busy
worker outright, so gating only on the mode string would let a rewrite race
ahead of a delivery that was never going to happen. Letting any of them
silently rewrite scope would make an ordinary course correction
indistinguishable from an operator's deliberate scope change. There is no
parallel task store: this reuses the one file `cp_dispatch` already writes and
reads, updated in place with its own history kept beside it.

## Envelope supersession

One invariant, encoded in [`src/supersede.ts`](../src/supersede.ts) and enforced
by `cp_send`:

> **A worker that can be given work must have a way to report it.** A job is
> never simultaneously promotable and unreportable.

### What it is for

A job filed a `blocked` envelope; intake stamped `reported_at` and moved it to
`held`. The parent then promoted it twice with `cp_send`. Both prompts were
accepted, both ran to completion (`prompt_sent`, `agent_start`, `agent_end`,
`agent_settled` all at 3; ~70 tool calls; turns 5 → 61) and `envelope_received`
stayed at **1**. The worker implemented the work, committed, pushed and opened a
PR, and none of it was ever reported: `reported_at` was already stamped and
`envelope.json` was already written. Nothing refused anything. The PR was found
by accident, hours later. **That silence was the defect** — not the promote,
which is exactly the right move for a blocker the operator just cleared.

### The mechanics

`Sender.send` reopens the slot **before** it delivers anything:

1. `envelope.json` → `envelope-superseded-<n>.json` (and any
   `envelope-rejected.json` alongside it). Moving the record aside is what makes
   the worker's write-once file writable again; nothing is destroyed.
2. `reported_at` is cleared and the job goes `held` → `waiting`, with
   `supersessions = n`.
3. `cp:envelope_superseded` is journaled with the generation, the cleared
   `reported_at`, the archived path and a one-clause reason — never a body. The
   run projection's `reported` flips back to `false`, so an idle worker that
   owes a report is distinguishable from one that has already filed.

The ordering is the contract: the slot opens first, the brief follows. The
opposite order leaves a window in which the worker is already working and cannot
report, which is the whole defect. A refused delivery therefore leaves an open
slot and an archived envelope — visible, recorded, recoverable.

### `reported_at`, stamped once — across a supersession

"Stamped once" now means **once per envelope generation**, and a job has exactly
one live generation at a time:

- generation `n` = `supersessions + 1`; a job that was never promoted after
  reporting is generation 1 and behaves exactly as before;
- `reported_at` is the acceptance time of the **current** generation, and it is
  cleared (never overwritten in place) by a supersession;
- a second intake of the *same* generation is still a no-op (`already: true`);
- receipts are merged across generations, so one PR is one receipt. **Two
  envelopes never both count as the delivery.**

Every superseded envelope survives on disk, so "what did this worker report
before?" is answerable: `lastFiledEnvelopeFile` returns the live envelope, or
the newest archived generation when the slot is open.

### The boundary: a landed delivery is not reopenable

`cp_send` fails closed, in the style of `cp_dispatch`'s promote finding and
`cp_teardown`'s gates, when the work is already delivered:

| condition | refusal names |
|---|---|
| a `pr` receipt whose status is `merged`/`landed` (case-insensitive) | `cp_teardown <id>`, then `cp_dispatch` a new job id |
| phase `done` | dispatch a fresh job: the lease is returned and the slot is closed |
| phase `failed` | recover or re-dispatch deliberately; a brief does not revive a failed job |

A landed delivery must not be reopened by a stray brief: the envelope that
named the merged PR is the job's delivery, and follow-up work is a new job with
its own job id. An `open` PR receipt is the ordinary `delivery:pr` hold and
**does** reopen — that hold exists precisely so the same worker can take the CI
fix and report it.

### The worker's half

`worker-reporter` treats its record file as the truth: if it reported and the
file is gone, the parent reopened the slot, so `report_result` is accepted again
and the bounded-repair budget resets (the allowance belongs to a generation, not
to a process lifetime). Its refusal text for a genuine double report now names
the sanctioned path instead of implying the work is unreportable forever.

## Envelope correction

Supersession above answers *a job that reported and was given more work*. This
answers the other half of the same invariant: **a job whose report was refused
must still have a way to report.**

### What it is for

A refused envelope used to strand the worker: `report_result` is write-once, so
a corrected report had nowhere to go (cp-o77y, see docs/build-history.md).

### The mechanics

Every refusal in `EnvelopeIntake` — an unparseable file, a record that fails
`EnvelopeRecordSchema`, an envelope that contradicts the dispatch record, an
artifact that is missing, empty or not a file — goes through one place, and the
**first** refusal of a generation:

1. moves `envelope.json` → `envelope-invalid-<generation>.json`
   (`paths.invalidEnvelopeFile`). Moved, never deleted and never onto an
   existing file: the refused record is the evidence, and moving it aside is
   what reopens the worker's write-once slot;
2. writes `envelope_correction` on the fleet record — `{generation, at,
   quarantined, reason}` — which is both the audit entry and the budget. The
   reason is validation errors only, bounded to
   `ENVELOPE_CORRECTION_REASON_MAX_CHARS`: no envelope body, and nothing read
   out of an artifact;
3. journals `cp:envelope_rejected`.

The slot is the **same** generation's. A refused envelope was never a delivery,
so nothing is superseded, `supersessions` is not bumped, `reported_at` is not
touched and no receipt is minted. Everything downstream then works unchanged:
the settle boundary sees an open slot, `cp_send` sees a promotable job and
`cp_revive` sees a revivable one.

### Exactly one, and never a delivery

It fails closed in three cases, so it can never loop and can never overwrite
work:

| condition | what happens |
|---|---|
| the generation's correction is already spent | the job is `failed` with `envelope_invalid`; the message names both the earlier quarantine and this refusal's own cause, and **both** records stay on disk |
| the generation is already stamped (`reported_at` set) | nothing is moved: a valid envelope is immutable, and correcting a delivery is a promote ([supersession](#envelope-supersession)) |
| the envelope is no longer on disk | nothing to quarantine; the ordinary fail-closed path |

`envelope_correction` is generation-stamped, so a correction spent before a
promote is inert afterwards: the new generation gets its own budget, and the
earlier generation's quarantine file is never overwritten.

### Crash-safe naming

Step 1 happens before step 2, so a crash in between leaves
`envelope-invalid-<generation>.json` on disk with the budget **unspent**. The
record is what the budget lives on, so the next refusal of that generation is a
first refusal — and renaming over that file would destroy the one copy the
interrupted refusal preserved.

So the move is non-clobbering. `paths.invalidEnvelopeFile(jobId, generation,
ordinal)` takes an ordinal that defaults to 1 and renders the unchanged name;
intake tries the ordinals in order and takes the first free one
(`envelope-invalid-<generation>-2.json`, `-3.json`, …) with `linkSync`, which
fails with `EEXIST` rather than overwriting, so the test and the move are one
step. `envelope_correction.quarantined`, the operator line and
`cp:envelope_rejected` all name the path that was actually used, so the audit
trail points at real bytes.

Nothing else moves: it is still one correction per generation (the second
refusal fails closed and leaves its envelope where the worker wrote it), a
stamped envelope is still never quarantined, and a stale correction still never
spends the live generation's budget.

### The two halves that keep the budget from being wasted

- **The worker checks the artifact it names, whatever the job's kind.**
  `localChecks` used to check existence only for `kind: "research"`, so a ship
  envelope naming a nonexistent path (cp-o77y's exact shape) reached the parent
  unchecked. It is now checked at the source, where the model can repair it
  inside its repair budget with its context still warm.
- **The settle boundary says why.** A worker with an open correction slot *did*
  report, so the ordinary nudge ("you stopped without calling report_result")
  would be false and would spend the generation's one correction re-filing the
  same envelope. It gets `correctionPromptText` instead: the refusal reason, the
  quarantine path, and an explicit instruction not to redo the work. The nudge
  budget itself is unchanged.

## Identifiers and timestamps

- job id: `^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$` — also the run/artifact directory
  name; enforced by `paths.*`.
- Timestamps: `YYYY-MM-DDTHH:MM:SSZ` (UTC, second precision) everywhere, via
  `isoTimestamp()`. No local time, no millisecond variants, no `Date.now()`
  numbers in persisted files.
- Branch name for a job is the job id (dispatch sets `branch = job_id`), except
  a bound PR's head branch (see [Bound PR dispatch](#bound-pr-dispatch-cp_dispatch-pr)).

### Bound PR dispatch (`cp_dispatch pr`)

`cp_dispatch job_id=<id> pr=<number|url>` (picp-d0p, [`src/pr-bind.ts`](../src/pr-bind.ts))
finishes an existing PR instead of cutting `<job-id>` from `origin/<base>`. After
preflight and before any lease, `gh pr view <n> --repo <origin owner/repo>` is read
and the dispatch is refused, naming cause and fix, when: the job is not
`kind:ship delivery:pr` (or is a script job, or also passes `base`); the project has
no GitHub origin or gh cannot be read (fail closed); a url names another repo; the PR
is `MERGED` or `CLOSED`; it comes from a fork (`isCrossRepository`); its base is not
the project's default base; its head is `main` or the base, or
`gh api repos/<r>/branches/<head> --jq .protected` answers anything but `false`
(protected, or protection unknown); a live job (phase not `done` or `awaiting_merge`)
holds the head branch, or another worktree has it checked out; no ledger job of the
same project created the head (a job's branch is its id); or a re-dispatch of a bound
job names no `pr` or a different PR. Draft PRs bind; `cp_integrate` marks them ready
after a passing review as for any draft.

**Continuation (cp-56l7).** Binding a branch another ledger job created records
`continues: <that job>` on the receipt, the `pr_bound` event and `bound_pr`, which also
keeps the bind-time head as `head_sha`. A `done` or parked (`awaiting_merge`) job
releases its branch; a parked source stays parked, and its `cp_integrate` tail keeps
`origin/<branch>` while a live job still holds it. The continuation is admitted under
its own mandate. Its first `cp_review` is a delta from `head_sha`: `full-diff.md` is
the whole PR, the source's review of exactly that head (if any) is `prior-verdict.json`,
and the brief names the source and says earlier commits are not this job's work.

**Push guard (pi workers).** A bound pi worker's git gets `core.hooksPath` set to
`<run dir>/bound-hooks` through `GIT_CONFIG_COUNT`/`KEY`/`VALUE` env for that process only
(the clone's config is untouched; dispatch refuses when git ignores the env). The dir
symlinks the project's own executable hooks and replaces `pre-push` with
`src/bound-hooks/pre-push`, which refuses any ref but `refs/heads/<head>`, a delete, a
remote head not recorded in `<run dir>/bound-pushes` (seeded with the bind head, appended
on each accepted push — a compare-and-swap with the server's advertised head, so an
outside push makes the next push fail: report blocked), and a non-fast-forward; then it
runs the project's own `pre-push`. Revive re-applies it. The bash guard refuses that
worker `git push --no-verify`, `git -c core.hooksPath=…`, assigning or unsetting
`GIT_CONFIG_*`/`CP_BOUND_*`, and `env -i`/`env -u` running `git push`; unbound workers are unchanged. Native drivers keep
`verifyRepair`. Intake also refuses a bound report whose head does not descend from
`head_sha`.

In the leased worktree the head branch is checked out losslessly: absent locally,
it is created tracking `origin/<head>`; behind origin, it is fast-forwarded;
diverged, its tip is kept at `refs/cp-salvage/<job-id>/<utc>` and the branch reset
to `origin/<head>`. HEAD must then equal the PR's `headRefOid`. The fleet record
carries `branch: <head>` and `bound_pr: {number, url, base, head_sha, continues?}`; the brief's
`${branch}`/`${base}` are the PR's, and a bound note (also appended to the frozen
original task, so the reviewer knows the reviewed diff is the whole PR) tells the
worker to push to the head, open no PR, and **never rewrite history**: update by
merging `origin/<base>` (never rebase), push fast-forward only, never drop commits.

**Never deleted.** A failed dispatch only detaches the worktree (no `branch -D`), and
`cp_integrate` never runs `git push origin --delete` on a bound branch, nor on a branch
a live job still holds (it records `origin/<branch> kept`). Intake resolves a bound job's PR by number (`gh pr view`,
whose `headRefName` must equal the job's branch), never by `gh pr list --head`, and
refuses a `pr_url` naming another PR. Every gate is unchanged: exact reviewed head,
green CI, review pass, merge policy; teardown and the merge receipt (`bound: true`)
key on the job id. `dry_run` ignores `pr`.

**GitLab MRs (cp-vsk3 slice 2).** On a project with `cp_project forge {kind: gitlab}`, `pr`
is an MR IID or url, read through the project's GitLab observer (no `gh`). The bind is
refused when the read fails, the MR is not open, it is a fork MR, it names no head sha or
source branch, it targets another base, its source branch is `main` or the base, or
`GET /projects/:id/protected_branches/:name` answers anything but 404 (200 is protected;
any other answer is protection unknown). The job must run on the pi driver (the native
`verifyRepair` reads GitHub only); the pi push guard above applies unchanged. Intake
re-reads the MR: it must be open, on the job's branch, at exactly the reported head,
which must also descend from `head_sha`. No `repair-binding.json` is written.

### Job id (renamed from the legacy id)

The identifier of a job was called `br_id` after the external tool that minted it. It is
now `job_id` everywhere: schema fields, tool parameters, the `${job_id}` brief
placeholder, the worker's `CP_JOB_ID` environment variable, and prose. The
value and the pattern are unchanged (`JOB_ID_PATTERN`, `^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$`),
so every existing id, branch and run directory is still valid.

Files written before the rename are moved once, by
[`src/state-migrations.ts`](../src/state-migrations.ts), at `session_start`,
after the parent lock is taken and before anything reads `state/`:

- every `*.json` under `state/` is parsed, the key `br_id` is renamed to
  `job_id` wherever it appears as an object key (values are never touched),
  and the file is rewritten atomically; a document that does not parse is
  reported and left alone;
- every `*.jsonl` journal is rewritten line by line the same way; a line that
  does not parse is copied byte for byte;
- `state/sessions/` (pi's transcripts), files with `.bak` in the name and
  every non-JSON file are skipped;
- `state/.migrations/2026-09-job-id.done` is written at the end, and its
  presence makes every later start a no-op.

`/doctor` reports `state.job_id_migration`: an **error** when files still
carry `br_id` and the marker is absent (the fix is to start a session), a
**warning** when the marker exists but a file carries the key anyway (a
restore from backup), and ok otherwise.

## Structure test (tests/structure.test.ts, pi-command-post-autonomy-programme-cur.6.2)

Growth is a decision, not a drift. `tests/structure.test.ts` fixes four things as constants at
the top of that one file: a per-file cap with a
grandfathered list of files that were already over it (each pinned to its historical
size plus a 3% margin, rounded up to the next 10 lines), an exact two-package runtime allowlist (`preact`, `esbuild`)
on `package.json`, line caps on AGENTS.md
and the operator note, and a short list of banned identifiers for surfaces that were
deliberately deleted (`attachConsole` and friends) so they cannot quietly come back.

**Raising a cap:** edit the constant at the top of `tests/structure.test.ts` and put a
one-sentence justification in the PR description — never in the assertion message, which stays a fact ("X is N
lines, over the cap") and not a changelog. Splitting a grandfathered file below the general
per-file cap removes it from `GRANDFATHERED` instead of raising anything.

**Storage ratchet (cp-u3i2).** Three more rules keep every home path derived
from `LAYOUT`: R1 refuses a literal top-level `state`/`data`/`projects` root in
a `join`/`resolve` (`src/`, `extensions/`, `scripts/`, `tests/`), R1b a literal
`.pi-command-post` join outside `src/contracts/layout.ts` and `src/viewer/`, and
R2 names every `homedir()`/`tmpdir()` call in runtime code. Each allowlist must
still hit. Rules, allowlists and the known limit: [storage.md](storage.md#adding-a-path).

The bounded viewer exception permits Preact rendering and esbuild startup
bundling, not a general dependency budget. The 800-line cap also covers
`viewer-app/` TS/TSX/CSS and `scripts/build-viewer.ts`. Only the trusted
`src/viewer/build.ts` startup/build-CLI path writes generated assets, confined
to the selected home's resolved `stateDir/viewer-dist/`. Request handlers and
projections remain read-only. Static serving uses the successful build's exact
in-memory output allowlist, never a request-supplied filesystem path. A failed
build leaves JSON APIs, health and published boards available; `/` returns 503
without a classic fallback. Stale disk output is never served as the current app.
Board CSP and operational authority rules are unchanged. See
[the viewer app contract](viewer-app.md) for exact policies, routes, data
availability, refresh semantics and source/font provenance.
