- A teardown no longer leaves a worker-less ledger row in_progress (S10): every kind closes at the teardown event
  (`torn down unreported` for unreported research, `torn down unlanded: <status> — <summary>` for a ship without a PR,
  board and scripts included); a ship with a recorded PR stays open and the result names `reentry: cp_dispatch <id> pr <n>`.
