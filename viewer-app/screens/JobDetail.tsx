import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { EvidenceReference } from "../../src/evidence-reference.ts";
import type { JobDeploy, JobQuotaContinuation, JobResponse, JobRunning, JobTodo, TimelineFinding, ViewerJob } from "../../src/viewer/api-types.ts";
import { AskAbout } from "../components/EvidenceReference.tsx";
import { ReviewGuide } from "../components/ReviewGuide.tsx";
import { findingReference } from "../evidence-ref.ts";
import { ROLE } from "../components/VersionBadge.tsx";
import { JobTranscript } from "./JobTranscript.tsx";
import { jobAskTarget, todoStep } from "../job-facts.ts";
import { elapsed, money, observedTime, prNumber, shortSha, time, zone } from "../format.ts";
import { CopyReply } from "../components/CopyReply.tsx";
import { ContextChip } from "../components/ContextChip.tsx";
import { PhaseDot, CiSignal, DriverBadge, ModelName, parkedPendingText, RoleBadge } from "../components/JobSignals.tsx";
import { PageHeader } from "../components/PageHeader.tsx";
import { WaitDetail } from "../components/QueueWait.tsx";
import { composerHref, jobHref } from "../routes.ts";
import "./job-detail.css";

function ModelFact({job}: {job: ViewerJob}) {
 if (job.script_path) return <code>{job.script_path}</code>;
 const id = job.model;
 if (!id) return <>not recorded</>;
 const provider = id.includes("/") ? id.slice(0,id.lastIndexOf("/")) : null;
 return <><ModelName job={job}/>{provider && <span class="job-provider">{provider}</span>}<DriverBadge driver={job.driver}/></>;
}

/** The Claude CLI worker's task list: step N of M counts the completed items plus the current one. */
function Progress({todos}: {todos: JobTodo[]}) {
 const {current, step} = todoStep(todos);
 return <section class="job-card job-progress"><h2>Progress · step {step} of {todos.length}</h2><ol>{todos.map((t, i) =>
  <li key={i} class={`job-progress-${t.status}`} aria-current={i === current ? "step" : undefined}><label><input type="checkbox" checked={t.status === "completed"} disabled/>{i === current && t.active_form ? t.active_form : t.content}</label></li>)}</ol></section>;
}

/** C1b: an unknown USD cost (a codex run, an estimated Claude run) never reads as a measured $0.00. */
function costFact(job: ViewerJob): string {
 if (job.usage_unavailable) return "unavailable (not measured)";
 if (job.cost_usd === null) return "not recorded";
 if (!job.cost_unknown) return money(job.cost_usd);
 return job.cost_usd === 0 ? "unknown (tokens only)" : `${money(job.cost_usd)} + unknown`;
}

function reviewFact(job: ViewerJob): string {
 if (!job.review_attempts) return job.review === "pass" ? "0 / 5 · pass (equivalent)" : "not started · 0 / 5";
 const verdict = job.review === "revise" ? "changes requested" : job.review ?? "not recorded for this head";
 return `${job.review_attempts} / 5 · ${verdict}`;
}

function ciFact(job: ViewerJob): string {
 const tone = (ci: string) => ci === "failed" ? "red" : ci === "in_progress" ? "running" : ci;
 const fwd = !job.ci || job.ci === "unknown" || job.ci === "unreadable" ? job.ci_forwarded : null;
 const forwarded = fwd ? `${tone(fwd.ci)} forwarded by the operator, display only` : null;
 if (!job.ci) return forwarded ?? "not run yet";
 const sha = shortSha(job.head);
 const native = sha ? `${tone(job.ci)} on ${sha}` : tone(job.ci);
 return forwarded ? `${native} · ${forwarded}` : native;
}

function clockFact(job: ViewerJob): string {
 if (job.elapsed_seconds === null && job.limit_seconds === null) return "not recorded";
 const side = (seconds: number | null) => seconds === null ? "not recorded" : elapsed(seconds);
 return `${side(job.elapsed_seconds)} / ${side(job.limit_seconds)}`;
}

function ShaCopy({sha}: {sha: string}) {
 return <span class="job-sha"><code title={sha}>{shortSha(sha)}</code><CopyReply reply={sha}/></span>;
}

function prFact(job: ViewerJob) {
 const number = prNumber(job.pr_url);
 if (!number || !job.pr_url) return "none yet";
 return <><a href={job.pr_url}>{number} ↗</a>{job.pr_status ? ` ${job.pr_status}` : null}{job.pr_status === "merged" && job.merge_sha ? <> as <ShaCopy sha={job.merge_sha}/></> : null}</>;
}

