import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { JobsResponse, OverviewResponse, QueueWait, ViewerJob } from "../../src/viewer/api-types.ts";
import { queuedText, useLive } from "../components/QueueWait.tsx";
import { elapsed, money, prNumber, time } from "../format.ts";
import { jobHref, jobsHistoryHref } from "../routes.ts";
import { matchesProject, pickSelection, type ProjectSelection } from "../project-filter.ts";
import { useScreenData } from "../use-screen-data.ts";
import { Icon } from "../components/icons.tsx";
import { ProjectFilter } from "../components/ProjectFilter.tsx";
import { JobsViews } from "../components/JobsViews.tsx";
import { PageHeader } from "../components/PageHeader.tsx";
import { dispatchSlots } from "../job-facts.ts";
import "./jobs.css";
/** A live worker or a pending CP step; a quiescent parked job (`awaiting_merge`) is With the team instead. */
export const inFlight = (job:ViewerJob) => !["done","failed","queued","awaiting_merge"].includes(job.phase);
/** jobs-view.ts's bucket for a job no fleet record or ledger label names: untagged, never a project. */
const UNASSIGNED = "Unassigned";
export const tagOf = (name: string) => name === UNASSIGNED ? null : name;
/** Design screen 05's "10 min"; an hour or more keeps elapsed()'s "1h 5m". */
const minutes = (seconds: number | null | undefined) => seconds === null || seconds === undefined ? "" : seconds < 3600 ? `${Math.floor(seconds/60)} min` : elapsed(seconds);
const merged = (job: ViewerJob) => job.pr_status === "merged" || job.merge_sha !== null;
const RUNNING: Record<string, string> = {working: "Running", launching: "Launching", idle: "Idle", waiting: "No run status", held: "Held"};
type Tone = "run" | "held" | "team" | "queued" | "ask" | "merged" | "closed" | "failed";
/** The status word, its time and the glyph tone of one row; `asked` is a job an open question names. */
function status(job: ViewerJob, asked: boolean): [Tone, string, string] {
 const at = job.finished_at ? time(job.finished_at) : "";
 if (job.phase === "done") return merged(job) ? ["merged", "Merged", at] : ["closed", "Closed", at];
 if (job.phase === "failed") return ["failed", "Failed", at];
 if (job.phase === "queued") return [asked ? "ask" : "queued", asked ? "Needs answer" : "Queued", ""];
 if (job.phase === "awaiting_merge") return ["team", "With the team", job.handed_at ? time(job.handed_at) : ""];
 return [job.phase === "held" ? "held" : "run", RUNNING[job.phase] ?? job.phase, minutes(job.elapsed_seconds)];
}
/** The second line after the project: why it waits or failed, else a finished job's outcome, else its id. */
function detail(job: ViewerJob): ComponentChildren {
 const wait = job.queue_wait;
 // A done job's PR outcome ("PR 208 merged") outranks a leftover note; the note stays in its title.
 if (job.phase === "done" && job.pr_url) return <span title={job.note ?? undefined}>{prNumber(job.pr_url)} {merged(job) ? "merged" : `PR ${job.pr_status ?? "status not recorded"}`}</span>;
 const why = job.failure ?? (job.blockers.length ? `blocked by ${job.blockers.join(", ")}` : null) ?? wait?.reason ?? job.note;
 const stamp = wait && why === wait.reason ? ` · ${queuedText(wait.queued_at, wait.queued_at_source)}` : "";
 if (why) return <span class="job-note" title={why + stamp}>{why}</span>;
 if (job.phase === "done") return job.summary ?? "closed · no PR";
 return <code title={job.id}>{job.id}</code>;
}
function Glyph({tone}: {tone: Tone}) {
 return <span class="jobs-st">{tone === "merged" || tone === "closed" ? <Icon name="check" size={16}/> : tone === "failed" ? <Icon name="close" size={14}/> : <span class={`jobs-glyph jobs-glyph-${tone}`}/>}</span>;
}
/**
 * A waiting job's wait (queued, or a running job's parked review), ticking on the tab's own clock;
 * its title says when and how it was queued.
 */
