import type { TranscriptAsk as Ask } from "../../src/viewer/api-types.ts";
import { time } from "../format.ts";

/** An inline ask's state (design `.qm`): open "Waiting for you" (the dock answers), answered its label, else withdrawn. */
export function TranscriptAsk({ask}: {ask:Ask}) {
 return <div class={`session-ask session-ask-${ask.state}`}>
  {ask.state === "open" ? <p class="session-ask-pointer">Waiting for you</p>
  : ask.state === "answered" ? <p class="session-ask-settled" title={`Answered${ask.answered_at ? ` ${time(ask.answered_at)}` : ""}`}>{ask.answer ?? ""}</p>
  : <p class="session-ask-settled">Withdrawn: {ask.reason ?? ""}</p>}
 </div>;
}
