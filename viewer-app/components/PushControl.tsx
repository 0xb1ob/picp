import type { ComponentChildren } from "preact";
import { Icon } from "./icons.tsx";
import { pushMeta, type PushView } from "../push.ts";

/** More → Notifications: a switch for Web Push on this device and a test send, or say exactly why it cannot. */
export function PushControl({view, children}: {view: PushView; children?: ComponentChildren}) {
 const {phase, status} = view;
 const toggleable = phase === "on" || phase === "off" || phase === "busy";
 return <section class="more-push" aria-labelledby="more-push-title">
  <h2 id="more-push-title" class="more-head">Notifications</h2>
  <div class="more-list">
   <div class="more-row">
    <span class="more-tile more-tile-push"><Icon name="notifications" size={16}/></span>
    <span class="more-label"><b id="more-push-label">Push when you're needed</b><span class="more-meta">{pushMeta(phase, status)}</span></span>
    {toggleable ? <button type="button" role="switch" class="more-switch" aria-checked={phase === "on"} aria-labelledby="more-push-label" disabled={phase === "busy"} onClick={view.toggle}/> : <span/>}
    <span/>
   </div>
   {phase === "on" && <div class="more-row">
    <span class="more-tile more-tile-grey"><Icon name="send" size={16}/></span>
    <span class="more-label"><b>Send a test notification</b><span class="more-meta">Checks the push service accepted it</span></span>
    <button type="button" class="more-send" onClick={view.test}>Send</button>
    <span/>
   </div>}
  </div>
  {phase === "insecure" && status?.origin && <a href={`${status.origin}/#more`}>Open the HTTPS dashboard</a>}
  {phase === "install" && <ol class="more-push-steps"><li>Tap Share in Safari</li><li>Choose Add to Home Screen</li><li>Open Command post from the Home Screen, then turn it on here</li></ol>}
  {view.notice && <p role="status" class="more-meta">{view.notice}</p>}
  {view.error && <p role="alert" class="overview-error">{view.error}</p>}
  {children}
 </section>;
}
