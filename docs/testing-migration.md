# Unit → e2e test migration manifest

The auditable record of the unit-to-e2e programme: every test file in the pinned baseline gets exactly one
disposition, every deleted unit assertion maps to an e2e scenario, and every deleted regression test carries a
negative control (the old defect patched back fails the e2e, the fix passes it). `scripts/test-migration-check.ts`
validates this file and the per-slice ledger against git; it imports no production code.

The ledger rows are moving out of this file, one file per slice, into `docs/testing-migration/<slice>.md`: that
slice's rows of the eight `manifest:*` tables. The checker reads this file and every
slice file as one union, so duplicate ids and the baseline counts are checked across both. A new slice adds its own
file. `node scripts/split-migration-ledger.ts --list | <slice...>` moves rows mechanically; never hand-move them.

```
node scripts/test-migration-check.ts --base 0a4a8944dd7292e458dbd2ec4afbf6d2b89d197e --manifest docs/testing-migration.md
node scripts/test-migration-check.ts --manifest docs/testing-migration.md --runner-log <saved test:one output>
node scripts/test-migration-check.ts --manifest docs/testing-migration.md --preserved-from <ref before a split>
```

Baseline sha: `0a4a8944dd7292e458dbd2ec4afbf6d2b89d197e`

The baseline is 400 `tests/**/*.test.ts` files with 4,487 static declarations (calls to the bare `test`
identifier, counted on the TypeScript AST). Static declarations are not executed cases: the runner's own
`ℹ tests N` totals are reported separately, and only from a supplied log.

## Dispositions

| Disposition | Meaning | Evidence required |
|---|---|---|
| `convert` | Candidate for its owner PR's e2e conversion; stays until that PR passes the deletion gate | `behavior <id>` of a Conversion PRs row |
| `e2e` | Already an e2e acceptance file (`tests/e2e/`) | the reason it stays |
| `retained` | Kept on purpose; not deletable yet | the reason and a link |
| `exception` | Structural, golden, contract or security check kept by policy | the policy link (see Exceptions) |
| `deleted` | Removed; every assertion mapped, narrowed (with `Narrowed:`) or redundant-unreachable, and a negative control recorded | assertion map + regression row |
| `deleted-with-feature` | Removed with the production feature it tested; nothing is left to patch back | owner names the removing PR/job; evidence cites the removed source modules |

P1 completed the manifest: the checker refuses any other disposition, so a new baseline row cannot stay undecided.

## Method

Standing rule 3, approved by the main session under ask-0088e0332d00 on 2026-10-20: an assertion that cannot reach a
public consumer is `redundant-unreachable` when an e2e case pins the consumer-visible outcome of that path. The e2e case
must be named, and the checker enforces it. Otherwise the assertion stays and the worker reports it. Do not mock
internals to reach it. This rule holds for P1–P24. The checker accepts `redundant-unreachable` only with a named,
existing scenario, and refuses to delete a file that still holds an `unreachable` assertion.

A `convert` file is deleted only by its owner PR, and only when every assertion in it has a row in the assertion map and
every regression it guards has a negative control. A file whose assertions belong to another unfinished behavior is split
or waits; a partly converted file is never counted as removed.

A test file whose production feature is removed is `deleted-with-feature`, not `deleted`: no consumer remains, so it
needs no assertion map and no negative control. Its owner must name the removing PR (`#123`) or job (`cp-…`), and its
evidence must cite the removed `src/`, `extensions/` or `viewer-app/` modules it tested; the checker confirms each cited path
is gone.
A kept file that loses declarations with a removed feature gets one `feature-removed` row per lost declaration in the
Feature-removed section: its baseline title (still absent from the tree) and the removing PR/job. The checker accepts a
net loss in a kept file only when that many rows cover it. Decided by the main session as programme owner under
ask-0088e0332d00, 2026-10-21.

## PR ledger

Each PR's ledger row lives only in its own slice file, `docs/testing-migration/<slice>.md`, under this section's
header; the checker refuses a row here and a second row for the same PR. Record no running totals: the checker computes
and prints the baseline's and the live tree's file and declaration counts on every run. Older rows keep their recorded
`Files (tree)` and `Static declarations (tree)` cells as history. A new e2e file needs no `scripts/test-timings.json`
entry: `npm run check:shards` weighs an untimed file at the table's median.

<!-- manifest:ledger -->
| PR | Scope | Baseline files deleted |
|---|---|---|
<!-- /manifest:ledger -->

S06 foreign-watch proof: V8 e2e-only captures on both sides of deletion each include nine product processes and
cover 338 lines of `src/foreign-ci-watch.ts`, with no gained or lost lines. Comparing the direct unit capture to e2e
gives nine apparent lost lines,
373–381, all in `formatForeignCiNotice`: pi transforms extension imports, so raw child V8 offsets alone do not
prove source-mapped coverage of that formatter. S06-1 instead pins its actual operator RPC/UI notice: the foreign
PR URL, green head, and evidence-only disclaimer. The retained test covers static import/port inspection.
S06-timeout and S06-moved are semantic mutations run against the real entry-point scenarios; both fail their
named assertions and the fixed 15-case file passes without skips before and after deleting the source file.

S06 forge-runtime proof: the three retained regression bodies are unchanged. E2e-only V8 captures before/after
retirement each include nine product processes and cover 94 lines of `src/forge-runtime.ts`, with no lost or gained
lines. The fixed landing file passes
17/17 without skips; the retained file passes 3/3. Legacy-fallback and configured-trunk controls fail the
actual merge recording and teardown outcome, respectively.

S02 follows the operator's split-file amendment: a range slice adds consumer evidence without removing or moving any
unit declaration. At S02 delivery, `tests/ci-watch.test.ts` remained 80 static declarations / 89 executed cases.
Of S02's 40, 36 map to five scenarios and extended 05-8; four helper-only contracts (6/8/32/33)
remain retained. S10b preserves those four plus S03's synchronous callback contract (70), maps 71 after #443,
and retires the duplicate original. [Final accounting and controls](testing-migration/s10b.md) supersede
the split slices' keep-whole instructions; no retained contract is claimed as removed coverage.
S02 records 24 controls (eight initial plus sixteen review controls); every mapped declaration cites an executed
control in the regression table. All source mutations were restored. No original unit coverage is removed.

P0 deletes `tests/ci-run-ref.test.ts` (3 declarations) and adds `tests/e2e/ci-evidence.test.ts` (2). Ten of the
unit file's 14 assertions are pinned by a scenario. The other four cannot reach a public consumer and are
`redundant-unreachable`, as approved by the main session under ask-0088e0332d00 on 2026-10-20. Incoming files
from the parallel E2E A/B/C jobs are listed under Incoming as they land, not in the baseline. The P0 counts are
taken on P0's base. They start at 4,488, not 4,487, because
`tests/e2e/planner-blocked.test.ts` gained one declaration after the pinned baseline. Baseline files keep
changing on main, so the checker prints the live tree's counts instead of trusting this row.

P1 (cp-e2e-migration-p1-policy-census-gtep) deletes no test. It applies the e2e-default test policy and standing
rule 3 to `AGENTS.md`, the implementer and planner profiles, the ship and research briefs, the diff-review rubric,
`docs/development.md`, `tests/e2e/README.md` and `evals/corpus.json`. It gives every baseline path a final
disposition, and the checker now prints each conversion PR's census.

P2 (cp-e2e-migration-p2-tyir) adds `tests/e2e/authority.test.ts` (4 cases, scenarios 02-1 to 02-4) and deletes
`tests/budgets.test.ts` (2 declarations): all six of its assertions map to 02-4, under negative control NC-04.
P2 is a first slice; the remaining 12 behavior-02 files belong to P2b (cp-e2e-migration-p2b-3e1w); send-first-gate
moves to behavior 06 / P4. Their baseline rows name those owners, and none is deleted before its assertions are
mapped one by one. Two of the plan's assumptions did not hold against the tree. An operator-paused or
revoked grant is *silent* for dispatch (`GRANT_MATRIX`, `src/mandate-permission.ts`), not refusing: 02-2 pins that
such a dispatch runs under no grant. A replacing `issue` supersedes the old grant's open ask by itself, so 02-3 pins
the superseded record and an empty later `supersede_stale` sweep. Held-job cap counting belongs to P2b.

P2b (cp-e2e-migration-p2b-3e1w) adds two cases to `tests/e2e/authority.test.ts`. 02-5 closes the gap left in 02-4: a
held PR job counts toward the job cap and the spend cap but never holds a dispatch slot (NC-05, NC-06). 02-6 replaces
`tests/ops-jobs.test.ts` (4 declarations): 17 of its 18 assertions are mapped (NC-07 to NC-09), and one is
`redundant-unreachable` under standing rule 3. P2b does not convert the other 11 behavior-02 files.
`tests/mandate.test.ts` alone is 98 KB across 61 cases, and those 11 files hold about 140 cases, which is more than
one reviewable slice. They move to P2c, a job the main session creates. NC-05 and NC-06 name `tests/mandate.test.ts`,
which pins the same rule at unit level and stays until it is converted.

P2c (cp-e2e-migration-p2c-wtsd) adds 02-7 (keyword risk inference, replacing `tests/risk-negation.test.ts`) and 02-8
(mandate defaults and the issue ladder through a real pi parent, replacing `tests/mandate-defaults.test.ts`), and folds
in the P2b review's two lows: NC-11 drops a held job from the job count alone, and 02-5 raises the paused grant's token
cap through `cp_mandate raise_tokens` in the parent. 02-6 still spends the recovery attempt with a direct
`recordRecoveryAttempt`: only a real worker death spends it, and that death would revive the worker the scenario needs
dead. The other 9 behavior-02 files were re-cut on measured sizes (main-session decision of 2026-10-20 19:41Z,
confirmed ps-20261021013902-85977f1f): P2d (cp-e2e-migration-p2d-k5to) owns capacity, mandate-selection,
mandate-supplement, mandate-usage, quota, risk-batch, risk-preapproval and risk-warning; P2e
(cp-e2e-migration-p2e-fmi5) owns `tests/mandate.test.ts`.

P2d (cp-e2e-migration-p2d-k5to) adds six cases to `tests/e2e/authority.test.ts`, 02-9 to 02-14, and deletes its eight
files (56 declarations) under negative controls NC-13 to NC-20, one per file. 02-13 crashes its worker twice: bounded
recovery and `cp_revive` each relaunch it on the same usage observer. 02-14 stubs `globalThis.fetch` for the gateway, an
external service like the LLM. Seven assertions are `redundant-unreachable` under standing rule 3, each naming its
scenario. No entry point reaches three of them, so they stay as units. The live usage view that cp_mandate and cp_decide
read moves to `tests/structure.test.ts`, because the e2e parent is a separate process and owns no live run. #321's
legacy fire grant and draining schedule run go to `tests/schedule-authority-retained.test.ts`, because no fire mints a grant or a
legacy run any more. The supplement's path and subsystem exclusions went to `tests/decide.test.ts`, because P2d drove
no pipeline auto-decide; P2e drives them there (02-15) and removes that unit. The P2c review's lows: 02-7 names the
`acceptedRiskMatches` consumer that pins the low-risk row (Assertion map), and 02-6's `recordRecoveryAttempt` comment
is two lines.
`tests/e2e/authority.test.ts` joins R1_ALLOWED in place of `tests/quota.test.ts`: 02-14 writes the legacy top-level
`data/capacity.json` that cp-u3i2 must ignore. P2d's declaration count is 4,346, not 4,344: it added one declaration
each to `tests/decide.test.ts` and `tests/schedule-authority.test.ts`, both since deleted (their declarations live on in
`tests/decide-retained.test.ts` and `tests/schedule-authority-retained.test.ts`) (P2e review finding).

