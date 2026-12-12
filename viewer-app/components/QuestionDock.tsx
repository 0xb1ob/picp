import type { ComponentChild } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { AwaitingDetail } from "../../src/viewer/api-types.ts";
import type { ControlView } from "../control.ts";
import { time } from "../format.ts";
import { AnswerLine, type Answering, answerView } from "./Answering.tsx";
import { Icon } from "./icons.tsx";
import { OtherAnswer } from "./OtherAnswer.tsx";
import "./dock.css";

/** Past these lengths a title clamps to 3 lines, a description to 2 (3 on a phone), behind "Show more" (screens 08, 19). */
const LONG_QUESTION = 180, LONG_DESCRIPTION = 160;
/** An option's description past this clamps to 3 lines behind its own More (screens 08, 19). */
const LONG_OPTION = 140;
const WIDE = "(min-width: 900px)";
const wide = () => typeof matchMedia === "function" ? matchMedia(WIDE).matches : true;
const contextLines = (ask: AwaitingDetail) => ask.context?.split("\n").map(line => line.replace(/^\s*(?:[-*•]\s+)?/, "").trim()).filter(Boolean) ?? [];
/** The design's title and muted description, from the one recorded question: the sentence that asks, the rest below. */
export function splitQuestion(text: string): {title: string; description: string} {
 const parts = text.trim().split(/(?<=[.?!])\s+(?=[A-Z0-9“"‘'`(])/);
 const at = Math.max(0, parts.findIndex(part => part.endsWith("?")));
 return {title: parts[at]!, description: parts.filter((_, i) => i !== at).join(" ")};
}
/** Whether the ask needs the long layout: a clamped title or description, or an option behind its own More. */
const longAsk = (ask: AwaitingDetail) => { const {title, description} = splitQuestion(ask.question);
 return title.length > LONG_QUESTION || description.length > LONG_DESCRIPTION || ask.options.some(o => o.consequence.length > LONG_OPTION); };
const counted = (n: number) => `${n} question${n === 1 ? "" : "s"}`;
/** Typing in the composer, the own-answer modal or any field never picks an option. */
const typing = (target: EventTarget | null) => !!(target as Element | null)?.closest?.("textarea, input, select, dialog.ask-other");

/** Minimized per session: the ask ids seen at collapse; an id outside that set re-expands the dock. */
const MIN_KEY = "cp-dock-min:";
function readSeen(key: string): string[] | null {
 try { const seen: unknown = JSON.parse(globalThis.localStorage?.getItem(key) ?? "null"); return Array.isArray(seen) ? seen.map(String) : null; } catch { return null; }
}
function rememberSeen(key: string, seen: string[] | null) {
 try { if (seen) globalThis.localStorage?.setItem(key, JSON.stringify(seen)); else globalThis.localStorage?.removeItem(key); }
 catch { /* storage refused: minimized for this view only */ }
}

interface Props { asks: AwaitingDetail[]; control: ControlView | undefined; answering: Answering; current: boolean; session: string | undefined }
type OptionProps = {option: AwaitingDetail["options"][number]; index: number; ask: AwaitingDetail; picked: string | undefined; off: boolean; full: boolean;
 onPick: (label: string) => void; onAnswer: (label: string) => void};

/** One answer radio; a long description clamps behind its own More, a sibling (never a link inside the radio). */
function Option({option, index, ask, picked, off, full, onPick, onAnswer}: OptionProps) {
 const [open, setOpen] = useState(false);
 const long = !full && option.consequence.length > LONG_OPTION;
 return <div class={long ? "question-dock-option-wrap question-dock-option-long" : "question-dock-option-wrap"}>
  <button type="button" role="radio" aria-checked={option.label === picked} class="question-dock-option" disabled={off} onClick={() => onPick(option.label)}
   onKeyDown={event => { if (event.key === "Enter" && !event.isComposing && !event.ctrlKey && !event.metaKey && !event.altKey) { event.preventDefault(); onAnswer(option.label); } }}>
   <span class="question-dock-radio" aria-hidden="true"/>
   <span class="question-dock-option-text"><b>{option.label}{option.label === ask.recommendation && <i>Suggested</i>}</b>
    <span class={long && !open ? "question-dock-option-desc question-dock-clamped" : "question-dock-option-desc"}>{option.consequence}</span></span>
   {index < 9 && <kbd>{index + 1}</kbd>}
  </button>
  {long && <button type="button" class="question-dock-option-more" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Less" : "More"}</button>}
 </div>;
}

/** One ask's title, description, context and option radios (`.dq`); `sheet` is the phone's stacked layout. */
function Question({ask, picked, off, current, sheet, onPick, onAnswer}: {ask: AwaitingDetail; picked: string | undefined; off: boolean; current: boolean; sheet: boolean;
 onPick: (label: string) => void; onAnswer: (label: string) => void}) {
 const [more, setMore] = useState(false), [why, setWhy] = useState(false);
 const lines = contextLines(ask), {title, description} = splitQuestion(ask.question);
 const longTitle = title.length > LONG_QUESTION, longDescription = description.length > LONG_DESCRIPTION;
 const Heading = sheet ? "h2" : "h3";
 return <>
  <Heading class={longTitle && !more ? "question-dock-question question-dock-clamped" : "question-dock-question"}>{title}</Heading>
  <div class="question-dock-scroll">
   {description && <p class={longDescription && !more ? "question-dock-description question-dock-clamped" : "question-dock-description"}>{description}</p>}
   <p class="question-dock-links">
    {(longTitle || longDescription) && <button type="button" class="question-dock-link" aria-expanded={more} onClick={() => setMore(!more)}>{more ? "Show less" : "Show more"}</button>}
    {lines.length ? <button type="button" class="question-dock-link" aria-expanded={why} onClick={() => setWhy(!why)}>{why ? "Hide context" : "Show context"}</button>
     : <small class="question-dock-why">Context not recorded</small>}
   </p>
   {why && <ul class="question-dock-context">{lines.map((line, i) => <li key={i}>{line}</li>)}</ul>}
   {!current && <small class="question-dock-history" role="note">Open now; answer from the latest transcript, not this older file.</small>}
   {/* Show more (screen 09) stacks the options one a row, every description in full. */}
   <div class={more ? "question-dock-options question-dock-stacked" : "question-dock-options"} role="radiogroup" aria-label="Answers">{ask.options.map((option, i) =>
    <Option key={option.label} option={option} index={i} ask={ask} picked={picked} off={off} full={more} onPick={onPick} onAnswer={onAnswer}/>)}</div>
  </div>
 </>;
}

/** The phone's question sheet: a modal bottom sheet; Escape and the backdrop close it, focus back on `opener`. */
function Sheet({label, opener, onClose, children}: {label: string; opener: HTMLElement | null; onClose: () => void; children: ComponentChild}) {
 const dialog = useRef<HTMLDialogElement>(null);
 useLayoutEffect(() => {
  const element = dialog.current!;
  element.showModal();
  // The sheet itself takes focus, not Close: a tap would otherwise ring Close (screen 14); Tab reaches it next.
  element.focus();
  return () => { element.close(); if (opener?.isConnected) opener.focus(); };
 }, []);
 return <dialog ref={dialog} tabIndex={-1} class="question-sheet" aria-label={label} onCancel={event => { event.preventDefault(); onClose(); }}
  onClick={event => { if (event.target === event.currentTarget) onClose(); }}
  onKeyDown={event => { if (event.key === "Escape" && !event.defaultPrevented) { event.preventDefault(); event.stopPropagation(); onClose(); } }}>
  <span class="question-sheet-handle" aria-hidden="true"/>{children}
 </dialog>;
}

/**
 * The chat's open asks above the composer (design screens 00, 02, 08, 09, 14, 19): one question at a time, an option
 * picked then answered, through the chat's one `useAnswering` path. Below 900 px a strip opens the question sheet.
 */
export function QuestionDock({asks, control, answering, current, session}: Props) {
 const [index, setIndex] = useState(0), [sheet, setSheet] = useState(false), [other, setOther] = useState(false);
 // No session id: minimized for this view only, never under a key every id-less chat would share.
 const key = session ? MIN_KEY + session : null, [stored, setStored] = useState(() => ({key, seen: key ? readSeen(key) : null}));
 const seen = stored.key === key ? stored.seen : key ? readSeen(key) : null, fresh = !!seen && asks.some(a => !seen.includes(a.id));
 const setMin = (to: boolean) => { const next = to ? asks.map(a => a.id) : null; if (key) rememberSeen(key, next); setStored({key, seen: next}); };
 // A new ask re-expands once and forgets the set; answering or removing asks never does.
 useEffect(() => { if (fresh) setMin(false); }, [fresh, key]);
 const min = !!seen && !fresh;
 // Collapsing or expanding hides the focused control, which drops focus to <body>; its twin takes it instead, so a
 // keyboard keeps its place and its ring, and a mouse click (Chrome: focused, not focus-visible) shows none.
 const collapse = useRef<HTMLButtonElement>(null), expand = useRef<HTMLButtonElement>(null), handoff = useRef<HTMLButtonElement | null>(null);
 const toggle = (to: boolean, from: EventTarget) => { if (document.activeElement === from) handoff.current = to ? expand.current : collapse.current; setMin(to); };
 // Layout effect: a paint-deferred effect from the previous toggle could focus the twin while it is still hidden.
 useLayoutEffect(() => { handoff.current?.focus({preventScroll: true}); handoff.current = null; }, [min]);
 const [picks, setPicks] = useState<Record<string, string>>({}), [drafts, setDrafts] = useState<Record<string, string>>({});
 // The strip's Answer, recorded from the click: iOS Safari does not focus a tapped button.
 const opener = useRef<HTMLElement | null>(null);
 // The sheet is a phone surface: crossing to 900 px closes it, as the Context sheet does.
 useEffect(() => {
  if (!sheet || typeof matchMedia !== "function") return;
  const query = matchMedia(WIDE), change = () => { if (query.matches) setSheet(false); };
  query.addEventListener("change", change);
  return () => query.removeEventListener("change", change);
 }, [sheet]);
 const n = asks.length, i = Math.min(index, n - 1), ask = asks[i]!, next = asks[i + 1];
 const off = answerView(ask, control, answering).disabled || !current;
 const picked = picks[ask.id] ?? (ask.options.some(o => o.label === ask.recommendation) ? ask.recommendation : ask.options[0]?.label);
 const pick = (label: string) => { if (!off) setPicks(all => ({...all, [ask.id]: label})); };
 // No disabled check here: the shared in-flight hold alone refuses a second click that lands before a re-render.
 const answer = () => { if (current && picked !== undefined) answering.answer(ask, picked); };
 // Enter on an option answers that option, never an earlier pick.
 const answerWith = (label: string) => { if (off || !current) return; pick(label); answering.answer(ask, label); };
 const go = (to: number) => { setIndex(Math.max(0, Math.min(n - 1, to))); setOther(false); };
 const keys = (event: KeyboardEvent) => {
  if (event.isComposing || event.ctrlKey || event.metaKey || event.altKey || typing(event.target)) return;
  const option = /^[1-9]$/.test(event.key) ? ask.options[Number(event.key) - 1] : undefined;
  if (option) { event.preventDefault(); pick(option.label); }
 };
 const draft = drafts[ask.id] ?? "";
 const own = () => <button type="button" class="question-dock-own" aria-haspopup="dialog" disabled={off} onClick={() => { if (!off) setOther(true); }}>
  <span class="question-dock-own-add" aria-hidden="true"><Icon name="plus" size={18}/></span>Or type your own answer<span class="question-dock-own-send" aria-hidden="true"><Icon name="send" size={16}/></span></button>;
 const otherAnswer = other && <OtherAnswer ask={ask} text={draft} disabled={off} onText={text => setDrafts(all => ({...all, [ask.id]: text}))}
  onClose={() => setOther(false)} onSend={() => { answering.reply(ask, draft); setOther(false); }}/>;
 const send = (extra: string) => <button type="button" class={`question-dock-send${extra}`} disabled={off || picked === undefined} onClick={answer}>Answer “{picked}”</button>;
 const question = (inSheet: boolean) => <Question key={ask.id} ask={ask} picked={picked} off={off} current={current} sheet={inSheet} onPick={pick} onAnswer={answerWith}/>;
 const long = longAsk(ask);
 return <section class={min ? "question-dock question-dock-min" : "question-dock"} aria-label="Questions for you" onKeyDown={keys}>
  <div class="question-dock-strip">
   <b class="question-dock-count"><Icon name="question" size={15}/>{counted(n)}</b>
   <span class="question-dock-strip-text">{splitQuestion(ask.question).title}</span>
   <button type="button" class="question-dock-open" onClick={event => { if (wide()) toggle(false, event.currentTarget); else { opener.current = event.currentTarget; setSheet(true); } }}>Answer</button>
   <button ref={expand} type="button" class="question-dock-icon question-dock-expand" aria-label="Expand questions" onClick={event => toggle(false, event.currentTarget)}><Icon name="expand" size={15}/></button>
  </div>
  <div class="question-dock-card"><div class="question-dock-body">
   <div class="question-dock-head">
    <b class="question-dock-count"><Icon name="question" size={15}/>Question {i + 1} of {n}</b>
    <span class="question-dock-meta">{ask.project} · {time(ask.created_at)}</span>
    <span class="question-dock-pager">
     {n > 1 && <><button type="button" class="question-dock-icon" aria-label="Previous question" disabled={i === 0} onClick={() => go(i - 1)}><Icon name="back" size={13}/></button>
      <button type="button" class="question-dock-icon" aria-label="Next question" disabled={!next} onClick={() => go(i + 1)}><Icon name="next" size={13}/></button></>}
     <button ref={collapse} type="button" class="question-dock-icon" aria-label="Minimize questions" onClick={event => toggle(true, event.currentTarget)}><Icon name="collapse" size={14}/></button>
    </span>
   </div>
   {!sheet && question(false)}
   <div class="question-dock-actions">
    {send("")}
    {next && <button type="button" class="question-dock-link" onClick={() => go(i + 1)}>Next question</button>}
    <small class="question-dock-hint"><kbd>↩</kbd>to answer</small>
   </div>
   {!sheet && <AnswerLine ask={ask} control={control} answering={answering}/>}
  </div>{!sheet && own()}{!sheet && otherAnswer}</div>
  {sheet && <Sheet label={`Question ${i + 1} of ${n}`} opener={opener.current} onClose={() => { setSheet(false); setOther(false); }}>
   <header class="question-sheet-head">
    <button type="button" onClick={() => { setSheet(false); setOther(false); }}>Close</button>
    <b>Question {i + 1} of {n}</b>
    {next ? <button type="button" onClick={() => go(i + 1)}>Next</button> : <span aria-hidden="true"/>}
   </header>
   <div class="question-sheet-body">
    <small class="question-dock-meta">{ask.project} · {time(ask.created_at)}</small>
    {question(true)}
    {!long && own()}
   </div>
   {/* Screen 19: a long ask scrolls above a pinned Answer; screen 14's short one keeps its field and Up next. */}
   <div class={long ? "question-sheet-foot question-sheet-foot-pinned" : "question-sheet-foot"}>
    {send(" question-sheet-send")}
    {long ? <button type="button" class="question-sheet-own" aria-haspopup="dialog" disabled={off} onClick={() => { if (!off) setOther(true); }}>or type your own answer in the chat</button>
     : next && <small class="question-sheet-next">Up next: {splitQuestion(next.question).title}</small>}
    <AnswerLine ask={ask} control={control} answering={answering}/>
   </div>
   {otherAnswer}
  </Sheet>}
 </section>;
}
