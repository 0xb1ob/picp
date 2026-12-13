import { useLayoutEffect, useRef, useState } from "preact/hooks";
import type { FlightJob, ShippedJob } from "../../src/viewer/api-types.ts";
import { phaseText, prNumber } from "../format.ts";
import { jobHref, navigation } from "../routes.ts";
import { Icon } from "./icons.tsx";
import { PhaseDot } from "./JobSignals.tsx";

type Entry = {id:string; label:string; href:string; icon:typeof navigation[number]["id"]; meta:string; phase?:string};
const shortcutOrder: typeof navigation[number]["id"][] = ["jobs","board","map","sessions","stats","reports","schedules","files","settings","more"];
/** `onFind`, when a transcript is open: hands the query to its find bar, which searches loaded entries only. */
export function SearchDialog({jobs,landed,error,onClose,onFind}: {jobs:FlightJob[] | null; landed:ShippedJob[] | null; error:string | null; onClose:() => void; onFind?:((query:string) => void) | undefined}) {
 const dialog = useRef<HTMLDialogElement>(null);
 const input = useRef<HTMLInputElement>(null);
 const [query,setQuery] = useState("");
 const term = query.trim().toLowerCase();
 const match = (entry: {label:string; id:string}) => `${entry.label} ${entry.id}`.toLowerCase().includes(term);
 const go: Entry[] = navigation.filter(n => n.href).sort((a,b) => shortcutOrder.indexOf(a.id)-shortcutOrder.indexOf(b.id)).map(n => ({id:n.id, label:n.label, href:n.href, icon:n.id, meta:""})).filter(match);
 const flight: Entry[] = (jobs ?? []).map(job => ({id:job.id, label:job.title ?? job.id, href:jobHref(job.id), icon:"jobs" as const, phase:job.phase, meta:`${job.id} · ${phaseText(job.phase)}`})).filter(match);
 const recent: Entry[] = (landed ?? []).map(job => {
  const number = prNumber(job.pr_url);
  return {id:job.id, label:job.title ?? job.id, href:jobHref(job.id), icon:"jobs" as const, phase:"done", meta:number ? `${job.id} · ${number} merged` : job.id};
 }).filter(match);
 const groups = [["Go to", go], ["In flight", flight], ["Recently landed", recent]] as const;
 const entries = [...go, ...flight, ...recent];
 useLayoutEffect(() => {
  const opener = document.activeElement as HTMLElement | null;
  const element = dialog.current!;
  element.showModal(); input.current?.focus();
  return () => { element.close(); if (opener?.isConnected) opener.focus(); };
 },[]);
 return <dialog ref={dialog} class="search-dialog" aria-label="Search" onCancel={event => { event.preventDefault(); onClose(); }} onKeyDown={event => {
  const links = [...dialog.current!.querySelectorAll<HTMLElement>(".search-results a, .search-find")];
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
   event.preventDefault();
   const index = links.indexOf(document.activeElement as HTMLElement);
   const next = index < 0 ? event.key === "ArrowDown" ? 0 : links.length - 1 : (index + (event.key === "ArrowDown" ? 1 : -1) + links.length) % links.length;
   links[next]?.focus();
  } else if (event.key === "Enter" && event.target === input.current && !event.isComposing) {
   event.preventDefault(); links[0]?.click();
  }
 }}>
  <div class="search-header"><label class="search-field"><Icon name="search" size={16}/><input ref={input} type="search" aria-label="Search job IDs, titles and pages" placeholder="Job ID, title or page" value={query} onInput={event => setQuery(event.currentTarget.value)}/></label><button type="button" aria-label="Close search" onClick={onClose}>Close</button></div>
  <div class="search-results"><nav aria-label="Search results">{groups.map(([title, items]) => items.length ? <section key={title} class={`search-group${title === "Go to" ? " search-shortcuts" : ""}`} aria-label={title}><h2>{title}</h2><div class="search-items">{items.map(entry => <a key={entry.href} href={entry.href} onClick={onClose}>{entry.phase ? <PhaseDot phase={entry.phase}/> : <Icon name={entry.icon}/>}<span class="search-label"><span>{entry.label}</span>{entry.meta && <code>{entry.meta}</code>}</span>{!entry.phase && <span aria-hidden="true">&rarr;</span>}</a>)}</div></section> : null)}
    {onFind && term && <section class="search-group" aria-label="This transcript"><h2>This transcript</h2><button type="button" class="search-find" onClick={() => onFind(query.trim())}><Icon name="search"/><span class="search-label"><span>Find “{query.trim()}” in transcript</span><code>loaded entries only</code></span></button></section>}</nav>
   <p role="status">{error ?? (jobs === null ? "Loading in-flight jobs" : entries.length === 0 ? "No results" : `${entries.length} results`)}</p>
  </div>
  <p class="search-hint" aria-hidden="true">↑ ↓ move · ↵ open · esc close</p>
 </dialog>;
}
