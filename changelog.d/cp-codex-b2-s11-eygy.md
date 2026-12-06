- A `cp-verdict` decided just before a parent restart is no longer lost: it stays on disk as `verdict-unacked.json`
  beside its attempt from the moment the decision is filed until the parent's context shows it (keyed
  job/surface/attempt, plus head for a diff review), and the next parent's startup sweep replays it once; an
  acknowledged verdict is never replayed, and a withheld one keeps its first-send suppression lifetime across restarts.
