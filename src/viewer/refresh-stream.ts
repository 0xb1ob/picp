import type { IncomingMessage, ServerResponse } from "node:http";
import { HEARTBEAT_MS, type ViewName } from "./view-sources.ts";
let active = 0;
export const refreshStreams = (): number => active;
/** Calls `onChange` with the changed views among `views` until the returned stop runs (view-sources.ts `subscribe`). */
export type ChangeFeed = (views: readonly ViewName[], onChange: (changed: readonly ViewName[]) => void) => () => void;
const frame = (views: readonly ViewName[]) => `event: refresh\ndata: ${JSON.stringify({ views })}\n\n`;
/** Change frames to one stream are at least this far apart; `CP_VIEWER_REFRESH_WINDOW_MS` overrides it (tests: 0). */
export const REFRESH_WINDOW_MS = 6_000;
const windowMs = (): number => {
 const raw = process.env.CP_VIEWER_REFRESH_WINDOW_MS ?? "", ms = Number(raw);
 return raw !== "" && Number.isFinite(ms) && ms >= 0 ? ms : REFRESH_WINDOW_MS;
};
/** After a dashboard write, changes go out at once for this long: its own effects land within seconds. */
const ACTION_MS = 10_000;
let actedAt = -Infinity;
/** Called on every dashboard write request, so the screen that acted sees its outcome without the window. */
export const refreshAfterAction = (): void => { actedAt = performance.now(); };
/**
 * A read-only change stream: on open one `refresh` naming every view in `views`, then one per change naming only the
 * changed ones; a client that stops reading gets the merged set once on drain. At idle only `: hb` comments flow.
 * The first change frame goes out at once; later ones within the window merge into one trailing frame.
 * With `replies`, also one `reply` frame per change of its value (the latest only, once a slow client drains).
 */
export function refreshStream(req: IncomingMessage, res: ServerResponse, views: readonly ViewName[], feed: ChangeFeed, stillValid?: () => boolean, replies?: (push: (reply: unknown) => void) => () => void): void {
 res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", connection: "keep-alive" });
 if (req.method === "HEAD") { res.end(); return; }
 let ready = res.write(`retry: 2000\n\n${frame(views)}`);
 const pending = new Set<ViewName>();
 let closed = false, last = -Infinity, trailing: ReturnType<typeof setTimeout> | undefined;
 const spacing = windowMs();
 const flush = () => {
  if (closed || !ready || pending.size === 0) return;
  const now = performance.now(), wait = last + spacing - now;
  if (wait > 0 && now - actedAt > ACTION_MS) { trailing ??= setTimeout(() => { trailing = undefined; flush(); }, wait); return; }
  clearTimeout(trailing); trailing = undefined; last = now;
  const changed = views.filter((view) => pending.has(view));
  pending.clear(); ready = res.write(frame(changed));
 };
 // shortcut: each frame carries the whole reply (≤16,000 chars); send appends if tunnel bytes matter.
 let reply: string | undefined, replyDue = false;
 const writeReply = () => {
  if (closed || !ready || !replyDue) return;
  replyDue = false; ready = res.write(`event: reply\ndata: ${reply}\n\n`);
 };
 const drain = () => { ready = true; flush(); writeReply(); };
 let unsubscribe = () => {}, unwatch = () => {}, heartbeat: ReturnType<typeof setInterval> | undefined, validity: ReturnType<typeof setInterval> | undefined;
 const stop = () => {
  if (closed) return;
  closed = true; active--; clearInterval(heartbeat); clearInterval(validity); clearTimeout(trailing); unsubscribe(); unwatch();
  res.off("drain", drain); req.off("close", stop);
  // A response can emit an error after close; stop remains an idempotent sink.
 };
 active++;
 req.on("close", stop); res.on("error", stop); res.on("drain", drain);
 // A throwing first source read ends this stream; the client's EventSource retries after `retry`.
 try { unsubscribe = feed(views, (changed) => { for (const view of changed) pending.add(view); flush(); });
  unwatch = replies?.((value) => {
   const json = JSON.stringify(value ?? null);
   if (json === reply) return;
   reply = json; replyDue = true; writeReply();
  }) ?? unwatch;
 } catch { stop(); res.end(); return; }
 heartbeat = setInterval(() => { if (ready) ready = res.write(": hb\n\n"); }, HEARTBEAT_MS);
 // A remote session is re-checked on its own clock whether or not the client keeps up: a revoke closes it within 2 s.
 validity = stillValid ? setInterval(() => { if (!stillValid()) { stop(); res.destroy(); } }, 2000) : undefined;
}
