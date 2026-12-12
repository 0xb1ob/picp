- Dashboard perf phase 2a (viewer client only): the page's one `/api/stream` stays open across route changes. Its
  view set only grows while readers remain; it closes 100 ms after the last reader leaves, as it does on hide. The
  server's opening frame no longer causes a second re-read, and a reader joining an open stream reads once. In the
  bench's route loop (real stream), reconnects fell from 10 to 4. The phase-2 gate, `idle_requests_per_min` (335.6
  vs target 66), is not met here; phase 2b covers it with server-side refresh coalescing.
