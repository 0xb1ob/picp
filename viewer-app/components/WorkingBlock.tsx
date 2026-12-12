import { useEffect, useState } from "preact/hooks";
import type { SessionEntry } from "../../src/viewer/api-types.ts";
import { type ControlView, shortClock, usingLine } from "../control.ts";
import { time } from "../format.ts";
import { NO_NEWS } from "../../src/viewer/reply-split.ts";
import { isOwn } from "../session-rows.ts";
import { InlineText } from "./Markdown.tsx";
import { chevron } from "./ToolRunRow.tsx";

/** The operator session is mid-turn: the block shows, and the composer drops its own working line. */
export const turnBusy = (status: ControlView["status"] | undefined): boolean => usingLine(status) !== null;
/** The turn starts at the later of your last message and the bridge's `turn_since`; its steps are tools after that. */
export function turnSteps(entries: readonly SessionEntry[], turnSince?: string): {since: string | undefined; steps: SessionEntry[]} {
 const from = entries.findLastIndex(e => (e.kind === "say" || e.kind === "via") && isOwn(e));
 // Neither stamp: the turn's start is unknown, so no recorded entry is claimed as its step.
 if (from < 0 && !turnSince) return {since: undefined, steps: []};
 const own = entries[from]?.at ?? undefined;
 const since = turnSince && !(own && Date.parse(own) >= Date.parse(turnSince)) ? turnSince : own;
 const tools = entries.slice(from + 1).filter(e => e.kind === "tool");
 return {since, steps: turnSince ? tools.filter(e => e.at && Date.parse(e.at) >= Date.parse(turnSince)) : tools};
}
/** A turn's trigger (your message or a wake relay) is recorded within this much of the bridge's `agent_start` stamp. */
const TURN_SKEW_MS = 5_000;
const near = (at: string, turnSince: string) => Math.abs(Date.parse(at) - Date.parse(turnSince)) <= TURN_SKEW_MS;
/**
 * The busy turn is a fleet wake: a cp-bridge row after your last message lands at the turn's start (or, before
 * `agent_start` stamps `turn_since`, is the newest row, recorded just now), and your message does not. Unsure is yours.
 */
export function wakeTurn(entries: readonly SessionEntry[], turnSince?: string): boolean {
 const from = entries.findLastIndex(e => (e.kind === "say" || e.kind === "via") && isOwn(e)), own = entries[from]?.at;
 const last = entries.at(-1);
 if (!turnSince) return from < entries.length - 1 && last!.kind === "system" && last!.tag === "bridge" && !!last!.at && near(last!.at, new Date().toISOString());
 if (own && Date.parse(own) >= Date.parse(turnSince) - TURN_SKEW_MS) return false;
 return entries.slice(from + 1).some(e => e.kind === "system" && e.tag === "bridge" && !!e.at && near(e.at, turnSince));
}
/**
 * The busy operator turn as one Operator row (Apple v2 screens 11/12/22): spinner, "Working…", the turn clock, the
 * streaming reply's last line (or the running tool) and "N steps so far", which opens this turn's steps. `quiet` (a wake
 * turn): only the streaming reply, none while it is empty or could still be `NO-NEWS`.
 */
export function WorkingBlock({status, entries, live, quiet = false}: {status: ControlView["status"]; entries: readonly SessionEntry[]; live: string | null; quiet?: boolean}) {
 const [open, setOpen] = useState(false);
 const [now, setNow] = useState(Date.now);
 useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 1_000); return () => clearInterval(timer); }, []);
 const using = usingLine(status, now);
 if (!using || !status || "error" in status) return null;
 const turn = turnSteps(entries, status.turn_since), steps = turn.steps;
 const since = turn.since ?? status.reply?.since ?? status.activity?.since;
 const clock = since ? shortClock(since, now) : null;
 const a = status.activity, count = steps.length + (a ? 1 : 0);
 const reply = live?.trim().split("\n").findLast(line => line.trim())?.trim();
 const what = reply ?? (a ? using.what : null);
 if (quiet && (!reply || NO_NEWS.startsWith(live!.trim()))) return null;
 return <article class="session-message session-working" role="status" aria-label="Operator working">
  <span class="session-avatar session-avatar-bot" aria-hidden="true">OP</span>
  <div class="session-working-body">
   <div class="session-working-who">Operator</div>
   {!quiet && <p class="session-working-line"><span class="session-spin" aria-hidden="true"/><span class="session-working-label">Working…</span>{clock && <span class="session-working-clock" aria-hidden="true">{clock}</span>}</p>}
   {(what || count > 0) && <div class="session-working-sub">
    {what && <span class={reply ? "session-working-what session-live-reply" : "session-working-what"} title={reply ? live!.trim() : what}><InlineText text={what}/></span>}
    {!quiet && count > 0 && <button type="button" class="session-working-steps" aria-expanded={open} onClick={() => setOpen(!open)}>{count} step{count === 1 ? "" : "s"} so far {chevron(open)}</button>}
   </div>}
   {!quiet && open && count > 0 && <div class="session-working-rail">
    {steps.map(e => <div key={e.id}><code>{e.at ? time(e.at) : "-"}</code><code title={e.name ?? undefined}>{e.name === "thinking" ? "think" : e.name}</code><span>{e.summary}</span></div>)}
    {a && <div class="session-working-current"><code><span class="session-spin session-spin-sm" role="img" aria-label="Running"/></code><code title={a.tool}>{a.tool}</code><span>{a.action ?? ""}</span></div>}
   </div>}
  </div>
 </article>;
}