P2e (cp-e2e-migration-p2e-fmi5) adds three cases to `tests/e2e/authority.test.ts` and deletes `tests/mandate.test.ts`
(61 declarations), under negative controls NC-21 to NC-23 beside P2b's NC-05, NC-06 and NC-11. 02-15 runs a real
pipeline (planner, gate reviewer, plan checkpoint) and lets the mandate decide the checkpoint: it is the consumer
that hands a grant the task text, so the path, subsystem and scaffolded `**/.env*` exclusions, the gate flags and the
denied project are driven there. 02-16 drives cp_mandate, cp_job, cp_escalate and cp_awaiting through a real pi
parent, with a scripted `gh` for objective refs. 02-17 drives dispatch, cp_send promotion and repair, and cp_decide on
diff and ship checkpoints, under expired, revoked, serial, job-capped and cap-paused grants. Eight units are `retained`:
moved verbatim to `tests/decide.test.ts` (owned by P10), because no e2e drives them. They are the `grantStanding`
matrix (216 cells), the reviewer-start table (a cp_review start needs a pushed PR head), two accounting edges (a
shrinking usage reading, a reviewer-run baseline), reviewer spend from diff-review and quality-panel runs pausing a
grant on its USD cap (no scenario starts either run), the store's second-precision instants (cp_mandate hands it no
millisecond instant), and two legacy grant shapes (no usage_baseline; paused on job_cap). Of those eight, the
grantStanding matrix, the reviewer-start table and the two accounting edges were already split out in the first
commit; the P2e review moved the other four. `retained` is a new assertion-map status: the
assertion still runs as a unit in the file the note names, so it neither pins a scenario nor blocks a deletion. The
P2d review's findings: 02-15 drives the exclusion row, #321's schedule half is `retained`, and P2d's count is 4,346.

P3 (cp-e2e-migration-p3-rhym) adds `tests/e2e/landing.test.ts` (4 cases, 05-1 to 05-4) and deletes four of behavior
05's 30 files (30 declarations) under negative controls NC-24 to NC-27, one per scenario. Behavior 05 is about 1 MB of
unit tests (`tests/integrate.test.ts` alone is 192 KB), far past one reviewable diff, so P3 is a first slice: the CI
read, its configuration, its doctor probe and its infra rerun. Each case runs a real CommandPost with mock-provider
implementers that push and report, a scratch remote and a scripted `gh` on PATH; cp_integrate, the CI watch tick,
`/status` and `/doctor` are the consumers. P3 originally retained ten units. After #416's review,
the normalization, budget, runner and rendered viewer parity assertions are mapped to 05-11,
05-main-deadlines and 05-1; the infra classifier maps to 05-4. Only path-builder boundaries,
legacy ciReadDenied strings and unreachable rerun guards remain in `tests/main-ci-retained.test.ts`.
The throwing-runner `ghCiConfigured` coverage now lives in S13-workflows in `tests/e2e/merge-ask.test.ts` ([retirement ledger](testing-migration/s13.md)). Plan and tree disagree once: the infra rerun's drain
guard is unreachable from cp_integrate, which reads no CI at all while draining (05-4 pins that); only the main CI
watch reaches it. It also folds in the P2e review: the expired-grant matrix and the after-expiry sub-asserts are
`retained` in `tests/decide.test.ts`, and the checker refuses a `retained` row whose note names no kept test file.

P3b (cp-e2e-migration-p3b-stth) adds three cases to `tests/e2e/landing.test.ts` and deletes three of the 26 remaining
behavior-05 files (24 declarations) under negative controls NC-28 to NC-31, one per file and at least one per
scenario. The slice is the merge receipt and the landing proof: what cp_merged records from a forge's answer, the
after-merge deploy job it creates, and what cp_teardown accepts as git evidence once the head branch is gone. 05-5 and
05-6 drive cp_merged on real held jobs and on seeded legacy fleet records (a bound PR, no PR receipt); 05-6 serves the
GitLab REST API and the repository (`git http-backend`) from one local https server with a throwaway certificate, so the
project's real GitLab observer, its token and git's fast-forward check all run. 05-7 tears down held local jobs whose
branches were merged, squashed, rebased or never landed on the scratch remote. Six units were retained at the
P3b handoff. S06 preserves the three landing-proof boundaries in `tests/forge-runtime-retained.test.ts` and the
receipt reader in `tests/forge-observers-retained.test.ts`; S06-2 replaces the throwing-port and ledger-refusal
units through real ledger corruption. The current S06 dispositions supersede the original P3c handoff.
The P2e review's three findings were already folded in by P3. P3b folds in the P3
review's two lows: the seven units P3 retained in the P1 exception `tests/actions-ci-policy.test.ts` move verbatim
to `tests/main-ci.test.ts`; #416 subsequently mapped five more and narrowed mixed guards, leaving only internal assertions in `tests/main-ci-retained.test.ts`. The two "run by hand" sub-asserts (the
upper-case head, the missing-gh ENOENT) now name the exact patch, command and failing assertion.

## Conversion PRs

One row per later PR. Its candidate deletion set is every baseline row whose owner is that PR. The checker prints
each PR's exact file count and its static declarations, both at the baseline and in the live tree; the live tree is
the count at that PR's own base. Per the plan, a PR's local count goes from `F` files / `D` declarations to 1 file
(0 when it extends an existing e2e file) / `N` declarations. The suite delta is `1−F` files and `N−D` declarations.
`N` may rise when uncovered acceptance needs it.

<!-- manifest:prs -->
| PR | Behavior | Target | Proposed cases |
|---|---|---|---|
<!-- /manifest:prs -->

The plan proposed 6 cases for all of behavior 05. P3 is a first slice of 4 cases over 4 files. P3b
(cp-e2e-migration-p3b-stth) is the second, 3 cases over 3 files (merge receipts and the landing proof). The other 23
behavior-05 files keep their `convert` rows (owner P3) for P3c, which the main session cuts.

The census (files and declarations per conversion PR) is printed by the checker and is not committed.

Reconciled against the plan's behavior map, which names its candidates by bare name:

- `tests/model-call-failure-recovery.test.ts` is listed under 04 and 14; it is owned by 04 (P8) only.
- `tests/awaiting-merge-resume.test.ts` is listed under 18 and 23; it is owned by 18 (P18) only.
- `restartActivity` (08) and `viewer-pending-sends` (17) are not test files, and neither is `blocked-jobs` (23):
  `src/blocked-jobs.ts` exists, `tests/blocked-jobs.test.ts` does not. None of these names is a deletion.
- `tests/script-jobs.test.ts` was in no row. It is owned by 04 (P8): its cases are script-worker lease, spawn-claim
  and restart recovery.

## Exceptions

