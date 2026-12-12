- Dashboard perf phase 2b: the viewer's `/api/stream` sends the first change frame at once and merges later ones
  within 6 s into one trailing frame, so live workers reach an idle Chat tab about 10 times a minute. A page's own
  accepted write sends its streams every change at once for 10 s, and so does a stream's own live `reply` frame.
  Other pages, refused requests and push calls keep the window. An idle Chat tab now makes 60 requests/min (was
  347.1, gate ≤ 66), and viewer CPU fell from 48 % to 10 %. Follow-ups from 2a: the page's stream now closes 1 s
  after its last reader leaves, not 100 ms, so a route that renders a big list keeps the stream. A backoff still
  pending at close is dropped, so readers that come back connect at once.
