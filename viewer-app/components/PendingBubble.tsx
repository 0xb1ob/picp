import { useState } from "preact/hooks";
import type { ControlView, PendingSend, QueueOutcome } from "../control.ts";
import { controlReady, workingLine } from "../control.ts";
import { restartInFlight } from "../restart-control.ts";
import { time } from "../format.ts";
import { Markdown } from "./Markdown.tsx";

export function PendingBubble({send,position,total,control,viewing,truncated}: {send:PendingSend;position:number;total:number;control:ControlView;viewing:string | null;truncated:boolean}) {
 const [draft,setDraft] = useState<string | null>(null);
 const [busy,setBusy] = useState(false);
 const [note,setNote] = useState<string | null>(null);
 const failed = send.state === "failed";
 const attachments = Object.entries(send.body).flatMap(([field,ids])=>(field === "images" || field === "files") && Array.isArray(ids) ? ids.map(id=>({id:String(id),label:field === "images" ? "Image" : "File"})) : []);
 const state = failed ? "Failed" : send.state === "delivered" ? "Delivered · waiting for transcript" : `Queued · ${position} of ${total}`;
 const working = send.state === "queued" ? workingLine(control.status) : null;
 const detail = send.state === "sending" ? "Sending…" : send.state === "held" ? "Held until an operator session attaches" : working && `${working} · ${send.body.deliver === "steer" ? "steers into this turn" : "lands after this turn"}`;
 // cp-y43c: only while the dashboard still holds it; once the session takes it, Edit and Cancel send go away.
 const changeable = send.editable === true && send.state === "queued" && !!control.edit && !!control.cancel && controlReady(control.status) && control.status.running;
 const settle = (outcome: QueueOutcome) => { setBusy(false); if ("error" in outcome) setNote(outcome.error); else { setDraft(null); setNote(null); } };
 const save = () => { if (draft === null || busy || (!draft.trim() && !attachments.length)) return; setBusy(true); void control.edit!(send.key,draft).then(settle); };
 const close = () => { setDraft(null); setNote(null); };
 const remove = () => { if (busy) return; setBusy(true); void control.cancel!(send.key).then(settle); };
 return <article class={`session-message session-say session-bubble session-own session-pending${failed ? " session-pending-failed" : ""}${draft === null ? "" : " session-pending-editing"}`}>
  <div class="session-body">
   <span class="session-pending-badge">{state}</span>
   {draft !== null ? null : send.command ? <p><code class="session-pending-command">{send.command.replace(" ", " @")}</code></p> : <Markdown text={send.body.text}/>}
   {draft !== null && <div class="session-pending-editor">
    <textarea aria-label="Edit queued message" rows={3} value={draft} disabled={busy} autoFocus onInput={event=>setDraft(event.currentTarget.value)} onKeyDown={event=>{
     if (event.key === "Escape") { event.preventDefault(); close(); }
     else if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229) { event.preventDefault(); save(); }
    }}/>
    <div class="session-pending-actions"><button type="button" class="session-pending-save" disabled={busy || (!draft.trim() && !attachments.length)} onClick={save}>Save</button><button type="button" class="session-pending-close" disabled={busy} onClick={close}>Cancel</button></div>
   </div>}
   {attachments.length ? <ul class="session-pending-attachments" aria-label="Attachments">{attachments.map(({id,label})=><li key={id}>{label} · {id}</li>)}</ul> : null}
   {detail && <p class="session-pending-detail">{detail}</p>}
   {send.reason && <p class="session-pending-detail">{failed ? "Failed: " : ""}{send.reason}</p>}
   {/* picp-96n: links only the send's own recorded session; a plain hash link that posts nothing. */}
   {failed && send.target_session && send.target_session !== viewing && <a class="session-pending-evidence" href={`#sessions?view=you&transcript=1&session=${encodeURIComponent(send.target_session)}`}>Open the session it was handed to</a>}
   {failed && send.target_session && send.target_session === viewing && truncated && <p class="session-pending-detail">Older than this transcript's loaded window; it cannot be checked here.</p>}
   {failed && !send.target_session && send.reason?.startsWith("Not confirmed") && <p class="session-pending-detail">Its session is not available here; it cannot be checked.</p>}
   {note && <p class="session-pending-detail" role="alert">{note}</p>}
   {/* Full match S6: a queued command offers Cancel only; editing its text would turn it into a plain message. */}
   {changeable && draft === null && <div class="session-pending-actions">{!send.command && <button type="button" class="session-pending-edit" disabled={busy} onClick={()=>{setNote(null);setDraft(send.body.text);}}>Edit</button>}<button type="button" class="session-pending-cancel" disabled={busy} onClick={remove}>Cancel send</button></div>}
   {/* cp-y43c addendum 2: Send again is the only way a failed or lost message is sent again — a new message, on this click only. */}
   {failed && <div class="session-pending-actions"><button type="button" class="session-pending-again" disabled={!controlReady(control.status) || control.starting?.state === "starting" || restartInFlight(control.restarting)} onClick={()=>control.retry?.(send.key)}>Send again</button><button type="button" onClick={()=>control.discard?.(send.key)}>Discard</button></div>}
   {/* picp-cc0: a delivered bubble whose transcript entry never loads (older than the window) must still go away on request. */}
   {send.state === "delivered" && <div class="session-pending-actions"><button type="button" class="session-pending-dismiss" onClick={()=>control.discard?.(send.key)}>Dismiss</button></div>}
  </div>
  <div class="session-who"><span class="session-who-name">You</span><time class="session-time" dateTime={send.at}>{time(send.at)}</time></div>
 </article>;
}