These 36 baseline files stay as non-e2e checks. The operator kept them by approving the plan ("Pilot, then
continue", ask-0088e0332d00). A behavioral case inside one of them may still move to e2e, but the file and the
contract it holds stay. Also kept, though outside the 400-file count: `scripts/test-file-guard.ts`, every
`tests/golden/` fixture a kept test reads, `evals/corpus.json`, `evals/results/contract.json` and `npm run eval:check`.

- 26 contract, golden and guard files. Contract and golden: `tests/actions-ci-policy.test.ts` (the disallowed forge
  read surface), `tests/ci-wait.test.ts` (worker report-and-stop), `tests/contract.test.ts`,
  `tests/contract-injection.test.ts`, `tests/contracts.test.ts`, `tests/contracts-anchors.test.ts` and
  `tests/contracts-exports.test.ts` (schema, prompt and export consistency, golden compatibility),
  `tests/evals.test.ts` (the offline prompt corpus), `tests/extension-deps.test.ts` and
  `tests/pi-server-dependency.test.ts` (package boundaries), `tests/layout-capture.test.ts`,
  `tests/parent-session.test.ts`, `tests/planner-artifact.test.ts` and `tests/profiles.test.ts` (assembled layout,
  session, role and artifact contracts), `tests/schedule-policy.test.ts` (static authority policy),
  `tests/tool-manifest.test.ts` (installed tool surface), and `tests/viewer-palette.test.ts`, `tests/status.test.ts`,
  `tests/widget.test.ts` and `tests/watch.test.ts` (design and TUI goldens). Guards: `tests/ci-host-tools.test.ts`
  (CI never silently skips treehouse acceptance), `tests/structure.test.ts` (module size and structure), and
  `tests/test-concurrency-bound.test.ts`, `tests/test-file-guard.test.ts`, `tests/test-runner-bounds.test.ts` and
  `tests/timeout-floor.test.ts` (verification integrity).
- 10 security guards, kept as exhaustive local adversarial checks beside the e2e denial cases:
  `tests/worker-credential-guard.test.ts`, `tests/worker-history-guard.test.ts`, `tests/worker-host-guard.test.ts`,
  `tests/worker-merge-guard.test.ts`, `tests/worker-role-tools.test.ts`, `tests/worker-session-policy.test.ts`,
  `tests/operator-tool-guard.test.ts`, `tests/forge-url.test.ts`, `tests/web-access.test.ts`,
  `tests/web-egress.test.ts`.
- 1 host-integration file, added after the 36 above: `tests/pi-hashline-compaction.test.ts`. Reason: host-integration:
  needs the host-installed pi-hashline-edit-pro; self-skips without it. Decision: main session, es-077c7d. Ledger
  rows: [`docs/testing-migration/s25.md`](testing-migration/s25.md#operator-approved-non-e2e-exception).

Pairing, remote authorization and MCP access are not exceptions. They convert, and every negative assertion in them
moves first.

## CI-skipped tests

Every test the main CI test shards skip, with its reason (main run on 4ac2840b). Treehouse-gated tests
(`treehouseAvailable()`) run on CI: `tests/ci-host-tools.test.ts` fails the run without treehouse. No skipped e2e
case is cited as `covered-by` for a deleted baseline file, so none is a coverage gap.

| File | Skipped tests | Reason |
|---|---|---|
| `tests/e2e/installer.test.ts` | the installer sandbox suite | opt-in `CP_INSTALL_E2E=1`; CI's `install sandbox` job runs it |
| `tests/e2e/live.test.ts` | live (a)–(f) and the spend report | `CP_LIVE_TESTS=1`, operator-run real models only |
| `tests/e2e/live-smoke.test.ts` | live smoke m1–m3 | `CP_LIVE_TESTS=1`, operator-run real models only |
| `tests/e2e/questions.test.ts` | the two t31 planner-question cases | always skipped: ask_operator left the planner path (cur.3.1); `tests/e2e/planner-blocked.test.ts` covers the successor |
| `tests/pi-hashline-compaction.test.ts` | manual and threshold compaction, 4 cases | pi-hashline-edit-pro is not installed on CI (host-integration exception above) |
| `tests/web-access.test.ts` | the installed pi-web-access lazy-loader case | pi-web-access is not installed on CI |
| `tests/worker-packages-retained.test.ts` | the really-installed optional package case | neither optional package is installed on CI |

## Scenarios

<!-- manifest:scenarios -->
| ID | E2E file | Test name |
|---|---|---|
<!-- /manifest:scenarios -->

Both run a real CommandPost with continuation on (the in-process host `tests/e2e/mission.test.ts` uses), real
implementer workers and reporter on a treehouse pool, a mock LLM, scratch git, and a scripted `gh` on PATH. The
consumers under test are the CI watch tick and its wake text (`src/ci-watch.ts`), the held-PR continuation's
`cp_integrate` record (`src/integrate-held.ts`, `src/integrate.ts`), and the promote the implementer receives.

## Assertion map

Disposition `mapped` names the scenario that pins the same behaviour at a public consumer. `redundant-unreachable`
means no public consumer can feed the helper that input today. The named scenario pins the consumer-visible
outcome of that path instead (see Method). `unreachable`, with no pinning scenario, blocks the file's deletion.
`retained` means the assertion was moved verbatim into the kept unit file its note names, where it still runs; the
scenario column names the e2e case that pins the reachable outcomes beside it.
`narrowed` names the scenario that pins part of the assertion; its note says `Narrowed:` and names the uncovered part.
Claim count: for each `mapped` row of a deleted file, the static `assert`/`assert.x`/`t.assert.x`/`expect` calls in the
e2e `test(…)` bodies its Scenario names and its `covered-by: file.ts:line` lines land in (each body once, summed over
rows naming the same case) must be at least those in that literal `test("<Assertion>")` body at the file's
pre-deletion revision, unless a note says `Narrowed:`. A new or edited row fails when short. A short case whose rows
are all byte-identical to rows at `CLAIM_SINCE` (the script's pin, `--claim-since <ref>` overrides; unreachable, the
merge-base with origin/main, else the gate is skipped with a WARN) only warns. An unchanged row citing no
`covered-by:` line is legacy format and not counted.
`Narrowed:` exempts a short case because it already names the uncovered part, which a count cannot judge.

<!-- manifest:assertions -->
| Unit file | Assertion | Scenario | Disposition | Note |
|---|---|---|---|---|
<!-- /manifest:assertions -->

### Pending-fix declarations (parked or product-blocked; no deletion credit)

| File | Declaration | Status | Evidence and expected outcome |
|---|---|---|---|
| `tests/integrate.test.ts` | 92 dirty worktree | mapped by S10b | [Current mapping and executed control](testing-migration/s10b.md); original file retired by cp-xwu0 ([S11b](testing-migration/s11b.md)). |
| `tests/ci-watch.test.ts` | 71 distinct watch-failure causes | mapped by S10b | [Current mapping and executed control](testing-migration/s10b.md); real-parent two-cause case passes with #443. |

The checker does not accept `pending-fix` inside its assertion section. This separate ledger records parked or product-blocked items without relabelling them retained or changing the checker; original files and declaration counts remain intact until the required consumer behavior passes.

S06's [declaration control ledger](testing-migration-s06-controls.md) maps each of its 24 mapped declarations to
an executed production mutation and the failing consumer assertion. Twenty-three controls cover those declarations;
the shared deploy control breaks both original throwing-afterRecorded and ledger-refusal contracts. A further
prefix control verifies the reachable part of the retained reference guard.

P3c is an approved partial delivery (ask-c77a4f32b23b): two files deleted, thirteen declarations mapped,
two retained and 128 pending. The five unfinished files are convert-owned by P3c-rest. Reachable gaps need
real-entry assertions and failing controls before retirement; retained cases must name a missing entry point.
A moved unit is `retained`, never removed coverage. Other behavior-05 files remain outside this partial slice.

### P3b review controls reproduced by P3c

Each control was applied alone and restored immediately after its failing run. M1–M3 use
`npm run test:one -- --test-name-pattern='cp_merged records only' tests/e2e/landing-forge-ci.test.ts`;
M4–M6 use `npm run test:one -- --test-name-pattern='cp_merged reads a GitLab' tests/e2e/landing-forge-ci.test.ts`;
L1 uses `npm run test:one -- --test-name-pattern='cp_teardown passes a deleted branch' tests/e2e/landing-forge-ci.test.ts`.
Every run exited 1 with one failing case and no skips; failures below are observed output, not predictions.

| Control | Bug patched back | Observed failure |
|---|---|---|
| M1 | `src/merges.ts` records `head_branch_deleted` as the remote branch's presence, not its absence | receipt tuple: actual `head_branch_deleted: false`, expected `true` |
| M2 | `src/merges.ts` drops the `cp_teardown <job> force` fallback advice from the unprovable refusal | `AssertionError: force stays the exit for the unprovable case`; expected `/cp_teardown <job> force/` |
| M3 | `src/merges.ts`: a missing PR defaults to 77 | expected `/carries no PR receipt/`, actual `could not read PR 77` |
| M4 | `src/merges.ts` records every GitLab merge strategy as unknown, never inferring squash | MR 7 receipt tuple: actual `unknown`, expected `squash` |
| M5 | `src/merges.ts` never marks an existing receipt merged when repairing it | receipt repair tuple: actual `[false,false,'open',1]`, expected `[false,true,'merged',1]` |
| M6 | `src/forges/gitlab.ts` skips the web_url same-project merge request check | expected `/could not read PR .*\(mismatch: /`, actual `merged but names no merge commit` |
| L1 | `src/landing-proof.ts` derives changed paths through `HEAD^`, ignoring the final commit | `post-squash extra commit remains unlanded`: actual `[true,undefined]` (`landed_by_git`), expected `[false,'unpushed']` |

### P3c CI-watch negative controls

Each command uses `npm run test:one -- --test-name-pattern='<pattern>' tests/e2e/landing-*.test.ts`.
Only the stated semantic mutation was present during its failing run; it was restored immediately afterward.
The fixed file passed all 13 cases without skips before these controls. No production mutation is committed.

| Scenario | Pattern | Semantic mutation | Observed failing assertion |
|---|---|---|---|
| 05-8 | CI watch persists arrival | `src/ci-watch.ts`: completed-run identity uses `${run.databaseId}.1` instead of the actual attempt | `a new attempt is a new failure even on the same head`: actual `undefined`, expected truthy |
| 05-9 | operator-forwarded CI | `src/ci-evidence.ts`: disable the current-head mismatch guard | `/superseded head/` fails: tool records forwarded success on `bbbbbbbbbbbb` instead |
| 05-10 | foreign CI stays | `src/foreign-ci-watch.ts`: suppress the moved-head notification guard (NC-34) | tick observation assertion: actual `[]`, expected `['head_moved']`; supersedes the earlier downstream model-selection failure |
| 05-11 | real parent's timer | `src/main-ci.ts`: count all runs without actor or dynamic-event filtering | `own current-tip green clears latch` times out with the red row still present |
| 05-12 | parked PR timer | `src/awaiting-merge.ts`: remove the parked watch's `observeCi` wiring | `parked green through extension timer` times out with no CI row |
| 05-13 | held CI repairs | `src/integrate.ts`: set cumulative prior repair count to zero | `a second red result exhausts the repair allowance`: actual `resolve`, expected `surface` |

These controls prove the named consumer scenarios. The P3c ledger and declaration assessment report the current
mapped, retained and removed counts; proof of a behavior alone does not count a moved unit as deleted.

## Negative controls

A negative control is proven by running it: put the bug back in `src/`, run the scenario's e2e file with
`npm run test:one`, see the named assertion fail, remove the bug and see it pass again. Nothing of that run is committed.

A negative-control row needs only the scenario, the control (the bug patched back, in words) and the failing
assertion: `| ID | Unit file | Scenario | Control | Failing assertion |`. Record no patch, commit sha or hash; the
checker reads an older 8-cell row's Patch cell (a patch id or the control in words) as its control, fails it when
empty, and verifies none of the row's other cells.

<!-- manifest:regressions -->
| ID | Unit file | Scenario | Control | Failing assertion |
|---|---|---|---|---|

<!-- /manifest:regressions -->

## Incoming

Test files added after the baseline, with the PR that owns them.

<!-- manifest:incoming -->
| File | PR | Note |
|---|---|---|
| tests/e2e/wake-ci-promoted.test.ts | cp-fix-promoted-ci-notice-dropped-z1n7 (https://github.com/0xb1ob/picp/pull/473) | S22 fix-job regression: a promoted job's CI notice keeps its promotion note at the provider |
| tests/e2e/mandate-continuity.test.ts | cp-iojy (https://github.com/0xb1ob/picp/pull/504) | Original admission, authenticated confirmation, shared-root successors and PASS-bound handoff |
| tests/e2e/review-policy-escalation.test.ts | cp-fin-promote-haql (https://github.com/0xb1ob/picp/pull/603) | Policy review escalate surfaces one escalation; an operator-quote cp_decide clears that head only, a push voids it |
| tests/e2e/validated-reads.test.ts | cp-lag-f2-zic7 (https://github.com/0xb1ob/picp/pull/602) | F2 perf: unchanged schedule-run and mandate text is validated once; invalid or changed text never skips validation |
| tests/e2e/ci-watch-nongithub.test.ts | cp-ci-watch-nongithub-jt2p (https://github.com/0xb1ob/picp/pull/635) | main, held-PR, foreign-PR and merge-ask gh CI readers skip a non-GitHub project with no forge (one log line, no wake); GitHub projects are still read and wake |
| tests/e2e/worker-isolation.test.ts | cp-issue-576-ycpj (https://github.com/0xb1ob/picp/pull/636) | #576: a worker's memory-capped systemd scope, its unscoped fallback and the detached backend; no viewer outlives a SIGKILLed runner |
| tests/e2e/parent-boot-timeout.test.ts | cp-537-pr4-1e47 (https://github.com/0xb1ob/picp/pull/649) | #537 fix 3: the parent's cold-start get_state budget scales with its session file; the boot phase is logged and a timeout names size and budget |
| tests/e2e/changelog-fold.test.ts | cp-changelog-fragments-jn6t | Infra: `npm run changelog:fold` folds changelog.d fragments in filename order, no-ops on an empty or missing dir, and fails closed on a bad fragment |
| tests/e2e/armed-dispatch-wake.test.ts | cp-issue-647-impl-vqvg (PR URL on the branch) | #647: an armed dispatch dropped at release wakes the parent with ARMED DISPATCH DROPPED and leaves no stub status.json |
| tests/e2e/recent-work.test.ts | cp-recent-work-digest-sb7z (https://github.com/0xb1ob/picp/pull/683) | P1 recent-work digest: cp_job closes reach fresh parent and operator as one bounded digest; malformed envelope, unreadable ledger, overflow and lifecycle refresh |
| tests/e2e/viewer-parent-restart.test.ts | cp-parent-restart-ui-311z (https://github.com/0xb1ob/picp/pull/684) | Restart PR B: dashboard and `cp_parent restart` parent restart, drain-gated by the host (409, pid unchanged), resumed/clean outcome, failed start, host re-check, bounded host request |
| tests/e2e/ledger-history.test.ts | cp-ledger-history-p2-szlx (PR URL on the branch) | P2 job history: `cp_job history`, `/cp-jobs history`, `cp_parent jobs` (no parent running) and `GET /api/jobs/history` agree on ids, order, dates, text and pages; bad queries refuse; list and `/api/jobs` defaults unchanged; missing/corrupt sources are warnings; served Jobs History |
| tests/e2e/project-handoffs.test.ts | cp-project-handoffs-p6-j354 (PR URL on the branch) | P6 project handoffs: notes in all three roots reach fresh parent and operator as per-project pointers (never bodies), `cp_parent jobs show`, `GET /api/handoffs` and Reports › Handoffs; token-boundary near misses, symlink escape, 64 KiB truncation, answer/report joins, detail read gate and missing roots |
| tests/e2e/response-reports.test.ts | cp-22no (https://github.com/0xb1ob/picp/pull/695) | M2 PR1 response reports: 4,000/4,001 code-point threshold, canonical-payload `content_sha256` served by cp-view, retry duplicate/conflict/tamper, restart survival, escaping and http(s)-only evidence links, redaction/secret refusal, size caps, tunnel/viewer/no_url URL, paired-device remote read and revoke |
| tests/e2e/quota-continuation.test.ts | cp-p3-pr2-f9ae (https://github.com/0xb1ob/picp/pull/696); extended by cp-p3-pr4-i3zh (PR URL on the branch) | P3 PR2: durable quota-continuation intents (pending, consumed, cancelled) with a test-only verified adapter; eligibility, variant C policy, restart reconciliation, production refusal and a structural no-harness-import guard. P3 PR4: a live tool child or orphan holds, a close or revoke during the revive cancels, PID reuse and pre-PR3 intents, a deterministic crash hold point, `cp_parent quota` status/policy/cancel over a real parent, and a cancel racing the due pass |
| tests/e2e/answer-migration.test.ts | cp-m2-pr2-fpbd (https://github.com/0xb1ob/picp/pull/697) | M2 PR2 repair: the answers-journal migration on a pre-M2 real-writer fixture: concurrent bridge/parent gates migrate once with no failing loser, millisecond `at`, a mid-migration journal change and archive collision fail closed |
| tests/e2e/ask-evidence.test.ts | cp-p1-pra-wood (PR URL on the branch) | P1 PR A evidence lookup: `cp_parent jobs show` with an evidence selector (no parent) resolves the exact review attempt, finding ordinal and same-head CI run; head-level and legacy CI rows, ambiguous runs, missing/mismatched/oversized/symlinked records unavailable without substitution, cross-job/project and malformed selectors refused, redaction, selector-free show unchanged |
| tests/e2e/operator-model-pick.test.ts | cp-r1-pr5-bvs8 (https://github.com/0xb1ob/picp/pull/705) | R1 D2: the operator's one-job model pick issued by the real cp-bridge (terminal and dashboard), honoured once by dispatch, cp_ask and an armed release; fabricated, missing, edited, old-bridge and parent/worker/main-session sources refused; routing.json untouched; cp-7qic: D2-driver-pick, a `driver` pick through the real `cp_parent model_pick` refuses the parent's relayed words and the operator model's own, the human's words issue one v2 proof |
| tests/e2e/review-guide.test.ts | cp-zk9a (PR URL on the branch) | P2 review guide: `GET /api/job/<id>` and the served job page (phone and desktop) for parked, moved-head, reopened-cycle, delta, equivalent, truncated, prose-only, >10-stop, two-project PR 12 and merged jobs; missing/unreadable/forwarded CI; both With the team links; no write, forge, model or git network call |
| tests/e2e/project-filter-lists.test.ts | cp-m1-pr2-huyq (PR URL on the branch) | M1 PR2 list filter: served `/api/reports`, `/api/decisions`, `/api/overview` project identities (M2 board project first, legacy job-id fallback, Untagged) and the Overview, Decisions, Jobs and Reports filters before counts; global health and badge, Jobs groups (phase tabs until cp-design-pr8-jobs-e4ij), P1/P2 job links, reload/back, Stats/History/Handoffs and excluded routes unchanged; the served Jobs CSS keeps the project select's Project label clipped (never `display:none`) from 1280 px and on a phone and hides unknown one-row heading children (cp-design-cleanup-ccmb); the select sits in the Jobs funnel `.jobs-filter` with its Project label clipped at every width (cp-v2-headers-9esy (PR URL on the branch)) |
| tests/e2e/viewer-m3-transcript.test.ts | cp-zm9f (PR URL on the branch); extended by cp-m3-fidelity-a-shell-n03t (PR URL on the branch), cp-m3-fidelity-b-transcript-8ezl (PR URL on the branch) and cp-m3-fidelity-d-composer-qy2q (PR URL on the branch) | M3 slice 1 dark-only palette: served `:root` design tokens and `color-scheme: dark`, no light block or screen-local palette, Sessions plus the eight other screens' roots, nav owners and section order on phone and desktop; the 720/28/14 px chat column, the steps pill, `#answers` → Reports and no acknowledgement; navigation (cp-dash-nav-simplify-gpkh): Chat, Jobs and More as the primary items on both widths, every More, search and Jobs view (History, Board, Map) and a fresh-loaded job and report lighting its owner, the 900 px switch and no phone-only More row. M3 fidelity slice A (Combine): desktop Chat's one 261 px column (brand, search, navigation, chats, status) with the shell's rail dropped and restored on leaving, 208 px elsewhere, no 281 px column, and the select family only. M3 fidelity slice B: served replies unboxed (transparent, radius 0, padding 0), the neutral `#2a2a2a`/`#ededed` own bubble at 16/16/4, phone reply text 15/23 with only own text at 22, the open run a 2 px rail with 28 px rows, and queued, failed, ask and relay boxes kept; the run opens into that rail on both widths. M3 fidelity slice D: the reply avatar 20 px on both widths and, from 900 px, reply text, runs and rollups 28 px in |
| tests/e2e/viewer-m3-jobs.test.ts | cp-zm9f (PR URL on the branch); extended by cp-dfm-s11-thread-ui-maxm (PR URL on the branch) | M3 slice 2 chat Jobs surfaces: chat-only Ctrl/Cmd+J drawer (no preventDefault elsewhere, Cmd+K kept, one listener after a remount), segments and the M1 hash filter, a picked job embedded with its P2 guide and P1 Ask, Escape and focus return with the draft kept, phone sheet and 900/1280 px CSS; the filter field's one focus ring (its wrapper's --focus border) |
| tests/e2e/viewer-m3-context.test.ts | cp-zm9f (PR URL on the branch); extended by cp-m3-fidelity-d-composer-qy2q (PR URL on the branch); amended by cp-dfm-s11-thread-ui-maxm (PR URL on the branch), cp-2tf2 (PR URL on the branch), cp-design-pr10-phone-list-0ztg (PR URL on the branch) and cp-dock-composer-fix-lca6 (PR URL on the branch) | M3 slice 3 chat context and Conversations: the desktop inspector and phone sheet with the real open ask and the M1 selection's live workers ("not recorded" facts, no thread joins), Answer, Open job, All jobs, the phone Conversations drawer's rows and selection (with the sidebar project rows), Escape and focus return with the draft kept, reset on leaving, phone and 900/1280 px CSS. M3 fidelity slice D: the served ask fill paints only the open-ask card and nothing wears it once the last ask is withdrawn. Apple v2 PR10: the phone bar's back opens the Sessions list (`list=1`) over the same chat (view and selection kept), Operator's href returns to it, and the chat keeps its mount and draft across the round trip; the list's Fleet gives a failed, exited worker (cp-exited-q9zz) no row and counts only its rows. cp-v2-headers-9esy (PR URL on the branch): Conversations is a row of the phone ⊙ sheet (screen 13's bar is ‹ and ⊙ only) and its Escape returns focus to ⊙. Dock collapse (M3-dock-min-persist): a minimized dock stays minimized across reloads, a new ask's id expands it, a withdrawn ask never does |
| tests/e2e/viewer-m3-composer.test.ts | cp-zm9f (PR URL on the branch); extended by cp-m3-fidelity-d-composer-qy2q (PR URL on the branch); extended by cp-dfm-s6-commands-ov63 (PR URL on the branch) | M3 slice 4 composer menu: typed `/` commands (/status editable, /jobs the chat drawer, no /stop or /thread), Enter/Tab/Escape/IME never sending, `@skill` list kept, the touch `/` menu offline with the M1 selection's jobs and the job's own P1 reference (none without a ledger project), an uploaded attachment and the draft kept through /status and a reference, one lookup per double tap and none attached after the menu closed, chip removal keeping text, 44 px CSS, and the context panel closing across 900 px. M3 fidelity slice D: the served menu on the raised surface with 6 px padding (14 px phone sides, at most 534 px from the box's edge on desktop), the composer in the transcript's 720/28/14 px column and the box's 14/12/10/16 padding. Full match S6: /status and /stop prepare a removable command (offline: Submit disabled), the `@ job` and `/ command` chips with no `#`, frame 4/10 CSS (52 px phone rows, 10 px sides, 534 px 36 px desktop rows, 28 px chips), the Jobs group's `@<id>` rows with status and recorded elapsed (none, never 0m, when no dispatch is recorded), and one focus ring (the box's --focus border, no outline on its field) |
| tests/e2e/viewer-full-match-diff.test.ts | cp-dfm-s7-diff-hsbl (PR URL on the branch); amended by cp-viewer-dedupe-transcript-8itu (PR URL on the branch) | Full match S7 recorded diff: `/api/diff?id=` of a real scratch picp clone's recorded base...head (both full shas, provenance, branch, forge Files link; markup as text, a binary file named), an oversized diff truncated at 256 KB, an absent object unavailable with no text; a path, revision, extra or repeated query key refused 400, unsafe or unknown ids 404, POST 405, nothing written; the pane's Diff tab labels both shas, renders lines as text, names binary, truncation and unavailable states, keeps Details and Close usable; the job Transcript's Update block (removed then added, capped with "N more lines") and pi read notices kept out of "Read N lines" (the pane's Log tab was removed) |
| tests/e2e/dashboard-commands.test.ts | cp-dfm-s6-commands-ov63 (PR URL on the branch) | Full match S6 bounded composer commands through the served app and the operator session's real dashboard-control socket: menu browsing, picking and an IME Enter send nothing; one explicit Submit of `/status` (a double click) sends one POST, journals `command: "/status"` as a human message and keeps the text draft; the same client_id again refused 409 with nothing injected; `/stop` without a job blocks Submit, its picked job sends one stop request; typed `/deploy` stays a plain message; unknown command, `/stop` without or with a bad job and `/status` with a job refused 400; a cp-bridge without the command port refuses restart-required and the command, text and Submit stay; a failed handoff's retry goes through once under a fresh id, a lost or unreadable answer's retry keeps the id and is refused as a duplicate with a hint to check the transcript (one injection each); a busy session's queued `/stop` shows as a pending send `/stop @cp-live` with Cancel send only, and Cancel injects nothing |
| tests/e2e/chat-routing.test.ts | cp-chat-cleanup (PR URL on the branch) | Thread/origin removal via `bin/cp-view` HTTP, the real dashboard-control owner, the operator's pi (cp-bridge, fake parent) and a command-post pi parent (mock provider): `/api/threads` 404, thread write route 405, `thread_*` and `sendFrom` unknown ops; a `thread`/`thread_id` send 400, never journaled; an inbox line and a queued journal request with thread keys reload and deliver, as do plain, busy-edited and answer sends, beside a corrupt registry; old ask `source`, outbox and job `origin` read and drop while other unknown fields refuse; delegation kept; jobs get no origin, a stale `source_send_id` refused by `cp_job`, ignored by `cp_pipeline`/`cp_ask`. Replaces four e2e files deleted with src/operator-named-threads.ts, src/dashboard-thread-sends.ts, src/operator-origins.ts and src/job-origins.ts; also gone: two `inbox thread:` cases (dashboard-control-retained) and one origin case (schedule-self-review-retained), all post-baseline, so no Feature-removed row |
| tests/e2e/viewer-project-sidebar.test.ts | cp-2tf2 (PR URL on the branch) | Sidebar project filter through `bin/cp-view`, the operator session's real dashboard-control socket and the served app: All projects then every registered project (sorted, a long name titled in full) as the only filter control, no header dropdown; a row selects exactly the hash filter (rows, pending sends, asks, jobs) keeping `session=`; the draft survives a selection change; new and retried sends carry no `thread`/`thread_id`, even from a stored pending body; no thread chrome, Ctrl+N capture or `/api/threads` request. Layout at 390/1440 px with a long name, drawer included, is the Chrome stage `project-sidebar` |
| tests/e2e/viewer-full-match-status.test.ts | cp-dfm-s5-status-yy1q (PR URL on the branch) | Full match S5 chat status footer: `/api/workspace/status` for one local calendar day (UTC and America/Bogota; rolling 24 h, two days, a UTC day in another zone, missing or bad params refused 400; POST 405; nothing written), the newest recorded quota with an unreported 5h window null, missing observation, worker and reviewer spend and finished counts; the served footer's meters (no bar for an unreported 5h), observation age, today, counts and viewer-only connectivity across local midnight and a stale observation; served 900 px CSS (37 px second row, drawer, pane and Context above it, neutral fill); no footer or request on a phone |
| tests/e2e/worker-prompt-e2.test.ts | cp-sr-c-prompts-6hls (PR URL on the branch) | Self-review C E2: continuation, finalization and first-refusal notes at real implementer/planner input; scripted replay keeps one CI snapshot, unmetered failure logs, report repair, linked-worktree git-path and board brief exceptions |
| tests/e2e/viewer-reports-card-titles.test.ts | cp-reports-card-titles-edoi (PR URL on the branch) | Reports card titles in real headless Chrome (`--stage reports-cards`): at 1440×1000, 1000×800 and 390×844 every Published and Job reports title (300 characters, a bare URL, short) stays inside its card (±1px), at most two line-heights, apart from its date, with a full-title `title`; no sideways page scroll; Jobs rows keep design screen 05's 55 px, running and done (40/36 px until cp-design-pr8-jobs-e4ij). Skipped by name without `/usr/bin/google-chrome`, or whenever `CI` is set (Chrome cannot start as the CI cpci user), so this check runs locally only |
| tests/e2e/viewer-apple-v2-tokens.test.ts | cp-design-pr1-tokens-4v8y (PR URL on the branch) | Apple v2 tokens in real headless Chrome (`--stage apple-v2-tokens`): at 1440×900 and 390×844, dark and light, the chat computes the design's window, text and own-bubble colours (white ink), the `-apple-system` font stack, `color-scheme: light dark` and no sideways scroll. Skipped by name without `/usr/bin/google-chrome`, or whenever `CI` is set, so this check runs locally only |
| tests/e2e/viewer-apple-v2-chat.test.ts | cp-design-pr3-chat-o0p5 (PR URL on the branch) | Apple v2 chat in real headless Chrome (`--stage apple-v2-chat`): at 1440×900 and 390×844, answered and with two asks waiting, the chat computes design screens 01, 02 and 13 (19 px own bubble 76%/80%, 720/32 px column, 22 px avatar or none on a phone, 11 px stamp, 18 px tag, 24 px steps, `From dashboard`, grouped ask rows, amber only while waiting, `Answered` pills, `Nothing needs you` only with none open, the 54 px bar and context ring; on a phone (cp-v2-headers-9esy (PR URL on the branch), X6/X7) the bar is ‹ and ⊙ only around the centred title over `Idle · 36% context`, no live strip), no POST and no sideways scroll with a long question. Skipped by name without `/usr/bin/google-chrome`, or whenever `CI` is set, so this check runs locally only |
| tests/e2e/viewer-apple-v2-shell.test.ts | cp-design-pr2-shell-j5z2 (PR URL on the branch) | Apple v2 shell in real headless Chrome (`--stage apple-v2-shell`): Chat, Jobs (Fleet open) and More at 1440×900 show the 260 px sidebar with no brand, a 30 px search, 30 px nav rows (Operator, Overview, Decisions, Jobs, More), the 18 px amber badge on Operator (none on Jobs, whose read has no awaiting count), Jobs `4 running`, a 24 px group header and the two-line 11 px status foot; Jobs and More at 390×844 keep Chat, Jobs, More with the badge on Chat; no sideways scroll with a long Fleet title and id. Skipped by name without `/usr/bin/google-chrome`, or whenever `CI` is set, so this check runs locally only. `apple-v2-shell-fleet` (linkedom, runs on CI): Fleet on Jobs reads "No jobs in flight", then "In-flight jobs unavailable" after `fleet.json` breaks, and the Operator row draws no subline without an awaiting count |
| tests/e2e/viewer-apple-v2-dock.test.ts | cp-design-pr4-dock-nkl2 (PR URL on the branch) | Apple v2 question dock in real headless Chrome (`--stage apple-v2-dock`): at 1440×900 and 390×844, dark and light, two open asks (one over 180 characters) keep the design's dock card, option, Answer, strip and phone-sheet boxes; the long question clamps; no button off screen, no sideways scroll, no POST. Skipped by name without `/usr/bin/google-chrome`, or whenever `CI` is set, so this check runs locally only |
| tests/e2e/viewer-apple-v2-menu.test.ts | cp-design-pr5-menu-19pi (PR URL on the branch) | Apple v2 Session menu in real headless Chrome (`--stage apple-v2-menu`): real clicks on Chat's ⊙ and Versions at 1440×900 (dark, light) and 390×844 (dark, light) read design screens 03, 10, 20 and 21 — the 292 px popover with 30 px rows or the full-width sheet with 48 px rows in the design order (the phone sheet adds Conversations and Context, cp-v2-headers-9esy (PR URL on the branch)), `Up to date` or `2 need attention`, the ⊙ dot only with attention, one card per outdated page or stale process, Running now Current/Stale/Outdated, Versions as the popover's 404 px second page (cp-versions-panel-fix-kziw: the menu yields, `‹ Session` back) or the sheet's; the stale Operator card hugs its content (≤ 230 px) and, armed at 1440 and 390, its `Tap again to restart · resumes <long file>` ellipsises inside the card with Cancel on its row; a long transcript file id leaves no sideways scroll and nothing outside the viewport; no POST. Skipped by name without `/usr/bin/google-chrome`, or whenever `CI` is set, so this check runs locally only. `apple-v2-menu-versions-card` (linkedom, runs on CI; cp-versions-panel-fix-kziw): a restartable Operator session on an older commit — Versions replaces the menu with a `‹ Session` back, the armed button and Cancel share the card's action row with the full text as `title`, and the served CSS keeps `.session-versions>*` at `flex:none`, wraps the action row and lets the button shrink and ellipsise (each fix reverted fails) |
| tests/e2e/viewer-apple-v2-worker.test.ts | cp-design-pr7-about-k278 (PR URL on the branch) | Apple v2 worker session in real headless Chrome (`--stage apple-v2-worker`): at 1440×900 and 390×844, dark and light, a running worker (short and long title/description) keeps design screens 04 and 16: heading `Running · 14 min · picp`, the brief card clamped to four lines with "Show the full brief", the 320 px About inspector (pill, plan, Details) and its ⓘ toggle, the phone About card and sheet, and the watch bar's "Ask the Operator about this job"; the phone bar is ‹ and ⓘ only around the centred title over `Running · 14 min · picp` (cp-v2-headers-9esy (PR URL on the branch)); no sideways scroll, nothing outside the viewport, no POST. In CI: P19-chat-worker-names (viewer-conversations-p19d) also pins the brief card and the heading `Held · demo` (fleet phase when no run status), and M3-composer-viewport (viewer-m3-composer) pins that an operator chat adds no About 900 px listener. Skipped by name without `/usr/bin/google-chrome`, or whenever `CI` is set, so this check runs locally only |
| tests/e2e/viewer-apple-v2-jobs.test.ts | cp-design-pr8-jobs-e4ij (PR URL on the branch) | Apple v2 Jobs list in real headless Chrome (`--stage apple-v2-jobs`): at 1440×900 and 390×844, dark and light, every group (Running with its slots, Held, With the team, Queued, Done today with its cost, Failed today), two open asks and a long queued job keep design screens 05 and 17's group heads, row heights, list radius, callout, segmented control, search field and 716 px column (cp-v2-headers-9esy (PR URL on the branch): the segmented control centred, title at 280 over a hairline from 260, the 32×30 funnel, no shell bar, status or ⋮; on a phone 🔍, funnel and History as 44 px nav icons over the large title, and a tap on 🔍 opens the 36 px field); the asked job reads Needs answer; Search jobs narrows to one row; no sideways scroll, no phone field under 16 px, no POST. Skipped by name without `/usr/bin/google-chrome`, or whenever `CI` is set, so this check runs locally only |
| tests/e2e/viewer-apple-v2-more.test.ts | cp-design-pr9-more-mx7r (PR URL on the branch) | Apple v2 More in real headless Chrome (`--stage apple-v2-more`): at 1440×900 and 390×844, dark and light, the grouped lists compute design screens 06 and 18 (556/358 px lists, 54/60 px rows, 28 px icon tiles with the design's fixed fills, 58 px inset rule, Overview and Decisions with its count on the phone only, 42×25 px push switch on, accent `Send`, `Updated HH:MM`, the phone's grouped canvas; cp-v2-headers-9esy (PR URL on the branch): no shell bar, status or ⋮, the desktop title at 280 over a hairline from 260, the phone title at 16/38); a long push error wraps with no sideways scroll; no POST. Skipped by name without `/usr/bin/google-chrome`, or whenever `CI` is set, so this check runs locally only |
| tests/e2e/viewer-apple-v2-working.test.ts | cp-design-pr6-working-qer3 (PR URL on the branch) | Apple v2 working block in real headless Chrome (`--stage apple-v2-working`): at 1440×900 and 390×844, steps closed and open, a busy turn after your message computes design screens 11, 12 and 22 — avatar, line, spinner and sub-line sizes, the turn clock, the streaming reply's last line, `4 steps so far` and the 40/70 px rail with a spinning current step — with no composer working line, no duplicate steps pill, no POST and no sideways scroll. Skipped by name without `/usr/bin/google-chrome`, or whenever `CI` is set, so this check runs locally only |
| tests/e2e/viewer-apple-v2-phone-list.test.ts | cp-design-pr10-phone-list-0ztg (PR URL on the branch) | Apple v2 phone Sessions list in real headless Chrome (`--stage apple-v2-phone-list`): at 390×844, dark and light, `#sessions?list=1` computes design screen 15 (32/38 px 700 title, uppercase 13 px sections, 12 px grouped lists on `#000`/`#f2f2f7`, the 60 px Operator card with its 30 px avatar and 18 px ask badge, 48 px project rows with the pick checked, 60 px in-flight Fleet rows, an exited worker left out, with 12 px running rings and a long title clamped to two lines) with the tab bar back; the chat's back, a project pick and the Operator card are real taps; at 1440×900 `list=1` leaves the desktop chat alone; no POST and no sideways scroll. Skipped by name without `/usr/bin/google-chrome`, or whenever `CI` is set, so this check runs locally only |
| tests/e2e/board-url-resolution.test.ts | cp-board-url-proxy-ih94 (PR URL on the branch) | Board links: one resolver for intake's board receipt and `responseReportUrl`: tunnel origin over `viewer.public_url` over a pinned loopback `CP_VIEWER_HOST`, path prefix kept and trailing slashes dropped, delete restores; userinfo, query, fragment, `ftp:` and relative public URLs refused by the settings write. No-address acceptance with a relative link and the artifact_path refusal stay in intake-p9f |
| tests/e2e/native-worker-spike.test.ts | cp-native-n2-claude-sdk-spike-demb (PR URL on the branch) | N2 spike P1/P2: the installed `claude` against the fake model reports once; wrong-job, invalid and conflicting reports refused; credential-copy, merge, out-of-scope and throwing-guard writes denied before they run; host ANTHROPIC_* kept out; observed exit. Skipped by name without `claude` on PATH |
| tests/e2e/native-worker-live-smoke.test.ts | cp-native-n2-claude-sdk-spike-demb (PR URL on the branch) | N2 spike live smoke: one no-tool turn on the installed `claude` with the operator's login; skipped unless `CP_LIVE_TESTS=1` |
| tests/e2e/native-worker-gates.test.ts | cp-cp-native-n3a-claude-gates-jqx4 (PR URL on the branch) | N3a step-2 gates: G1 every Bash write shape (expansions included) into the worktree or elsewhere denied before it runs, read-only commands run; G2 resumed usage counted once, interrupt stops the pending tool; G3 synthetic settings and worktree `.claude` never load, the model sees only picp's tools, an unpassed surface refuses before any tool; R1 no settings env value or secret path reaches the model. Skipped by name without `claude` on PATH |
| tests/e2e/native-worker.test.ts | cp-native-n3b-claude-research-9xo4 (https://github.com/0xb1ob/picp/pull/746) | N3b research wiring P3a–P3j through the real `cp_dispatch`: switch, role, concurrency and drain refusals before spawn; one accepted report, observed-exit teardown with the lease back; measured usage seen by the budget check; pi unchanged (P3e moved to native-worker-followups). Skipped by name without `claude` or treehouse on PATH; the live case needs `CP_LIVE_TESTS=1` |
| tests/e2e/native-worker-followups.test.ts | cp-native-n3c-claude-followups-8dw1 (PR URL on the branch) | N3c follow-ups through the real `cp_send`/`cp_revive`/`cp_teardown`/`cp_dispatch`: F1 idle send resumes the same session, F3 busy send queued with a truthful ack and delivered at turn end, steer refused, F2 revive resumes with picp's prompt and reports once, F4 usage over two resumes counted once and refused by admission at the budget, F5/F6 switch-off and freeze refuse resume and revive before spawn, F7 `continue_failed` refused, F8 gates on in a resumed run, M1 a resume that throws after the `resuming` ack is journaled `native_resume_failed`, F9 queued release runs native and armed release is refused by name, F10 tool-call and wall-clock bounds end a native worker (bounded recovery refused by name), scratch dir removed at teardown. Skipped by name without `claude` or treehouse on PATH |
| tests/e2e/native-routing.test.ts | cp-native-routing-s1-x6cu (PR URL on the branch) | Native routing S1 through the real `cp_dispatch`/`cp_pipeline`/`cp_revive`: a `driver: "claude"` row runs native with its exact model and effort, two concurrent dispatches yield one native, a peer, a plain row and an override stay pi; a row whose CLI is off, missing, too old, denied or full refuses by name and never runs pi (cp-qmry); an explicit driver still refuses; an unknown driver, a non-Claude model and `minimal` refuse with no lease; a started native job keeps its driver on re-dispatch and revive. Skipped by name without `claude` or treehouse on PATH |
| tests/e2e/native-flat-home-resume.test.ts | cp-native-n4l-resume-admission-w589 (PR URL on the branch) | N4l: in a flat home (`.pi-command-post`) a native ship job that reported done, with PR and CI receipts, resumes on the real `cp_send` repair promotion; the worker no longer refuses with "no native fleet record". Skipped by name without `claude` or treehouse on PATH |
| tests/e2e/native-freeze-checkpoint.test.ts | cp-native-freeze-checkpoint-03bx (https://github.com/0xb1ob/picp/pull/805) | J6: a freeze drain checkpoints a busy native implementer (pi still steered) and prints "not checkpointed: <why>" on a refused reply; the real `claude-worker` checkpoint RPC aborts the turn, commits `WIP: freeze checkpoint`, pushes it to the job branch, answers with the head and settles idle; a checkpoint during a pending admission is refused. The worker cases skip by name without `claude` on PATH |
| tests/e2e/native-silent-stop.test.ts | cp-native-silent-stop-doe7 (https://github.com/0xb1ob/picp/pull/803) | Native workers never stop silently: a turn woken by a background task keeps picp's hook, so Read/Grep/Glob of the worktree scratch and the Claude task output succeed and it reports; a Claude Code permission-layer refusal carries picp's `Refused: …` text and is recorded as a denial; an unreported stop with no background task is blocked once by the Stop hook, never twice. Skipped by name without `claude` on PATH |
| tests/e2e/native-artifact-write.test.ts | cp-native-artifact-write-c0tx (PR URL on the branch) | The real `claude-worker` implementer Writes its own `state/artifacts/<job>/report.md` and reports it as `artifact_path`; Writes to another job's artifact dir and to `state/` are refused by name, and the report_result tool names the same path. Skipped by name without `claude` on PATH |
| tests/claude-followup.test.ts | cp-native-n3c-claude-followups-8dw1 (PR URL on the branch) | H1 unit: the native busy-send queue claim keeps a send queued during the admission await for the next turn end, and a refused claim goes back first, once. The race has no deterministic entry point (it sits inside one worker's await), so the queue helpers the worker calls are pinned directly |
| tests/claude-lifecycle.test.ts | cp-native-n4e-settle-limits-huq7 (PR URL on the branch) | N4e unit: native turn classification (reported, settle, turn limit, window/auth/lockdown/other stop) and an idle prompt whose resume admission refuses by name and starts no turn. The native e2e cases need `claude` on PATH and CI skips them, so the lifecycle logic the worker calls is pinned where CI runs |
| tests/claude-usage.test.ts | cp-native-n4k-reviewer-usage-pxzi (PR URL on the branch) | N4k unit: `nativeRunUsage` growth over the baseline, and the streamed estimate for a run stopped before its result: one count per message id, marked estimated at cost 0 with `cost_unknown`, and never counted again by the next resume. The native e2e cases need `claude` on PATH and CI skips them, so the accounting the worker calls is pinned where CI runs |
| tests/claude-ship-policy.test.ts | cp-native-n4c-implementer-tools-hdwi (PR URL on the branch); rewritten by cp-parity-p2-wrpb (PR URL on the branch) | N4c unit coverage of the implementer Bash and Edit/Write guards through the real `preToolUseHook`. WP2: the adversarial table of the native Bash scope (quoting, heredoc bodies, cd tracking, `sh -c`/`$(…)` re-scans, wrappers, link escapes), kept as a security-guard table beside the e2e denials; the product entry point is `tests/e2e/native-worker-parity.test.ts` NP-2a…NP-2g |
| tests/claude-forge-tools.test.ts | cp-native-n4d-forge-tools-xkod (PR URL on the branch) | N4d unit coverage of the implementer forge tools against a temp bare origin and a scripted gh: push lands `origin/<job>`, main/base/force/non-fast-forward refused by name, `pr_create` once, `pr_edit` on another PR refused, `gh_read` redacted and one status snapshot, `git_fetch` outside the worktree refused; ship selection is not yet open, so there is no product entry point |
| tests/claude-spike.test.ts | cp-native-n2-claude-sdk-spike-demb (PR URL on the branch) | N2 spike units CI reaches without `claude`: env allow-list, guard-to-hook deny on throw, version advisory, usage normalization. The driver has no product entry point yet (step 2). WP2 (cp-parity-p2-wrpb): the `readOnlyBashRefusal` declaration is replaced in place by the research-role native Bash scope rows, whose product entry point is `tests/e2e/native-worker-parity.test.ts` NP-2c; `buildChildEnv` adds `GIT_SSH_COMMAND` |
| tests/claude-binary-stub.test.ts | cp-native-n2-claude-sdk-spike-demb (PR URL on the branch) | N2 spike R1-W: every `@anthropic-ai/claude-agent-sdk-<platform>` lock entry is a workspace link to a `package.json`-only stub whose version equals the SDK's pinned optional version (structural lock check, no entry point) |
| tests/e2e/settings-live-apply.test.ts | cp-settings-model-apply-s1-ilea (PR URL on the branch) | Settings live apply slice 1 through `POST /api/settings/apply` and a real parent host on the mock provider: an explicit start model runs over the saved one and the start file applies nothing; an idle parent switches within the 5 s tick; a busy turn ends on the old model with a `queued` row served by `GET /api/settings`, then the next turn runs on the new one; two writes in one turn apply once with the last value; a revert cancels; a model pi rejects leaves a `failed` row, one error relay and the old model running; a thinking change lands in the session file. Parent and host pids never change and no drain is asked for. Slice 2 (cp-settings-model-apply-s2-n7d3) adds a real operator session (cp-bridge in a pi RPC child): a launch thinking that differs from the saved one loses at session start; O1-O5 mirror the parent; no auth fails with the old model running; one write switches both sessions and each keeps the saved thinking after its model switch; an unreadable `data/parent.json` relays once across ticks; a resume with no `--model` keeps the switched model |
| tests/e2e/native-parent.test.ts | cp-native-parent-spawn-seam-p3rm (PR URL on the branch) | Claude CLI parent S1a through the real `CpBridge.start` and operator `cp_parent start`: `data/parent.json` `driver: "claude"` spawns `process.execPath src/drivers/claude-parent.ts` with its own argv (no `--mode rpc`), a 0600 system-prompt file, and the entry's `get_state` answers the boot with no model call; the default driver starts pi with today's argv; a non-Claude model or unknown driver refuses before spawn; `cp_parent start` takes an `anthropic/claude-*` model on driver claude without the pi probe. S1c (cp-native-parent-entry-ekr1): a refused start leaves no options, session or outbox; `cp_parent model` skips the probe on driver claude; with `claude` and treehouse on PATH (CI skips these), the POC P1–P6 against the claude mock provider (lock, a send that dispatches a script job over the `cp` MCP server, the envelope wake with `cp_escalate` details relayed, a SIGTERM relaunch resuming the recorded session where operator sends and `[fleet wake-up]` messages stay apart, stop), `get_entries` re-delivering an injected send once after a kill mid-turn, and a failed claude turn as `turn_failed` with the parent still usable |
| tests/e2e/native-parent-s2b.test.ts | cp-native-parent-commands-rirr (https://github.com/0xb1ob/picp/pull/825) | Claude CLI parent S2b through the real `CpBridge.start` (native spawn) and the claude mock provider, with tests/fixtures/fake-claude.ts as the CLI on CI (no `claude`, no login, no network; `CP_E2E_REAL_CLAUDE=1` uses the installed one; native-parent.test.ts now runs the same way, no longer skipped without `claude`): `/doctor`, `/cp-version`, `/cp-quota`, `/cp-drain` answered in the entry with no model call; a mid-turn send joining after the tool batch, else in the CLI's queued turn, landing once; a SIGKILL mid-turn whose orphaned claude child the relaunch kills, resuming the same session; `RELAUNCH_FAIL_CAP` failed turns stopping the parent; `stop({discardPending})` dropping a queued send; `abort` as Query.interrupt() while fake-claude holds an allowed cp_next before it runs (`FAKE_CLAUDE_HOLD_AFTER_ALLOW`, with `FAKE_CLAUDE_NO_TOOL_META` forcing the per-name id fallback), the next cp_next reporting its own tool_use id (abort uses the bridge's spawn seam through `WorkerProcess`, since no bridge op sends `abort`); a `set_model` switch surviving a SIGKILL and relaunch on the same `--model` while a new `--model` wins and a later relaunch on the first `--model` never brings the stale switch back (#826 review); session_start's wake-up and answered outbox drains, the cp-recovery notice and the schedule catch-up tick |
| tests/e2e/loop-stall.test.ts | cp-parent-loop-stall-9cfm (PR URL on the branch) | F4: a real parent on the mock provider runs a deliberately slow sync tool (`tests/fixtures/slow-sync-tool.ts`); `state/daemon.log` gets a `loop_stall` line naming `tool:slow_sync_probe` with a delay of at least 5 s. Structural case: `nativeSelectionRefusal` with a stub `claude` resolves no Agent SDK or claude-spike module (its load stalled the parent 13–16 s) |
| tests/e2e/ci-watch-startup-lag.test.ts | cp-parent-startup-stall-4gkc (PR URL on the branch) | Parent start stall: a real parent on the mock provider starts over 40 held GitHub PRs with green CI (fake gh, node git shim); one coalesced cp-ci wake names all 40 facts and the worst event-loop lag from session start (`tests/fixtures/loop-lag-probe.ts`) stays under 2 s. Negative control: re-reading origin with a sync git per call lags 3.98 s and fails |
| tests/e2e/native-parent-lifecycle.test.ts | cp-native-parent-lifecycle-l23q (PR URL on the branch) | Claude CLI parent S2a through the real `CpBridge` and `src/drivers/claude-parent.ts` with `tests/fixtures/fake-claude.ts` as `claude` on PATH and the claude mock provider (runs on CI, no installed Claude Code): `compact` runs `/compact` with the bridge's instructions and answers `tokensBefore`/`estimatedTokensAfter`, `get_session_stats` reports that reading after a stop and start before any turn, and the resumed history is the summary; `rotate` archives the record, keeps the lock across the extension's shutdown/start, and the next turn is a fresh session with the edited standing orders; `cp_parent model` and a Settings thinking change apply on the next turn, a non-Claude model and `minimal` are refused by name with the old values kept, `off` disables thinking |
| tests/e2e/settings-drivers.test.ts | cp-settings-cli-model-effort-uqc1 (PR URL on the branch) | Settings CLI switches through `bin/cp-view`'s settings routes, the served Settings page and the operator session's real dashboard-control server and settings ports (`pi --list-models` stubbed): the Workers CLI on native narrows every row's model list to Claude models and its effort list to the Claude driver's levels, names the rows that need a new model or effort and keeps Save off until each is valid, then writes every row's `driver` and the three `data/native.json` switches with fallbacks kept, and pi undoes both; the Parent CLI narrows the parent pickers, writes `data/parent.json` `driver`, answers `restart: "parent"` (dry run too) and restarts only through the drain-gated parent-restart route on request; native beside an openai model is refused 400 before any write, parent and worker row alike; restore puts rows, switches and the parent back on pi. O3 NO-10 (cp-operator-claude-o3-7zbo): the Operator CLI labels "Claude CLI", narrows the operator pickers, writes `data/operator.json` `driver`, answers `restart: "operator"` and offers Restart session without pressing it; an openai operator model under it is a 400 with nothing written; restore deletes the key. Mixed worker CLIs PR2 (cp-mixed-clis-pr2-settings-i949): the Workers CLI select is replaced by Worker CLIs checkboxes (`workers.clis`), each rule's CLI is Auto or a pin, Auto rules' pickers union the checked CLIs' models, and unchecking a CLI a rule needs is a 400 naming each rule with nothing written (the page names them and keeps Save off) |
| tests/claude-host-ports.test.ts | cp-operator-claude-o1-hdpw (PR URL on the branch) | Claude CLI operator O1 unit: each optional `HostPorts` member given surfaces as its pi API or ctx member (a live `ctx.model`, a Claude-only `modelRegistry.find`), and with none given the host keeps the parent's headless values. Only the O2 operator entry will pass these ports, so no product entry point reaches them yet; the parent's path is pinned by native-parent*.test.ts |
| tests/e2e/settings-models.test.ts | cp-settings-models-async-0blw (PR URL on the branch) | Settings model list on its own read through `bin/cp-view`'s real `/api/settings` and `/api/settings/models` routes, the served Settings page and the operator session's real dashboard-control server and settings ports, with a `pi` stub on PATH that holds, fails or changes its list: the Settings payload answers with no model field while the listing is held and only the picker sections say loading; the list fills in later with no reload and the draft kept; Refresh runs pi once more and offers a newly added model to both CLIs; a failing list notes each picker section with Retry while another section still saves; a saved model pi no longer lists stays as "(not in pi's list)" and in its owner file |
| tests/e2e/native-operator.test.ts | cp-operator-claude-o2-s4wz (PR URL on the branch) | Claude CLI operator O2 through the real `runOperator`, `src/drivers/claude-operator.ts` with `tests/fixtures/fake-claude.ts` as `claude` on PATH, the claude mock provider, the operator's dashboard control and a real viewer: NO-1 dashboard send, transcript and context ring from the native log (plus a pi request-size diagnostic); NO-2 relay outbox delivery and acks; NO-3 guards; NO-4 Stop-hook ask nudge; NO-5 `model_pick`; NO-6 image blocks; NO-3/NO-4/NO-6 each with a negative control. O3 (cp-operator-claude-o3-7zbo): NO-7 Restart session resumes the same claude session and Restart clean starts a new record, and a marker the Claude CLI wrote relaunches pi with no `--session` once the driver is pi (a driverless marker still resumes, the negative control); NO-8 the threshold request's `self_compact` runs `/compact` carrying the newest handoff file; NO-9 a Settings model change reaches the next turn's model call, a non-Claude model is refused 400 with nothing written. Quiet relays (cp-quiet-relay-impl-annw): NO-QR5 the kill switch read at delivery: off, an informational-only and then a routine-only batch each trigger; on, they start no turn; NO-16 the dashboard status names a running Bash and drops it at the tool's result (fails on base) |
| tests/e2e/native-worker-parity.test.ts | cp-parity-p0-i7sc (PR URL on the branch) | Claude/pi worker parity WP0 through the real `cp_dispatch` of a pi parent, `tests/fixtures/fake-claude.ts` as `claude` on CI (`CP_E2E_REAL_CLAUDE=1` uses the installed one) and `tests/harness/native-worker.ts`: NP-0a a native research job reports and tears down; NP-0b secret paths and env dumps denied, report accepted; NP-0c implementer Write/Bash outside the worktree, a symlink escape and `.git` denied, an in-worktree Edit lands; NP-0d Bash and `git_push` pushes to main/other/forced refused, only `refs/heads/<job>` moves, no `GH_*`/`SSH_AUTH_SOCK`/`CP_HOME` in the CLI child's env; NP-0e `exclude_paths` hold for Edit/Write. Negative control: `worktreePathRefusal` returning undefined fails NP-0c and NP-0e on "file exists". Extended by cp-parity-p2-wrpb (PR URL on the branch): NP-1c a second CI-status read through `api …/actions/runs` or `pr view --json statusCheckRollup` refused before gh runs; NP-2a an implementer runs make, python3, node -e, tee, a glob, cd and a heredoc commit; NP-2b a headless screenshot (stub chromium) lands in the implementer's worktree and the planner's artifact dir; NP-2c a planner runs node and curl, its worktree writes and `git add` are refused and teardown passes; NP-2d every literal push shape refused, origin refs unchanged; NP-2e pi's pattern guards answer first; NP-2f secret glob, `env`, the provider token and `declare -p` refused, no secret reaches the model; NP-2g Bash honours `exclude_paths` |
| tests/e2e/native-worker-tools.test.ts | cp-parity-p4b-l2jh (https://github.com/0xb1ob/picp/pull/844) | Claude/pi worker parity WP4 through the real `cp_dispatch` of a pi parent (and, for the reviewer, the real quality pass), `tests/fixtures/fake-claude.ts` as `claude` on CI and `tests/harness/native-worker.ts` with a loopback web server as the external service: NP-4a a native planner's `WebFetch` returns the page and `WebSearch` the fake's results, lockdown `ok`; NP-4b `WebFetch` URLs carrying `.pi-command-post`, a job path or a GitHub token shape and a `WebSearch` naming the worktree are refused in `webEgressRefusal`'s wording and the web server logs none; NP-4c an implementer and a gate reviewer are offered no web tool, a `qa` job both. Negative control: removing the `webEgressRefusal` guard fails NP-4b on the web server's request log. WP5 (cp-parity-p5-jet6) with `tests/fixtures/mcp-probe-server.mjs` as the user's stdio MCP server in the agent dir's `mcp.json`: NP-5a an implementer, a planner and a gate reviewer are offered every `mcp__probe__*` tool and no `mcp__off__*` (`enabled: false`), `read_thing` runs on the server, a `toolExposure`-hidden tool is refused, lockdown `ok`; NP-5b a user server named `picp` is skipped with one line (stderr and a `native_mcp_skipped` run event) and picp's own `report_result` lands; NP-5c (A9) with web and the user server optional, an init listing an extra tool, MCP server and plugin is refused by the lockdown (`tools 1, mcpServers 1, plugins 1`) before any tool runs and the job fails `spawn_failed`. Negative control: `optionalServers: []` fails NP-5a on the lockdown refusal |
| tests/e2e/codex-worker-spike.test.ts | cp-codex-c0-opus-bt34 (PR URL on the branch) | C0 Codex spike CX-0a…0h through runCodexSpike on fake-codex: report once and wrong-job refused; denied commands at the hook and approval layers; hook kill, timeout and missing socket; untrusted hook; extra surface; usage once across resume; no process after stop; SIGTERM is a stop; CX-0i the scope kill ends a command listed with no osPid on a stop, an own exit and a SIGKILLed driver (fake `systemd-run`, negative control: no `cgroup.kill` write fails it); CX-0j no user scope refuses before any app-server. No product entry point selects codex before C1; CX-3f (C3) the steer handle is gone after an aborted, a SIGTERMed and a hook-killed turn (negative control: no `delete control.steer` fails it) |
| tests/e2e/codex-worker-live-smoke.test.ts | cp-codex-c0-opus-bt34 (PR URL on the branch) | C0 Codex live smoke and kill-criteria probes on the installed codex and the operator's login, in fresh scratch dirs; skipped unless CP_LIVE_TESTS=1 |
| tests/e2e/codex-worker.test.ts | cp-9e61 (PR URL on the branch) | C1b Codex research wiring through the real `cp_dispatch` of a pi parent with fake-codex and the fake `systemd-run` at the boundary (`tests/harness/codex-worker.ts`): CX-1a report once, tokens at an unknown cost, Log, teardown deletes the thread; CX-1b switch, rows, fallbacks and the driver lock; CX-1c blocked calls as tool pairs; CX-1e per-driver slots; CX-1f a SIGKILLed worker leaves nothing; CX-1g/1h/1q named stops; CX-1i replaced in C2 (cp-67tg) by CX-2a, the send resumes, and CX-2c, the revive resumes; CX-1j a grant's token cap pauses at $0; CX-1n sub-agents; CX-1o the memory cap on every scope; the T-row: with codex off nothing persisted takes a codex value; CX-off-2 a hand-written codex row while off routes pi and persists no codex driver value (cp-67tg) |
| tests/e2e/codex-worker-followups.test.ts | cp-67tg (PR URL on the branch) | C2/C2b Codex follow-ups through the real `cp_dispatch`, `cp_send`, `cp_revive` and `cp_teardown` of a pi parent with fake-codex and the fake `systemd-run`: CX-2a an idle send resumes the thread, tokens counted once, refused with the switch off; CX-2b a busy follow-up delivered once; CX-2c a parent close leaves no process and the revive resumes the thread; CX-2d an unreported clean turn settles and the nudge resumes it; CX-2e bounded recovery revives a SIGKILLed worker; CX-2f a steer acked by turn/steer; CX-2g a refused steer queues; CX-2h a steer after the report is refused and auto queues |
| tests/e2e/codex-worker-usage.test.ts | cp-8j75 (PR URL on the branch) | C3 Codex usage and availability through the real `cp_dispatch`, `cp_send`, `cp_revive` and `cp_teardown` of a pi parent with fake-codex and the fake `systemd-run`: CX-3a completed, failed and interrupted turns measured at cost 0; CX-3b a SIGKILLed turn counted once by the revive; CX-3c no token update is `usage_unavailable`; CX-3d a `usageLimitExceeded` turn fails as `provider_limit`, is not revived, and the codex snapshot routes a row to pi and refuses an explicit dispatch and a revive until its reset; CX-3d2 a reached type on a completed turn blocks until the switch is rewritten; CX-3e codex off mid-turn and on again counts that turn once (negative control: the C2 `&& persistTotals()` gives 1210 against 770) |
| tests/e2e/codex-worker-tools.test.ts | cp-gpjs (PR URL on the branch) | C5 Codex planner tool parity through the real `cp_dispatch`, `cp_send` and `cp_teardown` of a pi parent with fake-codex and the fake `systemd-run`: CX-5a `gh_read` reads, `-R` and Bash `gh` refused, a dead hook reaches no gh; CX-5b the operator's MCP server through the thread config, a hidden tool refused, disabled and badly named servers skipped; CX-5c a dead hook declines every MCP tool approval (negative control: no `default_tools_approval_mode` fails it); CX-5d a per-job SKILL.md read inside the kernel profile (negative control: no skill roots); CX-5e the WP3 env in the app-server and shell, no credential (negative control: `inherit="core"`); CX-5f a thread-scoped stray server refused before any turn (negative control: lockdown ignores the thread list); CX-5g a tool call completed with no accepted approval kills the run; CX-5h a resume keeps its servers (negative control: config on `thread/start` only); CX-5i the `ops` profile is ineligible and falls back to pi (negative control: no profile check); CX-8e (C8) read roots never reach a planner |
| tests/e2e/codex-reviewer.test.ts | cp-3vnt (PR URL on the branch) | C6 Codex gate-reviewer through the real `cp_review` and `cp_gate` of a pi parent with fake-codex and the fake `systemd-run`: CX-6a pi's `verdict.json` through `report_verdict`, the thread deleted, switch off runs pi; CX-6b no shell (unsupported, read back on refused, a kept shell runs nothing); CX-6c packet-only reads, a dead hook, and (run core: no public entry plants a link) a symlink never followed; CX-6d switches off persist no codex value; CX-6e/T8 reviews that find the codex slot full queue FIFO "waiting for Codex CLI capacity" and run on codex when it frees, never pi (cp-7qic); CX-6f a quality voter that lost the codex slot votes on pi; CX-6g `cp_gate` on codex; CX-8i (C8) the reviewer's `routing_resolved` driver fields and the class-keyed guard |
| tests/e2e/codex-ship.test.ts | cp-c7b-codex-ship-jcyu (PR URL on the branch) | C7b Codex ship jobs through the real `cp_dispatch`, `cp_send`, `cp_revive`, `cp_teardown` and `/cp-drain freeze` of a pi parent with fake-codex, the fake `systemd-run` and the scripted forge `gh`: CX-7a commit, push of the job branch only, draft PR, head_sha, hooks off, teardown; CX-7b forbidden writes, shell git and gh, out-of-scope `git_push` and the `git_merge` ref allow-list refused; CX-7c a dead hook leaves one worktree file and runs no picp tool, and the revive names that dirt first (C1); CX-7d every patch declined; CX-7e the staged-path gate; CX-7f the freeze checkpoint; CX-7g a moved worktree's fresh thread; CX-7h a resumed merge of the base; CX-7i shipped off; CX-7j local delivery; CX-7k the profile read-back; CX-7l read roots; CX-7n a freeze after a C1 revive leaves the named dirt uncommitted and a local checkpoint pushes nothing; CX-7m (unit: no entry point leases a symlinked worktree) the profile's realpath; CX-8a (C8) a `git status` failure refuses the revive; CX-8b a `continue_failed` revive names 3,001 paths by file and the freeze commits none; CX-8c a malformed list answers the checkpoint with an error; cp-1nrn: CX-7a and CX-7j also pin `issue_comment` (and, on `pr`, `pr_review_reply` and `pr_thread_resolve`) in the declared tools |
| tests/e2e/codex-doctor.test.ts | cp-c8b-settings-doctor-zhxw (PR URL on the branch) | C8 `/doctor` Codex lines (CX-8d) through `/doctor --json` in real pi parents with fake-codex and the fake `systemd-run` first on PATH, then a PATH with no `codex`: containment, version floor, sign-in and a codex row whose class switch is off, each with its fix; `ok` while unused, `warn` once used, never `error`; only `--version` and `login status` reach the CLI and the Codex home is unchanged |
| tests/e2e/viewer-cli-driver.test.ts | cp-cli-driver-badges-goos (https://github.com/0xb1ob/picp/pull/867) | Recorded CLI badges through the real `bin/cp-view` and the served app with fixture state: Job detail shows (the Jobs list too until cp-design-pr8-jobs-e4ij dropped its Model column) each worker's and planner's fleet `worker.driver` (pi when absent, Claude CLI, Codex CLI, unknown with no worker) and the Review fact the review run's `routing_resolved` driver (unknown with no run log); the Sessions headers show the operator's shown session file (an older `?session=` file keeps its own CLI, an empty file is unknown), the parent's `cp-parent-control.json` file (unknown when none is named) and a codex worker |
| tests/e2e/viewer-sidebar-resize.test.ts | cp-resizable-sidebar-ayrl (https://github.com/0xb1ob/picp/pull/865) | Resizable desktop sidebar through `bin/cp-view` and the served app: drag, reload, 180–480 px clamp, keyboard steps, double-click reset, invalid stored widths, a plain click storing nothing, and the Chats column on the shared width |
| tests/e2e/driver-hard-constraint.test.ts | cp-qmry (https://github.com/0xb1ob/picp/pull/869) | The configured CLI binds, through the real `cp_dispatch` of a pi parent with fake-codex: T1 a full codex queues the next row-routed job "waiting for Codex CLI capacity" and starts it on codex (fails on base); T4 a parent's driver pi, a v1 model-only pick and a pi model refuse, the human's v2 driver pick runs pi, recorded; cp-7qic (wait queue): T5a a dead codex job's revive (bounded recovery and `cp_revive`) waits with no attempt spent and revives on codex, T5b a `cp_send` waits and is delivered on codex, T6 a pipeline advance whose codex implementer finds the slot full waits and dispatches on codex; cp-wait-queue-e2e-v2zt: R3-quality a quality panel start on a full codex queues as kind `quality` and its voter votes on codex via `nativeReplay` (fails without QualityPass's wait: a `pipeline-advance` queues), R3-recovery-gate `cp_gate` with `recovery_attempt_id` on a full codex queues as kind `gate` through `orWait` and its replay re-reads and claims the attempt through `recoveryGateRequest` (fails without `orWait`, and with a replay that drops the attempt); cp-1nrn adds T9c (a held codex author lends its slot to its own codex reviewer; a send waits for the verdict, an unrelated codex job keeps waiting), CX-qmry-refusals (no codex on PATH and a signed-out codex refuse by name, never pi) and T7-codex (cp_pipeline start on a codex planner row refuses its planner by name: never queued, never pi) |
| tests/e2e/driver-hard-constraint-claude.test.ts | cp-qmry (https://github.com/0xb1ob/picp/pull/869) | The reported bug with a fake `claude` shim on PATH and Workers CLI = claude via the settings writer: a full Claude CLI queues the next job and never runs pi (fails on base); unavailable CLI, auth failure, spent window and a model-only switch refuse by name; a dashboard (dc-) driver pick switches only that job, recorded with its id; parent and main-session picks refuse; cp-7qic: T7 `cp_pipeline start` queues its claude planner; T9/T10/T11 on fake-claude, a held author lends its slot to its own reviewer (verdict lands), a send to it waits for the verdict and is delivered on claude, an unrelated job waits until the author re-reports and is idle, then starts on claude by releasing it (PR-B, a 1 s backstop tick); cp-wait-queue-e2e-v2zt: R2-fetch a pipeline planner started with `fetch:false` on a full Claude CLI queues with `fetch: false` in its dispatch-queue entry and starts on claude with no preflight `git fetch` (fails without the carry at pipeline enqueue or in `toDispatchRequest`). Mixed worker CLIs PR2: the home is seeded with pi and the Claude CLI checked and the rule pinned to the Claude CLI, so saturation also pins A9 (a pin never crosses CLIs with pi checked) |
| tests/e2e/native-forge-parity.test.ts | cp-3lf5 (PR URL on the branch) | G1–G4 native GitHub parity: owner-scoped planner reads, issue comment, review reply/resolve, planner fetch |
| tests/e2e/native-commit-signing.test.ts | cp-uf5p (PR URL on the branch) | Claude CLI worker commit signing: SG-1 signed Bash commit and key reads refused best effort, SG-2 a non-signing host unchanged, SG-3 an unreachable key fails by name, SG-4 the checkpoint signed or failing by name, SG-5 a repo-local opt-out wins, SG-6 an agent-held key through picp's signer |
| tests/e2e/codex-commit-signing.test.ts | cp-uf5p (PR URL on the branch) | Codex worker commit signing: CS-1 signed git_commit and checkpoint, CS-2 a non-signing host leaves gitEnv unchanged, CS-3 an unreachable key fails git_commit by name, CS-4 an agent key signs through picp's signer while the Codex shell env gets no SSH_AUTH_SOCK or GNUPGHOME and a shell read of the key is refused |
| tests/e2e/doctor-commit-signing.test.ts | cp-uf5p (PR URL on the branch) | DS-1 /doctor signing.pi/claude/codex: unsigned, signed with the reachable-key warn, failing with the fix |
| tests/e2e/codex-forge-parity.test.ts | cp-1nrn (PR URL on the branch) | WP8 GitHub parity on the Codex CLI through the real `cp_dispatch`, `cp_send`, `/cp-drain freeze` and `cp_teardown` of a pi parent with fake-codex, the fake `systemd-run` and a scripted gh: CXF-1 a granted codex planner reads its owners' repos while an implementer and an ungranted planner are refused; CXF-1b an invalid gh-read.json fails the planner before any app-server; CXF-2 issue comment, review reply and resolve on the job's own PR and named issues only; CXF-3 planner git_fetch in its worktree only; CXF-4 git_push and the freeze checkpoint name workflow_scope_missing (CXF-1…3 fail on base) |
| tests/e2e/native-held-repair.test.ts | cp-native-prompt-prc-homa (https://github.com/0xb1ob/picp/pull/893) | PR-C held-PR CI repair of a Claude CLI author through the real CommandPost (continuation on, CI watch tick) with fake-claude and a scripted gh: C1 an idle author gets a delivered, resuming repair prompt and a new generation; C2 a repair decided mid-turn and delivered after the turn settles (a `claude --version` gate on the parent PATH) starts a new turn, never refused as an idle follow_up (fails on base); C3 a repair while the author's reviewer borrows its slot queues and lands after the verdict. Skipped by name without treehouse on PATH |
| tests/e2e/native-slot-park.test.ts | cp-native-park-prb-7m18 (PR URL on the branch) | PR-B native slot park at max_concurrent 1 through the real CommandPost with fake-claude, a scripted gh and a pi mock reviewer: B1–B3 a fresh claude dispatch releases the held idle author (held_released `native slot`, phase, lease, worktree, branch, session and scratch kept, exit stamped) and a cp_send waits for the CLI, then restores it on its session with a new generation; C4 CI repair, review revise and conflict repair each restore a released author; a lifted hold merges without the worker; a spent mandate refuses the restoring operator send and the continuation's CI repair (HELD PR STOPPED names it held and released), the job stays held and released; B5 the restart recovery notice marks it released; B4 a busy, slot-lending, unreadable-session, mid-send (a parent-PATH `claude --version` gate holds the send at its admission) or resolve-pending (a queued repair behind the borrowing reviewer, replay off via `holdsParentLock`) author is never released (the last four each fail without their guard). Skipped by name without treehouse on PATH |
| tests/e2e/viewer-fleet-groups.test.ts | cp-l8xg (PR URL on the branch) | Fleet groups in the Chats sidebar through bin/cp-view with a pinned clock: FG-1 group order/counts/membership on desktop and the phone drawer, /api/sessions fleet_group and done_workers, a parked job's `next: wait` record kept Waiting for team, 1 h operator holds over `wait`/`review` read `held by operator`, an escalation `awaiting operator`, team rows listed first; FG-2 one row per stuck rule with its reason; FG-3 collapse, Done collapsed by default, persistence, selected group forced open; FG-4 threshold boundaries; FG-5 300 parked jobs render no collapsed rows; FG-6 malformed files never crash and never guess |
| tests/e2e/operator-send-wait.test.ts | cp-operator-ux-one-pr-osjw (https://github.com/0xb1ob/picp/pull/952) | `cp_parent send wait_s` through the real operator pi session, cp-bridge and the fake parent: P9h-send-wait `wait_s: 0` returns `receipt: injected`/`pending` while the parent's turn runs and stamps `short_wait`; a send without `wait_s` returns its reply inline and carries no `short_wait`; the held reply arrives once as a send relay and is observed |
| tests/e2e/provider-cli.test.ts | cp-cli-follows-provider-22tk (https://github.com/0xb1ob/picp/pull/910) | The worker CLI follows the model's provider through the real `cp_dispatch` of a pi parent with fake-codex and fake-claude at the boundary: PC-1 with pi unchecked an openai Auto row runs local and board research on codex, the board reports and publishes, a full codex refuses by name; PC-2 an anthropic Auto row runs on claude; PC-3 the real `cp_parent model_pick` over a snapshot with two OpenAI astras, two mini variants and an Anthropic astra: "codex astra extra high" and "codex astra extra high for 2 jobs" pick the newest bare astra at xhigh and each runs on codex, "astra 6.2" and "6.2 astra" pick 6.2, "gpt-6 astra" the older astra, "astra mini" the mini, cross-provider "use astra" refuses listing its candidates, "opus max" picks opus at max, "max" names no model, "astra 7" (a version no candidate has) refuses listing its candidates, and "PR 910 on astra" (the Anthropic astra gone) picks the astra |
| tests/e2e/implementer-exclusions.test.ts | cp-workflows-guard-adqh (https://github.com/0xb1ob/picp/pull/912) | EX-1a/b: through the real `cp_dispatch` with fake-claude, a native implementer binds the home default and only its own covering grant: .github/workflows/ is writable when its grant omits it (another job's live grant listing it does not taint it; fails on base) and refused as an excluded path when its grant lists it |
| tests/e2e/apply-patch-tool.test.ts | cp-pi-apply-patch-tool-y5vp (https://github.com/0xb1ob/picp/pull/922) | The pi implementer's apply_patch tool through the real `cp_dispatch` of a pi worker on the mock provider: add/update/delete, all-or-nothing rollback on a bad hunk or a publish-time failure, write-scope and exclude_paths refusals (named paths and scratch names), modes, groups, BOM, hard links and scratch-name ownership |
| tests/e2e/operator-quiet-relay.test.ts | cp-quiet-relay-impl-annw (PR URL on the branch) | Quiet relays through a fake-parent host, the real cp-bridge producer, a real operator pi on the mock provider and `bin/cp-view`: QR-1 a three-project batch wakes the operator once with the escalation, headers by producing job, all three relays in Activity; QR-2/QR-4 routine wakes and a delegated ruling start no turn, "Where are we?" answers in three sections; QR-3 an aged first escalation triggers, exact `NO-NEWS` is never nudged and hides in Activity, `NO-NEWS cp-b1 …` is; QR-1 runs a real mock-provider parent (AnsweredOutbox answers and a real `cp_escalate`); QR-5 informational-only and routine batches both trigger once the kill switch is off; QR-6 across a restart an escalation refresh is quiet only after an ack recorded its own question entering context; a discard-only, an acked verification-error or an emitted-but-unacked predecessor triggers |
| tests/relay-routine.test.ts | cp-quiet-relay-impl-annw (PR URL on the branch) | Unit: the required pure-function table (plan addendum) for `routineClass`, the `routineWake` wrapper and `routineRelay`; the e2e QR cases pin the consumer outcome |
| tests/e2e/sibling-checkouts.test.ts | cp-sibling-readonly-impl-j24s (https://github.com/0xb1ob/picp/pull/940) | Read-only sibling snapshots for research jobs under a multi-project grant through the real `cp_dispatch`, `cp_revive`, `cp_send` and `cp_teardown` of a pi parent: SIB-1 readable, unnamed absent, push reaches nothing, secrets and links (BOM twin included) scrubbed, skips logged, teardown; SIB-1b protected repos by normalized URL; SIB-2 single-project and ship unchanged; SIB-3 stale removal, archive, extract and scrub faults (non-UTF-8 and colliding names, unwritable log) leave nothing; SIB-4 narrower re-dispatch over dangling entries; SIB-5 enclosing work tree; SIB-6 pi revive from the current grant; SIB-7 a linked, hard-linked or FIFO pending note is never read. CX-sib and CX-revive live in codex-worker-tools and codex-worker-followups |
| tests/e2e/dispatch-continuation.test.ts | cp-56l7 (PR URL on the branch) | Branch continuation slice 1: `cp_dispatch pr` on a done or parked ledger job's PR branch records `continues` under the new job's own mandate with the primary left off-base; live holders, protected/main heads and heads no ledger job created are refused before a lease; the bound pi worker's force push and `--no-verify` are refused by the bash guard (an unbound one's `--no-verify` is not), an outside push and a real non-fast-forward `+` refspec push are refused by the per-job pre-push hook, intake refuses a head not descending from the bind head, and a landed parked source's `cp_integrate` keeps the branch a live continuation holds |
| tests/e2e/escalation-ruling.test.ts | cp-ruling-form-ship-ehuf (https://github.com/0xb1ob/picp/pull/988) | `cp_parent ruling` through the real operator pi, cp-bridge and the fake parent, then a real command-post parent: an on-menu ruling on an open plan approval sends the exact rendered body, delegated; an unknown id, an off-menu option, an answered or withdrawn escalation, a multi-line addendum and a missing ruling are isError with nothing sent; prose send unchanged; the escalation stays open until the parent's `cp_decide` quotes line 1 (a tampered quote is refused), recorded operator-delegated with that send id |
<!-- /manifest:incoming -->

## Feature-removed

Declarations a kept baseline file lost with a removed production feature (see Method). One row per lost title.

<!-- manifest:feature-removed -->
| Unit file | Declaration | Removed by | Note |
|---|---|---|---|
<!-- /manifest:feature-removed -->

## Baseline

<!-- manifest:baseline -->
| File | Disposition | Owner | Evidence |
|---|---|---|---|
<!-- /manifest:baseline -->
