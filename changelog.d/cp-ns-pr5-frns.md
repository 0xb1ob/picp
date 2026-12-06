- A teardown no longer leaves a worker-less ledger row in_progress (S10). Unreported research (board included) closes as
  `torn down unreported`, and a ship that reported done with no PR closes as `torn down unlanded: done — <summary>`. A ship
  with a recorded PR stays open and names `reentry: cp_dispatch <id> pr <n>`, unless that head merged (`torn down merged`).
  A blocked or unreported ship returns to `open` with the teardown reason, and `cp_next` lists it for a decision; only an
  explicit same-id dispatch claims it again. A failed ledger step is retried as recorded by a re-run `cp_teardown`.