const LOADED: Record<JobRunning["processes"][number]["state"], string> = {loaded: "loaded", not_loaded: "not loaded — needs a restart", unknown: "unknown", down: "down"};

/** Incorporation (checkout) and process-loaded evidence stay separate; a missing time reads "unknown", never a guess. */
function RunningFact({running}: {running: JobRunning}) {
 const checkout = running.checkout === "included" ? `in this checkout since ${running.since ? observedTime(running.since) : "unknown"}`
  : running.checkout === "not_included" ? "merged · not in this checkout yet — update pending" : `unknown · ${running.why}`;
 return <><p>{checkout}</p>{running.checkout !== "unknown" && <ul class="job-running">{running.processes.map(p => <li key={p.role}>{ROLE[p.role]}: {LOADED[p.state]}{p.since ? ` since ${observedTime(p.since)}` : ""}</li>)}</ul>}</>;
}

const coverageText = (d: JobDeploy) => d.coverage === "enrolled" ? `enrolled in ${d.mandate_id ?? "a grant"}` : d.coverage === "project_wide" ? `covered by project-wide ${d.mandate_id ?? "grant"}`
 : `no covering grant — dispatch needs a grant${d.reason ? ` (${d.reason})` : ""}`;

/** Status phrase and job link first; the long detail (coverage wording as in src/after-merge.ts) on a muted, clamped line. */
function deployLines(d: JobDeploy): [string, string | null] {
 const merged = `merged ${shortSha(d.merge_sha)}`;
 switch (d.state) {
  case "deployed": return ["deployed · in use", `${merged} · health-checked${d.at ? ` ${observedTime(d.at)}` : ""}`];
  case "deploying": return ["deploying", merged];
  case "queued": return ["deploy queued", coverageText(d)];
  case "blocked": return [/^rolled back\b/i.test(d.reason ?? "") ? "deploy blocked: rolled back" : "deploy blocked", d.reason];
  case "failed": return ["deploy failed", d.reason];
  default: return ["no deploy", d.reason];
 }
}

function DeployFact({deploy}: {deploy: JobDeploy}) {
 const [status, detail] = deployLines(deploy);
 return <><p class="job-deploy-status">{status}{deploy.deploy_job_id && <> · <a href={jobHref(deploy.deploy_job_id)}><code>{deploy.deploy_job_id}</code></a></>}</p>
  {detail && <p class="job-deploy-detail" title={detail}>{detail}</p>}</>;
}

/** P3: "unsupported in production" precedes any policy, so "on" never reads as scheduled; the operator cancels. */
function QuotaFact({jobId, q}: {jobId: string; q: JobQuotaContinuation}) {
 const policy = q.policy ? `policy ${q.policy.enabled ? "on" : "off"} (${q.policy.source})` : "policy unreadable";
 const head = q.supported ? `${policy} · adapter ${q.capability_version}` : `unsupported in production (capability ${q.capability_version}) · ${policy}, schedules nothing`;
 const i = q.intent;
 if (!i) return <>{head} · no continuation</>;
 const status = i.state === "pending" && i.delivery === "ambiguous" ? "held for the operator" : i.overdue ? "waiting · overdue" : `${i.state} · ${i.delivery}`;
 const local = `${observedTime(i.resets_at)} ${zone(new Date(i.resets_at))}`.trim();
 return <><p>{head}</p><p><code>{i.continuation_id}</code> {status}, resets {local} (<span title="UTC">{i.resets_at}</span>){i.reason ? ` — ${i.reason}` : ""}</p>
  {i.state === "pending" && i.delivery === "waiting" && <a href={composerHref(`Cancel the quota continuation for ${jobId} (cp_parent quota cancel).`)}>Cancel through the operator</a>}</>;
}

const CHOSEN: Record<NonNullable<NonNullable<ViewerJob["routing_facts"]>["chosen_as"]>, string> = {default: "Default", failover: "Failover", human_request: "Human request", configured: "Configured"};

/** cp-nxpu: why the job runs on its model; a legacy job without `chosen_as` shows no pill. */
function chosenText(facts: NonNullable<ViewerJob["routing_facts"]>): string | null {
 if (!facts.chosen_as) return null;
 const what = [facts.model, facts.driver && `on ${facts.driver}`].filter(Boolean).join(" ");
 return `${CHOSEN[facts.chosen_as]}${facts.chosen_as === "failover" && facts.chosen_reason ? ` · ${facts.chosen_reason}` : ""}${what ? ` · ${what}` : ""}`;
}

