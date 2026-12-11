import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { ControlStatusResponse, SessionEntry } from "../src/viewer/api-types.ts";
import { ALREADY_SENT, canStart, type ControlBody, controlFiles, controlImages, type ControlStatus, type ControlView, controlReady, controlToken, type Delivery, type Launcher, LIVE_REPLY_POLL_MS, newClientId, queueControl, type QueueOutcome, readControl, sendControl, START_HINTS, START_WAIT_MS, type Starting, startOperator, uploadImage } from "./control.ts";
import type { ControlCommandBody } from "../src/viewer/api-types.ts";
import { restartInFlight } from "./restart-control.ts";
import { useRestart } from "./use-restart.ts";
import { emptyPending, readPending, reconcilePending, rememberPending, type PendingState } from "./pending-sends.ts";
import { fetchSkills, type SkillCatalog } from "./skills.ts";
import { liveStreamFor } from "./live-stream.ts";
import type { Stream } from "./resource.ts";

type Reply = NonNullable<ControlStatusResponse["reply"]>;
const replyFrame = (data: unknown): { reply: Reply | null } | undefined => {
 let value: unknown;
 try { value = JSON.parse(String(data)); } catch { return undefined; }
 if (value === null) return { reply: null };
 const r = value as { text?: unknown; since?: unknown };
 return typeof value === "object" && typeof r.text === "string" && typeof r.since === "string" ? { reply: { text: r.text, since: r.since } } : undefined;
};

/**
 * The Full transcript's dashboard control: reads `/api/operator/control` on mount and on every refresh of the
 * transcript (`refreshKey`). Composer messages keep a persisted FIFO; their POSTs serialize with clicks and aborts.
 * Start session: one `POST /api/operator/start` `{via}`, then the status every 2 s until a session serves (≤ 60 s).
 */
