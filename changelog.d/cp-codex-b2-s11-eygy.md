- A `cp-verdict` sent just before a parent restart is no longer lost: it stays on disk as `verdict-unacked.json`
  beside its attempt until the parent's context shows it (keyed job/surface/attempt, plus head for a diff review),
  and the next parent's startup sweep replays it once; an acknowledged verdict is never replayed.