function RoutingFact({job}: {job: ViewerJob}) {
 const facts = job.routing_facts;
 if (!facts) return <>{job.routing ?? "Not recorded"}</>;
 const chosen = chosenText(facts);
 return <><div class="job-routing-pills">{chosen && <span class="job-routing-pill job-routing-chosen">{chosen}</span>}{(["scope","risk"] as const).map(axis => facts[axis] && <span class="job-routing-pill" key={axis}>{axis}:{facts[axis]}{facts.provenance[axis] && ` · ${facts.provenance[axis]}`}</span>)}{facts.rule && <span class="job-routing-pill">{facts.rule}</span>}</div>{facts.reasons.length > 0 && <p>{facts.reasons.join(" · ")}</p>}</>;
}

function TimelineMeta({meta}: {meta: string}) {
 return <div class="job-event-meta">{meta.split(/(\b[a-f0-9]{40}\b)/gi).map((part,index) => /^[a-f0-9]{40}$/i.test(part) ? <ShaCopy key={index} sha={part}/> : part)}</div>;
}

/** True when a clipped element hides part of its text (one line, ellipsis): the only case `more` has anything to show. */
export function overflows(el: {scrollWidth: number; clientWidth: number}): boolean { return el.scrollWidth > el.clientWidth; }

function Summary({text}: {text: string}) {
 const ref = useRef<HTMLParagraphElement>(null);
 const [more, setMore] = useState(false);
 const [clipped, setClipped] = useState(false);
 // Measured, never assumed: re-checked on a text change and on resize, only while collapsed (expanded text wraps and never overflows).
 useLayoutEffect(() => {
  const el = ref.current;
  if (!el || more) return;
  const measure = () => setClipped(overflows(el));
  measure();
  if (typeof ResizeObserver !== "function") return;
  const watch = new ResizeObserver(measure);
  watch.observe(el);
  return () => watch.disconnect();
 }, [text, more]);
 return <div class="job-summary-row"><p ref={ref} class={more ? "job-summary" : "job-summary job-summary-clamp"}>{text}</p>{(clipped || more) && <button type="button" class="job-summary-more" aria-expanded={more} onClick={() => setMore(!more)}>{more ? "less" : "more"}</button>}</div>;
}

/** The job action in every phase; a failed job keeps its suggested question; an old operator bridge is unsupported. */
export function JobAsk({data, label: own}: {data: JobResponse; label?: string}) {
 const {failed, question, reference, unsupported} = jobAskTarget(data);
 const label = own ?? (failed ? "Ask about this failure" : "Ask about this job");
 if (!reference) return failed ? <a href={composerHref(question)}>{label}</a> : null;
 return <AskAbout reference={reference} draft={question} unsupported={unsupported}>{label}</AskAbout>;
}

/** The job's file pointers (artifact or worktree files, run log); each missing one says unavailable. */
export function JobFiles({data}: {data: JobResponse}) {
 return <>{data.artifact_href ? <a href={data.artifact_href}>Artifact · {data.artifact_name}</a> : data.files_href ? <a href={data.files_href}>Files</a> : <span>Files unavailable</span>}{data.run_href ? <a href={data.run_href}>Run log</a> : <span>Run log unavailable</span>}</>;
}

function Findings({review, findings, elided, unsupported}: {review: EvidenceReference; findings: TimelineFinding[]; elided: number; unsupported?: string}) {
 return <ul class="job-findings" aria-label="Review findings">
  {findings.map(f => <li key={`${f.list}-${f.ordinal}`}><span><span class="job-finding-list">{f.list}[{f.ordinal}]</span> {f.text}</span><AskAbout reference={findingReference(review, f)} unsupported={unsupported}>Ask</AskAbout></li>)}
  {elided > 0 && <li class="job-finding-elided">{elided} more not shown</li>}
 </ul>;
}

type Tab = "details" | "transcript" | "timeline";
const nowWide = () => typeof matchMedia === "function" ? matchMedia("(min-width: 900px)").matches : true;

function MandateSnippet({mandate}: {mandate: NonNullable<JobResponse["mandate"]>}) {
 const spend = mandate.spend_usd === null ? "not recorded" : mandate.cap_usd === null ? money(mandate.spend_usd) : `${money(mandate.spend_usd)} / ${money(mandate.cap_usd)}`;
 return <section class="job-mandate-snippet"><h2>Mandate</h2><p><a href="#map"><code>{mandate.id}</code> →</a> <span class="job-provider">{mandate.status}</span></p><p class="job-mandate-objective">{mandate.objective}</p><p class="job-provider">{spend} · {mandate.jobs} {mandate.jobs === 1 ? "job" : "jobs"}</p></section>;
}

