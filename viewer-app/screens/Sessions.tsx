import { ToolRunRow } from "../components/ToolRunRow.tsx";
import { type ComponentChild, createContext } from "preact";
import { useContext, useEffect, useId, useLayoutEffect, useRef, useState } from "preact/hooks";
import { matchesSelection, type ProjectSelection, selectionHash, selectionValue } from "../project-filter.ts";
import type { ContextUsage, JobResponse, SessionEntry, SessionsResponse } from "../../src/viewer/api-types.ts";
import { AboutCard, AboutJob, aboutState, BriefCard, useAboutJob, WatchBar } from "../components/AboutJob.tsx";
import { contextText } from "../components/ContextChip.tsx";
import { modelText } from "../../src/viewer/model-text.ts";
import { elapsed, jobSuffix, stamp, time } from "../format.ts";
import { jobHref, jobTranscriptHref, newTab, sessionHref, withList } from "../routes.ts";
import { SessionsList } from "../components/SessionsList.tsx";
import { InlineText, Linked, Markdown } from "../components/Markdown.tsx";
import { PrChips } from "../components/PrChip.tsx";
import { Icon } from "../components/icons.tsx";
import { OperatorComposer } from "../components/OperatorComposer.tsx";
import { turnBusy, turnSteps, WorkingBlock } from "../components/WorkingBlock.tsx";
import { useWorkspaceSurfaces } from "../components/WorkspaceSurfaces.tsx";
import { TranscriptAsk } from "../components/TranscriptAsk.tsx";
import { TranscriptImages } from "../components/TranscriptImages.tsx";
import { TranscriptFiles } from "../components/TranscriptFiles.tsx";
import { TranscriptSkills } from "../components/TranscriptSkills.tsx";
import { PendingBubble } from "../components/PendingBubble.tsx";
import { DriverBadge, RoleBadge } from "../components/JobSignals.tsx";
import { FleetGroups } from "../components/FleetGroups.tsx";
import { transcriptHasSend } from "../pending-sends.ts";
import { ShellContext } from "../components/Shell.tsx";
import { PageHeader } from "../components/PageHeader.tsx";
import { VersionBadge } from "../components/VersionBadge.tsx";
import { badgeView } from "../use-version.ts";
import { RestartSession, restartShown } from "../components/RestartSession.tsx";
import { ParentRestart } from "../components/ParentRestart.tsx";
import { type ControlView, controlReady, liveReply } from "../control.ts";
import { useViewportFit } from "../viewport-fit.ts";
import { useAnswering } from "../components/Answering.tsx";
import { QuestionDock } from "../components/QuestionDock.tsx";
import { dayKey, dayStarts, isActivity, isOwn, lastDay, rollups, type Row, rowHead, rows } from "../session-rows.ts";
import { InRollup, type OpenTranscript, RelayRollup, transcriptClick } from "../components/RelayRollup.tsx";

/** A tool call/result longer than this shows its head, with the rest behind one "show all" link. */
const TOOL_TEXT_MAX = 1200;
/** A project row's href drops `transcript=` (a fresh open gets the defaulted Full transcript); a plain click
 * keeps the route and only moves the selection, as the dropdown did: no re-read, no remount. */
function rowHash(hash: string, value: string): string {
 const [path = "", query = ""] = selectionHash(hash, value).split("?"), q = new URLSearchParams(query);
 q.delete("transcript");
 const rest = q.toString();
 return rest ? `${path}?${rest}` : path;
}
const plainClick = (e: MouseEvent): boolean => !(e.button > 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey);
function pickRow(e: MouseEvent, value: string): void {
 if (!plainClick(e)) return;
 e.preventDefault();
 location.hash = selectionHash(location.hash, value);
}
type Worker = SessionsResponse["workers"][number];
/** Live the way the Overview's `health()` counts it: an in-flight job whose run has not exited, held-idle included. */
export const countedLive = (w: Worker): boolean => ["waiting","held","launching"].includes(w.phase ?? "") && ["starting","working","idle"].includes(w.run_phase ?? "");
const full = (n: number): string => n.toLocaleString("en");
/** The share of the compaction threshold reached, or null when the tokens or the threshold are unknown. */
const compactPct = (u: ContextUsage): number | null => u.tokens !== null && u.compact_at ? Math.round((u.tokens / u.compact_at) * 100) : null;
/** Absolute figures for the title: tokens used, the compaction threshold and the model's window, each when known. */
function ctxTitle(u: ContextUsage): string {
 if (u.tokens === null) return contextText(u);
 const c = compactPct(u);
 return [`${full(u.tokens)} tokens used`, c !== null ? `compaction at ${full(u.compact_at!)} (${c}%)` : null,
  u.window !== null && u.percent !== null ? `model max ${full(u.window)} (${Math.round(u.percent)}%)` : u.reason].filter(Boolean).join(" · ");
}
/** The header's share: of the compaction threshold when known, else of the model window. */
const headerPct = (u: ContextUsage): number | null => compactPct(u) ?? (u.percent !== null ? Math.round(u.percent) : null);
/** The context percent alone (`16%`), or with `label` the header's `36% context`; full figures sit in its title. */
function CtxPct({usage,label=false}: {usage:ContextUsage | null | undefined;label?:boolean}) {
 if (!usage) return null;
 const pct = label ? headerPct(usage) : usage.percent !== null ? Math.round(usage.percent) : null;
 const text = pct === null ? "ctx n/a" : label ? `${pct}% context` : `${pct}%`;
 return <span class={`session-ctx ctx-${usage.level ?? "unknown"}`} title={ctxTitle(usage)}>{text}</span>;
}
/** Apple v2 context ring (design `.ctx`): an r=6 arc drawn by SVG attributes, so the CSP needs no style attribute. */
const RING = 2 * Math.PI * 6;
function CtxRing({usage}: {usage:ContextUsage | null | undefined}) {
 if (!usage) return null;
 const pct = headerPct(usage);
 return <span class="session-ctx-ring"><svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
  <circle cx="8" cy="8" r="6" stroke="currentColor" stroke-opacity=".22" stroke-width="2.2"/>
  {pct !== null && <circle class="session-ctx-arc" cx="8" cy="8" r="6" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-dasharray={`${(Math.min(pct,100)/100*RING).toFixed(1)} ${RING.toFixed(1)}`}/>}
 </svg><CtxPct usage={usage} label/></span>;
}
const workerPhase = (w: Worker): string => w.run_phase ?? "no run status";
const workerDot = (w: Worker): string => w.phase === "held" || w.phase === "failed" ? w.phase : w.run_phase ?? "unknown";
/** The selected session's recorded CLI: operator, parent or the shown worker; undefined renders `unknown`. */
const selectedDriver = (data: SessionsResponse) => data.selected === "you" ? data.operator_driver
 : data.selected === "parent" ? data.parent.driver : data.workers.find(w => w.id === data.session_id)?.driver;
