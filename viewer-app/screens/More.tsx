import type { OverviewResponse } from "../../src/viewer/api-types.ts";
import { time } from "../format.ts";
import { Icon } from "../components/icons.tsx";
import { PageHeader } from "../components/PageHeader.tsx";
import { PushControl } from "../components/PushControl.tsx";
import type { PushView } from "../push.ts";
import { navigation, type NavId } from "../routes.ts";

/** Design screens 06/18: each row's icon tile; Overview and Decisions show on the phone only (the sidebar has them). */
const TILES: [NavId, Parameters<typeof Icon>[0]["name"]][] = [["overview","overview"],["decisions","question"],["stats","stats"],["reports","file"],["schedules","schedules"],["files","files"],["settings","settings"]];

export function More({data, push}: {data:OverviewResponse; push?:PushView}) {
 const trailing: Partial<Record<NavId,string>> = {files:`${data.navigation.project_count} projects · ${data.availability.fleet === "unavailable" ? "-" : data.navigation.worktree_count} worktrees`};
 const awaiting = data.awaiting.count ?? 0;
 const updated = <p class="more-foot">Updated {time(data.generated_at)}</p>;
 return <div class="more"><PageHeader title="More" bare/><nav aria-label="More views" class="more-menu">{TILES.map(([id, icon]) => {
  const n = navigation.find(item => item.id === id)!;
  return <a key={id} href={n.href}><span class={`more-tile more-tile-${id}`}><Icon name={icon} size={16}/></span><b>{n.label}</b>
   <span class="more-trail">{id === "decisions" && awaiting > 0 ? <span class="more-count">{awaiting}</span> : trailing[id]}</span><Icon name="next" size={12}/></a>;
 })}</nav>{push ? <PushControl view={push}>{updated}</PushControl> : updated}</div>;
}