/** `embedded` (the operator chat's job pane, M3): an <h2> title instead of the page header, which owns the route. */
export function JobDetail({data, wide, initial, embedded = false}: {data: JobResponse; wide?: boolean; initial?: Tab; embedded?: boolean}) {
 const job = data.job;
 const [isWide, setWide] = useState(wide ?? nowWide());
 const [tab, setTab] = useState<Tab>(initial ?? (isWide ? "transcript" : "details"));
 useEffect(() => {
  if (wide !== undefined || typeof matchMedia !== "function") return;
  const query = matchMedia("(min-width: 900px)"), change = () => setWide(query.matches);
  query.addEventListener("change", change);
  return () => query.removeEventListener("change", change);
 }, [wide]);
 const active: Tab = isWide && tab === "details" ? "transcript" : tab;
 const tabs: Tab[] = isWide ? ["transcript", "timeline"] : ["details", "transcript", "timeline"];
 const unsupported = data.evidence_lookup?.supported === false ? data.evidence_lookup.why : undefined;
 return <div class={embedded ? "job-detail job-detail-embedded" : "job-detail"} data-tab={active}>
  <header class="job-detail-heading">
   {embedded ? <h2 class="job-detail-title">{job.title ?? job.id}</h2> : <PageHeader stack back={{href:"#jobs", label:"Jobs"}} title={job.title ?? job.id} detail={job.title ? job.id : undefined}/>}
   <div class="job-badges"><span class={`job-badge job-badge-${job.phase}`}><PhaseDot phase={job.phase}/>{job.phase}</span>
    <RoleBadge role={job.worker_role}/>{job.pr_url && <a class="job-badge job-badge-pr" href={job.pr_url}>{prNumber(job.pr_url)}{job.pr_status && ` ${job.pr_status}`} ↗</a>}<CiSignal job={job} badge/><span class="job-badge job-badge-review">review {reviewFact(job)}</span></div>
   {job.phase === "held" && <p>{parkedPendingText(job.parked_pending) ?? "held = waiting on CI or review, normal for hours"}</p>}
   {job.collaboration?.length ? <details open class="job-meta">
    <summary>Delivery and validation</summary>
    {job.collaboration.map((line,index)=><p key={index}>{line}</p>)}
   </details> : null}
   <WaitDetail wait={job.queue_wait} waited={job.waited}/>
   {job.peer_questions?.length ? <div role="status" class="job-meta">Unanswered peer questions
    {job.peer_questions.slice(-3).map(q=><p key={q.id}>{q.sender} → {q.to} · {q.question} · <code>{q.id}</code></p>)}
   </div> : null}
   {job.pending_messages?.length ? <div role="status" class="job-meta">Worker input awaiting confirmation
    {job.pending_messages.slice(-3).map(message=><p key={message.id}><code>{message.id}</code> · {message.state}</p>)}
   </div> : null}
   {job.phase === "awaiting_merge" && <p>with the team{job.handed_at ? ` since ${observedTime(job.handed_at)}` : ""}: waiting on a human merge, no worker or slot; execution clock stopped</p>}
  </header>
  <div class="job-detail-top">
   {data.questions.map(q => <section class="job-question" key={q.id}><h2>{q.kind === "final_fix" ? "Final-fix approval open" : "Parent question open"}</h2><p><code>{q.id}</code> · {q.question}</p><p>Being handled by the operator session.</p></section>)}
   {data.asks.map(ask => <section class="job-question job-question-awaiting" key={ask.id}><h2>Awaiting you</h2><p>{ask.question}</p>{ask.options.map(option => <CopyReply key={option.label} reply={option.reply}/>)}</section>)}
   {job.summary && <Summary key={job.id} text={job.summary}/>}{job.failure && <p class="job-failure">{job.failure}</p>}
   {(data.report_href || data.reports.length > 0) && <div class="job-links job-report-links">{data.report_href && <a href={data.report_href}>Report · report.md</a>}{data.reports.map(report => <a key={report.slug} href={report.href} target="_blank" rel="noopener noreferrer">Web report · {report.title} ↗</a>)}</div>}
   {data.review_guide && <ReviewGuide guide={data.review_guide}/>}
  </div>
  <div class="job-tabs" role="tablist">{tabs.map(name => <button type="button" role="tab" key={name} aria-selected={active === name} class={active === name ? "job-tab job-tab-on" : "job-tab"} onClick={() => setTab(name)}>{name === "details" ? "Details" : name === "transcript" ? "Transcript" : "Timeline"}</button>)}</div>
  <div class="job-detail-body">
   <div class="job-detail-main">
    {active === "transcript" && <JobTranscript key={job.id} jobId={job.id} generatedAt={data.generated_at} model={job.model} reports={data.reports} finished={job.phase === "done" || job.phase === "failed"}/>}
    {active === "timeline" && <section class="job-timeline"><h2>Timeline</h2>{data.timeline_truncated && <p class="job-meta">Recent recorded events shown</p>}{unsupported && <p role="status" class="job-meta">Asking about evidence is unsupported: {unsupported}</p>}{data.timeline.map((event, index) => <div class={`job-event job-event-${event.tone}`} key={`${event.at}-${index}`}><code>{time(event.at)}</code><span class="job-event-stem" aria-hidden="true"><span/></span><div><span>{event.label}</span><TimelineMeta meta={event.meta}/>{event.reference && <AskAbout reference={event.reference} unsupported={unsupported}>{event.reference.kind === "job" ? "Ask about this job" : "Ask about this"}</AskAbout>}{event.reference && event.findings && <Findings review={event.reference} findings={event.findings} elided={event.findings_elided ?? 0} unsupported={unsupported}/>}</div></div>)}{!data.timeline.length && <p class="jobs-empty">No recorded events.</p>}{job.phase !== "done" && <div class="job-event job-event-pending"><code></code><span class="job-event-stem" aria-hidden="true"><span/></span><div><span>Merge</span><p>not yet</p></div></div>}</section>}
   </div>
   <div class="job-detail-side">
    {job.todos?.length ? <Progress todos={job.todos}/> : null}
    {data.description && <section class="job-card"><h2>Job</h2><p class="jt-clamp">{data.description}</p></section>}
    {data.mandate && <MandateSnippet mandate={data.mandate}/>}
    <dl class="job-facts">
     <div class="job-fact-clock"><dt>Wall clock</dt><dd>{clockFact(job)}</dd></div>
     <div class="job-fact-cost"><dt>Cost</dt><dd>{costFact(job)}</dd></div>
     <div class="job-fact-model"><dt>Model</dt><dd><ModelFact job={job}/></dd></div>
     {job.driver_note && <div class="job-fact-wide job-fact-driver"><dt>Driver</dt><dd>{job.driver_note}</dd></div>}
     <div class="job-fact-head"><dt>Head</dt><dd>{job.head ? <ShaCopy sha={job.head}/> : "no commits yet"}</dd></div>
     <div class="job-fact-wide job-fact-context"><dt>Context</dt><dd>{job.context ? <ContextChip usage={job.context}/> : "none"}</dd></div>
     <div class="job-fact-wide job-fact-routing"><dt>Routing</dt><dd><RoutingFact job={job}/></dd></div>
     <div class="job-fact-wide job-fact-skills"><dt>Skills</dt><dd>{job.skills?.length ? <code>{job.skills.map(name => `@${name}`).join(" ")}</code> : "none"}</dd></div>
     <div class="job-fact-mandate"><dt>Mandate</dt><dd>{job.mandate_id ? <a href="#map"><code>{job.mandate_id}</code> →</a> : "none"}</dd></div>
     <div class="job-fact-pr"><dt>PR</dt><dd>{prFact(job)}</dd></div>
     {data.running && <div class="job-fact-wide job-fact-running"><dt>Running here</dt><dd><RunningFact running={data.running}/></dd></div>}
     {data.deploy && <div class="job-fact-wide job-fact-deploy"><dt>Deploy</dt><dd><DeployFact deploy={data.deploy}/></dd></div>}
     {data.quota_continuation && <div class="job-fact-wide job-fact-quota"><dt>Quota continuation</dt><dd><QuotaFact jobId={job.id} q={data.quota_continuation}/></dd></div>}
     <div class="job-fact-ci"><dt>CI</dt><dd>{ciFact(job)}</dd></div>
     <div class="job-fact-review"><dt>Review</dt><dd>{reviewFact(job)}{(job.review_attempts > 0 || job.reviewer_driver) && <DriverBadge driver={job.reviewer_driver}/>}</dd></div>
    </dl>
    <div class="job-links"><JobFiles data={data}/><JobAsk data={data}/></div>
   </div>
  </div>
 </div>;
}
