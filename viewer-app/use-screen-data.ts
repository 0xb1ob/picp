import { useEffect, useState } from "preact/hooks";
import { liveStreamFor } from "./live-stream.ts";
import { createResource, pollStream, type Snapshot } from "./resource.ts";

type Resource = ReturnType<typeof createResource<unknown>>;
/** Hooks reading the same URL at once share one resource: one GET per refresh, not one per mounted reader. */
const live = new Map<string, {resource: Resource; refs: number; visibility: () => void}>();
/** The last data of each released URL, newest last; a remount shows it stale until its own GET answers. */
const kept = new Map<string, unknown>();
/** Kept snapshots per page: the screens a session moves between, not every job page ever opened. */
export const KEEP = 12;
// shortcut: after a 401 nothing is kept until the page reloads;
// lift it on a later 200 if re-auth without reload matters.
let revoked = false;
const CONNECTING: Snapshot<never> = {data:null,status:"connecting",error:null};

function acquire(key: string, url: string, streamUrl: string): {resource: Resource; release(): void} {
 let entry = live.get(key);
 if (!entry) {
  const seed = kept.get(key) ?? undefined; kept.delete(key);
  // The quick tunnel's listener renders <meta name="cp-refresh" content="poll"> (src/viewer/app-page.ts); local and named keep SSE.
  const poll = document.querySelector('meta[name="cp-refresh"]')?.getAttribute("content") === "poll";
  const resource = createResource<unknown>(url,streamUrl,{fetch: (u,i) => fetch(u,i), stream: poll ? pollStream : liveStreamFor},seed);
  // A remote 401 is a revoked device: no kept snapshot may outlive it, nor may a live reader keep its data later.
  resource.subscribe(state => { if (state.code === 401) { revoked = true; kept.clear(); } });
  const visibility = () => resource.setVisible(!document.hidden);
  entry = {resource, refs:0, visibility};
  live.set(key,entry);
  document.addEventListener("visibilitychange",visibility); visibility();
 }
 const held = entry; held.refs++;
 return {resource: held.resource, release() {
  if (--held.refs > 0) return;
  live.delete(key); document.removeEventListener("visibilitychange",held.visibility);
  const data = held.resource.snapshot().data; held.resource.dispose();
  if (data === null || revoked) return;
  kept.set(key,data);
  if (kept.size > KEEP) kept.delete(kept.keys().next().value!);
 }};
}

const keyOf = (url: string, streamUrl: string) => `${url}\n${streamUrl}`;
/** The snapshot a mount starts from: the live or kept one for this URL, never another URL's. */
function initial<T>(url: string | null, streamUrl: string): Snapshot<T> {
 if (url === null) return CONNECTING;
 const key = keyOf(url,streamUrl), shared = live.get(key)?.resource.snapshot();
 return (shared ?? (kept.has(key) ? {data:kept.get(key),status:"stale",error:null} : CONNECTING)) as Snapshot<T>;
}

/** `url` null reads nothing and stays connecting: a hook its caller cannot skip still fetches only when needed. */
export function useScreenData<T>(url: string | null, streamUrl: string): Snapshot<T> {
 const [value,setValue] = useState<Snapshot<T>>(() => initial<T>(url,streamUrl));
 useEffect(() => {
  // A new URL starts from its own snapshot, never the previous URL's; the old one is released by this effect's cleanup.
  if (url === null) { setValue(prev => prev === CONNECTING ? prev : CONNECTING); return; }
  const {resource, release} = acquire(keyOf(url,streamUrl),url,streamUrl);
  setValue(resource.snapshot() as Snapshot<T>);
  const unsubscribe = resource.subscribe(setValue as (state: Snapshot<unknown>) => void);
  return () => { unsubscribe(); release(); };
 },[url,streamUrl]);
 return value;
}
