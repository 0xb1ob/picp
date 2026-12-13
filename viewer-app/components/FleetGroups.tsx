import type { ComponentChild } from "preact";
import { useState } from "preact/hooks";
import type { SessionsResponse } from "../../src/viewer/api-types.ts";
import { jobHref } from "../routes.ts";

type SessionRow = SessionsResponse["workers"][number];
type FleetGroupId = NonNullable<SessionRow["fleet_group"]>["group"];
/** The groups in sidebar order with their labels (src/viewer/fleet-groups.ts FLEET_GROUP_ORDER). */
const GROUPS: [FleetGroupId, string][] = [["in_progress","In progress"],["automated_review","Automated review"],["waiting_for_team","Waiting for team"],["stuck","Stuck"],["done","Done"]];
/** Remembered collapsed groups, a JSON array of ids; absent or invalid is Done alone. */
export const COLLAPSED_KEY = "cp-sessions-fleet-collapsed";
function readCollapsed(): Set<string> {
 try {
  const stored = JSON.parse(window.localStorage?.getItem(COLLAPSED_KEY) ?? "null");
  if (Array.isArray(stored) && stored.every(v => typeof v === "string")) return new Set(stored);
 } catch { /* Unreadable: the default below. */ }
 return new Set(["done"]);
}
/** Waiting for team lists the team's rows first, then the operator's (holds, escalations, closes), each in order. */
const byOperator = (w: SessionRow): number => /^(?:held by operator:|awaiting operator:|reported, awaiting close$)/.test(w.fleet_group?.reason ?? "") ? 1 : 0;
function rememberCollapsed(ids: Set<string>) {
 try { window.localStorage?.setItem(COLLAPSED_KEY, JSON.stringify([...ids])); } catch (error) { console.warn(`fleet groups not persisted: ${(error as Error).message}`); }
}

/**
 * The Fleet's workers under one header button per non-empty group; a collapsed group renders no rows, and the group
 * holding `selected` stays open. Stuck rows pass their reason as `note`, Done rows their job page as `href`.
 */
export function FleetGroups({workers,done,selected,row}: {workers:SessionRow[];done:SessionRow[];selected:string | null;row:(w:SessionRow,note?:string,href?:string)=>ComponentChild}) {
 const [collapsed,setCollapsed]=useState(readCollapsed);
 const all=[...workers,...done];
 const forced=all.find(w=>w.id === selected)?.fleet_group?.group;
 const toggle=(id:FleetGroupId)=>{ if (id === forced) return; const next=new Set(collapsed); if (!next.delete(id)) next.add(id); setCollapsed(next); rememberCollapsed(next); };
 const ungrouped=workers.filter(w=>!w.fleet_group);
 return <>
  {GROUPS.map(([id,label])=>{
   const members=all.filter(w=>w.fleet_group?.group === id);
   if (id === "waiting_for_team") members.sort((a,b)=>byOperator(a)-byOperator(b));
   if (!members.length) return null;
   const open=id === forced || !collapsed.has(id);
   return <div key={id} class={`fleet-group fleet-group-${id}`} data-group={id}>
    <button type="button" class="fleet-group-head" aria-expanded={open} aria-controls={`fleet-group-${id}`} title={id === forced ? "Holds the open conversation" : undefined} onClick={()=>toggle(id)}>
     <span class="fleet-group-chevron" aria-hidden="true"/><span class="fleet-group-name">{label}</span><span class="fleet-group-count">{members.length}</span>
    </button>
    {open && <div id={`fleet-group-${id}`} class="fleet-group-rows">{members.map(w=><div key={w.id}>{row(w,id === "stuck" ? w.fleet_group!.reason : undefined,id === "done" ? jobHref(w.id) : undefined)}</div>)}</div>}
   </div>;
  })}
  {ungrouped.map(w=><div key={w.id}>{row(w)}</div>)}
 </>;
}
