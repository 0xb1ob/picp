Fan-out gate for schedule {{schedule}}, run {{run}}: decide which projects get a job this run.

{{gate}}

Allowed projects (any subset, never another): {{projects}}

Write your decision as JSON to `{{targets}}`, exactly:
{"targets": [{"project": "<an allowed project>", "params": "<at most {{params_max}} characters for that project's job>"}]}
An empty `targets` list means no job this run. Then file your report as usual.

- Read-only: no builds, installs, git writes, or writes to any repository or live state; the one file you write is the
  targets file above (plus your report).
- MCP: call read/query tools only, never one that creates, changes, silences or deletes anything.
- Redact: never quote tokens, keys, cookies or auth headers — write [REDACTED].
