import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { ProcessVersion, VersionResponse } from "../../src/viewer/api-types.ts";
import { elapsed } from "../format.ts";
import { badgeView, pageScript, type VersionState } from "../use-version.ts";
import type { ControlView } from "../control.ts";
import { Icon } from "./icons.tsx";
import { InlineText } from "./Markdown.tsx";
import { RestartSession, restartShown } from "./RestartSession.tsx";

export const ROLE: Record<ProcessVersion["role"], string> = {viewer: "Viewer server", host: "Parent host", parent: "CP parent", operator: "Operator session"};
/** `11m ago`, `21h 46m ago`; past a day, `57d 21h ago`. */
const ago = (at: string | null): string => {
 if (!at || Number.isNaN(Date.parse(at))) return "unknown";
 const s = Math.max(0, (Date.now() - Date.parse(at)) / 1000);
 return `${s < 86400 ? elapsed(s) : `${Math.floor(s / 86400)}d ${Math.floor(s % 86400 / 3600)}h`} ago`;
};
/** A settling detail only repeats the sentence's clock as raw ISO timestamps. */
const settled = (view: VersionResponse) => view.upstream.updater?.result === "skipped_settling" && view.upstream.updater.progress !== null && (view.upstream.updater.phase ?? "idle") === "idle";

/** Design screen 10: `At origin/main · fetched 11m ago`, the ref in mono. */
function upstreamText(view: VersionResponse): ComponentChildren {
 const u = view.upstream, main = <code>origin/main</code>;
 const refs = u.state === "unknown" ? <>Not comparable{u.reason ? ` (${u.reason})` : ""}</>
  : u.state === "current" ? <>At {main}</>
  : u.state === "behind" ? <>{u.behind} behind {main}</>
  : u.state === "ahead" ? <>{u.ahead} ahead of {main}</>
  : <>Diverged: {u.behind} behind, {u.ahead} ahead</>;
 return <>{refs} · {u.checked_at ? `fetched ${ago(u.checked_at)}` : <>no recent fetch, so {main} may be old</>}</>;
}
/** The updater's last result; `ok` reads as the design's `Up to date`. */
const updaterResult = (u: NonNullable<VersionResponse["upstream"]["updater"]>) => u.progress ?? (u.result === "ok" ? "Up to date" : u.result) ?? "no result";

/** What needs attention: an outdated page and each stale process; `summary` is the Session menu's Versions row. */
export function versionAttention(state: VersionState) {
 const badge = badgeView(state, typeof document === "undefined" ? null : pageScript());
 const stale = state.view?.processes.filter(p => p.state === "stale") ?? [];
 const count = stale.length + (badge.pageStale ? 1 : 0);
 const summary = count ? `${count} need${count === 1 ? "s" : ""} attention` : badge.level === "ok" ? "Up to date" : badge.label;
 return {badge, stale, count, summary};
}
const STATE: Record<ProcessVersion["state"], string> = {current: "Current", stale: "Stale", unknown: "Unknown", down: "Down"};
const short = (sha: string | null | undefined) => sha ? <code>{sha.slice(0,7)}</code> : "an unknown commit";
/**
 * The Session menu's Versions panel (design screen 10): an attention card per outdated page or stale process, every
 * running process with its state, then Deployed/Upstream/Updater. Read-only but for the browser's own reload and, given
 * `control`, the stale Operator session's own Restart.
 */
export function VersionsPanel({state, control}: {state: VersionState; control?: ControlView | null}) {
 const {badge, stale} = versionAttention(state);
 const view = state.view;
 const row = (key: string, ok: boolean, name: string, detail: ComponentChildren, word: string, title?: string) => <div key={key} title={title}>
  <span class={ok ? "session-versions-ok" : "session-versions-warn"}><Icon name={ok ? "check" : "alert"} size={15}/></span>
  <span class="session-versions-name"><b>{name}</b><small>{detail}</small></span><span class={ok ? "session-versions-word" : "session-versions-word session-versions-wn"}>{word}</span></div>;
 return <div class="session-versions">
  {badge.pageStale && <div class="session-versions-act"><Icon name="alert" size={17}/><b>This page is out of date</b><p>The server is running a newer build of the viewer than this page.</p>
   <span class="session-versions-ar"><button type="button" class="session-versions-btn" onClick={() => location.reload()}>Reload page</button></span></div>}
  {stale.map(p => { const restart = p.role === "operator" && !!control && restartShown(control);
   return <div key={p.role} class="session-versions-act"><Icon name="alert" size={17}/><b>The {ROLE[p.role]} is on an older version</b>
   <p>It started {ago(p.started_at)} on {short(p.commit)}. Restart it to pick up {short(view?.deployed?.sha)}.</p>
   {(restart || p.fix) && <span class="session-versions-ar">
    {restart && <RestartSession control={control!}/>}{p.fix && <span><InlineText text={p.fix}/></span>}</span>}</div>; })}
  {!view && <p class="session-versions-head">{badge.headline}</p>}
  {view && <>
   <p class="session-versions-cap">Running now</p>
   <div class="session-versions-list">
    {view.processes.map(p => row(p.role, p.state === "current", ROLE[p.role], <>{p.commit && <>{short(p.commit)} · </>}{p.started_at ? `started ${ago(p.started_at)}` : p.why}</>, STATE[p.state], p.why))}
    {row("page", !badge.pageStale, "This page", badge.pageStale ? "Older build than the server" : "Current build", badge.pageStale ? "Outdated" : "Current")}
   </div>
   <dl class="session-versions-keys">
    <dt>Deployed</dt><dd>{view.deployed ? <>{short(view.deployed.sha)} · committed {ago(view.deployed.at)}</> : "checkout HEAD unreadable"}</dd>
    <dt>Upstream</dt><dd>{upstreamText(view)}</dd>
    <dt>Updater</dt><dd>{view.upstream.updater ? <>{view.upstream.updater.enabled ? "" : "auto-update off · "}{updaterResult(view.upstream.updater)}{view.upstream.updater.last_run_at && ` · last run ${ago(view.upstream.updater.last_run_at)}`}</> : "never ran (no state/update.json)"}</dd>
   </dl>
  </>}
 </div>;
}

