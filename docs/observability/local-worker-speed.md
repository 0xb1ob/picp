# Local worker speed: dashboard and collector example

Two inert files support the opt-in local command timing ([development.md](../development.md#local-command-timing)):

- `local-worker-speed.json`: a Grafana dashboard that you can import. It asks for a Loki datasource (`DS_LOKI`) on import.
- `local-worker-speed.alloy`: an **inactive** Alloy example that tails the timing file and sends it to Loki.

Neither file is loaded, started or deployed by picp. Importing the dashboard into a live Grafana and turning on
collection are separate operator steps (see [Activation](#activation)).

## Data contract

The source is the active file `state/local-timing/commands.jsonl` under the parent's home: one JSON object per line.
Each line is `kind: "command"` (one timed worker call) or `kind: "setup"` (one dispatch). The field reference is
[development.md](../development.md#local-command-timing). Rows contain no command text, arguments, targets, paths,
output, job ids or environment values. The collector adds two static stream labels, `service_name="picp-local-timing"` and
`host_alias`, and drops the file path label. Job keys, sequence numbers and every row field stay inside the log line.
The dashboard parses them at query time with `| json`, so they never become stream labels.

Host readings (`cpu_*`, `*_psi_pct`, `pressure_band`, `load5_start`, memory, swap, disk) are host-wide deltas over that
one call, carried on the row itself. No Node Exporter series is joined, so an unrelated instance cannot contaminate a
row. A null reading is an unreadable counter (listed in `missing`), never zero. The table leaves it empty.

## Panels

1. **Commands and setup.** One table with two modes, shown per row in its `cp_view` column. It sorts by `start`,
   then `seq_start`.
   - **Browse** (`cp_view=browse`), while any of the variables `project_alias`, `job_key`, `observation_epoch` and
     `workload_ordinal` is blank: every row, including setup, `unresolved`, `batch`, `tool_error`, `background` and
     `incomplete` rows. This view is not a comparison. A partial selection, or a link from a row with a null ordinal,
     stays in browse mode.
   - **Matched** (`cp_view=matched`), once all four are set: only returned command rows whose four parsed fields
     equal the four variables exactly. Each row's link sets all four from that row in one step, in this same table.
     A `label_format` template decides the mode. It compares strings with `eq`, never a wildcard, a regex or a join
     on the ordinal alone. The variables are passed with Grafana's `:json` format, so a quote in one cannot break
     the template.

   Loki returns at most 5,000 lines per query (its default `max_entries_limit_per_query`). In a busy range the
   browse view can stop at that cap. Narrow the time range to see the rows past it.
2. **Descriptive only: mixed targets.** Shows n, p50 and p90 of `elapsed_ms` grouped by `project_alias`, `family` and
   `pressure_band`, from returned command rows that have a pressure band. One group mixes different targets, jobs
   and cache states. It is **not** a matched comparison, a cache speedup or a causal estimate.

## Descriptive versus matched

`workload_ordinal` numbers distinct workloads (family + target + flags) from 1 within one job and one
`observation_epoch`. The same ordinal in another job, epoch or project is a different workload. Only the complete
tuple `(project_alias, job_key, observation_epoch, workload_ordinal)` names a repeated workload. Even then the rows
are a within-epoch check of the same target. They do not prove the same revision, cache state or a cold first call
(`workload: first` means first observed, not physically cold). Compare quiet and busy windows only on matched rows,
and keep failed, censored and setup rows out. Matched mode already excludes them.

## Synthetic validation

`tests/e2e/local-speed-panel.test.ts` dispatches mock-provider workers through a real `CommandPost`. One job repeats
a target, runs two targets of one family and has a failing call and an unresolved call. A second job reuses ordinal 1
for another target. A restarted parent revives the first job into a new epoch with no CPU pressure reading. The test
then evaluates the dashboard's own LogQL pipelines, mode template and row link over the emitted rows. It adds one
decoy per comparison field (one is an alias collision) and same-tuple `background` and `incomplete` rows. It does not render Grafana or ingest into Loki. Live rendering needs
operator-authorized synthetic data on the real stack.

## Timestamps and backfill

The Alloy example stamps each line with the row's own `start` (`stage.timestamp`), so a Grafana time range selects
calls by when they started, not when Alloy read them. On first activation, or after Alloy was down, it reads the file
from its saved position, or from the start of the file the first time. That sends older rows with their original
timestamps. Loki may reject rows older than the destination's `reject_old_samples_max_age`, or outside its
out-of-order window. Those rows stay only in the local file. Lines already rotated to `.1` are never sent.

## Activation

These are prerequisites. picp performs none of them:

1. The operator approves the ingestion path, the destination Loki tenant, the label set (`service_name`, `host_alias`)
   and a retention period for the stream. Choosing a project locally does not authorize shipping its rows anywhere.
2. Timing is opted in on the parent (`data/local-timing.json`, development.md).
3. Copy the Alloy example into an operator-run Alloy config. It tails only the sanitized timing file, never
   `events.jsonl`, sessions, transcripts or a glob, and drops the `filename` label because the path names the home
   directory. Read positions persist under Alloy's `--storage.path`, so a restart resumes instead of re-sending. Replace the home
   path, the host alias and the push URL, and add authentication from the operator's own secret store. The example
   has none.
4. Import the dashboard and choose the Loki datasource.

## Retention and disable

Locally, the parent rotates `commands.jsonl` to `commands.jsonl.1` past `max_bytes` and keeps only those two files.
The collector tails only the active file, so lines rotated before it reads them are not sent. The remote retention is
the destination tenant's policy. To stop:

- New rows: set `"enabled": false` in `data/local-timing.json`, or delete that file. The change applies at the next
  parent start.
- Shipping: remove the copied Alloy block. Alloy's saved positions can then be deleted.
- The dashboard: delete it in Grafana. Existing logs and consumers do not depend on it, and nothing migrates or
  deletes earlier local rows.
