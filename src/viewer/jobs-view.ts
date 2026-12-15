import { collaborationStatus } from "./feature-status.ts";
import { realpathSync, statSync } from "node:fs";
import { scopedRealpath } from "./file-cache.ts";
import { join, relative, basename } from "node:path";
import type { BoardResponse, JobResponse, JobsResponse, ViewerJob, JobPhase, JobTodo } from "./api-types.ts";
import { dashboard, readMandates } from "./fleet-view.ts";
import { isSafeChangeRequestUrl } from "../forge-url.ts";
import { jobRoot, listOrRead } from "./explorer.ts";
import { overview } from "./overview-view.ts";
import { decisions } from "./overview-decisions.ts";
import { SHA } from "./git-read.ts";
import { recordedEvents, reviewerDriver, routingFacts, routingText } from "./overview-health.ts";
import { mandateDisplay, mandateEscalations } from "./mandates-map-view.ts";
import { LEDGER_STATUSES, objectList, strings, text, timestamp, today, parseObject, source, nonnegative, readBounded, firstById } from "./overview-read.ts";
import { isSafeId, obj, readObject, readStatus, runtimeRoot, str, workerDriver, type Json, type ViewerState } from "./sessions.ts";
import { modelWindows, workerContext } from "./context-usage.ts";
import { readLines, startOffset } from "./tail.ts";
import { forwardedCi, grantCandidates, headCi, parkedHead, parkedSeconds, quiescent, recordedReview } from "./overview-jobs.ts";
import { boardReports } from "./reports-view.ts";
import { reportFile } from "./job-report.ts";
import { deployView } from "./deploy-view.ts";
import { jobReference, reviewFindings, rowReference } from "./evidence-timeline.ts";
import { type CiSeen, reviewGuide } from "./review-guide.ts";
import { quotaView } from "./quota-view.ts";
import { queueWaited, queueWaits, type QueueWaitSources } from "./queue-wait.ts";
import { nativeLimit } from "./native-quota.ts";
import { workerRole } from "./worker-role.ts";

/** The viewer's contracts-free copies of the queue-wait sources (docs/storage.md); cp_next and the block use LAYOUT. */
const viewerQueueSources = (state:ViewerState):QueueWaitSources => ({ledgerFile:join(runtimeRoot(state.home),"jobs.json"),
 dispatchQueueFile:join(state.stateDir,"dispatch-queue.json"),nativeWaitFile:join(state.stateDir,"native-wait.json"),
 maxConcurrent:driver=>nativeLimit(state.stateDir,driver)});