export function useControl(active: boolean, refreshKey: string | null, entries: SessionEntry[], fetcher: (url: string, init?: RequestInit) => Promise<Response> = (url, init) => fetch(url, init), composer = false, truncated = false): ControlView | undefined {
 const [status, setStatus] = useState<ControlStatus | null>(null);
 const [delivery, setDelivery] = useState<Delivery | null>(null);
 const [generation, setGeneration] = useState(0);
 const [starting, setStarting] = useState<Starting | null>(null);
 const [pending, setPending] = useState<PendingState>(()=>composer ? readPending() : emptyPending());
 // The last `reply` frame from the page's open stream; null until one arrives there (no push: the poll below).
 const [pushed, setPushed] = useState<{ reply: Reply | null } | null>(null);
 const requests = useRef<Promise<unknown>>(Promise.resolve());
 const skillList = useRef<Promise<SkillCatalog> | null>(null);
 const updatePending = (change: (value: PendingState)=>PendingState) => setPending(value=>rememberPending(change(value)));
 const transcriptKey = entries.map(e=>`${e.id}:${e.dashboard_id ?? ""}`).join("|");
 useEffect(()=>{
  if (!composer || !active) return;
  setPending(value=>{const next=reconcilePending(value,status,entries,truncated); return JSON.stringify(next) === JSON.stringify(value) ? value : rememberPending(next);});
 },[active,composer,status,transcriptKey,refreshKey,truncated]);
 useEffect(() => {
  if (!active) return;
  const controller = new AbortController();
  void readControl(fetcher, controller.signal, composer).then(value => { if (!controller.signal.aborted) setStatus(value); });
  return () => controller.abort();
 }, [active, refreshKey, generation]);
 // The live reply rides the page's shared /api/stream; a quick-tunnel page has no SSE and keeps the poll.
 useEffect(() => {
  if (!active || !composer || document.querySelector('meta[name="cp-refresh"]')?.getAttribute("content") === "poll") return;
  let stream: Stream | null = null;
  const onReply = (event: Event) => {
   const frame = replyFrame((event as MessageEvent).data);
   if (!frame) return;
   setPushed(frame);
   // A cleared reply (a tool, a new message, settle): re-read once so Working/Idle and the activity stay fresh.
   if (frame.reply === null) setGeneration(value => value + 1);
  };
  const onError = () => setPushed(null);
  const sync = () => {
   if (document.hidden) { stream?.close(); stream = null; setPushed(null); return; }
   if (stream) return;
   stream = liveStreamFor("/api/stream?views=sessions");
   stream.addEventListener("reply", onReply);
   stream.addEventListener("error", onError);
  };
  sync();
  document.addEventListener("visibilitychange", sync);
  return () => { document.removeEventListener("visibilitychange", sync); stream?.close(); setPushed(null); };
 }, [active, composer]);
 const live = pushed !== null && !!status && !("error" in status) && status.running;
 // The fallback when the stream carries no reply: a quick tunnel, a closed stream or an older bridge.
 useEffect(() => {
  if (!active || !composer || live || !status || "error" in status || !status.running || status.busy !== true) return;
  const timer = setTimeout(() => setGeneration(value => value + 1), LIVE_REPLY_POLL_MS);
  return () => clearTimeout(timer);
 }, [active, composer, status, live]);
 const withReply = useMemo((): ControlStatus | null => {
  if (!live || !pushed || !status || "error" in status) return status;
  const { reply: _fetched, ...rest } = status;
  return pushed.reply ? { ...rest, reply: pushed.reply } : rest;
 }, [live, pushed, status]);
 useEffect(() => {
  if (!active || starting?.state !== "starting") return;
  const via = starting.via ?? "tmux";
  const deadline = Date.now() + START_WAIT_MS;
  let stop = false;
  const poll = async () => {
   while (!stop) {
    const value = await readControl(fetcher, undefined, composer);
    if (stop) return;
    setStatus(value);
    if (!("error" in value) && value.running && value.token) return setStarting({state: "running", reason: null});
    if (Date.now() > deadline) return setStarting({state: "failed", reason: `no session served the dashboard within 60 s; ${START_HINTS[via][0]} ${START_HINTS[via][1]} to see why`, via});
    await new Promise(done => setTimeout(done, 2_000));
   }
  };
  void poll();
  return () => { stop = true; };
 }, [active, starting?.state]);
 const {restarting, restart} = useRestart(active, status, fetcher, setStatus, composer);
 if (!active) return undefined;
 // Decision cards and abort keep their delivery summary; composer messages live in the FIFO list.
 const seen = delivery?.id && (entries.some(e => e.dashboard_id === delivery.id) || (status && !("error" in status) && status.recent.some(row=>row.id === delivery.id && row.state === "delivered")));
 const shown = seen ? {...delivery, state: "delivered" as const} : delivery;
 const enqueue = (body: Extract<ControlBody,{kind:"message"}>, card?: string, retryKey?: string, retryId?: string) => {
  if (!controlReady(status) || starting?.state === "starting" || restartInFlight(restarting)) return;
  const at = new Date().toISOString(), ask_id = card ?? null;
  const key = newClientId(at);
  updatePending(value=>{
   return {...value,items:[...value.items.filter(item=>item.key !== retryKey),{key,at,id:key,state:"sending",reason:null,ask_id,body}],dismissed:retryId ? [...value.dismissed,retryId] : value.dismissed};
  });
  // The server takes one POST at a time per address. Keep requests FIFO even when the operator sends quickly.
  requests.current = requests.current.then(async ()=>{
   const result = await sendControl(fetcher,controlToken(status),{...body,client_id:key}).catch((error: unknown)=>({error:error instanceof Error ? error.message : "Send failed",status:0}));
   updatePending(value=>({...value,items:value.items.map(item=>item.key !== key ? item : {...item,...("error" in result ? {state:"failed" as const,reason:result.error} : {id:result.id,state:result.state,reason:null,...(result.editable === true ? {editable:true} : {})})})}));
   setGeneration(value=>value+1);
  });
 };
 const send = (body: ControlBody, card?: string) => {
  if (composer && body.kind === "message") { enqueue(body,card); return; }
  if (!controlReady(status) || delivery?.state === "sending" || starting?.state === "starting" || restartInFlight(restarting)) return;
  const askId = body.kind === "answer" ? body.ask_id : card ?? null;
  setDelivery({id: null, state: "sending", reason: null, ask_id: askId});
  const perform = async () => {
   const result = await sendControl(fetcher, controlToken(status), body);
   setDelivery("error" in result ? {id: null, state: "failed", reason: result.error, ask_id: askId} : {id: result.id, state: result.state, reason: null, ask_id: askId});
   setGeneration(value => value + 1);
  };
  if (composer) requests.current = requests.current.then(perform);
  else void perform();
 };
 /** Full match S6: one command on the sends' FIFO; null once accepted, else its error and if it may have reached pi. */
 const command = (body: ControlCommandBody): Promise<{error: string; unknown: boolean} | null> => {
  if (!controlReady(status)) return Promise.resolve({error: "Dashboard control is not ready", unknown: false});
  // No answer read (network, 503, 504): the bridge may have taken it, so only a retry under the same client_id is safe.
  const run = requests.current.then(() => sendControl(fetcher, controlToken(status), body)).then(result => { setGeneration(value => value + 1); return "error" in result ? {error: result.error, unknown: result.status === 0 || result.status >= 503} : null; });
  requests.current = run;
  return run;
 };
 const start = (via: Launcher, resume = false) => {
  if (!canStart(status) || starting?.state === "starting") return;
  setStarting({state: "starting", reason: null, via});
  void startOperator(fetcher, status.inbox_token ?? "", via, resume).then(result => {
   if ("error" in result || result.state === "unavailable") setStarting({state: "failed", reason: "error" in result ? result.error : result.reason ?? "unavailable", via});
   else if (result.state === "already_running") setGeneration(value => value + 1);
  });
 };
 // Only while the running bridge takes attachments; never held offline.
 const upload = (controlImages(status) || controlFiles(status)) && controlReady(status) ? (file: File) => uploadImage(fetcher, controlToken(status), file) : undefined;
 const visible = composer ? reconcilePending(pending,status,entries,truncated).items : undefined;
 const retry = (key: string) => { const item=visible?.find(item=>item.key === key && item.state === "failed"); if(item) enqueue(item.body,item.ask_id ?? undefined,key,item.id ?? undefined); };
 // Discard (failed) and Dismiss (delivered): the shown state decides, since status may have moved it since the last persist.
 const discard = (key: string) => { const shownItem=visible?.find(item=>item.key === key && (item.state === "failed" || item.state === "delivered")); if(shownItem) updatePending(value=>({...value,items:value.items.filter(item=>item.key !== key),dismissed:shownItem.id ? [...value.dismissed,shownItem.id] : value.dismissed})); };
 // cp-y43c: Edit/Cancel a dashboard-queued message; serialized with sends (one POST at a time per address).
 const queueOp = (key: string, text?: string): Promise<QueueOutcome> => {
  const item = visible?.find(item=>item.key === key);
  // Not gated on `editable`: a status read just before the handoff is stale, so the bridge decides and names the sent text.
  if (!item?.id || !controlReady(status) || !status.running || !status.token) return Promise.resolve({error:"This message can no longer be changed here"});
  const id = item.id, token = status.token, saved = text?.trim();
  const result = requests.current.then(()=>queueControl(fetcher,token,saved === undefined ? {op:"cancel",id} : {op:"edit",id,text:saved}));
  requests.current = result;
  return result.then(outcome=>{
   if (!("error" in outcome)) updatePending(value=>{
    if (outcome.state === "cancelled") return {...value,items:value.items.filter(row=>row.key !== key),dismissed:[...value.dismissed,id]};
    return {...value,items:value.items.map(row=>{
     if (row.key !== key) return row;
     const {edited:_old,editable:_was,...rest} = row;
     return outcome.state === "sent" ? {...rest,body:{...rest.body,text:outcome.text},reason:ALREADY_SENT,sent:true} : {...rest,editable:true,body:{...rest.body,text:saved ?? rest.body.text},edited:saved ?? rest.body.text};
    })};
   });
   setGeneration(value=>value+1);
   return outcome;
  });
 };
 const edit = (key: string, text: string) => queueOp(key,text);
 const cancel = (key: string) => queueOp(key);
 const cardDelivery = visible?.findLast(item=>item.ask_id !== null);
 // The `@` catalogue: fetched lazily on the first mention, once per mount.
 const skills = controlReady(status) ? () => (skillList.current ??= fetchSkills(fetcher)) : undefined;
 return {status: withReply, delivery: cardDelivery ?? shown, send, ...(composer ? {pending:visible,pending_error:pending.error,retry,discard,edit,cancel,command} : {}), starting, start, restarting, restart, ...(upload ? {upload} : {}), ...(skills ? {skills} : {})};
}
