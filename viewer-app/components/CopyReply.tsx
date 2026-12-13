import type { RefObject } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { Icon } from "./icons.tsx";
type CopyState = "idle" | "copying" | "copied" | "failed";
/** Copies `text`; on denial or no clipboard API it selects and focuses `target` for manual copying. */
export function useCopy(text: string, target: RefObject<HTMLElement>): [CopyState, () => Promise<void>] {
 const [state,setState] = useState<CopyState>("idle");
 const mounted = useRef(true);
 const timer = useRef<ReturnType<typeof setTimeout>>();
 useEffect(() => { mounted.current = true; return () => { mounted.current = false; clearTimeout(timer.current); }; },[text]);
 const copy = async () => {
  clearTimeout(timer.current); setState("copying");
  try {
   if (!navigator.clipboard) throw new Error("clipboard unavailable");
   await navigator.clipboard.writeText(text);
   if (!mounted.current) return;
   setState("copied"); timer.current = setTimeout(() => setState("idle"),1600);
  } catch {
   if (!mounted.current) return;
   setState("failed");
   const el = target.current;
   if (el) { const range = document.createRange(); range.selectNodeContents(el); const selection = window.getSelection(); selection?.removeAllRanges(); selection?.addRange(range); el.focus(); }
  }
 };
 return [state,copy];
}
export function CopyReply({reply}: {reply:string}) {
 const code = useRef<HTMLElement>(null);
 const [state,copy] = useCopy(reply,code);
 return <><div class="overview-reply"><code ref={code} tabIndex={0}>{reply}</code><button type="button" title="Copy reply" aria-label="Copy reply for the operator chat" disabled={state === "copying"} onClick={copy}><Icon name={state === "copied" ? "check" : "copy"} size={14}/>{state === "copied" ? "Copied" : "Copy"}</button></div><span role="status" class="overview-copy-status">{state === "failed" ? "Clipboard unavailable. Reply selected for manual copying." : ""}</span></>;
}
/** A fenced code block: its language label, a Copy button for the source alone, and the source as inert text. */
export function CodeBlock({text,info,label}: {text:string;info:string;label:string}) {
 const code = useRef<HTMLElement>(null);
 const [state,copy] = useCopy(text,code);
 return <div class="md-fence">
  <div class="md-fence-head"><span class="md-fence-lang" title={info || undefined}>{label}</span><button type="button" class="md-fence-copy" aria-label={`Copy ${label} code`} disabled={state === "copying"} onClick={copy}><Icon name={state === "copied" ? "check" : "copy"} size={14}/>{state === "copied" ? "Copied" : "Copy"}</button></div>
  <pre class="md-code" data-info={info || undefined}><code ref={code} tabIndex={0}>{text}</code></pre>
  <span role="status" class="md-fence-status">{state === "failed" ? "Clipboard unavailable. Code selected for manual copying." : ""}</span>
 </div>;
}
