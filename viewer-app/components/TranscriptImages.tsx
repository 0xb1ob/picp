import { useState } from "preact/hooks";
import type { SessionEntry } from "../../src/viewer/api-types.ts";
import { uploadUrl } from "../control.ts";

/**
 * A dashboard message's sent images (cp-br81 D9): 96 px thumbnails from `/api/operator/uploads/<id>`; a tap opens one
 * at the bubble's full width and a second tap closes it. A file the server no longer has (the 7-day sweep, a cleaned
 * /tmp) answers 404, and its tile reads "image expired" instead of a broken image.
 */
export function TranscriptImages({ids}: {ids: string[]}) {
 const [open,setOpen]=useState<string | null>(null);
 const [expired,setExpired]=useState<string[]>([]);
 return <ul class="session-images" aria-label={ids.length === 1 ? "1 image" : `${ids.length} images`}>
  {ids.map((id,i) => <li key={id} class={open === id ? "session-image-open" : undefined}>
   {expired.includes(id) ? <span class="session-image-expired" title={id}>image expired</span>
    : <button type="button" class="session-image-toggle" aria-expanded={open === id} onClick={()=>setOpen(open === id ? null : id)}>
     <img class="session-image" src={uploadUrl(id)} alt={`Sent image ${i+1}`} onError={()=>setExpired(gone=>gone.includes(id) ? gone : [...gone,id])}/>
    </button>}
  </li>)}
 </ul>;
}

/**
 * A `cp_image` result: one lazy thumbnail with the preset's alt text, linked to the full-size PNG. A file the report
 * route no longer serves reads "image unavailable". Nothing moves: the image check refuses animated PNGs.
 */
export function GeneratedImage({image}: {image: NonNullable<SessionEntry["generated_image"]>}) {
 const [gone,setGone]=useState(false);
 return <figure class="session-generated">
  {gone ? <span class="session-image-expired">image unavailable</span>
   : <a href={image.src} target="_blank" rel="noopener noreferrer"><img class="session-image" src={image.src} alt={image.alt} width={image.width} height={image.height} loading="lazy" decoding="async" onError={()=>setGone(true)}/></a>}
  <figcaption>{image.alt}</figcaption>
 </figure>;
}
