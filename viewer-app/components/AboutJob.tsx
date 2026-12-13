import type { ComponentChild } from "preact";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import type { ContextUsage, JobResponse, SessionEntry, SessionsResponse } from "../../src/viewer/api-types.ts";
import { modelText } from "../../src/viewer/model-text.ts";
import { prNumber, time } from "../format.ts";
import { composerHref, jobTranscriptHref } from "../routes.ts";
import { jobAskTarget, todoStep } from "../job-facts.ts";
import { useScreenData } from "../use-screen-data.ts";
import { contextText } from "./ContextChip.tsx";
import { useFindReveal } from "./FindBar.tsx";
import { AskAbout } from "./EvidenceReference.tsx";
import { Icon } from "./icons.tsx";
import { InlineText, Markdown } from "./Markdown.tsx";
import "./about.css";

type Worker = SessionsResponse["workers"][number];
/** A worker session's job (Apple v2 screens 04, 16), read exactly as the chat's JobPane reads it;
 * a null id reads nothing. */
export const useAboutJob = (id: string | null) => useScreenData<JobResponse>(id ? `/api/job/${encodeURIComponent(id)}` : null, "/api/stream?view=job");
const mins = (seconds: number) => `${Math.floor(seconds / 60)} min`;
/** "Running · 14 min": the run's state word (else the fleet phase), then the job's recorded elapsed time when known. */
export function aboutState(w: Worker, job: JobResponse["job"] | undefined): string {
 // A done worker has no run left: its fleet phase speaks; `held_idle`-style values read as words.
 const run = (w.run_phase ?? w.phase ?? "no run status").replaceAll("_", " "), word = run === "working" ? "Running" : run[0]!.toUpperCase() + run.slice(1);
 return job?.elapsed_seconds != null ? `${word} · ${mins(job.elapsed_seconds)}` : word;
}
const size = (n: number) => n >= 1_000_000 ? `${+(n / 1_000_000).toFixed(1)}M` : `${Math.round(n / 1000)}K`;
const ctxFact = (u: ContextUsage | null | undefined) => !u ? "not recorded" : u.percent !== null && u.window ? `${Math.round(u.percent)}% of ${size(u.window)}` : contextText(u);
function timeFact(job: JobResponse["job"]): string {
 const e = job.elapsed_seconds, l = job.limit_seconds;
 return e === null ? "not recorded" : l === null ? mins(e) : `${Math.floor(e / 60)} of ${mins(l)}`;
}

/** Design `.plan`: done rows a check, the current one a green dot with its active form under it, the rest a ring. */
function Plan({todos}: {todos: NonNullable<JobResponse["job"]["todos"]>}) {
 const {current, step} = todoStep(todos);
 return <section class="about-job-group"><h3>Progress · step {step} of {todos.length}</h3><ol class="about-job-plan">{todos.map((t, i) =>
  <li key={i} class={`about-job-step-${t.status}`} aria-current={i === current ? "step" : undefined}>
   {t.status === "completed" ? <Icon name="check" size={15}/> : <span class={i === current ? "about-job-dot about-job-dot-now" : "about-job-dot"} aria-hidden="true"><i/></span>}
   <span><InlineText text={t.content}/>{i === current && t.active_form && t.active_form !== t.content && <small>{t.active_form}</small>}</span></li>)}</ol></section>;
}

