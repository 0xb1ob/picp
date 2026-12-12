import { useId, useState } from "preact/hooks";
import { useScreenData } from "../use-screen-data.ts";
import type { FlightJob, OverviewResponse } from "../../src/viewer/api-types.ts";
import { elapsed, stamp, time } from "../format.ts";
import { desktopNav, navOwner, navigation, primaryNav, sessionHref, type Route } from "../routes.ts";
import { Icon } from "./icons.tsx";
const WORDS = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine"];
/** The design's `Two things need your answer`: a count under ten in words, then digits. */
export const needs = (n: number | null) => n === null ? null : n === 0 ? "Nothing needs you" : `${WORDS[n] ?? n} thing${n === 1 ? "" : "s"} need${n === 1 ? "s" : ""} your answer`;
/**
 * Desktop: the sidebar list (Operator row, Jobs "N running", Reports, Schedules, More). Phone and `icons` (the
 * drawer's foot): Chat, Jobs, More. The awaiting badge rides on the Operator row or Chat; with nothing awaiting,
 * the Operator row shows Chat's `preview` (design `.oprow`: the newest message and its time, Working… mid-turn,
 * or a quiet Woken on a fleet wake's turn).
 */
export function Navigation({current, awaiting, running = null, desktop = false, icons = false, label, preview}: {current:Route;awaiting:number | null;running?:number | null;desktop?:boolean;icons?:boolean;label?:string;preview?:{text:string;at?:string | undefined;working?:boolean;woken?:boolean} | undefined}) {
 const entries = (desktop ? desktopNav : primaryNav).map(id => navigation.find(n => n.id === id)!);
 const active = navOwner(current.screen, desktop);
 const badge = (awaiting ?? 0) > 0 && <span class="shell-count">{awaiting}</span>;
 return <nav class={icons ? "shell-sidebar-nav shell-icon-nav" : desktop ? "shell-sidebar-nav" : "shell-tabs"} aria-label={label ?? (desktop ? "Desktop primary" : "Primary")}>{entries.map(n => {
  const lit = active === n.id ? "page" : undefined;
  const said = !badge && preview;
  if (desktop && n.id === "sessions") return <a key={n.id} href={n.href} class="shell-nav-operator" aria-current={lit}><span class="session-avatar session-avatar-bot" aria-hidden="true">OP</span>
   <span class="shell-nav-who"><span class="shell-nav-label">Operator</span>{(said || awaiting !== null) && (said && said.woken
    ? <small class="shell-nav-working shell-nav-woken"><span class="session-dot session-dot-woken" aria-hidden="true"/>Woken</small> : said && said.working
    ? <small class="shell-nav-working"><span class="session-spin session-spin-sm" aria-hidden="true"/>Working…</small> : <small>{said ? said.text : needs(awaiting)}</small>)}</span>
   {badge || said && said.at && <time class="shell-nav-count" dateTime={said.at} title={stamp(said.at,true)}>{time(said.at)}</time>}</a>;
  const content = <><span class="shell-nav-icon"><Icon name={n.id} size={desktop ? 16 : icons ? 18 : 20}/>{!desktop && n.id === "sessions" && badge}</span><span class="shell-nav-label">{n.label}</span>
   {desktop && n.id === "jobs" && running !== null && <span class="shell-nav-count">{running} running</span>}</>;
  return <a key={n.id} href={n.href} title={icons ? n.label : undefined} aria-current={lit}>{content}</a>;
 })}</nav>;
}
/** Off Chat (no /api/sessions read): Projects opens Chat; Fleet lists the overview's in-flight jobs once expanded. */
export function SidebarGroups({running}: {running:number | null}) {
 const id = useId(), [open,setOpen] = useState(false);
 // The overview stream keeps an open Fleet current: a job that lands or starts shows without re-opening it.
 const overview = useScreenData<OverviewResponse>(open ? "/api/overview" : null, "/api/stream?view=overview");
 const jobs: FlightJob[] | "error" | null = overview.data ? overview.data.availability.fleet === "unavailable" ? "error" : overview.data.in_flight
  : overview.error ? "error" : null;
 return <section class="shell-groups" aria-label="Projects and fleet">
  <a class="shell-group" href="#sessions"><span class="shell-group-chevron" aria-hidden="true"/>Projects<span class="shell-nav-count">All projects</span></a>
  <button type="button" class="shell-group" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}><span class="shell-group-chevron" aria-hidden="true"/>Fleet
   {running !== null && <span class="shell-nav-count">{running} running</span>}</button>
  {open && <ul id={id} class="shell-fleet">{jobs === null ? <li class="shell-fleet-note">Loading</li> : jobs === "error" ? <li class="shell-fleet-note">In-flight jobs unavailable</li>
   : !jobs.length ? <li class="shell-fleet-note">No jobs in flight</li> : jobs.map(j => <li key={j.id}><a class="shell-fleet-row" href={sessionHref("workers",j.id)} title={j.id}>
    <span class={`shell-fleet-dot${j.phase === "working" ? " shell-fleet-working" : ""}`} aria-hidden="true"/><span class="shell-fleet-title">{j.title ?? j.id}</span>
    <span class="shell-fleet-time">{j.elapsed_seconds === null ? "" : elapsed(j.elapsed_seconds)}</span><code class="shell-fleet-id">{j.id}</code></a></li>)}</ul>}
 </section>;
}
