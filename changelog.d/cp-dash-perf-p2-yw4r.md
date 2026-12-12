- Dashboard perf P2 (viewer client only): the page's one `/api/stream` stays open across route changes. Its view
  set only grows while readers remain; it closes 100 ms after the last reader leaves, as it does on hide. The
  server's opening frame no longer causes a second re-read, and a reader joining an open stream reads once. In the
  bench's route loop (real stream), reconnects fell from 10 to 4. The phase gate, `idle_requests_per_min` (347 →
  target 66), is not met: an idle Chat tab still refetches on each of the server's ~1/s refresh frames.