/** The About body: status pill, title, description, progress and the details list; G-N2/G-N5 rows are not recorded. */
function Body({id, data, error, worker, onClose}: {id: string; data: JobResponse | null; error: string | null; worker: Worker; onClose: () => void}) {
 const job = data?.job, pr = job?.pr_url ? prNumber(job.pr_url) : null;
 const facts: [string, ComponentChild][] = job ? [["Project", job.project], ["Role", job.worker_role?.label ?? worker.worker_role?.label ?? "not recorded"],
  ["Model", modelText({model: worker.context?.model ?? job.model ?? worker.model, thinking: worker.thinking ?? worker.context?.thinking})], ["Time", timeFact(job)],
  ["Context", ctxFact(worker.context ?? job.context)], ["Pull request", pr && job.pr_url ? <a href={job.pr_url}>{pr}{job.pr_status ? ` ${job.pr_status}` : ""} ↗</a> : <span class="about-job-none">None yet</span>],
  ["Job ID", <code>{id}</code>]] : [];
 return <>
  <header class="about-job-head"><h2>About this job</h2><button type="button" class="about-job-close" aria-label="Close About this job" onClick={onClose}><Icon name="close" size={15}/></button></header>
  <div class="about-job-body">
   {error && <p role="alert" class="about-job-alert">{error}{job ? " · showing last recorded data" : ""}</p>}
   {!job ? <p role="status" class="about-job-none">{error ? "Job unavailable" : "Loading"}</p> : <>
    <div class="about-job-intro">
     <span class={`about-job-pill${worker.run_phase === "working" ? " about-job-pill-run" : ""}`}><span class="session-dot"/>{aboutState(worker, job)}</span>
     <h3 class="about-job-title">{job.title ?? id}</h3>
     {data!.description && <p class="about-job-desc">{data!.description}</p>}
     <a class="about-job-link" href={jobTranscriptHref(id)}>Read the full brief</a>
    </div>
    {job.todos?.length ? <Plan todos={job.todos}/> : null}
    <section class="about-job-group"><h3>Details</h3><dl class="about-job-facts">{facts.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl></section>
   </>}
  </div>
 </>;
}

/** The inspector beside the chat from 900 px (`sheet` false) or a modal bottom sheet on a phone;
 * Escape closes the sheet. */
export function AboutJob(props: {id: string; data: JobResponse | null; error: string | null; worker: Worker; sheet: boolean; onClose: () => void}) {
 const dialog = useRef<HTMLDialogElement>(null);
 useLayoutEffect(() => { const el = dialog.current; if (!el) return; el.showModal(); return () => el.close(); }, []);
 if (!props.sheet) return <aside class="about-job" aria-label="About this job"><Body {...props}/></aside>;
 return <dialog ref={dialog} class="about-job about-job-sheet" aria-label="About this job" onCancel={e => { e.preventDefault(); props.onClose(); }}
  onClick={e => { if (e.target === e.currentTarget) props.onClose(); }}><span class="workspace-handle" aria-hidden="true"/><Body {...props}/></dialog>;
}

/** The phone's About card above the transcript (design `.pabout`): what the job is, then its current step;
 * it opens the sheet. */
export function AboutCard({data, onOpen}: {data: JobResponse | null; onOpen: () => void}) {
 const todos = data?.job.todos ?? [], {current, step} = todoStep(todos), now = todos[current];
 return <button type="button" class="about-card" aria-haspopup="dialog" onClick={onOpen}>
  <span class="about-card-k"><Icon name="target" size={16}/>About this job<Icon name="next" size={14}/></span>
  {(data?.description ?? data?.job.title) && <span class="about-card-text">{data!.description ?? data!.job.title}</span>}
  {now && <span class="about-card-now"><span class="about-job-dot about-job-dot-now" aria-hidden="true"><i/></span>Step {step} of {todos.length} · {now.active_form || now.content}</span>}
 </button>;
}

const BRIEF_LINES = 4;
/** The worker's first Parent message as the design's brief card: four lines, the rest behind "Show the full brief". */
export function BriefCard({entry}: {entry: SessionEntry}) {
 const body = useRef<HTMLDivElement>(null), [toggled, setOpen] = useState(false), [clipped, setClipped] = useState(false);
 const reveal = useFindReveal([entry.id]), open = toggled || reveal;
 useLayoutEffect(() => {
  const el = body.current;
  if (!el || open) return;
  const measure = () => setClipped(el.scrollHeight > el.clientHeight + 1);
  measure();
  // A narrower column (a rotated phone, About opening beside it) can clip a brief that fitted.
  if (typeof ResizeObserver === "undefined") return;
  const observer = new ResizeObserver(measure);
  observer.observe(el);
  return () => observer.disconnect();
 }, [entry.text, open]);
 return <article class="session-brief" aria-label="Brief from CP parent" data-find-id={entry.id}>
  <p class="session-brief-k"><Icon name="target" size={15}/>Brief from CP parent{entry.at && <time dateTime={entry.at}>{time(entry.at)}</time>}</p>
  <div ref={body} class={open ? "session-brief-body" : `session-brief-body session-brief-clamp-${BRIEF_LINES}`}><Markdown text={entry.text} links={entry.links}/></div>
  {(clipped || open) && <button type="button" class="session-brief-more" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Show less" : "Show the full brief"}</button>}
 </article>;
}

/** Design `.rob`: a worker takes no message from here, so the bar asks the Operator about the job instead. */
export function WatchBar({id, data}: {id: string; data: JobResponse | null}) {
 const target = data ? jobAskTarget(data) : null, label = "Ask the Operator about this job";
 return <div class="session-watch"><p><Icon name="info" size={16}/>You’re watching. Workers take direction from the Operator.</p>
  {target?.reference ? <AskAbout reference={target.reference} draft={target.question} unsupported={target.unsupported}>{label}</AskAbout>
   : <a class="evidence-ask" href={composerHref(target?.question || `About job ${id}: `)}>{label}</a>}</div>;
}
