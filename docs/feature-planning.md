# Feature planning

The parent chooses the workflow and the execution strategy separately. `cp_pipeline classify` still recommends a single job, pipeline or answer. Its `execution` field suggests how to divide implementation. Classification and roster creation make no additional model calls.

Use `single` for small or tightly coupled changes. A separable frontend and backend can use `collaborative` with one lead and one contributor. `independent` assigns separate PRs, including across projects. `sequential` orders prerequisites and `hybrid` combines dependencies and parallel slices. A shared PR stays in one project. An explicit dedicated integrator occupies a named member and counts against the budget. Automatic selection never adds that third job.

## Recording the work

Use `cp_pipeline plan` with the existing open ship/PR `job_id` before direct dispatch, or pass the same execution fields to `cp_pipeline start`. Leave `workers` unset unless the operator requested an exact number of implementers. The count includes the owner. Passing `workers: 1` or `strategy: single` keeps ordinary dispatch. A large task with distinct frontend and backend work can take the two-member default. When a boundary needs clarification, supply a concrete `feature` object.

```json
{
  "feature": "Activity feed",
  "strategy": "collaborative",
  "delivery": "single_pr",
  "owner": "api",
  "members": [
    {"slice_id": "api", "responsibility": "Implement the feed endpoint and validate the combined feature."},
    {"slice_id": "ui", "responsibility": "Implement the feed view and its interaction tests."}
  ],
  "interfaces": ["GET /activity returns items with id, title and timestamp."],
  "acceptance": ["The feed displays the latest activity first and handles an empty response."]
}
```

Members may declare `project`, `target`, relative `paths`, `depends_on` slice IDs, `outputs` with name, path, format and optional schema, and `inputs` naming `from` slice and `output`. Inputs create dependency edges. Output formats are `file`, `json`, `openapi` and `git`. Set `dedicated: true` only when the owner solely integrates at least two other slices.

## Admission and replay

The ledger stores one versioned, hashed manifest alongside the job graph. Each member has a job ID, role, grant, repository target and pinned base commit. The planner receives the roster before research. The gate includes `feature.json`, and every pipeline member checks the owner's approved input generation against that roster. A closed planner alone cannot release contributors. Changing a pipeline's roster requires a new plan.

An active mandate must cover all projects and actions. Use the relevant `mandate_id` for named enrollment. Each job consumes its own budget, worktree and dispatch capacity. A one-slot grant schedules contributors before the lead. Insufficient job capacity keeps an automatic suggestion single and surfaces an explicit split for a decision. A decision alone cannot enlarge the grant. Existing holds, risk checks and exclusions still apply before lease.

Use `cp_next` and dispatch ready members by job ID without restating the task. A pipeline owner advances through `cp_pipeline advance`. Repeating the same direct plan returns the original roster. Restarting an existing feature pipeline identifies its existing research job. A new task or target cannot silently replace the recorded one.
