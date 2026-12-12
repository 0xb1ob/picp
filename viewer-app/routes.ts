/**
 * The route table: Chat, Jobs, More on the phone (`primaryNav`), plus Overview and Decisions in the desktop sidebar
 * (`desktopNav`); Board, Map and History are Jobs views, every other page lives under More. Search lists them all.
 */
import type { EvidenceReference } from "../src/evidence-reference.ts";
import { withoutSelection } from "./project-filter.ts";
export const navigation = [
 {id:"overview", label:"Overview", href:"#overview"},
 {id:"decisions", label:"Decisions", href:"#decisions"},
 {id:"jobs", label:"Jobs", href:"#jobs"},
 {id:"sessions", label:"Chat", href:"#sessions"},
 {id:"stats", label:"Stats", href:"#stats"},
 {id:"reports", label:"Reports", href:"#reports"},
 {id:"more", label:"More", href:"#more"},
 {id:"board", label:"Board", href:"#board"},
 {id:"map", label:"Map", href:"#map"},
 {id:"schedules", label:"Schedules", href:"#schedules"},
 {id:"files", label:"Files", href:"#files"},
 {id:"settings", label:"Settings", href:"#settings"},
] as const;
/** The README's "Words you will see" table: the one glossary that decision cards and Overview rows link to. */
export const GLOSSARY_HREF = "https://github.com/0xb1ob/picp#words-you-will-see";
/** A board link made absolute on the Boards public URL leaves the dashboard: a new tab. A relative one stays put. */
export const newTab = (href: string): {target?: "_blank"; rel?: string} =>
 /^https?:\/\/[^/?#]+(?:\/[^?#]*)?\/boards\/[A-Za-z0-9][A-Za-z0-9_-]*\//i.test(href)
  ? {target:"_blank", rel:"noopener noreferrer"} : {};
export type NavId = typeof navigation[number]["id"];
/** The phone tab bar: Chat, Jobs, More. */
export const primaryNav: readonly NavId[] = ["sessions","jobs","more"];
/** The desktop sidebar (Apple v2 `.sb`): the Operator row, then Overview, Decisions, Jobs and More. */
export const desktopNav: readonly NavId[] = ["sessions","overview","decisions","jobs","more"];
/** The item a screen lights: a job, Board and Map are Jobs; Overview and Decisions own a desktop item, else More. */
export function navOwner(screen: Route["screen"], desktop = false): NavId {
 if (screen === "job" || screen === "board" || screen === "map") return "jobs";
 if (desktop && (screen === "overview" || screen === "decisions")) return screen;
 return screen === "sessions" || screen === "jobs" ? screen : "more";
}
export interface Route {screen:"overview" | "more" | "decisions" | "sessions" | "files" | "map" | "jobs" | "job" | "report" | "board" | "reports" | "schedules" | "settings" | "stats"; jobId?:string; section:"awaiting" | "decided" | null; query?:string; defaulted?:boolean}
export function route(hash: string): Route {
 const fallback: Route = {screen:"overview",section:null};
 let value: string; try { value = decodeURIComponent(hash.replace(/^#/,"")); } catch { return fallback; }
 if (/^(sessions|files|stats)(?:\?|$)/.test(hash.replace(/^#/,""))) {
  const [screen,...query]=hash.replace(/^#/,"").split("?");
  const params=new URLSearchParams(query.join("?"));
  if (screen === "sessions" && !params.has("view")) params.set("view","you");
  // Operator ↔ you opens on the Full transcript unless the hash chose (`transcript=0` is Decisions); the
  // app falls back to Decisions when the server refuses the transcript (`defaulted`, see decisionsFallback).
  const defaulted=screen === "sessions" && params.get("view") === "you" && !params.has("transcript");
  if (defaulted) params.set("transcript","1");
  return {...fallback,screen:screen as "sessions" | "files" | "stats",query:screen === "sessions" ? params.toString() : query.join("?"),...(defaulted ? {defaulted} : {})};
 }
 if (value === "jobs" || value === "board" || value === "reports" || value === "schedules") return {...fallback,screen:value};
 // Jobs History keeps its filters in the hash: `#jobs?view=history&q=…` (jobsHistoryHref).
 if (/^jobs\?view=history(?:&|$)/.test(hash.replace(/^#/,""))) return {...fallback,screen:"jobs",query:hash.replace(/^#jobs\?/,"")};
 // Project handoffs live on Reports: `#reports?view=handoffs&project=…` (handoffsHref).
 if (/^reports\?view=handoffs(?:&|$)/.test(hash.replace(/^#/,""))) return {...fallback,screen:"reports",query:hash.replace(/^#reports\?/,"")};
 // A list's project filter (`#jobs?project=…`, project-filter.ts); History and Handoffs matched above keep their own.
 const list=/^(overview|decisions|jobs|reports)\?(.*)$/.exec(hash.replace(/^#/,""));
 if (list) return {...fallback,screen:list[1] as "overview" | "decisions" | "jobs" | "reports",query:list[2]!};
 // `?tab=transcript` is the one Job query (jobTranscriptHref); any other query is not a job route.
 const job=/^job\/([A-Za-z0-9][A-Za-z0-9_-]{0,127})(\?tab=transcript)?$/.exec(value);
 if (job) return {...fallback,screen:"job",jobId:job[1]!,...(job[2] ? {query:"tab=transcript"} : {})};
 if (value.startsWith("job/")) return fallback;
 const report=/^report\/([A-Za-z0-9][A-Za-z0-9_-]{0,127})$/.exec(value);
 if (report) return {...fallback,screen:"report",jobId:report[1]!};
 if (value === "more" || value === "decisions" || value === "map" || value === "settings") return {...fallback,screen:value};
 // Awaiting and Decided are one Decisions page (audit P4 #24): their old hashes scroll to its sections.
 if (value === "awaiting" || value === "decided") return {...fallback,screen:"decisions",section:value};
 // M2 retired Answers to acknowledge: a stale `#answers` link opens Reports, where the answer reports live.
 if (value === "answers") return {...fallback,screen:"reports"};
 if (/^overview\/(awaiting|decided)$/.test(value)) return {...fallback,section:value.slice(9) as Route["section"]};
 if (value === "dashboard") return {...fallback,screen:"jobs"};
 if (/^(session\/)?cp-[A-Za-z0-9_-]+$/.test(value)) {
  const id=value.replace(/^session\//,"");
  return route(sessionHref(id === "cp-parent" ? "parent" : "workers",id === "cp-parent" ? undefined : id));
 }
 if (/^(files|git)\//.test(value)) {
  const [,root,...path]=value.split("/");
  return root ? route(filesHref(root,path.join("/"))) : fallback;
 }
 return fallback;
}
/** The JSON a detail screen (sessions, files) loads for `current`: the hash's own query, so a deep link reaches the API. */
export function screenDataUrl(current: Route): string {
 const query=new URLSearchParams(current.screen === "sessions" ? withoutSelection(current.query) : current.query);
 // The composer's draft and reference (composerHref) and the project selection stay in the hash, never the API.
 query.delete("draft");
 query.delete("ref");
 query.delete("append");
 query.delete("list");
 if (current.screen !== "sessions") query.set("view","screen");
 return `/api/${current.screen}?${query}`;
}
export const sessionHref = (tier:"you" | "parent" | "workers", id?:string): string => `#sessions?${new URLSearchParams({view:tier,...(id ? {id} : {})})}`;
/**
 * The phone Sessions list (`list=1`, design screen 15) is view-only: dropped before the API and the screen's key, so
 * `withList` over the chat's own hash (view, id, selection kept) and `withoutList` back never remount the chat.
 */
export const withoutList = (query: string): string => { const q=new URLSearchParams(query); q.delete("list"); return q.toString(); };
export const withList = (hash: string): string => {
 // A composer link's one-shot draft must not prefill the chat again on the way back from the list.
 const q=new URLSearchParams(hash.split("?")[1] ?? ""); for (const key of ["draft","ref","append"]) q.delete(key);
 q.set("list","1"); return `#sessions?${q}`;
};
/** The Full transcript with its composer prefilled; with `reference` the draft only fills an empty composer, unless
 * `append` (typed text, not a suggestion) joins it to a kept draft on a new line. */
export const composerHref = (draft: string, reference?: EvidenceReference, append = false): string =>
 `#sessions?${new URLSearchParams({view:"you",transcript:"1",...(draft || !reference ? {draft} : {}),...(reference ? {ref:JSON.stringify(reference)} : {}),...(append && draft ? {append:"1"} : {})})}`;
/** Operator ↔ you's recorded Decisions: an explicit choice, since the bare view opens the Full transcript. */
export const DECISIONS_HREF = "#sessions?view=you&transcript=0";
/** A defaulted Full transcript the server refused (403: not served here) becomes Decisions, silently. */
export const decisionsFallback = (current: Route): Route => {
 const query=new URLSearchParams(current.query); query.set("transcript","0");
 return {...current,query:query.toString(),defaulted:false};
};
export const filesHref = (root:string,path=""): string => `#files?${new URLSearchParams({root,path})}`;
const JOB_ID=/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
export const jobHref = (id: string): string => JOB_ID.test(id) ? `#job/${encodeURIComponent(id)}` : "#jobs";
/** Job detail opened on its Transcript tab, phone included (ordinary jobHref keeps the per-width default). */
export const jobTranscriptHref = (id: string): string => JOB_ID.test(id) ? `#job/${encodeURIComponent(id)}?tab=transcript` : "#jobs";
/** A job's report.md as a readable page: a stable, shareable link that opens on a fresh load. */
export const reportHref = (id: string): string => JOB_ID.test(id) ? `#report/${encodeURIComponent(id)}` : "#reports";
/** Jobs History with its filters; empty values are left out so the hash stays short. */
export const jobsHistoryHref = (filters: Record<string, string | number | null | undefined> = {}): string => {
 const query = new URLSearchParams({view:"history"});
 for (const [key,value] of Object.entries(filters)) if (value !== null && value !== undefined && String(value).trim()) query.set(key,String(value).trim());
 return `#jobs?${query}`;
};
/** Reports' project handoffs view, optionally one project's group. */
export const handoffsHref = (project?: string | null): string => `#reports?${new URLSearchParams({view:"handoffs",...(project ? {project} : {})})}`;