function records(state:ViewerState) {
 const fleet=objectList(join(state.stateDir,"fleet.json"),"jobs",j=>typeof j.job_id === "string" && isSafeId(j.job_id) && text(j.project));
 const ledger=objectList(join(runtimeRoot(state.home),"jobs.json"),"jobs",j=>typeof j.id === "string" && isSafeId(j.id) && LEDGER_STATUSES.includes(str(j.status) ?? ""));
 return {fleet:fleet.value,ledger:ledger.value,grants:readMandates(state)};
}
/** S3: the recorded driver choice, only when a native driver was requested or chosen; legacy and plain pi have none. */
function driverNote(routing:Json | undefined):string | null {
 const driver=str(routing?.driver), requested=str(routing?.requested_driver), reason=str(routing?.driver_reason)?.slice(0,200);
 if(driver && driver!=="pi") return `${driver}, effort ${str(routing?.thinking) ?? "CLI default"}`;
 return driver==="pi" && requested && requested!=="pi" ? `pi (preferred ${requested}${reason ? `: ${reason.replace(/^(\w+): /,"$1 ")}` : ""})` : null;
}
function dispatchMandate(state:ViewerState,id:string,entry:Json | undefined,status:Json | undefined):string | null {
 const valid=(value:unknown)=>typeof value==="string" && /^md-[A-Za-z0-9_-]+$/.test(value) ? value : null;
 const saved=valid(entry?.mandate_id) ?? valid(status?.mandate_id);
 if(saved) return saved;
 for(const event of recordedEvents(state,id)) {
  if(!["spawned","routing_resolved"].includes(str(event.type) ?? "") || (event.job_id!==undefined && event.job_id!==id)) continue;
  // The file check (two realpaths and a stat) only gates a hit; a run with no recorded mandate skips it.
  const mandate=valid(obj(event.payload)?.mandate_id); if(mandate) return jobEventsFile(state,id) ? mandate : null;
 }
 return null;
}
const grantTimes=new WeakMap<Json,{issued:number;expiry:number;revoked:number}>();
/** A grant's instants, NaN when not a timestamp; parsed once per cached grant object. */
function times(m:Json) {
 let t=grantTimes.get(m);
 if(!t) grantTimes.set(m,t={issued:timestamp(m.issued_at) ? Date.parse(m.issued_at) : NaN,expiry:timestamp(m.expiry) ? Date.parse(m.expiry) : NaN,revoked:timestamp(m.revoked_at) ? Date.parse(m.revoked_at) : NaN});
 return t;
}
function covering(job:Json, project:string, grants:Json[], kind:string | undefined, now:number, dispatchedAt:unknown):Json | undefined {
 // Legacy coverage is inference, never proof of dispatch authorization.
 const dispatched=timestamp(dispatchedAt); const at=dispatched ? Date.parse(dispatchedAt) : now;
 const matches=grantCandidates(grants,project,String(job.id ?? job.job_id)).filter(m=>{
  const t=times(m);
  if(Number.isNaN(t.expiry) || Number.isNaN(t.issued) || t.issued>at || !strings(m.projects).includes(project) || (strings(m.job_ids).length && !strings(m.job_ids).includes(String(job.id ?? job.job_id))) || (kind && strings(obj(m.exclusions)?.job_kinds).includes(kind))) return false;
  const live=["active","paused"].includes(String(m.status)) && t.expiry>now;
  const historical=dispatched && strings(m.job_ids).length>0 && t.expiry>at && (m.status!=="revoked" || t.revoked>at);
  return live || historical;
 });
 return matches.findLast(m=>strings(m.job_ids).length>0) ?? matches.at(-1);
}
export function jobsView(state:ViewerState, now=Date.now(), base=overview(state,now)):JobsResponse {
 const {fleet,ledger,grants}=records(state); const windows=modelWindows(state.stateDir);
 const rows = new Map(dashboard(state,now,Infinity).projects.flatMap(p=>p.jobs).map(j=>[j.job_id,j]));
 const watched=readObject(join(state.stateDir,"ci-watch.json"))?.jobs;
 const ciRows=Array.isArray(watched) ? watched.map(obj) : [];
 const ids=[...new Set([...ledger.map(j=>String(j.id)),...fleet.map(j=>String(j.job_id))])];
 const fleetById=firstById(fleet,"job_id"); const ledgerById=firstById(ledger,"id"); const waits=queueWaits(state,viewerQueueSources(state),now);
 const jobs:ViewerJob[]=ids.map(id=>{
  const entry=fleetById.get(id); const job=ledgerById.get(id);
  const detail=rows.get(id); const live=base.in_flight.find(j=>j.id===id);
  const ci=ciRows.find(j=>j?.job_id===id); const envelope=obj(readObject(join(state.stateDir,"runs",id,"envelope.json"))?.envelope);
  const head=parkedHead(entry) ?? [ci?.head_sha,envelope?.head_sha].find(v=>typeof v==="string" && SHA.test(v)) as string | undefined;
  const parked=entry?.phase==="awaiting_merge" ? obj(entry.awaiting_merge) : undefined;
  const {review,attempts}=recordedReview(state,id,head ?? null);
  const labels=strings(job?.labels); const project=str(entry?.project) ?? labels.find(l=>l.startsWith("project:"))?.slice(8) ?? "Unassigned";
  const phase:JobPhase=live ? live.phase as JobPhase : entry?.phase === "failed" ? "failed" : entry && quiescent(entry) ? "awaiting_merge" : entry?.phase === "done" || (!entry && job?.status === "closed") ? "done" : "queued";
  const status=readStatus(state,id); const receipt=readObject(join(state.stateDir,"runs",id,"merge.json"));
  const merged=receipt?.job_id===id && timestamp(receipt.merged_at) && isSafeChangeRequestUrl(str(receipt.pr_url) ?? "") && /^[a-f0-9]{40}$/i.test(str(receipt.merge_commit_sha) ?? "");
  const failureAt=phase==="failed" ? [obj(entry?.failure)?.at,obj(status?.failure)?.at].find(timestamp) : undefined;
  const finished=merged ? String(receipt.merged_at) : [failureAt,entry?.closed_at,status?.exited_at,job?.closed_at].find(timestamp) ?? null;
  const started=[status?.started_at,entry?.dispatched_at].find(timestamp);
  const ended=[status?.exited_at,entry?.closed_at,failureAt].find(timestamp);
  const duration=parkedSeconds(entry) ?? (started ? Math.max(0,((ended ? Date.parse(ended) : now)-Date.parse(started))/1000) : null);
  const mandate=dispatchMandate(state,id,entry,status) ?? str(covering(job ?? entry ?? {},project,grants,str(entry?.kind) ?? labels.find(l=>l.startsWith("kind:"))?.slice(5),now,entry?.dispatched_at)?.id) ?? null;
  const skills=(Array.isArray(entry?.skills) ? entry.skills : []).map(s=>str(obj(s)?.name)).filter((s):s is string=>!!s);
  const ledgerStatus=str(job?.status) ?? null;
  const expected=phase==="done" ? "closed" : phase==="queued" ? "open" : "in_progress";
  return {id,project,title:str(job?.title) ?? null,phase,model:detail?.model ?? null,script_path:detail?.script_path ?? null,
   worker_role:workerRole(state.stateDir,entry,status),
   driver:workerDriver(entry) ?? null,driver_note:driverNote(obj(entry?.routing)),usage_unavailable:status?.usage_unavailable===true,cost_unknown:status?.cost_unknown===true,
   elapsed_seconds:live?.elapsed_seconds ?? duration,limit_seconds:live?.limit_seconds ?? nonnegative(obj(entry?.bounds)?.wall_clock_seconds),head:head ?? null,
   ci:headCi(state,id,ci,head ?? null),ci_forwarded:forwardedCi(state,id,head),review:str(review?.verdict) ?? null,review_attempts:Math.min(5,attempts.length),
   routing:live?.routing ?? (entry ? routingText(state,entry) : null),note:live?.note ?? null,ledger_status:ledgerStatus,ledger_disagrees:ledgerStatus!==null && (phase==="failed" || ledgerStatus!==expected),mandate_id:mandate,
   routing_facts:entry ? routingFacts(state,entry) : null,
   cost_usd:detail ? detail.cost_usd+detail.reviewer_cost_usd : null,pr_url:merged ? String(receipt.pr_url) : detail?.pr_url ?? null,pr_status:merged ? "merged" : detail?.pr_status ?? null,
   finished_at:finished,finished_today:today(finished,now),merge_sha:merged ? String(receipt.merge_commit_sha) : null,
   // A failure is shown only while the job is failed: a revived, held or landed job's old failure is history, not state (audit P2 #10).
   failure:phase==="failed" ? str(obj(status?.failure)?.message) ?? str(obj(entry?.failure)?.message) ?? null : null,
   // The envelope headline: one line, 80 chars like the failure headline. Never the artifact body.
   summary:(()=>{const line=str(envelope?.summary)?.split("\n").find(l=>l.trim())?.trim();return line ? line.length>80 ? `${line.slice(0,79)}…` : line : null;})(),
   blockers:base.blocked.items.find(j=>j.id===id)?.blockers.map(b=>b.id) ?? [],context:entry ? workerContext(state,id,detail?.model,windows) : null,
   ...(skills.length ? {skills} : {}),
   queue_wait:waits.get(id) ?? null,waited:phase==="queued" ? null : queueWaited(job,entry),
   ...(parked ? {parked_pending:str(obj(parked.pending)?.kind) ?? null,handed_at:timestamp(parked.handed_at) ? parked.handed_at : null} : {})};
 });
 return {generated_at:base.generated_at,awaiting_count:base.awaiting.count,jobs,
  projects:[...new Set([...jobs.map(j=>j.project),...base.mandates.paused_projects])].sort().map(name=>({name,paused:base.mandates.paused_projects.includes(name)})),warnings:base.warnings};
}
export function boardView(state:ViewerState,now=Date.now()):BoardResponse {
 const base=overview(state,now);
 const data=jobsView(state,now,base); const grants=readMandates(state); const accounting=dashboard(state,now).mandates;
 const ledger=records(state).ledger; const escalations=mandateEscalations(state).value;
 const eligible=grants.filter(m=>["active","paused"].includes(String(m.status)) && Date.parse(String(m.expiry))>now || today(m.revoked_at ?? m.closed_at ?? m.expiry,now));
 let lanes=eligible.map(m=>{const shown=mandateDisplay(m,ledger,escalations,now);const status=shown.closed_at ? "closed" : shown.status;return {id:String(m.id),status,active:status==="active" && Date.parse(String(m.expiry))>now,
  objective:str(m.objective) ?? "",expiry:timestamp(m.expiry) ? m.expiry : null,ask_on:strings(m.ask_on),spend:accounting.find(a=>a.id===m.id)?.spend.usd ?? null,cap:typeof obj(m.spend_cap)?.usd === "number" ? obj(m.spend_cap)!.usd as number : null,note:str(m.pause_reason) ?? null};});
 // Keep historical provenance even when the job belongs in Unassigned today.
 const jobs=data.jobs.filter(j=>j.phase!=="done" || j.finished_today).map(j=>({...j,board_lane_id:lanes.some(l=>l.id===j.mandate_id && (l.active || l.status==="paused" || l.status==="closed" || j.phase==="done" && j.finished_today)) ? j.mandate_id! : "unassigned"}));
 if(jobs.some(j=>j.board_lane_id==="unassigned")) lanes.push({id:"unassigned",status:"unassigned",active:true,objective:"No covering live grant",expiry:null,ask_on:[],spend:null,cap:null,note:null});
 lanes=lanes.filter(l=>jobs.some(j=>j.board_lane_id===l.id)).sort((a,b)=>Number(b.active)-Number(a.active));
 const hidden=grants.filter(m=>m.status==="revoked" && !lanes.some(l=>l.id===m.id)).map(m=>({id:String(m.id),status:"revoked",objective:str(m.objective) ?? ""}));
 return {...data,jobs,lanes,columns:[
  {key:"queued",name:"Queued",hint:"blocked, or waiting for a slot"},{key:"launching",name:"Launching",hint:"worker starting"},
  {key:"working",name:"Working",hint:"worker running"},{key:"waiting",name:"Waiting",hint:"needs a person, or the worker is idle"},{key:"held",name:"Held",hint:"waiting on CI or review, normal for hours"},
  {key:"awaiting_merge",name:"With the team",hint:"handed off; waiting on a human merge, no worker or slot"},
  {key:"done",name:"Landed today",hint:"merged or closed"},{key:"failed",name:"Failed",hint:"stopped; may continue on its lease"}],
  revoked_hidden:hidden.length,hidden_mandates:hidden,stranded_count:base.blocked.stranded_count};
}
const eventLabels:Record<string,string>={peer_message:"Advisory",worker_message:"Message",spawned:"Spawned",envelope_received:"Report filed",review_decided:"Review",failure:"Failed",worker_revived:"Worker revived",question_asked:"Question asked",question_closed:"Question closed",ci_observed:"CI observed",merge_recorded:"Merge recorded",after_merge_deploy:"Deploy job created"};
export function jobEventsFile(state:ViewerState,id:string):string | undefined {
 if(!isSafeId(id)) return undefined;
 try {
  const file=join(scopedRealpath(join(state.stateDir,"runs")),id,"events.jsonl");
  return realpathSync.native(file)===file && statSync(file).isFile() ? file : undefined;
 } catch { return undefined; }
}
export function jobEvents(state:ViewerState,id:string):string | undefined {

 const file=jobEventsFile(state,id);
 return file ? source(()=>readBounded(file),undefined).value : undefined;
}
/** The job's reported artifact as a Files link, when its envelope names one the explorer can read. */
export function jobArtifact(state:ViewerState,id:string):{href:string;name:string} | null {
 const root=jobRoot(state,id); const env=obj(readObject(join(state.stateDir,"runs",id,"envelope.json"))?.envelope);
 const artifact=str(env?.artifact_path); const rel=root && artifact ? relative(root.path,artifact) : null;
 return root && rel && listOrRead(state,root.id,rel)?.kind==="file" ? {href:`/#files?${new URLSearchParams({root:root.id,path:rel})}`,name:basename(artifact!)} : null;
}
const TODO_STATUSES=new Set(["pending","in_progress","completed"]);
/** The run status's task list (Claude CLI TodoWrite), well-formed entries only; anything else is none. */
function jobTodos(status:Json | undefined):JobTodo[] {
 const todos=Array.isArray(status?.todos) ? status.todos as unknown[] : [];
 return todos.map(obj).filter((t):t is Json=>!!t && typeof t.content==="string" && TODO_STATUSES.has(str(t.status) ?? "") && typeof t.active_form==="string")
  .slice(0,50).map(t=>({content:t.content as string,status:t.status as JobTodo["status"],active_form:t.active_form as string}));
}
export function jobView(state:ViewerState,id:string,now=Date.now()):JobResponse | undefined {
 if(!isSafeId(id)) return undefined;
 const data=jobsView(state,now); const job=data.jobs.find(j=>j.id===id); if(!job) return undefined;
 const collaboration=collaborationStatus(state,id,now);
 if(collaboration.length) job.collaboration=collaboration;
 const file=jobEventsFile(state,id);
 const events=source(()=>{if(!file) return null;const start=startOffset(file,undefined);return {start:start.offset,chunk:readLines(file,start.offset)};},null);
 const timeline:JobResponse["timeline"]=[];
 let malformed=false;
 let seenCi:{ci:string;head:string | undefined} | undefined;
 const ciSeen:CiSeen[]=[];
 const {ledger,fleet}=records(state);
 const ask=jobReference(strings(ledger.find(j=>j.id===id)?.labels).find(l=>l.startsWith("project:"))?.slice(8),id);
 for(const line of events.value?.chunk.lines ?? []) {
  const event=parseObject(line.text); if(!event) {malformed=true;continue;}
  if(event.source!=="cp" || !timestamp(event.ts) || (event.job_id!==undefined && event.job_id!==id)) continue;
  let label=eventLabels[str(event.type) ?? ""]; if(!label) continue;
  const payload=obj(event.payload);
  const verdict=str(payload?.verdict); const observation=str(payload?.event);
  if(event.type==="review_decided") label=`Review ${nonnegative(payload?.attempt) ?? "-"} · ${verdict==="revise" ? "changes requested" : verdict ?? "unknown"}`;
  if(event.type==="ci_observed") label=({ci_green:"CI green",ci_failed:"CI red",pr_merged:"PR merged",pr_closed:"PR closed unmerged"} as Record<string,string>)[observation ?? ""] ?? "CI observed";
  if(event.type==="peer_message") {
   label=`${str(payload?.type)} · ${str(payload?.sender)} → ${str(payload?.to)} · ${str(payload?.state)}${payload?.unanswered ? " · unanswered" : ""}`;
  }
  if(event.type==="worker_message") {
   if(payload?.state==="submitted" || payload?.state==="accepted") continue;
   label=`${str(payload?.mode) ?? str(payload?.intent) ?? "Message"} · ${str(payload?.state) ?? "unknown"}${payload?.late ? " (late)" : ""}`;
  }
  const meta=[event.type==="peer_message" ? str(payload?.message)?.slice(0,800) : undefined,str(payload?.message_id),str(payload?.evidence),str(payload?.correlation_id),str(payload?.model),str(payload?.reason),str(payload?.deploy_job_id),str(payload?.head_sha)].filter(Boolean).join(" · ");
  const reference=rowReference(ask,event.type,payload);
  const {findings,elided}=reference?.kind==="review" ? reviewFindings(state,reference) : {findings:[],elided:0};
  timeline.push({at:event.ts,label,meta,tone:observation==="ci_failed" || payload?.state==="unconfirmed" || payload?.state==="rejected" ? "red" : observation==="ci_green" ? "green" : "neutral",...(reference ? {reference} : {}),...(findings.length ? {findings} : {}),...(elided ? {findings_elided:elided} : {})});
  if(observation==="ci_green" || observation==="ci_failed") {seenCi={ci:observation==="ci_green" ? "green" : "failed",head:str(payload?.head_sha)};if(seenCi.head) ciSeen.push({ci:seenCi.ci,head:seenCi.head,at:event.ts});}
 }
 // ci-watch.json drops a row once the job leaves the watch (merged, closed), so the CI fact falls back to the last recorded CI event for this head, the same source as the timeline.
 if(!job.ci && seenCi && job.head && seenCi.head===job.head) job.ci=seenCi.ci;
 job.reviewer_driver=reviewerDriver(state,id);
 const status=readStatus(state,id);
 const todos=jobTodos(status); if(todos.length) job.todos=todos;
 if(Array.isArray(status?.peer_questions)) {
  job.peer_questions=status.peer_questions.slice(-16).flatMap(raw=>{
   const item=obj(raw), key=str(item?.id), sender=str(item?.sender), to=str(item?.to), question=str(item?.question);
   return key && isSafeId(key) && sender && isSafeId(sender) && to && isSafeId(to) && question ? [{id:key,sender,to,question:question.slice(0,800)}] : [];
  });
 }
 if(Array.isArray(status?.pending_messages)) {
  job.pending_messages=status.pending_messages.slice(-16).flatMap(raw=>{
   const item=obj(raw), key=str(item?.id), stage=str(item?.state);
   return key && isSafeId(key) && stage && ["queued","submitted","accepted","unconfirmed"].includes(stage) ? [{id:key,state:stage}] : [];
  });
 }
 if(job.merge_sha && job.finished_at) timeline.push({at:job.finished_at,label:"Merge",meta:job.merge_sha,tone:"green"});
 timeline.sort((a,b)=>a.at.localeCompare(b.at));
 const root=jobRoot(state,id); const artifact=jobArtifact(state,id);
 const grant=job.mandate_id ? readMandates(state).find(m=>m.id===job.mandate_id) : undefined;
 const spend=grant ? dashboard(state,now).mandates.find(a=>a.id===grant.id)?.spend : undefined;
 const mandate:JobResponse["mandate"]=grant ? {id:String(grant.id),status:mandateDisplay(grant,ledger,mandateEscalations(state).value,now).status,objective:str(grant.objective) ?? "",spend_usd:spend?.usd ?? null,cap_usd:typeof obj(grant.spend_cap)?.usd==="number" ? obj(grant.spend_cap)!.usd as number : null,jobs:spend?.jobs ?? 0} : null;
 const base=overview(state,now); const decision=decisions(state,now);
 // The detail page shows the envelope headline uncut (≤600); the list keeps 80.
 const full=str(obj(readObject(join(state.stateDir,"runs",id,"envelope.json"))?.envelope)?.summary)?.split("\n").find(l=>l.trim())?.trim();
 if(full) job.summary=full.length>600 ? `${full.slice(0,599)}…` : full;
 const deploy=deployView(state,id,data.jobs);
 const ledgerJob=ledger.find(j=>j.id===id);
 const review_guide=reviewGuide(state,{id,project:job.project,entry:fleet.find(j=>j.job_id===id),task:str(ledgerJob?.description) ?? str(ledgerJob?.title) ?? null,pr_url:job.pr_url,
  merged:job.merge_sha && job.finished_at ? {at:job.finished_at,sha:job.merge_sha} : null,ci_seen:ciSeen});
 return {generated_at:data.generated_at,awaiting_count:data.awaiting_count,job,description:str(ledger.find(j=>j.id===id)?.description) ?? null,mandate,timeline:timeline.slice(-200),timeline_truncated:(events.value?.start ?? 0)>0 || timeline.length>200,ask_reference:ask,
  ...(deploy ? {deploy} : {}),review_guide,quota_continuation:quotaView(state,id),
  files_href:root ? `/#files?${new URLSearchParams({root:root.id,path:""})}` : null,
  artifact_href:artifact?.href ?? null,artifact_name:artifact?.name ?? null,report_href:reportFile(state,id) ? `#report/${id}` : null,
  reports:boardReports(state).filter(report=>report.job_ids.includes(id)),
  run_href:file ? `/api/job/${encodeURIComponent(id)}/events` : null,asks:base.awaiting.items.filter(a=>a.job_ids.includes(id) || decision.escalations.value.some(q=>q.id===a.source_escalation && strings(q.job_ids).includes(id))),questions:base.parent_questions.filter(q=>q.job_ids.includes(id)),
  warnings:[...data.warnings,...(malformed || events.availability==="unavailable" ? [{section:"timeline",message:"Some recorded events are unavailable or malformed."}] : [])]};
}
