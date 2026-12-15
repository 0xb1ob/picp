# Development

Notes for changing pi-command-post itself. Newcomers start at the
[README](../README.md).

## Running from a checkout

```bash
git clone https://github.com/0xb1ob/picp.git
cd picp
npm install
./bin/cp-operator
```

A source checkout is its own home: its state lives in the gitignored
`<checkout>/.pi-command-post/`. `CP_HOME=/path` picks another home and wins over
every other rule; `/doctor` prints the home it chose and why
([storage.md](storage.md)). A plain git repository that is not a command-post
checkout is refused as a home (single-project mode was removed).

## Tests

```bash
npm run typecheck
npm test                                        # everything, mock-backed: no tokens, no network
npm run test:one -- tests/run-artifacts-retained.test.ts   # one file, same hermetic preload
npm run e2e:phase1                              # worker lifecycle
npm run e2e:phase2                              # dispatch → envelope → promote → teardown
npm run e2e:phase3                              # pipeline: research → gate → checkpoint → implement
```

Running the existing checks is always required; authoring new tests is not. A worker adds a test only for acceptance
supplied by the brief or a human, or a reproducing regression for a reported bug. Behavioral acceptance defaults to the
mock-provider e2e harness through real product entry points ([tests/e2e/README.md](../tests/e2e/README.md)). Mock LLM
calls; do not add live-model gates. The structural, golden and security exceptions are listed explicitly in
[testing-migration.md](testing-migration.md). Known-regression coverage is preserved: its old file may be removed only
after equivalent e2e assertions pass and fail against the old defect. An assertion that cannot reach a public consumer is
`redundant-unreachable` when an e2e case pins the consumer-visible outcome of that path, and the manifest must name that
case (`scripts/test-migration-check.ts` enforces it); otherwise the assertion stays and the worker reports it. Do not mock
internals to reach it. A missing new test alone is not a defect; an unmet supplied acceptance or an unproved deletion is
(`prompts/briefs/diff-review-rubric.md`, criterion 3).

The forge (GitHub/GitLab) and landing-proof work is covered by focused files.
They need no live forge, token or network. GitLab is a fake HTTP transport that
throws on an unexpected request, `gh` is an injected runner, and the git proof
runs on real scratch repositories (a bare remote plus a linked job worktree):

```bash
npm run test:one -- tests/forge-url.test.ts         # remotes, nested groups, custom hosts, safe PR/MR links
npm run test:one -- tests/forge-observers-retained.test.ts   # retained forge security and structural guards
npm run test:one -- tests/e2e/landing-forge-ci.test.ts # merge receipts (gh, local GitLab) and the git landing proof
npm run test:one -- tests/e2e/teardown-s17.test.ts  # the ship gate with receipts and the git proof
npm run test:one -- tests/e2e/landing-s09.test.ts  # merged MR tail; open/closed MRs run no gh
npm run test:one -- tests/e2e/viewer-jobs.test.ts   # GitLab links in the dashboard
```

awaiting_merge (parked `human_handoff` PRs) is covered with synthetic fleet, watch and GraphQL fixtures; no gh, git
or network runs:

```bash
npm run test:one -- tests/awaiting-merge-park-retained.test.ts   # park/resume crash stages and rollback
npm run test:one -- tests/awaiting-merge-watch-retained.test.ts  # the in-process claim race and the N20 withdrawal
npm run test:one -- tests/e2e/viewer-jobs.test.ts                 # a parked PR end to end: park, With the team, resume, merge
npm run test:one -- tests/e2e/parked-edges-p18b.test.ts           # handoff and watch faults: registry, dirty tree, gh refusals
```

