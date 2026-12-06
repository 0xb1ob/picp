- A teardown no longer leaves a worker-less ledger row in_progress (S10). Unreported research (board included) closes as
  `torn down unreported`, and a ship that reported done with no PR closes as `torn down unlanded: done — <summary>`. A ship
  with a recorded GitHub PR stays open and names `reentry: cp_dispatch <id> pr <n>`, unless that head merged (`torn down
  merged`, read from the merge receipt too). A blocked or unreported ship, or one whose PR URL is not parseable, returns to `open` with the
  teardown reason, and `cp_next` lists it for a decision; only an explicit same-id dispatch claims it again, resuming its
  leftover job branch. A failed ledger step is retried as recorded by a re-run `cp_teardown`.
