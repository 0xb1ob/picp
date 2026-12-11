import type { ComponentChild } from "preact";
import { useContext } from "preact/hooks";
import type { SessionsResponse, ViewerJob } from "../../src/viewer/api-types.ts";
import { modelText } from "../../src/viewer/model-text.ts";
import { elapsed } from "../format.ts";
import { type ProjectSelection, selectionHash, selectionValue } from "../project-filter.ts";
import { sessionHref, withoutList } from "../routes.ts";
import { Icon } from "./icons.tsx";
import { ShellContext } from "./Shell.tsx";
import "./sessions-list.css";

type Worker = SessionsResponse["workers"][number];
/**
 * The phone Sessions list (design screen 15, `#sessions?list=1`): Operator card, the project filter rows and the Fleet.
 * A project row keeps the list open; Operator opens the chat under the chosen selection. Fleet: in-flight workers only.
 */
export function SessionsList({data,workers,selection,running,preview,flight,dot,phase}: {data:SessionsResponse;workers:Worker[];selection:ProjectSelection;
 running:number;preview:string;flight:Map<string,ViewerJob> | null;dot:(w:Worker)=>string;phase:(w:Worker)=>string}) {
 const shell = useContext(ShellContext);
 // Back from the Operator chat reopens that same chat (no remount); from any other chat it opens Operator.
 const chat = withoutList(location.hash.split("?")[1] ?? "");
 const operator = new URLSearchParams(chat).get("view") === "you" ? `#sessions?${chat}` : selectionHash(sessionHref("you"),selectionValue(selection));
 const asks = data.open_asks?.length ?? 0, current = selectionValue(selection);
 const kept = selection && "project" in selection && !(data.projects ?? []).includes(current) ? [current] : [];
 const values = ["",...[...(data.projects ?? []),...kept].sort()];
 const row = (href:string,mark:ComponentChild,title:string,sub:ComponentChild,tail:string,key?:string) =>
  <a key={key} class="sessions-list-row" href={href}><span class="sessions-list-mark">{mark}</span><span class="sessions-list-id"><b title={title}>{title}</b>{sub}</span><span class="sessions-list-tail">{tail}</span></a>;
 return <section class="sessions-list" aria-label="Sessions">
  <header class="sessions-list-head"><div class="sessions-list-tools"><button type="button" aria-label="Search" aria-haspopup="dialog" onClick={shell.openSearch}><Icon name="search" size={20}/></button></div><h1>Sessions</h1></header>
  <div class="sessions-list-page">
   <div class="sessions-list-group"><a class="sessions-list-row sessions-list-op" href={operator}>
    <span class="session-avatar session-avatar-bot" aria-hidden="true">OP</span>
    <span class="sessions-list-id"><b>Operator</b><span class="sessions-list-sub">{asks ? `${asks === 1 ? "One thing needs" : `${asks} things need`} your answer` : preview}</span></span>
    {asks > 0 && <span class="workspace-badge workspace-badge-ask" aria-label={`${asks} open`}>{asks}</span>}</a></div>
   <section class="sessions-list-section"><h2>Show messages from</h2><div class="sessions-list-group">
    {values.map(v => <a key={v || "all"} class="sessions-list-row sessions-list-project" href={selectionHash(location.hash,v)} aria-current={v === current ? "true" : undefined}>
     <span class="sessions-list-mark" aria-hidden="true">#</span><span class="sessions-list-id"><b title={v || "All projects"}>{v || "All projects"}</b></span>
     <span class="sessions-list-check" aria-hidden="true">{v === current && <Icon name="check" size={18}/>}</span></a>)}
   </div></section>
   <section class="sessions-list-section"><h2>Fleet<span>{running} running</span></h2><div class="sessions-list-group">
    {row(sessionHref("parent"),<span class={`session-dot session-dot-${data.parent.live ? "working" : "unknown"}`}/>,"CP parent",
     <span class="sessions-list-sub">{modelText(data.parent.context ?? {})}</span>,data.parent.live ? "active" : "idle")}
    {workers.map(w => { const job = flight?.get(w.id);
     return row(sessionHref("workers",w.id),<span class={`session-dot session-dot-${dot(w)}`}/>,job?.title || w.id,
      <span class="sessions-list-sub"><code>{w.id}</code></span>,job?.elapsed_seconds != null ? elapsed(job.elapsed_seconds) : phase(w),w.id); })}
   </div>{!workers.length &&<p class="sessions-list-empty">No workers</p>}</section>
  </div>
 </section>;
}