CI evidence is GitHub Actions only (runs on the exact head plus each run attempt's jobs, `src/actions-ci.ts`). These
files need no token or network; the policy file's fake `gh` throws on any request outside the Actions allowlist:

```bash
npm run test:one -- tests/e2e/landing-forge-ci.test.ts   # Actions reads, /doctor ci probe, "no Actions CI" only on a positive empty list
npm run test:one -- tests/actions-ci-policy.test.ts     # allowlist; no Checks/status/rollup read in any CI reader
npm run test:one -- --test-name-pattern='P13b org-review' tests/e2e/schedules.test.ts   # the org-review approval gate reads Actions, never rollup
```

Worker-prompt evals are a separate axis: `npm run eval` scores the assembled
prompt text against a checked-in corpus; the model-quality half runs only
under `CP_EVAL_LIVE=1` ([evals.md](evals.md)).

Live-model suites are operator-run only and skipped by default:
`CP_LIVE_TESTS=1 npm run e2e:live` (the release suite, token-budgeted) and
`CP_LIVE_TESTS=1 npm run smoke:live`. See
[tests/e2e/README.md](../tests/e2e/README.md) and
[tests/harness/README.md](../tests/harness/README.md).

### Dashboard load measurement

`CP_VIEW_LAG_LOG=<ms> bin/cp-view …` writes one `cp-view: loop-lag p50= p99= max=` stderr line per interval (off when unset).
`node tests/harness/dashboard-probe.ts --url <viewer> --hashes '#sessions?view=you&transcript=1,#jobs' --seconds 60` opens
desktop tabs with real streams (GETs only) and prints requests/min, bytes/min per path, streams, `/healthz` p50/p99 and
control TTFB as one JSON line. `node tests/harness/dashboard-change-driver.ts --home "$(mktemp -d)" --seed 1800 --seconds 75`
seeds a fixture home and changes it on a fixed rhythm; it writes only under `--home` and refuses the live home.

### Worker compaction telemetry

`extensions/worker-reporter/compaction.ts` appends `worker-compaction-observation` custom session entries (`v: 1`);
they are never sent to a model and change no compaction decision. Each attempt has a `start` and an `end` sharing one
`attempt` id. `start` carries `reason` (manual/threshold/overflow), `willRetry`, `tokensBefore`, the resolved
`enabled`/`reserveTokens`/`keepRecentTokens`, `contextWindow` and `threshold` = window − reserve (pi compacts when
context tokens exceed it; for manual/overflow it is context, not cause). `end` carries `outcome`
(compacted/failed/cancelled/incomplete) and, for a success, `closedBy`, the compaction `entryId`, `retainedEstimate` and
`nextInput` (`input + cacheRead + cacheWrite` of the first later assistant reply, output excluded).

A null value always has its reason: `settingsSourceUnavailable: hook_exposes_resolved_values_only` (which file or model
override won is unknown), `retainedEstimateUnavailable: sdk_context_unknown` (pi knows no context size until the next
reply), `nextInputUnavailable` `no_next_usage` (shutdown, session replacement or a superseding compaction came first),
`next_response_failed` or `next_usage_missing`. A `start` with no `end` means the process died mid-attempt: treat its
outcome as unknown, never as zero. Read a worker's records without touching it: `get_entries` over RPC, or the
`"customType":"worker-compaction-observation"` lines of its session JSONL.

### Local command timing

Off by default. The parent reads `data/local-timing.json` once at start:
`{"enabled": true, "projects": {"<project>": "<alias>"}, "device": "sda", "max_bytes": 5242880}`. Only listed projects
write rows, under their alias; `device` (a whole-disk name from `/proc/diskstats`) and `max_bytes` are optional. An
invalid file is one stderr line and timing stays off. Workers never read it, and their environment is unchanged.

The parent watches live worker, gate, review and quality events (never replay) and pairs each Bash
`tool_execution_start`/`end` whose command classifies as a known test, build, typecheck or lint call (`npm run
test:one`, `npx tsc`, `npm ci`, …; leading env assignments, `time`, `timeout N` and display-only pipes like `| tail` are
allowed). A compound line of several known calls is one `batch` row; `cd`, loops and unknown commands are
`unresolved` or not timed. Each end appends one JSON line to `state/local-timing/commands.jsonl` (dir 0700, file 0600,
rotated to `.1` past `max_bytes`, a symlink refused). A row holds the family, never the command, its arguments, targets,
output, job id (only a 16-hex `job_key` hash) or any environment value.

`elapsed_ms` is a monotonic delta. `outcome` is `returned`, `tool_error` (the tool's own error flag), `background` (an
explicit or reported background/timeout handoff: censored, not a duration) or `incomplete` (the worker exited or was
detached first; `end` and `elapsed_ms` null). `exit_code` is set only when the driver reports one (Codex shell).
`workers_*`/`commands_*` count live workers and open timed calls in this parent at start (after registering) and end
(before removing). `workload_ordinal` numbers distinct workloads from 1 per job and `observation_epoch` (a fresh random id
per parent map); `workload` is `first`, `repeat`, or `unknown` when the map started after an earlier worker generation.

Host counters are machine-wide (`sample_scope: "host"`), deltas between the start and end samples: `cpu_*_pct` from
`/proc/stat`, `cpu|mem|io_psi_pct` (share of the interval with some task stalled), `pressure_band` (`<10`, `10-<30`,
`>=30`) of that interval `cpu_psi_pct`, `cpu_psi_avg10_start` (the kernel's 10 s average at start), `load_start|end`,
`mem_available_gib_*`, `swap_used_gib_*`, `swap_in_per_s`, `swap_out_per_s` and `swap_pages_per_s` (pages/s),
`disk_read|write_mib_s`, `disk_mib_s` and `disk_busy_pct` for `device`. A counter that cannot be read is null and its
group is named in `missing`, never zero. A write failure never touches the run log, intake or usage; it is one stderr
line at most every 10 minutes.

The config is read without following links or waiting on a FIFO, as a bounded regular file. Only own keys of
`projects` select a project. An existing sink must be a directory and singly linked regular files owned by the parent's
user; they are made private (0700/0600) before a write, and a torn last line is closed off so it stays one bad line.
A CPU counter that goes backwards nulls the CPU shares and adds `cpu` to `missing`. Background handoff on Claude comes from the CLI's Bash result metadata
(`backgroundTaskId`, `backgroundedByUser`, `timedOutAfterMs`), never from output text. At most 256 jobs keep workload
history; an evicted job's next call starts a fresh epoch as `unknown`.

Each dispatch of a listed project also appends one `kind: "setup"` row to the same file, at spawn (`outcome: "spawned"`)
or on a failure after the lease starts (`outcome: "failed"`, `failed_stage` `lease`, `checkout`, `deps` or `other` for a
step between them); the dispatch error and its cleanup are unchanged. Stage times are monotonic ms on the parent clock:
`lease_ms`, `checkout_ms` (new or bound branch), `deps_ms` (the lockfile check plus any install) and `total_ms` (lease
start through spawn or failure; it includes untimed steps such as preflight and the brief, so stages do not sum to it).
`install_ms` is the `npm ci` alone, nested inside `deps_ms` — never add it to the total — and null when npm did not run.
`deps_state` is `current`, `missing`, `stale` (an install ran for that reason), `skipped` (no lockfile) or `failed`;
`deps_reason` names why a failed install ran. npm's error text never reaches the row. Command rows carry the job's
`setup_id` and `deps_state` from this parent's last spawned dispatch, or null (a restarted parent, an older run).
Pooled leases are reused: `current` means the lockfile check passed in a reused worktree, not that any npm, browser or
OS cache was warm, and `missing` or `stale` is not a cold cache either.

### Dagger (local, optional)

`dagger.toml` and `.dagger/modules/picp-dev/` run the `checks` job of `.github/workflows/ci.yml` (plus
`build:viewer`) and its test shards in containers, each step cached by its inputs: `npm ci` re-runs only
when `package.json`/`package-lock.json` change. CI does not use it; it is a pre-push verdict.

```bash
curl -fsSL https://dl.dagger.io/dagger/install.sh | DAGGER_VERSION=1.0.0-beta.21 BIN_DIR=$HOME/.local/bin sh
dagger generate                          # once per clone: writes the gitignored SDK client
dagger check                             # every static check, before each push
dagger check --check=typecheck           # rerun one check
dagger api call test-shard --shard=1     # one CI shard (1..15); `node scripts/test-shards.ts files 1` lists it
```

Run at most one shard at a time, and only when the 1-minute load is under 6. `migration-ledger` reads
the workspace's HEAD history, so it works in linked worktrees, and re-runs every time (not cacheable at beta.21).

## CI

`.github/workflows/ci.yml` runs `npm test` on GitHub-hosted `ubuntu-latest`.
The job has `timeout-minutes: 45`, and a newer push to the same PR cancels the
older run.

While the repository is private, `runs-on` picks the operator's self-hosted
runner instead (`[self-hosted, nomad]`: one ephemeral, privileged
Docker-in-Docker runner per job). The choice keys on
`github.event.repository.private`, so a public repository, and therefore any
fork PR, never reaches a privileged self-hosted runner.

The m2, m3 and `tests/e2e/pipeline-run.test.ts` lease suites (and the other
lease-backed tests) need a real `treehouse` on `PATH`; without it they
self-skip and `node --test` still exits 0. So before `npm test` the job prepends
the install directory via `GITHUB_PATH`, installs treehouse with
`node scripts/install-tools.ts treehouse` and prints `treehouse --version` into
the log. On a root or sudo-capable runner (nomad, hosted), `scripts/ci-as-user.sh`
runs the install and the suite as the unprivileged `cpci` user, so treehouse lands
in `/home/cpci/.local/bin`; elsewhere it runs as the job user into
`$HOME/.local/bin`. The installer tracks upstream
latest, so that line is the version record. The sentinel
`tests/ci-host-tools.test.ts` fails the run when `GITHUB_ACTIONS=true` and
treehouse is not on `PATH`. Off CI a missing treehouse still only skips. The
live suites stay skipped (`CP_LIVE_TESTS` is empty). After the suite, a separate
step runs `npm run eval:check` (offline, 5-minute timeout, no `CP_EVAL_LIVE`) and
fails when `evals/results/contract.json` is stale.

## Changelog fragments

A PR adds its note as its own file, `changelog.d/<branch>.md`, holding one bullet that starts with `- `. It never
edits `CHANGELOG.md`, so sibling PRs stop conflicting on it. No check requires a `CHANGELOG.md` edit.

At release (by hand, by the maintainer) run `npm run changelog:fold`: it inserts every fragment, in filename order,
at the top of `## Unreleased` and deletes the fragments. It never commits; review and commit the result yourself.
A missing or empty `changelog.d/` is a no-op. A PR opened before this scheme keeps its `CHANGELOG.md` edit until merged.

## Several homes on one machine

Only needed when you run more than one home; both default to normal behaviour
when unset.

| Env var | Default | Why |
|---|---|---|
| `CP_LEDGER_PREFIX` | `cp` | a job id is its git branch; two homes minting `cp-` ids for the same remote can collide |
| `CP_TREEHOUSE_ROOT` | `~/.treehouse` | two homes cloning one remote share one worktree pool unless the roots differ |

One parent runs per home at a time (`state/parent.lock`); a second one is
refused, and a lock left by a dead parent is reclaimed after its pid is probed.

Dispatch refreshes a leased worktree's dependencies before the worker starts: when `package-lock.json` exists and `node_modules` is missing or its `.package-lock.json` differs (another version, an installed entry without the integrity digest the lock pins, or a recorded package whose directory is gone), it runs `npm ci` there (`src/worktree-deps.ts`), logs one `cp:deps_prepared` event naming the first unsatisfied pinned package, and on a failed install still starts the worker with a note in its brief that names that package. No offline install is provided, so the note forbids the worker any network-capable install (`npm ci`, `npm install`); local typecheck and tests then prove nothing. The note lists the project's `required_commands` (below) with each approved `check` as `<workflow>#<job>`, the identity `src/actions-ci.ts` (`actionsCheckIdentity`) reads off a run's workflow file and job name. When every required command has a `check` and the job's delivery may push (only `pr`), the worker pushes and reports without waiting; a delivery that cannot push hands off blocked instead. When one has none, or the project lists none, the worker hands off at once, reporting blocked with that package as the missing prerequisite. Every such note states the real gate: until slice 1's C2 lands, merging is gated only by the default-branch required checks on the exact pushed head, and integration does not enforce the mapping.

### Required commands and their CI checks

A project's required commands, and the one CI job that may stand in for each, are approved only by the operator,
by hand, in the host registry `data/projects.json`. Nothing in the repository, a task or a check name inferred from
CI approves one. Add `required_commands` to the project's entry:

```json
"required_commands": [
  { "argv": ["npm", "run", "typecheck"], "cwd": ".",
    "check": { "workflow": ".github/workflows/ci.yml", "workflow_revision": "<40-hex blob id>",
               "app_id": 15368, "job": "checks" } },
  { "argv": ["npm", "test"], "cwd": "." }
]
```

- `argv` and `cwd` are the exact command; `cwd` is `.` or a path relative to the repository root. One entry per command.
  `argv[0]` must be nonempty; a later argument may be empty (`["test", "-z", ""]`).
- `check` is the CI job identity `<workflow>#<job>`. `app_id` is the forge app that must report it (GitHub Actions is
  `15368`). `workflow_revision` is the workflow file's blob id, `git rev-parse <commit>:<workflow>`. Leave `check`
  out of a required command that has no approved substitute.

The registry is validated on every read. A bad entry makes every read refuse, dispatch included, and the error
names its `/projects/<name>/required_commands/<i>` path. Each ship dispatch freezes the list into
`state/runs/<job>/required-commands.json`, or `null` when the project has none. A later registry edit does not
change a job that is already dispatched.

## Repository layout

| Path | Role |
|---|---|
| `AGENTS.md` | the parent's operating contract |
| `docs/contracts.md` | binding contracts and why (code wins on disagreement) |
| `src/` | policy modules; `src/command-post.ts` is the composition root |
| `src/service/`, `bin/cp-install`, `bin/cp-bootstrap`, `scripts/install.sh` | the installer and the always-on services ([service.md](service.md)) |
| `src/viewer/`, `viewer-app/`, `bin/cp-view` | the dashboard ([viewer-app.md](viewer-app.md)) |
| `extensions/command-post/` | the parent extension |
| `extensions/cp-bridge/`, `bin/cp-operator` | the operator session and its `cp_parent` tool |
| `extensions/worker-reporter/` | loaded into every worker: `report_result` / `report_verdict` |
| `profiles/` | worker roles: planner, implementer, gate-reviewer, qa |
| `prompts/briefs/` | brief templates |
| `skills/cp-memory/` | memory curation skill |
| `skills/cp-self-review/` | self-review recipe (parent-expanded manual schedule) |
| `skills/cp-pr-review/` | read-only PR-review recipe (parent-expanded manual schedule) |
| `defaults/` | `routing.default.json`, copied once into a new home |
| `evals/` | the eval corpus and committed results |
| `tests/` | unit and end-to-end suites against a mock provider |

There is no separate fleet CLI: `bin/` holds only the installer, the operator
launcher and the dashboard. `.pi-command-post/` is never committed; a guard
enforces it.
