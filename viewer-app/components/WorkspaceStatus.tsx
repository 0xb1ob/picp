import { useEffect, useState } from "preact/hooks";
import type { QuotaObservation, WorkspaceStatusResponse } from "../../src/viewer/api-types.ts";
import { elapsed, money } from "../format.ts";
import type { Snapshot } from "../resource.ts";
import { useScreenData } from "../use-screen-data.ts";

const wideNow = () => typeof matchMedia === "function" ? matchMedia("(min-width: 900px)").matches : true;
/** This browser's local calendar day, sent explicitly: the endpoint refuses anything but one whole day in `tz`. */
export function statusUrl(now: number): string {
 const d = new Date(now), day = (n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n).toISOString();
 return `/api/workspace/status?${new URLSearchParams({from: day(0), to: day(1), tz: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"})}`;
}
const pct = (value: number | null, window: string) => `${value === null ? "—" : `${Math.round(value)}%`} ${window}`;
const age = (seconds: number) => seconds < 86_400 ? elapsed(seconds) : `${Math.floor(seconds / 86_400)}d`;
/** SSE reaches this viewer only: no recorded observation proves cp-daemon's connection, so the label never names it. */
const CONNECTION: Record<Snapshot<unknown>["status"], string> = {connecting: "viewer connecting", live: "viewer connected", stale: "viewer reconnecting", offline: "viewer offline"};
const known = (field: {availability: string; count: number | null} | undefined, unit: string) =>
 field?.availability === "unavailable" ? `${unit} unreadable` : `${field?.count ?? "—"} ${unit}`;

/** Recorded utilization (used, not remaining): an unrecorded 5h window reads "— 5h" and draws no bar. */
function Meter({provider}: {provider: QuotaObservation["providers"][number]}) {
 const sep = <span class="workspace-status-sep" aria-hidden="true">·</span>;
 return <span class="workspace-status-meter" title={`${provider.provider} ${pct(provider.five_hour, "5h")} · ${pct(provider.seven_day, "wk")}`}>
  <span class="workspace-status-dim">{provider.provider}</span>
  {provider.five_hour !== null && <progress max={100} value={provider.five_hour} aria-label={`${provider.provider} 5-hour utilization`}/>}
  <span>{pct(provider.five_hour, "5h")} {sep} {pct(provider.seven_day, "wk")}</span></span>;
}

/** The status read behind the sidebar footer and Jobs "N running", desktop only: a phone asks for nothing (null). */
export function useWorkspaceStatus(): Snapshot<WorkspaceStatusResponse> | null {
 const [wide, setWide] = useState(wideNow);
 const [, setTick] = useState(0);
 useEffect(() => {
  // A minute's tick moves the observation age and, past local midnight, the day the URL asks for.
  const tick = window.setInterval(() => setTick(n => n + 1), 60_000);
  const query = typeof matchMedia === "function" ? matchMedia("(min-width: 900px)") : null, change = () => setWide(query!.matches);
  query?.addEventListener("change", change);
  return () => { window.clearInterval(tick); query?.removeEventListener("change", change); };
 }, []);
 const status = useScreenData<WorkspaceStatusResponse>(wide ? statusUrl(Date.now()) : null, "/api/stream?view=overview");
 return wide ? status : null;
}
/** The working count Jobs and Fleet show; null when unread or unreadable. */
export const runningCount = (status: Snapshot<WorkspaceStatusResponse> | null): number | null =>
 status?.data?.working.availability === "unavailable" ? null : status?.data?.working.count ?? null;

/** Apple v2 `.sfoot`: the sidebar's foot — Claude/Codex and viewer link, then today's spend and finishes, then quota. */
export function WorkspaceStatus({status}: {status: Snapshot<WorkspaceStatusResponse> | null}) {
 if (!status) return null;
 const now = Date.now();
 const data = status.data, quota = data?.quota, observed = quota?.observation;
 const spend = !data ? "—" : data.spend.availability === "unavailable" ? "spend unreadable" : data.spend.usd === null ? "spend not recorded" : money(data.spend.usd);
 const note = !quota ? status.error ? "status unavailable" : null : quota.availability === "unavailable" ? "quota unreadable" : null;
 const cli = (item: WorkspaceStatusResponse["claude"]) => item && <><span class={item.state === "ok" ? "workspace-status-claude" : "workspace-status-claude workspace-status-dim"} title={item.detail}>{item.label}</span> · </>;
 return <footer class="workspace-status" aria-label="Status">
  <span class={`workspace-status-link workspace-status-${status.status}`}><span class="workspace-status-dot" aria-hidden="true"/>{cli(data?.claude)}{cli(data?.codex)}{CONNECTION[status.status]}</span>
  <span><span title="Worker and reviewer spend of jobs finished today (local day)">{spend}</span> today · {known(data?.done, "done")}</span>
  {observed ? <span class="workspace-status-quota">{observed.providers.map(p => <Meter key={p.provider} provider={p}/>)}
   <time class="workspace-status-dim" dateTime={observed.observed_at} title={`Recorded at routing by ${observed.source_job_id}; not a live feed`}>
    observed {age(Math.max(0, Math.round((now - Date.parse(observed.observed_at)) / 1000)))} ago</time></span>
   : note && <span class="workspace-status-dim">{note}</span>}
 </footer>;
}
