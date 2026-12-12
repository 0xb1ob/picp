import type { ComponentChildren } from "preact";
import { useContext, useEffect, useRef, useState } from "preact/hooks";
import { time } from "../format.ts";
import { pushShort } from "../push.ts";
import { restartInFlight } from "../restart-control.ts";
import { usePush } from "../use-push.ts";
import { Icon } from "./icons.tsx";
import { RestartSession, restartShown } from "./RestartSession.tsx";
import { ShellContext } from "./Shell.tsx";
import { versionAttention, VersionsPanel } from "./VersionBadge.tsx";
import "./session-menu.css";

/**
 * The Chat screen's ⊙ Session menu (design screens 03, 10, 20, 21): the screen's `session` rows, Refresh, Copy link, a
 * Notifications switch, Versions and Restart. A 292 px popover with a Versions panel beside it; `sheet` is the phone's
 * bottom sheet with Versions as its second page. `session` rows and Restart stay in the DOM while closed, as the ⋯ sheet's did.
 */
export function SessionMenu({sheet = false, session, delivers = null}:
 {sheet?: boolean; session?: ComponentChildren; delivers?: string | null}) {
 const {control, version = {view: null, error: null}, updatedAt = null} = useContext(ShellContext);
 const menu = useRef<HTMLDetailsElement>(null);
 const [open,setOpen] = useState(false);
 const [versions,setVersions] = useState(false);
 const [copied,setCopied] = useState<string | null>(null);
 const push = usePush(open);
 const close = () => { if (menu.current) menu.current.open = false; };
 useEffect(() => {
  if (!open) { setVersions(false); return; }
  const key = (e: KeyboardEvent) => { if (e.key === "Escape") { close(); menu.current?.querySelector("summary")?.focus(); } };
  const outside = (e: Event) => { if (menu.current && !menu.current.contains(e.target as Node)) close(); };
  document.addEventListener("keydown",key);
  document.addEventListener("pointerdown",outside);
  return () => { document.removeEventListener("keydown",key); document.removeEventListener("pointerdown",outside); };
 },[open]);
 const attention = versionAttention(version);
 const busy = !!control && restartInFlight(control.restarting);
 const dot = busy || attention.count > 0 || attention.badge.level === "alert";
 const copy = () => {
  const href = globalThis.location?.href ?? "";
  void navigator.clipboard?.writeText(href).then(() => setCopied("Link copied"), () => setCopied("Couldn't copy the link"));
 };
 const switchable = push && (push.phase === "on" || push.phase === "off" || push.phase === "busy");
 const versionsPage = sheet && versions;
 // `session-bar-menu` keeps the phone sheet among the Escape owners and outside-tap closers of Chat's top bar.
 // The scrim sits outside <details> so a tap on it is an outside tap and closes the sheet.
 return <>{open && sheet && <div class="session-menu-scrim" aria-hidden="true"/>}
 <details class={`session-menu ${sheet ? "session-menu-sheet session-bar-menu" : "session-menu-pop"}`} ref={menu} onToggle={e => setOpen(e.currentTarget.open)}>
  <summary aria-label="Session menu" title="Session menu"><Icon name="session" size={sheet ? 22 : 18}/>
   {dot && <span class="session-menu-dot" role="status" aria-label={busy ? "Restart in progress" : "Version alert"}/>}</summary>
  <div class="session-menu-panel" role="group" aria-label={versionsPage ? "Versions" : "Session"}>
   {sheet && <><span class="session-menu-grab" aria-hidden="true"/><div class="session-menu-head">
    {versionsPage ? <button type="button" class="session-menu-back" onClick={() => setVersions(false)}><Icon name="back" size={20}/>Session</button>
     : <button type="button" class="session-menu-done" onClick={close}>Done</button>}
    <b>{versionsPage ? "Versions" : "Session"}</b><span aria-hidden="true"/></div></>}
   {versionsPage ? <VersionsPanel state={version} control={control}/> : <>
    {session && <div class="session-menu-group">{!sheet && <span class="session-menu-cap">Session</span>}{session}</div>}
    {/* The phone composer has no Options, so its destination file is named here (the desktop keeps Options). */}
    {sheet && delivers && <p class="session-menu-status session-menu-delivers">
     Delivers to the running session <code>{delivers}</code></p>}
    {open && <>
     <div class="session-menu-group">
      <button type="button" class="session-menu-row" onClick={() => globalThis.location?.reload()}><Icon name="restart" size={15}/><span>Refresh now</span>{updatedAt && <span class="session-menu-r">{time(updatedAt)}</span>}</button>
      <button type="button" class="session-menu-row" onClick={copy}><Icon name="link" size={15}/><span>Copy link to this view</span></button>
      {switchable ? <button type="button" class="session-menu-row" role="switch" aria-checked={push.phase === "on"} disabled={push.phase === "busy"} onClick={push.toggle}>
       <Icon name="bell" size={15}/><span>Notifications</span><span class="session-menu-r"><span class={push.phase === "on" ? "session-menu-switch session-menu-switch-on" : "session-menu-switch"}/></span></button>
       : <a class="session-menu-row" href="#more"><Icon name="bell" size={15}/><span>Notifications</span><span class="session-menu-r">{push ? pushShort(push.phase) : "Checking"}</span></a>}
     </div>
     <p class="session-menu-status" role="status">{copied ?? push?.error ?? push?.notice ?? ""}</p>
     <div class="session-menu-group">
      <button type="button" class="session-menu-row" aria-expanded={versions} onClick={() => setVersions(!versions)}><Icon name="layers" size={15}/><span>Versions</span>
       <span class={attention.count ? "session-menu-r session-menu-warn" : "session-menu-r"}>{attention.summary}<Icon name="next" size={10}/></span></button>
     </div>
    </>}
    {/* Keyed on `open`: closing the menu remounts Restart, so an armed "Tap again" confirm never survives a close. */}
    {control && restartShown(control) && <div class="session-menu-group session-menu-restart"><RestartSession key={String(open)} control={control} icon={<Icon name="restart" size={15}/>}/></div>}
   </>}
  </div>
  {open && versions && !sheet && <section class="session-menu-versions" aria-label="Versions"><h3>Versions</h3><VersionsPanel state={version} control={control}/></section>}
 </details></>;
}
