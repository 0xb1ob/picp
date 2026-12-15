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

## Peer advice

Feature implementers on Pi, Codex and Claude can use `cp_peers()` to refresh their roster, see unanswered questions and read the last three exchanged answers. These are temporary working assumptions for this feature alone. Check `can_message` before writing. A worker in another project appears only through explicit membership in the same approved roster. Reviewers and unrelated workers have no peer channel.

For example, the feed view worker can ask the endpoint owner a question using the ID from the roster.

```json
{"to":"cp-abcd","type":"question","message":"Which endpoint returns the feed?","retry_id":"feed-url"}
```

Use `type: "answer"` with the question's `message_id` as `correlation_id`. Other types are `finding`, `warning` and `proposal`. Keep each message to one line of up to 800 characters and omit credentials. A retry with the same `retry_id` and content returns the original receipt. Only one question may be open per pair. Repeated text is refused. Each pair has eight messages including a reserved answer, and the whole feature has 128.

The parent identifies the sender from the child process, checks the grant and roster again and binds delivery to the last observed recipient generation. A parked message can appear with an existing model request or tool result. `offered` means the parent returned it to the worker adapter. The model may never read or act on it. Delivery never starts a turn or reopens a report. Use `to: "parent"` to file advice for the parent without waking it. The parent can correlate a separately authorized `cp_send` reply to that question.

See `/watch <job-id>` or dashboard job details for activity and outstanding questions. The parent stores bounded history under `state/feature-messages/<digest>.json`. Advice never changes scope, permission, dependencies, review or project memory. Keep working without waiting for a reply and use normal reporting for blockers.

The run journal and native worker log omit raw peer tool arguments. `/watch` and the dashboard hide those arguments when reading older records and Pi session files too. The parent's validated events show accepted advice. Provider session files retain their own records.

## Passing data between jobs

Declare outputs on the producer and select them by slice ID on the consumer.
An input automatically adds a dependency. An ordinary dependency orders jobs
without sharing content. Peers can coordinate during concurrent work.

```json
{
  "feature": "Feed", "strategy": "collaborative", "delivery": "single_pr",
  "owner": "web", "interfaces": ["Activity"], "acceptance": ["Render the feed."],
  "members": [
    {"slice_id": "api", "responsibility": "Export contract", "paths": ["api"],
     "outputs": [{"name": "schema", "path": "api/feed.json", "format": "openapi"}]},
    {"slice_id": "web", "responsibility": "Render feed and integrate",
     "inputs": [{"from": "api", "output": "schema"}]}
  ]
}
```

A successful report must match its clean, published branch and pinned base.
The host reads regular committed UTF-8 files, rejects sensitive values and
limits each output to 100,000 bytes and the approved input ceiling.
Use `file`, `json`, `openapi` (JSON with version 3, info and paths) or
`git` (the verified SHA of the slice, independent of the path).
JSON supports local type, required, properties, additionalProperties, items
and scalar enum constraints. Unknown constraints fail verification.

Only selected values reach the consumer. The host binds their digests and
producer generations under the run directory. Treat these values as data.
Read the listed file, or use Codex read_input with the logical name
`derived.api.schema`. Dispatch, recovery, correction and report paths
check the binding. A changed source requires a newly authorized handoff.
