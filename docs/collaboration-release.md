# Collaborative orchestration rollout

The integration branch is a development build. Keep the installed command post on the last validated release until the final draft, platform CI and operator review are complete. The feature work uses the same parent, planner, implementer, reviewer and spend ceilings.

## Before the first start

1. In a maintenance window, drain dispatch and let host operations finish. Preserve the old build and a protected backup of the runtime, registered clones, worktree leases and any external dependencies. Keep the Git metadata for every open branch.
2. Test the new build against a copy first. Never point two parents at the same home. Check the CLI versions and `/doctor`. A git checkout alone has no active home.
3. Start the new parent. Under the existing parent lock, before scaffolding and migrating routing or mandate defaults, it saves the runtime files in `before-collaboration-v1/runtime` under the runtime root and writes `collaboration-version.json`. The parent checks the protected snapshot before reusing it. `snapshot.json` lists skipped links, sockets and parent lock files. The inventory checks names, entry types and file sizes directly under the snapshot's runtime root, data and state directories. Keep the separate verified backup for full recovery. The snapshot excludes installed application code, Git metadata, dependencies and project clones. It is sensitive and local. Do not publish it.
4. Check old jobs with `/status` and `/watch`. No legacy job is split retroactively. The parent can classify fresh work across all registered projects. Configure only host commands trusted for that project. Begin with a disposable repository and inspect the resulting draft, checks and usage.

## What to inspect

- [Planning and declared handoffs](feature-planning.md) describes dispatch strategy, acceptance and permitted inputs. A second worker consumes a mandate job and its own worker budget. Use one worker when the split has no useful boundary.
- [Project knowledge](project-knowledge.md) describes review and expiry of suggested lessons. Scope, approvals and project instructions remain authoritative.
- [Contracts](contracts.md) describes workspace setup, scarce resources and the individual message receipts. A recorded provider input does not establish model compliance.
- Use `/watch <job>` or the existing job detail view for roles, target, output generation, checks, permit waits, elapsed time and worker/reviewer usage. Figures are local observations. Gross tokens can include cached input. The grant's existing non-cached token and dollar accounting controls admission. Unknown provider costs make the total a subtotal.
- Inspect `/watch <job> --diff` before recovering a failed slice. Continue the same job and lease under existing authority. Never reapply a changed producer snapshot or count contributor success as a shipped feature. Only the owner opens the combined draft.
- A stale target stops integration. Restore the authorized branch and recheck the reviewed revision. A reassignment needs fresh authorization. Draft readiness, current CI, repository rules and human handoff policy still apply.
- Cross-repository delivery is per repository. A prior successful merge is a fact even if the next one fails. Keep all remaining branches and repair the affected job before rerunning combined validation. There is no automatic rollback.

## Downgrade and recovery

The managed updater checks the candidate's collaboration format before draining and again before changing code, including rollback. A feature ledger still requires a compatible build when the marker is absent. An unsupported version, unreadable marker or incomplete snapshot stops the transition. If startup was interrupted between publishing the snapshot and writing the marker, start a compatible parent to verify the snapshot and finish writing the marker. Preserve a damaged backup for inspection. A legacy reader can lose additional fields even after all jobs are closed. A manual checkout of older code bypasses the updater, so never launch it on a newer runtime.

Stop new intake. Drain jobs, close or explicitly recover parked leads, and reconcile published heads, reviews, spending, queues, decisions and active permits. Verify final delivery from the forge. Retain the current build, runtime and Git refs together. For an older build, restore the corresponding pre-upgrade backup into an isolated home while services are stopped. Check every post-snapshot change before admitting more work. In particular, prevent duplicate PRs and grants with replenished budgets. Resume the compatible build if any job lacks a verified recovery point. No upgrade or downgrade rewrites project branches automatically.

## Offline comparison

The original fixtures from `718e07b5` were run unchanged apart from timing and logging instrumentation against that baseline and the combined build `3fd8b81f`. Each measurement is one run on this Mac with Node 24, a separate scratch home and the mock provider. Both runs used the same two scenarios from `tests/e2e/phase2.test.ts` and `tests/e2e/landing-forge-ci.test.ts`. The first deliberately leaves a dirty worktree to exercise refusal and cleanup. The second observes an automatic review after simulated green CI.

| Observation | Local job, baseline | Local job, combined | PR with review, baseline | PR with review, combined |
|---|---:|---:|---:|---:|
| Worker requests | 2 | 2 | 2 | 2 |
| Reviewer requests | 0 | 0 | 1 | 1 |
| Worker input / output tokens | 200 / 40 | 200 / 40 | 200 / 40 | 200 / 40 |
| Reviewer input / output tokens | 0 / 0 | 0 / 0 | 100 / 20 | 100 / 20 |
| First worker messages, UTF-8 bytes | 32,813 | 32,637 | 32,869 | 32,679 |
| First worker tool event, ms | 4,855 | 2,091 | 1,729 | 1,556 |
| Elapsed to accepted report or completed review, ms | 6,122 | 3,447 | 5,439 | 5,232 |
| Worker / reviewer mock cost, USD | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| Blocked reports / repair attempts | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| Expected fixture outcomes | 1/1 | 1/1 | 1/1 | 1/1 |

Count requests by script in the mock provider. Measure the serialized first request's messages with UTF-8 byte length. Read worker and reviewer usage from the respective run status files. Measure the first tool start from intake with the event timestamp, then stop timing at report acceptance or the persisted pass. The local cleanup happens after the timed interval. No production delivery rate was measured.

The mock reports fixed token counts. These two observations support unchanged request counts for ordinary work. They cannot establish real model savings, throughput or reliability. Startup bytes include generated paths. The 6 KiB repository navigation limit applies to one section of a brief. The project observations limit is separate. Extra implementation slices consume separate worker calls, with no dedicated forwarding model or per-contributor review.
