- Dashboard refresh coalescing: opening a Sessions stream no longer skips the 6 s window for its first 10 s. The
  bridge's idle null reply, pushed on every open, no longer counts as a reply. A real reply still flushes held frames.