function Waited({wait}: {wait: QueueWait}) {
 const seconds = useLive(wait.waiting_seconds, `${wait.queued_at}|${wait.waiting_seconds}`), since = new Date(wait.queued_at);
 // Design screen 05: a wait past a day shows the day it was queued (`Nov 23`), not `24h 0m`.
 const shown = seconds >= 86400 && !Number.isNaN(since.getTime()) ? queuedDay.format(since) : minutes(seconds);
 return <small class="job-wait-time" title={queuedText(wait.queued_at, wait.queued_at_source)}>{shown}</small>;
}
const queuedDay = new Intl.DateTimeFormat("en",{month:"short",day:"numeric"});
function Row({job, asked}: {job: ViewerJob; asked: boolean}) {
 const [tone, word, at] = status(job, asked);
 const wait = job.queue_wait;
 return <a class={`jobs-li jobs-li-${tone}`} href={jobHref(job.id)} data-job={job.id}><Glyph tone={tone}/>
  <span class="jobs-li-main"><b title={job.title ?? job.id}>{job.title ?? job.id}</b><span class="jobs-li-sub">{job.project} · {detail(job)}{job.ledger_disagrees && <span class="job-ledger">ledger {job.ledger_status}</span>}</span></span>
  <span class="jobs-li-tr"><span class="jobs-li-word">{word}</span>{wait ? <Waited wait={wait}/> : at && <small>{at}</small>}</span><span class="jobs-li-cv"><Icon name="next" size={12}/></span></a>;
}
function Group({name, right, jobs, asked, empty}: {name: string; right: string; jobs: ViewerJob[]; asked: Set<string>; empty?: string}) {
 if (!jobs.length && !empty) return null;
 return <section class="jobs-ig" aria-label={name}><div class="jobs-ig-head"><h2>{name}</h2><span>{right}</span></div>
  {jobs.length ? <div class="jobs-lst">{jobs.map(job => <Row key={job.id} job={job} asked={asked.has(job.id)}/>)}</div> : <p class="jobs-empty">{empty}</p>}</section>;
}
/** Design screen 05's Answer callout: open questions, answered from the chat's question dock. */
function Callout({count, questions}: {count: number; questions: string[]}) {
 return <a class="jobs-callout" href="#sessions"><Icon name="question" size={20}/><span class="jobs-callout-text"><b>{count} {count === 1 ? "question needs" : "questions need"} your answer</b>
  {questions.length > 0 && <span title={questions.join(" · ")}>{questions.join(" · ")}</span>}</span><span class="jobs-callout-btn">Answer</span></a>;
}
const byNewest = (a: ViewerJob, b: ViewerJob) => (b.finished_at ?? "").localeCompare(a.finished_at ?? "");
export function Jobs({data:all,selection=null}:{data:JobsResponse;selection?:ProjectSelection}) {
 const [query,setQuery]=useState("");
 // Phone (design screen 17): Search jobs is a nav icon that unfolds the field; desktop always shows it.
 const [finding,setFinding]=useState(false), field=useRef<HTMLInputElement>(null);
 useEffect(()=>{ if(finding) field.current?.focus(); },[finding]);
 // Slots and open questions live in the Overview read only (JobsResponse has neither).
 const overview = useScreenData<OverviewResponse>("/api/overview","/api/stream?view=overview").data;
 const needle = query.trim().toLowerCase();
 const found = (j: ViewerJob) => !needle || [j.title ?? "", j.id, j.project].some(s => s.toLowerCase().includes(needle));
 // The selection narrows the rows before every bucket, group and count; options come from every job.
 const jobs=all.jobs.filter(j=>matchesProject(tagOf(j.project),selection)).filter(found);
 const names=[...all.jobs.map(j=>j.project),...all.projects.map(p=>p.name)].flatMap(p=>tagOf(p) ?? []);
 const live=jobs.filter(j=>inFlight(j) && j.phase!=="held"), held=jobs.filter(j=>j.phase==="held"), team=jobs.filter(j=>j.phase==="awaiting_merge");
 const queued=jobs.filter(j=>j.phase==="queued"), today=jobs.filter(j=>j.finished_today).sort(byNewest);
 const done=today.filter(j=>j.phase==="done"), failed=today.filter(j=>j.phase==="failed");
 const older=jobs.filter(j=>["done","failed"].includes(j.phase) && !j.finished_today).length;
 const asks = overview?.awaiting.items ?? [];
 const asked = new Set(asks.flatMap(a => a.job_ids));
 const slots = overview ? dispatchSlots(overview) : null;
 const costs = done.flatMap(j => j.cost_usd === null ? [] : [j.cost_usd]);
 const awaiting = all.awaiting_count ?? 0;
 return <div class="jobs-screen jobs-v2"><header class="jobs-heading"><PageHeader title="Jobs" bare/>
  <p class="jobs-summary">{live.length+held.length} running · {queued.length} queued · {done.length} done today</p>
  <div class="jobs-toolbar"><JobsViews current="jobs"/>
   {/* Design `.tbb`/`.nb` Filter: the native select sits invisible over the funnel, so the picker stays native. */}
   <span class={selection ? "jobs-filter jobs-filter-on" : "jobs-filter"}><Icon name="filter" size={18}/><ProjectFilter names={names} selection={selection} onChange={pickSelection}/></span>
   <button type="button" class="jobs-find" aria-label="Search jobs" aria-expanded={finding} onClick={()=>setFinding(!finding)}><Icon name="search" size={20}/></button>
   <label class={finding || needle ? "jobs-search" : "jobs-search jobs-search-folded"}><Icon name="search" size={14}/><input ref={field} type="search" placeholder="Search jobs" aria-label="Search jobs" value={query} onInput={e=>setQuery(e.currentTarget.value)}/></label>
   <a class="jobs-history-link" href={jobsHistoryHref()}>History</a></div></header>
  {awaiting>0 && <Callout count={awaiting} questions={asks.map(a=>a.question)}/>}
  {selection && !jobs.length && !needle && <p class="jobs-empty" role="status">{"project" in selection ? `No jobs for ${selection.project}` : "No untagged jobs"}</p>}
  {needle && !jobs.length && <p class="jobs-empty" role="status">No jobs match “{query.trim()}”</p>}
  <Group name="Running" right={slots === null ? String(live.length) : `${live.length} of ${slots} slots`} jobs={live} asked={asked} empty="Nothing running."/>
  <Group name="Held" right="waiting on CI or review, normal for hours" jobs={held} asked={asked}/>
  <Group name="With the team" right="waiting on a human merge" jobs={team} asked={asked}/>
  <Group name="Queued" right={String(queued.length)} jobs={queued} asked={asked}/>
  <Group name="Done today" right={money(costs.length ? costs.reduce((sum, c) => sum + c, 0) : null)} jobs={done} asked={asked} empty="No finished jobs today."/>
  <Group name="Failed today" right={String(failed.length)} jobs={failed} asked={asked}/>
  {!held.length && !failed.length && <p class="jobs-foot">No held or failed jobs.</p>}
  {older>0 && <p class="jobs-foot"><a href={jobsHistoryHref()}>{older} older finished jobs in History →</a></p>}
 </div>;
}