/**
 * The conversation header's state line and dot, from recorded facts only: missing busy is unknown (never Idle), an older
 * file names no model, and a parent's recorded activity is not liveness.
 */
function headerState(data: SessionsResponse, status: ControlView["status"] | undefined, history: boolean, job?: JobResponse["job"]): {text: string; dot: string} {
 if (data.selected === "parent") return {text: `${data.parent.live ? "Recorded activity" : "No recent recorded activity"} · ${modelText(data.parent.context ?? {})}`, dot: data.parent.live ? "working" : "unknown"};
 const w = data.selected === "workers" ? data.workers.find(w => w.id === data.session_id) : undefined;
 // Apple v2 screens 04/16: "Running · 14 min · picp"; the model moved to About's Details.
 if (w) return {text: [aboutState(w, job), w.project].filter(Boolean).join(" · "), dot: workerDot(w)};
 if (data.selected !== "you" || data.transcript !== true) return {text: data.subtitle, dot: "unknown"};
 if (history) return {text: "Historical transcript", dot: "unknown"};
 const state = !status ? "Checking status" : "error" in status ? "Status unavailable" : !status.enabled ? "Dashboard control off" : status.offline ? "Offline"
  : !status.running ? "Not running" : status.busy === true ? "Working" : status.busy === false ? "Idle" : "Status unknown";
 return {text: `${state} · ${modelText(data.operator_context ?? {})}`, dot: state === "Working" ? "working" : state === "Idle" ? "idle" : "unknown"};
}
function readStored(key: string): string | null {
 if (typeof window === "undefined") return null;
 try { return window.localStorage?.getItem(key) ?? null; } catch { return null; }
}
function remember(key: string, value: string, what: string) {
 try { window.localStorage?.setItem(key, value); } catch (error) { console.warn(`${what} not persisted: ${(error as Error).message}`); }
}
/** One remembered choice, shared by every view: absent means tool calls are hidden (cp-hidetools). */
const TOOLS_KEY = "cp-sessions-tool-calls";
const readToolCalls = (): boolean => readStored(TOOLS_KEY) === "1";
const rememberToolCalls = (show: boolean) => remember(TOOLS_KEY, show ? "1" : "0", "tool-call toggle");
/** Absent hides activity (tool steps, bridge wake rows) while tool calls are hidden too (cp-b60y D). */
const ACTIVITY_KEY = "cp-sessions-activity";
const readActivity = (): boolean => readStored(ACTIVITY_KEY) === "1";
const rememberActivity = (show: boolean) => remember(ACTIVITY_KEY, show ? "1" : "0", "activity toggle");
/** The project list's remembered state, "1" collapsed or "0" open; absent collapses past COLLAPSE_OVER projects. */
const PROJECTS_KEY = "cp-sessions-projects-collapsed";
const COLLAPSE_OVER = 5;
const narrow = () => typeof matchMedia === "function" && !matchMedia("(min-width: 900px)").matches;
/**
 * The project rows under Operator (All, the session's projects, a selection outside them) behind one header naming
 * the active filter; a click moves the hash and, on a narrow screen, folds the list.
 */