/**
 * The version badge (cp-kz20): a 44 px dot + short text (✓, N↓, ↻, !, ?) that never relies on colour alone; tapping it
 * opens the three layers — upstream, each running process with its restart, and this page with Reload. Esc and a tap
 * outside close it (as MoreMenu). `labelled` also shows the label (the desktop corner has room). Read-only: the one
 * action is the browser's own reload.
 */
export function VersionBadge({state, labelled = false}: {state: VersionState; labelled?: boolean}) {
 const menu = useRef<HTMLDetailsElement>(null);
 const [open,setOpen] = useState(false);
 useEffect(() => {
  if (!open) return;
  const close = () => { if (menu.current) menu.current.open = false; };
  const key = (e: KeyboardEvent) => { if (e.key === "Escape") { close(); menu.current?.querySelector("summary")?.focus(); } };
  const outside = (e: Event) => { if (menu.current && !menu.current.contains(e.target as Node)) close(); };
  document.addEventListener("keydown",key);
  document.addEventListener("pointerdown",outside);
  return () => { document.removeEventListener("keydown",key); document.removeEventListener("pointerdown",outside); };
 },[open]);
 const badge = badgeView(state, typeof document === "undefined" ? null : pageScript());
 const view = state.view;
 return <details class={`shell-version shell-version-${badge.level}${labelled ? " shell-version-labelled" : ""}`} ref={menu} onToggle={e => setOpen(e.currentTarget.open)}>
  <summary aria-label={`Version: ${badge.headline}`} title={badge.headline}><span class="shell-version-dot" aria-hidden="true"/><span class="shell-version-short" aria-hidden="true">{badge.short}</span>{labelled && <span class="shell-version-label" aria-hidden="true">{badge.label}</span>}</summary>
  {open && <div class="shell-version-panel">
   <p class="shell-version-head">{badge.headline}</p>
   {view && <>
    <dl class="shell-version-layers">
     <dt>Deployed</dt><dd>{view.deployed ? <><code>{view.deployed.sha.slice(0,7)}</code> · committed {ago(view.deployed.at)}</> : "checkout HEAD unreadable"}</dd>
     <dt>Upstream</dt><dd>{upstreamText(view)}</dd>
     {view.upstream.updater && <><dt>Updater</dt><dd>{view.upstream.updater.enabled ? "" : "auto-update off · "}{updaterResult(view.upstream.updater)}{view.upstream.updater.last_run_at && ` · last run ${ago(view.upstream.updater.last_run_at)}`}{view.upstream.updater.fetch_failures > 0 && ` · ${view.upstream.updater.fetch_failures} failed fetch(es)`}{view.upstream.updater.detail && !settled(view) && <small>{view.upstream.updater.detail}</small>}</dd></>}
     {!view.upstream.updater && <><dt>Updater</dt><dd>never ran (no state/update.json)</dd></>}
    </dl>
    <ul class="shell-version-procs">{view.processes.map(p => <li key={p.role}>
     <span class={`shell-version-state shell-version-state-${p.state}`}>{p.state}</span> <strong>{ROLE[p.role]}</strong>{p.commit && <> <code>{p.commit.slice(0,7)}</code></>}
     <small>{p.why}{p.started_at ? ` · started ${ago(p.started_at)}` : ""}</small>
     {p.fix && (p.state === "stale" || p.state === "unknown") && <small class="shell-version-fix">Restart: <InlineText text={p.fix}/></small>}
    </li>)}</ul>
   </>}
   <p class="shell-version-page">This page: {badge.pageStale ? <>an older build than the server's <button type="button" class="shell-version-reload" onClick={() => location.reload()}>Reload page</button></> : view ? "current build" : "unknown"}</p>
  </div>}
 </details>;
}
