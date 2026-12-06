- A teardown no longer leaves a worker-less ledger row in_progress (S10). Unreported research (board included) closes as
  `torn down unreported`, and a ship that reported done with no PR closes as `torn down unlanded: done — <summary>`. A ship
  with a recorded GitHub PR stays open and names `reentry: cp_dispatch <id> pr <n>`, unless an exact-head merge receipt
  shows it merged (`torn down merged`). A blocked or unreported ship, or one whose PR URL is not parseable, returns to
  `open` with the teardown reason, and `cp_next` lists it for a decision; only an explicit same-id dispatch claims it
  again (a manual `cp_job claim` is refused). The resolved ledger step is recorded before the job is marked done, replayed
  as recorded by a re-run `cp_teardown`, and never overrides a ledger edit made after the teardown read the row.