function ProjectRows({names,selection,filterable,you}: {names:readonly string[];selection:ProjectSelection;filterable:boolean;you:string}) {
 const id=useId(), [stored,setStored]=useState(()=>readStored(PROJECTS_KEY));
 const current=selectionValue(selection), kept=selection && "project" in selection && !names.includes(current) ? [current] : [];
 const values=["",...[...names,...kept].sort()];
 const collapsed=stored === null ? values.length-1 > COLLAPSE_OVER : stored === "1";
 const fold=(next:boolean)=>{const v=next ? "1" : "0"; setStored(v); remember(PROJECTS_KEY,v,"project list");};
 const label=!selection ? "All projects" : "project" in selection ? selection.project : "Untagged";
 return <>
  <button type="button" class="project-rows-head" aria-expanded={!collapsed} aria-controls={id} aria-label={`Project filter: ${label}`} title={label} onClick={()=>fold(!collapsed)}>
   <span aria-hidden="true">#</span><span class="project-rows-name">{label}</span><span class="project-rows-chevron" aria-hidden="true">{collapsed ? "▸" : "▾"}</span></button>
  <ul id={id} class="project-rows" aria-label="Projects" hidden={collapsed}>{values.map(v=><li key={v || "all"}>
  <a href={rowHash(filterable ? location.hash : you,v)} onClick={e=>{if(filterable) pickRow(e,v); if(plainClick(e) && narrow()) fold(true);}} class="project-row" aria-current={filterable && v === current ? "page" : undefined} title={v || "All projects"}>
   <span aria-hidden="true">#</span><span class="project-row-name">{v || "All projects"}</span></a></li>)}</ul>
 </>;
}

const isBubble = (e: SessionEntry) => e.kind === "say" || e.kind === "via";
type Segment = NonNullable<SessionEntry["segments"]>[number];
/** Under a project selection, each split reply's matching sections by entry id; null is All (every section). */
const VisibleSections = createContext<Map<string,Segment[]> | null>(null);
/** The entries a selection keeps, before rows and days: a split reply by its sections, any other by its projects. */
function selectEntries(entries: SessionEntry[], selection: ProjectSelection): {entries:SessionEntry[]; sections:Map<string,Segment[]> | null} {
 if (!selection) return {entries,sections:null};
 const sections = new Map<string,Segment[]>(), kept = entries.filter(e => {
  if (!e.segments) return matchesSelection(e.projects,selection);
  const visible = e.segments.filter(s => matchesSelection(s.projects,selection));
  if (visible.length) sections.set(e.id,visible);
  return visible.length > 0;
 });
 return {entries:kept,sections};
}
/** Consecutive messages from one author within this gap share one header (who and time). */
const GROUP_GAP_MS = 5 * 60_000;
/** An opened relay longer than this many lines shows its head, the rest behind "Show more". */
const RELAY_LINES = 6;
/**
 * Bubbles that open a group: the first, a new author or day, after a notice or card, or a long gap.
 * Tool calls never split a group; a run of steps holding a wake notice does.
 */
function groupStarts(rowList: Row[], days: Map<string,string>, card?: string): Set<string> {
 const starts = new Set<string>();
 let prev: SessionEntry | undefined;
 for (const row of rowList) {
  if (row.kind === "steps") { if (row.notice) prev = undefined; continue; }
  if (row.kind === "rollup") { for (const id of groupStarts(row.turns.flat(), days)) starts.add(id); prev = undefined; continue; }
  const e = row.entry;
  if (!isBubble(e) || e.id === card) { prev = undefined; continue; }
  const gap = prev && e.at && prev.at ? Date.parse(e.at)-Date.parse(prev.at) : 0;
  if (!prev || days.has(e.id) || prev.who !== e.who || !(gap <= GROUP_GAP_MS)) starts.add(e.id);
  prev = e;
 }
 return starts;
}
/** An open run shows its last rows; the rest stay one "N earlier" toggle away (Tools on shows every row). */
const STEPS_TAIL = 3;
/**
 * A run of steps (chat v2): one pill opening one card — the wake notice with its own toggle, "N earlier", compact
 * time-first tool rows and, for a recorded job, its transcript link. Tools on (no `onToggle`) shows every card open.
 */
function Steps({row,open,onToggle,onTranscript}: {row:Extract<Row,{kind:"steps"}>;open:boolean;onToggle?:()=>void;onTranscript?:OpenTranscript}) {
 const job=row.notice?.bridge?.job ?? null, tucked=useContext(InRollup);
 const [all,setAll]=useState(false), extra=onToggle ? Math.max(0,row.entries.length-STEPS_TAIL) : 0;
 // Open, a summary preview would repeat the first row right below it; the job suffix never does (its title is the id).
 return <ToolRunRow steps count={row.entries.length+(row.notice ? 1 : 0)} detail={job ? jobSuffix(job) : open ? null : row.entries.find(e=>e.summary)?.summary} title={job ?? undefined} open={open} onToggle={onToggle} notice={row.notice && (open || !tucked) && <BridgeNotice entry={row.notice} clock={clockOf(row.notice)} chips/>}>
  {extra > 0 && <button type="button" class="session-steps-earlier" aria-expanded={all} onClick={()=>setAll(!all)}>{extra} earlier <span aria-hidden="true">{all ? "▾" : "▸"}</span></button>}
  <div class="session-steps-rows">{row.entries.slice(all ? 0 : extra).map(e=><Entry key={e.id} entry={e}/>)}</div>
  {job && <a class="session-steps-link" href={jobTranscriptHref(job)} title={job} onClick={transcriptClick(job,onTranscript)}>Open job transcript →</a>}
 </ToolRunRow>;
}
const clockOf=(e:SessionEntry)=><code class="session-time">{dayKey(e.at) ? time(e.at) : "-"}</code>;
const dayPill=(id:string,at:string,label:string)=><p key={`day-${id}`} class="session-day"><time dateTime={dayKey(at)!}>{label}</time></p>;
const baseName=(path:string)=>path.replace(/\/+$/,"").split("/").at(-1) || path;
/** A parsed cp-bridge notice: one row (chip, verb, job, receipt, notice toggle), the body below; `chips`: basenames. */
function BridgeNotice({entry:e,clock,chips=false}: {entry:SessionEntry;clock:ComponentChild;chips?:boolean}) {
 const [open,setOpen]=useState(false);
 const b=e.bridge!;
 const lines=e.text.length ? e.text.split("\n") : [];
 const links=e.paths ?? [];
 // A coalesced batch carries one `paths:` block per relay: drop each block, keep every relay's prose.
 let inPaths=false;
 const prose=(links.length ? lines.filter(line=>line.trim() === "paths:" ? !(inPaths=true) : !(inPaths &&= line.startsWith("- "))) : lines).join("\n").replace(/\n+$/,"");
 const multi=e.text.includes("\n");
 const receipt=b.receipt?.replaceAll("_", " ");
 return <article class="session-message session-notice session-system session-bridge">
  {clock}
  <div class="session-body">
   <div class="session-bridge-line">
    <span class="session-bridge-chip">bridge</span>
    <span class="session-bridge-what">{b.kind === "wake" ? "woke" : b.kind.replaceAll("_", " ")}{b.job && <> <a href={jobHref(b.job)}>{b.job}</a></>}</span>
    {receipt && <small class="session-bridge-receipt">· {receipt}</small>}
    {multi && <button type="button" class="session-notice-line" aria-expanded={open} aria-label={open ? "Hide notice" : "Show notice"} onClick={()=>setOpen(!open)}>notice <span aria-hidden="true">{open ? "▾" : "▸"}</span></button>}
   </div>
   {multi ? open && <div class="session-notice-rest">{prose && <p><InlineText text={prose} links={e.links}/></p>}
    {links.length > 0 && <ul class={chips ? "session-notice-paths session-notice-chips" : "session-notice-paths"}>
     {links.map(link=><li key={link.path}>
      {link.href ? <a href={link.href} title={link.path}>{chips ? baseName(link.path) : link.path}</a>
       : <code title={link.path}>{chips ? baseName(link.path) : link.path}</code>}
      {link.read && <a href={link.read} {...newTab(link.read)}>read</a>}
     </li>)}</ul>}</div>
    : prose ? <p><InlineText text={prose} links={e.links}/></p> : null}
  </div>
 </article>;
}
/**
 * A cp-bridge wake or escalation, or any other system entry (compaction, custom messages): one muted line, the rest and a
 * relay's `paths:` links behind one expander (mobile-chat-layout). An opened relay past RELAY_LINES shows its head and "Show more".
 */
function Notice({entry:e,clock}: {entry:SessionEntry;clock:ComponentChild}) {
 const [open,setOpen]=useState(false);
 const [full,setFull]=useState(false);
 const lines=e.text.split("\n");
 const links=e.paths ?? [];
 const at=links.length ? lines.findIndex(line=>line.trim() === "paths:") : -1;
 const rest=lines.slice(1,at < 0 ? undefined : at);
 const shown=full ? rest : rest.slice(0,RELAY_LINES);
 const more=lines.length-1;
 return <article class={`session-message session-notice session-system${e.tag === "bridge" ? " session-bridge" : ""}`}>
  {clock}
  <div class="session-body">
   <div class="session-who"><span>{e.who}</span>{e.tag && <span>{e.tag}</span>}</div>
   {/* Open, the first line is text (its links clickable); the toggle stays a button with only its count. */}
   {more > 0 ? <>{open && <p><InlineText text={lines[0]!} links={e.links}/></p>}<button type="button" class="session-notice-line" aria-expanded={open} onClick={()=>setOpen(!open)}>{!open && <span>{lines[0]}</span>}<small>{more} more line{more === 1 ? "" : "s"}</small></button></>
    : <p><InlineText text={e.text} links={e.links}/></p>}
   {open && <div class="session-notice-rest">
    {shown.length > 0 && <p><InlineText text={shown.join("\n")} links={e.links}/></p>}
    {shown.length < rest.length && <button type="button" class="session-notice-more" onClick={()=>setFull(true)}>Show more ({rest.length-shown.length} line{rest.length-shown.length === 1 ? "" : "s"})</button>}
    {links.length > 0 && <ul class="session-notice-paths">{links.map(link=><li key={link.path}>
     {link.href ? <a href={link.href}>{link.path}</a> : <code>{link.path}</code>}
     {link.read && <a href={link.read} {...newTab(link.read)}>read</a>}
    </li>)}</ul>}
   </div>}
  </div>
 </article>;
}
/** A message bubble: your side a right-hand pill, time below; the session a card under avatar, name and time. */
const initials = (who: string) => who.replace(/[^A-Za-z]/g,"").slice(0,2).toUpperCase();
function Bubble({entry:e,first,you}: {entry:SessionEntry;first:boolean;you:boolean}) {
 // In the operator transcript the person is "You" and the session they talk to is "Operator" (frame 06); other views keep the recorded name.
 const own = isOwn(e), who = you ? (own ? "You" : e.who === "Assistant" ? "Operator" : e.who) : e.who;
 // Issue 589: a multi-project reply renders one section per project; the toggle shows the reply unsplit.
 const visible = useContext(VisibleSections)?.get(e.id);
 // The original toggle always renders the untouched entry; a selection only narrows the split sections.
 const [original, setOriginal] = useState(false), split = e.segments && !original ? visible ?? e.segments : undefined;
 const folded = e.collapsed && !original ? (e.collapsed === "hidden" ? "NO-PROJECT reply" : "original reply (re-sent with project headers)") : undefined;
 // Apple v2: a dashboard click on an ask is a compact "Answered 14:12 [Keep]" pill; the dc- id moves to a title.
 const answer = e.dashboard_id && e.ask_id && e.text.startsWith(`${e.ask_id}: `) ? e.text.slice(e.ask_id.length+2) : null;
 const source = e.dashboard_id ? <span class="session-source" title={`dashboard ${e.dashboard_id}${e.ask_id ? ` · ${e.ask_id}` : ""}`}>{answer !== null ? "Answered" : "From dashboard"}</span> : e.tag && <span>{e.tag}</span>;
 // A group names its author once: later own bubbles keep only their time (the "You" name is screen-reader text).
 const meta = <div class="session-who">{own ? (you || first) && <span class={you ? "session-who-name" : undefined}>{who}</span> : <><span class={`session-avatar${who === "Operator" ? " session-avatar-bot" : who === "Worker" ? " session-avatar-worker" : ""}`} aria-hidden="true">{who === "Worker" ? <Icon name="worker" size={13}/> : initials(who)}</span><span>{who}</span></>}{e.project && <span class="session-project">{e.project}</span>}{source}{dayKey(e.at) && <time class="session-time" dateTime={e.at}>{time(e.at)}</time>}</div>;
 return <article class={`session-message session-say session-bubble ${own ? "session-own" : "session-other"}${answer !== null ? " session-answer" : ""}${first ? "" : " session-grouped"}`}>
  {!own && first && meta}
  {answer !== null && meta}
  {answer !== null ? <div class="session-body"><p>{answer}</p></div> : <div class="session-body">{folded ? <button type="button" class="session-original session-collapsed" aria-expanded={false} onClick={()=>setOriginal(true)}>{folded}</button> : split ? split.map((s,i)=><section key={i} class="session-segment">{s.projects.length > 0 && <span class="session-project">{s.projects.join(", ")}</span>}<Markdown text={s.text} links={e.links} fold={!own}/></section>) : <Markdown text={e.text} links={e.links} fold={!own}/>}{e.segments && !folded && <button type="button" class="session-original" aria-pressed={original} onClick={()=>setOriginal(!original)}>{original ? "Split by project" : "Show original"}</button>}{e.images?.length ? <TranscriptImages ids={e.images}/> : null}{e.files?.length ? <TranscriptFiles ids={e.files} metadata={e.file_metadata}/> : null}{e.skills?.length ? <TranscriptSkills names={e.skills}/> : null}{e.send_id && <code class="session-send">send {e.send_id}</code>}</div>}
  {own && answer === null && meta}
 </article>;
}
function Entry({entry:e,first=true,you=false,chat=false}: {entry:SessionEntry;first?:boolean;you?:boolean;chat?:boolean}) {
 const trace=e.trace.filter(step=>step.at);
 const clock=clockOf(e);
 const head=e.kind === "tool" && e.text.length > TOOL_TEXT_MAX ? e.text.slice(0,TOOL_TEXT_MAX) : e.text;
 return <div class={e.failed ? "session-entry session-failed" : "session-entry"}>
  {e.kind === "tool" ? <details class="session-tool"><summary>{clock}<code title={e.name ?? undefined}>{e.name === "thinking" ? "think" : e.name}</code><span>{e.summary}</span></summary><pre><Linked text={head} links={e.links} chips={false}/></pre>{head !== e.text && <details class="session-tool-all"><summary>show all</summary><pre><Linked text={e.text.slice(TOOL_TEXT_MAX)} links={e.links} chips={false}/></pre></details>}</details> :
   e.kind === "system" || e.tag === "bridge" ? (e.bridge ? <BridgeNotice entry={e} clock={clock}/> : <Notice entry={e} clock={clock}/>) :
   isBubble(e) ? <Bubble entry={e} first={first} you={you}/> :
   // The chat's ask cards are design `.qm` rows; the Decisions trace keeps the card below.
   chat && e.ask ? <article class="session-message session-ask-row"><div class={`session-body${e.ask.state === "open" ? " session-awaiting" : ""}`} title={e.text}>
    <span class={`session-ask-icon session-ask-icon-${e.ask.state}`} aria-hidden="true">{e.ask.state === "open" ? "?" : e.ask.state === "answered" ? <Icon name="check" size={14}/> : "–"}</span>
    <p class="session-oneline"><InlineText text={e.text} links={e.links}/></p><TranscriptAsk ask={e.ask}/></div></article> :
   // Ask and decision cards keep their card look.
   <article class="session-message session-notice">
    {clock}<div class={`session-body ${e.tag === "awaiting you" ? "session-awaiting" : ""}`}><div class="session-who"><span>{e.who}</span>{e.tag && <span>{e.tag}</span>}</div><p class={e.ask?.state === "open" ? "session-oneline" : undefined}><InlineText text={e.text} links={e.links}/></p>{e.ask && <TranscriptAsk ask={e.ask}/>}{e.send_id && <code class="session-send">send {e.send_id}</code>}{e.dashboard_id && <code class="session-send">dashboard {e.dashboard_id}{e.ask_id ? ` · ${e.ask_id}` : ""}</code>}</div>
   </article>}
  {trace.length>0 && <div class="session-trace">{trace.map((step,i)=><details key={`${step.id}-${i}`}><summary><span>{i === 0 && `${step.id} · `}{step.label} {time(step.at!)}</span>{i<trace.length-1 && " →"}</summary><p><InlineText text={step.detail}/></p></details>)}</div>}
 </div>;
}
/** Close the menu a tap came from. */
const closeMenu = (e: {currentTarget: EventTarget | null}) => { const menu = (e.currentTarget as Element | null)?.closest?.("details"); if (menu) (menu as HTMLDetailsElement).open = false; };
/**
 * The phone top bar (chat v2): back, avatar, the name (a menu with every session) over the state line,
 * and one ⋯ sheet: the state with ctx, tools, search, file, version, restart.
 * It replaces the shell header and the heading below 900 px; desktop keeps its sidebar and heading.
 */
const sessionWhen = new Intl.DateTimeFormat("en",{month:"short",day:"numeric",hour:"2-digit",minute:"2-digit"});
function sessionOptionLabel(at: string, current: boolean): string {
 const date = new Date(at), when = Number.isNaN(date.getTime()) ? at : sessionWhen.format(date);
 return current ? `${when} · current` : when;
}
const fileOptions = (files: {id:string;at:string}[]) => files.map((s,i)=><option key={s.id} value={s.id} title={s.id}>{sessionOptionLabel(s.at,i === 0)}</option>);
/** Another transcript file keeps the hash's project selection and composer link. */
function openFile(id: string) {
 const query=new URLSearchParams(location.hash.split("?")[1] ?? "");
 query.set("view","you"); query.set("transcript","1"); query.set("session",id);
 window.location.hash=`#sessions?${query}`;
}
function SessionBar({data,control,context,toolCalls,showTools,hiddenTools,onTools,activity,showActivity,onActivity,state,conversations,back,name,about}: {data:SessionsResponse;control:ControlView | undefined;context:ContextUsage | null | undefined;toolCalls:number;showTools:boolean;hiddenTools:number;onTools:()=>void;activity:number;showActivity:boolean;onActivity:()=>void;state:{text:string;dot:string};conversations:ComponentChild;back:string;name:string;about:ComponentChild}) {
 const shell = useContext(ShellContext);
 const composer = data.transcript === true && control;
 const files = data.operator_sessions ?? [];
 const views = [["you","Operator ↔ you"],["parent","CP parent"],["workers","Workers"]] as const;
 const alert = !!shell.version && badgeView(shell.version, null).level === "alert";
 return <header class="session-bar">
  <a class="session-bar-icon" href={back} aria-label="Back to Sessions"><Icon name="back"/></a>
  {conversations}
  {data.selected !== "workers" && <span class={data.selected === "you" ? "session-avatar session-avatar-bot" : "session-avatar"} aria-hidden="true">{data.selected === "you" ? "OP" : "CP"}</span>}
  <div class="session-bar-id">
   <strong>{name}</strong>
   <span class="session-bar-sub"><span class={`session-dot session-dot-${state.dot}`} role="img" aria-label={state.text} title={state.text}/><span aria-hidden="true">{state.text}</span></span>
  </div>
  <span class={`shell-live shell-live-${shell.status}`} role="status" aria-label={`Data ${shell.status}`} title={shell.status}><span/></span>
  {about}
  <details class="session-bar-menu session-bar-more">
   <summary aria-label="More" title="More"><Icon name="more"/>{alert && <span class="shell-more-dot" role="status" aria-label="Version alert"/>}</summary>
   <div class="session-bar-sheet">
    <p class="session-bar-state" role="status"><span class={`session-dot session-dot-${state.dot}`}/><span>{state.text}</span><DriverBadge driver={selectedDriver(data)}/><CtxPct usage={context} label/></p>
    <nav class="session-bar-views" aria-label="Session streams">
     {views.map(([id,label]) => <a key={id} href={sessionHref(id)} aria-current={data.selected === id ? "page" : undefined} onClick={closeMenu}>{label}</a>)}
     {data.workers.map(w => <a key={w.id} class="session-bar-worker" href={sessionHref("workers",w.id)}
      aria-current={data.selected === "workers" && data.session_id === w.id ? "page" : undefined} onClick={closeMenu}>
      <span class={`session-dot session-dot-${workerDot(w)}`}/><span>{w.id}</span>
      <RoleBadge role={w.worker_role}/><small>{workerPhase(w)}</small>
     </a>)}
    </nav>
    {toolCalls > 0 && <button type="button" aria-pressed={showTools} onClick={e => { onTools(); closeMenu(e); }}>{showTools ? "Hide tool calls" : `Show tool calls (${hiddenTools})`}</button>}
    {activity > 0 && !showTools && <button type="button" aria-pressed={showActivity} onClick={e => { onActivity(); closeMenu(e); }}>{showActivity ? "Hide activity" : `Show activity (${activity})`}</button>}
    <button type="button" aria-haspopup="dialog" onClick={e => { closeMenu(e); shell.openSearch(); }}>Search</button>
    {data.transcript === true && files.length > 0 && <label class="session-file-picker">Transcript<select aria-label="Operator session file" value={data.operator_session ?? ""} onChange={e=>openFile(e.currentTarget.value)}>{fileOptions(files)}</select></label>}
    {composer && controlReady(control.status) && control.status.session_file && <p class="session-bar-file">Delivers to <code>{control.status.session_file}</code></p>}
    {shell.version && <div class="shell-more-version"><span>Viewer</span><VersionBadge state={shell.version} labelled/></div>}
    {shell.control && restartShown(shell.control) && <div class="session-bar-restart"><RestartSession control={shell.control}/></div>}
    {data.selected === "parent" && <div class="session-bar-restart"><ParentRestart status={shell.control?.status}/></div>}
   </div>
  </details>
 </header>;
}
export function Sessions({data,control,draft,reference,selection:asked=null,list=false}: {data:SessionsResponse;control?:ControlView;draft?:string;reference?:string;selection?:ProjectSelection;list?:boolean}) {
 const scroller=useRef<HTMLDivElement>(null);
 const [atBottom,setAtBottom]=useState(true);
 const [showTools,setShowTools]=useState(readToolCalls);
 const [showActivity,setShowActivity]=useState(readActivity);
 const [openRuns,setOpenRuns]=useState<string[]>([]);
 // Only the operator Full transcript carries project tags; controls, pending sends and decisions keep the full data.
 const filterable=data.selected === "you" && data.transcript === true, selection=filterable ? asked : null;
 const pending = filterable ? (control?.pending ?? []).filter(send=>!transcriptHasSend(data.entries,send.id)) : [];
 const queued = pending.filter(send=>send.state !== "failed" && send.state !== "delivered");
 const pendingKey = pending.map(send=>`${send.key}:${send.state}`).join("|");
 const lastEntry=data.entries.at(-1)?.id;
 const scrollToEnd=()=>{const el=scroller.current; if(el) el.scrollTop=el.scrollHeight;};
 const follow=useRef(true);
 // The ref, not `atBottom`: a scroll up between a render and its deferred effect must not be undone by stale state.
 useEffect(()=>{if(follow.current) scrollToEnd();},[lastEntry,pendingKey,showTools,showActivity,openRuns]);
// The on-screen keyboard shrinks — and, on iOS, pans — the visual viewport: keep the shell on the visible
// slice and the page itself un-panned, so the composer sits above the keyboard with the chat history above it.
useViewportFit(()=>{if(follow.current) scrollToEnd();});
 // Pinned stays pinned when the entries grow without a new one (web fonts swapping in, a notice opening) or the
 // transcript itself shrinks (the composer's controls arriving). The browser's own scroll anchoring is off (sessions.css).
 useEffect(()=>{
  const el=scroller.current, entries=el?.firstElementChild;
  if(!el || !entries || typeof ResizeObserver === "undefined") return;
  const observer=new ResizeObserver(()=>{if(follow.current) scrollToEnd();});
  observer.observe(el); observer.observe(entries);
  return ()=>observer.disconnect();
 },[]);
 // A tap outside an open top-bar or composer menu closes it; Escape closes the top bar's ⋯ or Options, focus back on it.
 useEffect(()=>{
  const outside=(e:Event)=>{for(const menu of document.querySelectorAll<HTMLDetailsElement>(".session-bar-menu[open], .operator-composer-more[open], .operator-composer-options[open]")) if(!menu.contains(e.target as Node)) menu.open=false;};
  const escape=(e:KeyboardEvent)=>{if(e.key !== "Escape") return; const menu=document.querySelector<HTMLDetailsElement>(".session-bar-menu[open], .operator-composer-options[open]"); if(menu){menu.open=false; menu.querySelector<HTMLElement>("summary")?.focus();}};
  document.addEventListener("pointerdown",outside); document.addEventListener("keydown",escape);
  return ()=>{document.removeEventListener("pointerdown",outside); document.removeEventListener("keydown",escape);};
 },[]);
 const files=data.operator_sessions ?? [];
 // The Operator preview comes only from the latest file's loaded transcript; history and other tiers keep theirs.
 const history=data.transcript === true && !!data.operator_session && !!files[0] && data.operator_session !== files[0].id;
 // A busy turn's working block replaces the composer's working line and carries this turn's steps itself.
 const turn=filterable && !history && turnBusy(control?.status);
 const inBlock=new Set(turn ? turnSteps(data.entries, control?.status && !("error" in control.status) ? control.status.turn_since : undefined).steps.map(e=>e.id) : []);
 const picked=selectEntries(turn ? data.entries.filter(e=>!inBlock.has(e.id)) : data.entries,selection), shown=picked.entries;
 const activity=shown.filter(isActivity).length;
 const visible=showTools || showActivity ? shown : shown.filter(e=>!isActivity(e));
 // A local-day separator opens each new day; one pending send queued past local midnight opens its own day.
 const pendingDays=dayStarts(pending.map(send=>({id:send.key,at:send.at})),lastDay(visible));
 const order=new Map(data.entries.map((e,i)=>[e.id,i]));
 const rowList=rows(visible,dayStarts(visible,null),order);
 // Tools on, every row stands alone: rollups fold relay turns only in the chat view of the operator transcript.
 const renderRows=(list:SessionEntry[],prev:string | null)=>{const days=dayStarts(list,prev), base=rows(list,days,order), rl=data.transcript === true && !showTools ? rollups(base,days,order,data.pr_chips ?? {}) : base, st=groupStarts(rl,days,brief);
 const node=(row:Row):ComponentChild=>row.kind === "entry" && row.entry.id === brief ? <BriefCard key={row.entry.id} entry={row.entry}/> : row.kind === "entry" ? <Entry key={row.entry.id} entry={row.entry} first={st.has(row.entry.id)} you={data.selected === "you"} chat={data.transcript === true}/> : row.kind === "steps" ? <Steps key={row.key} row={row} open={showTools || openRuns.includes(row.key)} onToggle={showTools ? undefined : ()=>toggleRun(row.key)} onTranscript={toTranscript}/> : <RelayRollup key={row.key} row={row} render={node} onTranscript={toTranscript}/>;
 return rl.flatMap(row=>{
  const head=rowHead(row), label=days.get(head.id);
  return label ? [dayPill(head.id,head.at,label),node(row)] : [node(row)];
 });};
 const toolCalls=shown.filter(e=>e.kind === "tool").length;
 const hiddenTools=visible !== shown ? toolCalls : rowList.reduce((n,row)=>row.kind === "steps" && !openRuns.includes(row.key) ? n+row.entries.length : n,0);
 const toggleTools=()=>{const next=!showTools; setShowTools(next); rememberToolCalls(next); setOpenRuns([]);};
 const toggleActivity=()=>{const next=!showActivity; setShowActivity(next); rememberActivity(next);};
 const toggleRun=(key:string)=>setOpenRuns(open=>open.includes(key) ? open.filter(k=>k!==key) : [...open,key]);
 /** A Chats row: avatar (none on a worker nested under CP parent), name, dot, ctx, recorded time, one meta line. */
 const row=(href:string,label:string,meta:string,selected:boolean,{avatar,phase,at,context,preview=false,role,note}:{avatar?:string;phase?:string;at?:string | undefined;context?:ContextUsage | null | undefined;preview?:boolean;role?:Worker["worker_role"] | null;note?:string | undefined})=><a href={href} aria-current={selected ? "page" : undefined} class={avatar ? "session-choice" : "session-choice session-choice-nested"}>
  {avatar && <span class={`session-avatar${avatar === "OP" ? " session-avatar-bot" : ""}`} aria-hidden="true">{avatar}</span>}
  <span class="session-choice-head"><strong title={label}>{label}</strong>{phase && <span class={`session-dot session-dot-${phase}`}/>}
   {role !== undefined && <RoleBadge role={role}/>}<CtxPct usage={context}/>{dayKey(at) && <time class="session-time" dateTime={at} title={stamp(at!,true)}>{time(at!)}</time>}</span>
  <small class={preview ? "session-model session-preview" : "session-model"}>{meta}</small>
  {note && <small class="session-stuck-reason" title={note}>{note}</small>}</a>;
 const open=data.open_asks ?? [];
 const context=data.selected === "you" ? data.operator_context : data.selected === "parent" ? data.parent.context : data.workers.find(w=>w.id===data.session_id)?.context;
 const live=filterable && !history ? liveReply(control?.status,data.entries) : null;
 const last=data.selected === "you" && data.transcript === true && !history ? data.entries.findLast(e=>isBubble(e) && e.text.trim() !== "") : undefined;
 const preview=last && `${isOwn(last) ? "You: " : ""}${last.text.replace(/[`*#>|]/g,"").replace(/\s+/g," ").trim().slice(0,200)}`;
 const answering=useAnswering(control);
 // Apple v2 worker session (screens 04, 16): its job, About open beside the chat from 900 px, a sheet on a phone.
 const worker=data.selected === "workers" ? [...data.workers,...data.done_workers ?? []].find(w=>w.id === data.session_id) : undefined;
 const jobId=worker ? worker.job_id ?? worker.id : null, job=useAboutJob(jobId);
 const [about,setAbout]=useState<"panel" | "sheet" | null>(()=>narrow() ? null : "panel");
 // Like the context inspector: only an open About watches 900 px, and crossing it closes the panel or sheet.
 const aboutOpen=jobId !== null && about !== null;
 useEffect(()=>{
  if(!aboutOpen || typeof matchMedia !== "function") return;
  const query=matchMedia("(min-width: 900px)"), change=()=>setAbout(null);
  query.addEventListener("change",change);
  return ()=>query.removeEventListener("change",change);
 },[aboutOpen]);
 const first=worker && !data.truncated ? data.entries.find(isBubble) : undefined, brief=first?.who === "Parent" ? first.id : undefined;
 const name=data.selected === "you" && data.transcript === true ? "Operator" : worker && job.data?.job.title || data.title;
 const state=headerState(data,control?.status,history,job.data?.job);
 const shell=useContext(ShellContext);
 // Combine: from 900 px the chat column carries the rail's chrome, so the shell drops its own rail.
 useLayoutEffect(()=>shell.claimRail?.(),[shell.claimRail]);
 const projectRows=(you:string)=><ProjectRows names={data.projects ?? []} selection={selection} filterable={filterable} you={you}/>;
 /** Chats: the sidebar from 900 px (the nav draws Operator) and the phone drawer, whose href keeps the selection. */
 const chats=(you:string,operator=true)=><><section aria-label="Operator">{operator && row(you,"Operator",history ? "Historical transcript" : preview || modelText(data.operator_context ?? {}),data.selected === "you",{avatar:"OP",at:last?.at,context:preview ? null : data.operator_context,preview:!!preview})}{projectRows(you)}</section>
  <section><h2>Fleet · {data.workers.filter(countedLive).length} live</h2>{row(sessionHref("parent"),"CP parent",`${modelText(data.parent.context ?? {})} · ${data.parent.live ? "recent activity" : "no recent activity"}`,data.selected === "parent",{avatar:"CP",phase:data.parent.live ? "working" : "unknown",at:data.parent.last_activity,context:data.parent.context})}<FleetGroups workers={data.workers} done={data.done_workers ?? []} selected={data.selected === "workers" ? data.session_id : null} row={(w,note,href)=>row(href ?? sessionHref("workers",w.id),w.id,`${modelText({model:w.context?.model ?? w.model,thinking:w.thinking})} · ${workerPhase(w)}`,data.session_id === w.id,
   {phase:workerDot(w),at:w.last_activity,context:w.context,role:w.worker_role ?? null,note})}/>
   {!data.workers.length && !data.done_workers?.length && <p>No workers</p>}</section></>;
 const workspace=useWorkspaceSurfaces(filterable,selection,{session:data.operator_session ?? null,current:!history,live:data.workers.filter(countedLive),chats});
 // Live counts held and idle workers too; the strip calls working only a recorded `working` run.
 const working=data.workers.filter(w=>countedLive(w) && w.run_phase === "working");
 // C1: the first working job's elapsed, joined by exact id; unknown is omitted, never 0.
 const stripClock=working[0] ? workspace.flight?.get(working[0].id)?.elapsed_seconds ?? null : null;
 // A reply's job link opens Transcript beside the chat; renderRows reads it at render time, below this hook.
 const openJob=workspace.openJob, toTranscript:OpenTranscript | undefined=openJob ? (id,el)=>openJob(id,"transcript",el) : undefined;
 return <div class={list ? "sessions sessions-listing" : "sessions"}>
  {list && <SessionsList data={data} workers={data.workers.filter(countedLive)} selection={asked} preview={history ? "Historical transcript" : preview || modelText(data.operator_context ?? {})}
   flight={workspace.flight} dot={workerDot} phase={workerPhase}/>}
  {/* The ⋮ menu carries the transcript file and the tool-call toggle; the phone's ⋯ sheet keeps its own. */}
  <PageHeader title="Chats" menu={(files.length > 0 && data.transcript === true) || toolCalls > 0 || activity > 0 || data.selected === "parent" ? <div class="session-menu">
   {data.selected === "parent" && <ParentRestart status={shell.control?.status}/>}
   {/* Audit P4 #27: the decision log lives on the Decisions page; a refused transcript still falls back silently. */}
   {data.transcript === true && files.length > 0 && <label class="session-file-picker">Transcript<select aria-label="Operator session file" value={data.operator_session ?? ""} onChange={e=>openFile(e.currentTarget.value)}>{fileOptions(files)}</select></label>}
   {toolCalls > 0 && <button type="button" class="session-tools-toggle" aria-pressed={showTools} aria-label={showTools ? "Hide tool calls" : `Show tool calls (${hiddenTools})`} title={showTools ? "Hide tool calls" : `Show tool calls (${hiddenTools})`} onClick={toggleTools}>Tools {toolCalls}</button>}
   {/* Tools on shows every activity row and ignores a stored Activity on; Tools off brings it back, clearable here. */}
   {activity > 0 && !showTools && <button type="button" class="session-activity-toggle" aria-pressed={showActivity} aria-label={showActivity ? "Hide activity" : `Show activity (${activity})`} title={showActivity ? "Hide activity" : `Show activity (${activity})`} onClick={toggleActivity}>Activity {activity}</button>}
  </div> : undefined}/>
  <aside class="session-sidebar" aria-label="Session streams">
   {shell.rail?.head}
   {shell.rail?.nav({text:history ? "Historical transcript" : preview || modelText(data.operator_context ?? {}),at:last?.at})}
   <div class="session-sidebar-chats">{chats(sessionHref("you"),false)}</div>
   {shell.rail?.status}
  </aside>
  {shell.resizer?.(248)}
  <div class="session-panel">
   <SessionBar data={data} control={control} context={context} toolCalls={toolCalls} showTools={showTools} hiddenTools={hiddenTools} onTools={toggleTools} activity={activity} showActivity={showActivity} onActivity={toggleActivity} state={state} conversations={workspace.conversations} back={withList(location.hash)} name={name}
    about={worker && <button type="button" class="session-bar-icon session-about-info" aria-haspopup="dialog" aria-label="About this job" title="About this job" onClick={()=>setAbout("sheet")}><Icon name="info"/></button>}/>
   {/* One compact row: identity and actions from 900 px; on a phone the live/ask strip and the same actions. */}
   <header class="session-heading">{data.selected !== "workers" ? <span class={data.selected === "you" ? "session-avatar session-avatar-bot" : "session-avatar"} aria-hidden="true">{data.selected === "you" ? "OP" : "CP"}</span>
     : <span class="session-avatar session-avatar-worker" aria-hidden="true"><Icon name="worker" size={16}/></span>}
    <div class="session-heading-id"><strong title={name}>{name}</strong><span class="session-heading-state"><span class={`session-dot session-dot-${state.dot}`}/><span>{state.text}</span><DriverBadge driver={selectedDriver(data)}/></span></div>
    <CtxRing usage={context}/>
    {worker && <button type="button" class="session-about-open" aria-expanded={about === "panel"} aria-label="About this job" title="About this job" onClick={()=>setAbout(about === "panel" ? null : "panel")}><Icon name="panel" size={18}/></button>}
    {data.selected === "you" && data.transcript !== true && <p>Trace a decision: parent’s question → operator’s answer → the message you saw.</p>}
    {filterable && <div class="session-strip"><span class="session-strip-run" aria-hidden="true"/><span class="session-strip-count">{working.length ? `${working.length} working` : "none working"}</span>{working[0] && <span class="session-strip-job" title={working[0].id}>· {jobSuffix(working[0].id)}{stripClock !== null && ` · ${elapsed(stripClock)}`}</span>}
     {open.length > 0 && <><span class="session-strip-sep" aria-hidden="true"/><span class="workspace-badge workspace-badge-ask">{open.length}</span><span class="session-strip-what"> asked you</span></>}</div>}
    {filterable && <div class="session-filter">{workspace.trigger}</div>}</header>
   {worker && <AboutCard data={job.data} onOpen={()=>setAbout("sheet")}/>}
   {control?.pending_error && <p class="session-warning" role="status" aria-live="polite" aria-atomic="true">{control.pending_error}</p>}
   {control?.pending && <p class="session-pending-live" aria-live="polite" aria-atomic="true">{pending.length ? pending.map(send=>`Message at ${time(send.at)}: ${send.state}${send.reason ? `, ${send.reason}` : ""}`).join(". ") : "No pending messages"}</p>}
   <div class="session-transcript" role="region" aria-label="Transcript" ref={scroller} onScroll={()=>{const el=scroller.current; if(el){follow.current=el.scrollHeight-el.scrollTop-el.clientHeight<48; setAtBottom(follow.current);}}}>
    <div class="session-entries"><PrChips.Provider value={data.pr_chips ?? {}}><VisibleSections.Provider value={picked.sections}>{data.warnings.map(w=><p class="session-warning" role="alert" key={w}>{w}</p>)}{control?.status && !("error" in control.status) && control.status.sends_error && <p class="session-warning" role="alert">Queued messages unavailable: {control.status.sends_error}</p>}{data.truncated && <p class="session-empty">Recent entries only</p>}{!data.entries.length && !pending.length && <p class="session-empty">No recorded entries</p>}{data.entries.length > 0 && !shown.length && selection && <p class="session-empty" role="status">{"project" in selection ? `No loaded entries for ${selection.project}` : "No untagged loaded entries"}</p>}{renderRows(visible,null)}{filterable && !history && data.open_asks?.length === 0 && shown.length > 0 && !pending.length && !turn && <p class="session-clear" role="status"><Icon name="check" size={14}/>Nothing needs you</p>}{turn && <WorkingBlock status={control?.status ?? null} entries={data.entries} live={live}/>}{pending.flatMap(send=>{const label=pendingDays.get(send.key), node=<PendingBubble key={send.key} send={send} position={queued.indexOf(send)+1} total={queued.length} control={control!} viewing={data.operator_session ?? null} truncated={data.truncated === true}/>; return label ? [dayPill(send.key,send.at,label),node] : [node];})}</VisibleSections.Provider></PrChips.Provider></div>
    {!atBottom && <div class="session-new-wrap"><button class="session-new" type="button" aria-label="Jump to the newest entries" onClick={()=>{scrollToEnd();follow.current=true;setAtBottom(true);}}><Icon name="down" size={16}/>Jump to latest</button></div>}
   </div>
   {filterable && open.length > 0 && <QuestionDock asks={open} control={control} answering={answering} current={!history}/>}
   {data.transcript === true && control && <OperatorComposer control={control} draft={draft} reference={reference} chat={workspace.composer} working={!turn}/>}
   {jobId && <WatchBar id={jobId} data={job.data}/>}
  </div>
  {workspace.surfaces}
  {worker && jobId && about && <AboutJob key={about} id={jobId} data={job.data} error={job.error} worker={worker} sheet={about === "sheet"} onClose={()=>setAbout(null)}/>}
 </div>;
}
