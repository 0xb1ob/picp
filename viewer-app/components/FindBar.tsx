import { createContext } from "preact";
import { useContext, useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { Icon } from "./icons.tsx";
import { type Finder, ShellContext } from "./Shell.tsx";

/** The current find match's entry id: a fold holding it renders open while the find bar is open. */
export const FindHit = createContext<string | null>(null);
/** Whether the current find match is one of `ids`. */
export function useFindReveal(ids: (string | undefined)[]): boolean {
 const hit = useContext(FindHit);
 return hit !== null && ids.includes(hit);
}
/** One searchable entry: its id (the `data-find-id` it renders) and the text a reader can reveal. */
export type Findable = {id: string; text: string};
export type Find = ReturnType<typeof useFind>;

/**
 * A transcript's find state (`query` null while closed), registered with the shell while `enabled` so Ctrl/⌘ F and
 * the search dialog can open it; unregistered, Ctrl/⌘ F stays the browser's.
 */
export function useFind(root: Finder["root"], enabled = true) {
 const {finders} = useContext(ShellContext);
 const [query, setQuery] = useState<string | null>(null), [hit, setHit] = useState<string | null>(null);
 const input = useRef<HTMLInputElement>(null);
 const self = useRef<Finder>({root, open: () => {}}).current;
 // An empty `q` (Ctrl/⌘ F, a Find button) keeps an open bar's term; a search dialog hand-off replaces it.
 self.open = (q: string) => { if (q || query === null) setQuery(q); input.current?.focus(); };
 useEffect(() => {
  if (!finders || !enabled) return;
  finders.push(self);
  return () => { finders.splice(finders.indexOf(self), 1); };
 }, [finders, enabled]);
 return {query, setQuery, hit, setHit, input, open: () => self.open(""), close: () => { setQuery(null); setHit(null); }};
}

const reduced = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
/** The nearest scrolling ancestor of `el`, else the page. */
function scrollBox(el: Element | null): Element | null {
 if (typeof getComputedStyle !== "function") return null;
 for (let p = el; p; p = p.parentElement) if (p.scrollHeight > p.clientHeight && /auto|scroll/.test(getComputedStyle(p).overflowY)) return p;
 return document.scrollingElement ?? null;
}

/**
 * Find in the loaded transcript (`entries`, in reading order): Enter next, Shift+Enter previous, Esc closes. The
 * current match's folds open (FindHit for state, native <details> here); closing restores folds, scroll and focus.
 */
export function FindBar({find, entries, root, truncated, note, onHit}: {find: Find; entries: Findable[]; root: Finder["root"]; truncated: boolean; note?: string | null; onHit?: (id: string | null) => void}) {
 const query = find.query ?? "", term = query.trim().toLowerCase();
 // The position belongs to its term: a new term, typed or handed over, starts at its first match.
 const [pos, setPos] = useState({term, i: 0}), index = pos.term === term ? pos.i : 0;
 const matches = term ? entries.filter(e => e.text.toLowerCase().includes(term)) : [];
 const at = matches.length ? Math.min(index, matches.length - 1) : -1, hit = matches[at]?.id ?? null;
 const opened = useRef<HTMLDetailsElement[]>([]);
 const current = useContext(FindHit);
 useLayoutEffect(() => {
  const opener = document.activeElement as HTMLElement | null, box = scrollBox(root.current), top = box?.scrollTop ?? 0;
  find.input.current?.focus();
  return () => {
   for (const d of opened.current) d.open = false;
   // After the closing render: forced folds have collapsed, so the saved offset means what it did.
   queueMicrotask(() => { if (opener?.isConnected) opener.focus({preventScroll: true}); if (box) box.scrollTop = top; });
  };
 }, []);
 useEffect(() => { find.setHit(hit); onHit?.(hit); }, [hit]);
 useEffect(() => {
  const el = current === null ? undefined : [...root.current?.querySelectorAll("[data-find-id]") ?? []].find(e => e.getAttribute("data-find-id") === current);
  if (!el) return;
  const open = (d: HTMLDetailsElement) => { if (!d.open) { d.open = true; opened.current.push(d); } };
  for (let d = el.parentElement?.closest("details"); d; d = d.parentElement?.closest("details")) open(d);
  for (const d of [el, ...el.querySelectorAll("details")]) if (d.tagName === "DETAILS" && d.textContent?.toLowerCase().includes(term)) open(d as HTMLDetailsElement);
  el.setAttribute("data-find-hit", "");
  el.scrollIntoView({block: "center", behavior: reduced() ? "auto" : "smooth"});
  return () => el.removeAttribute("data-find-hit");
 }, [current, term]);
 const n = matches.length, step = (by: number) => {
  if (n) setPos(p => ({term, i: (Math.min(p.term === term ? p.i : 0, n - 1) + by + n) % n}));
 };
 const scope = truncated ? "recent entries only" : "loaded entries";
 const status = !term ? `Find in ${scope}` : matches.length ? `${at + 1} of ${matches.length} · ${scope}` : `No matches · ${scope}`;
 return <div class="find-bar" role="search" aria-label="Find in transcript" onKeyDown={e => {
  if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); find.close(); }
  else if (e.key === "Enter" && e.target === find.input.current && !e.isComposing) { e.preventDefault(); step(e.shiftKey ? -1 : 1); }
 }}>
  <label class="find-field"><Icon name="search" size={16}/><input ref={find.input} type="search" enterKeyHint="search" aria-label="Find in transcript" placeholder="Find in transcript" value={query}
   onInput={e => find.setQuery(e.currentTarget.value)}/></label>
  <button type="button" aria-label="Previous match" title="Previous match (Shift+Enter)" disabled={!matches.length} onClick={() => step(-1)}><span aria-hidden="true">↑</span></button>
  <button type="button" aria-label="Next match" title="Next match (Enter)" disabled={!matches.length} onClick={() => step(1)}><span aria-hidden="true">↓</span></button>
  <button type="button" aria-label="Close find" title="Close (Esc)" onClick={find.close}><Icon name="close" size={15}/></button>
  <p class="find-status" role="status">{status}{note && ` · ${note}`}</p>
 </div>;
}
