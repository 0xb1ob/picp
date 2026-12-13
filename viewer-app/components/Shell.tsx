import { type ComponentChildren, createContext } from "preact";
import { useContext, useEffect, useRef, useState } from "preact/hooks";
import type { FlightJob, OverviewResponse, ShippedJob } from "../../src/viewer/api-types.ts";
import { SearchDialog } from "./SearchDialog.tsx";
import { jobHref, type Route } from "../routes.ts";
import { Icon } from "./icons.tsx";
import { Navigation, SidebarGroups } from "./Navigation.tsx";
import { runningCount, useWorkspaceStatus, WorkspaceStatus } from "./WorkspaceStatus.tsx";
import { stamp, time } from "../format.ts";
import type { ControlView } from "../control.ts";
import { useControl } from "../use-control.ts";
import { MoreMenu } from "./MoreMenu.tsx";
import { PageHeader, routeTitle } from "./PageHeader.tsx";
import { useVersion, type VersionState } from "../use-version.ts";
import { DeviceNotices } from "./DeviceNotices.tsx";
import { useSidebarWidth } from "./SidebarResizer.tsx";
function Brand() { return <div class="shell-brand"><code>command-post</code></div>; }
/**
 * What a screen with its own top bar (Sessions on mobile) and every desktop page header need from the shell: the live
 * state, search and the ⋮ menu's inputs. `rail` is every page's desktop sidebar chrome (search, nav, status foot);
 * a screen that draws it holds `claimRail`. `drawer` is the phone drawer's chrome (head, icon nav).
 */
/** A mounted transcript's find: its root, and how to open its find bar with a query. */
export type Finder = {root:{current:Element | null}; open:(query:string) => void};
export const ShellContext = createContext<{status:string;openSearch:() => void;control?:ControlView | undefined;version?:VersionState;updatedAt?:string | null;finders?:Finder[];
 rail?:{head:ComponentChildren;nav:(preview?:{text:string;at?:string | undefined;working?:boolean;woken?:boolean}) => ComponentChildren;status:ComponentChildren};drawer?:{head:ComponentChildren;nav:(label:string) => ComponentChildren};claimRail?:() => () => void;
 resizer?:(fallback:number) => ComponentChildren}>({status:"unknown",openSearch:() => {}});
/** A screen's PageHeader claims this once. The count survives a Shell-only re-render (search, control) that skips those children. */
export type HeaderSlotApi = {readonly owned:boolean; claim:() => void; release:() => void; listen:(fn:() => void) => () => void};
export const HeaderSlot = createContext<HeaderSlotApi | null>(null);
function createHeaderSlot(): HeaderSlotApi {
 let n = 0;
 const listeners = new Set<() => void>();
 return {
  get owned() { return n > 0; },
  claim() { n++; },
  release() { n = Math.max(0, n - 1); for (const fn of listeners) fn(); },
  listen(fn) { listeners.add(fn); return () => { listeners.delete(fn); }; },
 };
}
function FallbackHeader({current}: {current:Route}) {
 const slot = useContext(HeaderSlot);
 const [, bump] = useState(0);
 useEffect(() => slot?.listen(() => bump(n => n + 1)), [slot]);
 if (slot?.owned) return null;
 return <PageHeader title={routeTitle(current)} detail={current.jobId} fallback/>;
}
export function Shell({current,awaiting,status,updatedAt,children}: {current:Route;awaiting:number | null;status:string;updatedAt:string | null;children:ComponentChildren}) {
 // The operator control view for the ⋮ menu (Restart session): on every screen, re-read with each data refresh.
 const control = useControl(true,updatedAt,[]);
 // One version read for every badge (the ⋮ row and the Sessions top bar): mount, 60 s, tab visible.
 const version = useVersion();
 const headerSlot = useRef<HeaderSlotApi | null>(null);
 if (headerSlot.current === null) headerSlot.current = createHeaderSlot();
 // Combine (desktop Chat): while a screen draws the rail's chrome in its own column, the shell drops its rail.
 const [railClaims,setRailClaims] = useState(0);
 const claimRail = useRef(() => { setRailClaims(n => n + 1); return () => setRailClaims(n => n - 1); }).current;
 const sidebar = useSidebarWidth();
 const workspace = useWorkspaceStatus();
 const [searchOpen,setSearchOpen] = useState(false);
 const [search,setSearch] = useState<{jobs:FlightJob[] | null; landed:ShippedJob[] | null; error:string | null}>({jobs:null, landed:null, error:null});
 // Mounted transcripts' finds; the one holding focus wins, else the latest (a job pane opened beside Chat).
 const finders = useRef<Finder[]>([]).current;
 const finder = () => finders.findLast(f => f.root.current?.contains(document.activeElement)) ?? finders.at(-1);
 useEffect(() => {
  const shortcut = (event:KeyboardEvent) => {
   if (!(event.ctrlKey || event.metaKey) || event.altKey || event.isComposing) return;
   if (event.key.toLowerCase() === "k") { event.preventDefault(); setSearchOpen(true); }
   // A second Ctrl/⌘ F inside the bar falls through to the browser's own find.
   else if (event.key.toLowerCase() === "f" && !(event.target as Element | null)?.closest?.(".find-bar")) { const f = finder(); if (f) { event.preventDefault(); f.open(""); } }
  };
  window.addEventListener("keydown",shortcut);
  return () => window.removeEventListener("keydown",shortcut);
 },[]);
 useEffect(() => {
  if (!searchOpen) return;
  const controller = new AbortController();
  setSearch({jobs:null, landed:null, error:null});
  void fetch("/api/overview",{signal:controller.signal}).then(async response => {
   if (!response.ok) throw new Error("Overview unavailable");
   const data = await response.json() as OverviewResponse;
   if (!controller.signal.aborted) setSearch({jobs:data.in_flight, landed:data.shipped_today ?? [], error:data.availability.fleet === "unavailable" || data.availability.ledger === "unavailable" ? "In-flight jobs unavailable or incomplete" : null});
  }).catch(() => { if (!controller.signal.aborted) setSearch({jobs:[], landed:null, error:"In-flight jobs unavailable"}); });
  return () => controller.abort();
 },[searchOpen]);
 const openSearch = (event: {currentTarget:HTMLButtonElement}) => { event.currentTarget.focus(); setSearchOpen(true); };
 // The phone header (hidden on desktop) backs out of a More view to More; Board and Map are Jobs views with the plain header (audit P4).
 const subpage=["files","schedules","reports","settings","stats"].includes(current.screen);
 const plain = !subpage && current.screen !== "job" && current.screen !== "report";
 const when = updatedAt ? <time class="shell-clock" dateTime={updatedAt}>{stamp(updatedAt)}</time> : null;
 const clockNow = updatedAt ? <time class="shell-clock" dateTime={updatedAt} title={stamp(updatedAt,true)}>{time(updatedAt)}</time> : null;
 const live = <span class={`shell-live shell-live-${status}`} role="status"><span/>{status === "live" ? clockNow ?? status : <>{status}{clockNow && <> · {clockNow}</>}</>}</span>;
 // Apple v2 `.sb`: Search, the Operator row and nav, Projects/Fleet, then the status foot; no brand.
 const railHead = <button type="button" class="shell-desktop-search" aria-haspopup="dialog" title="Search (Ctrl/⌘ K)" onClick={openSearch}><Icon name="search" size={14}/><span>Search</span><kbd>⌘K</kbd></button>;
 const railNav = (preview?:{text:string;at?:string | undefined;working?:boolean;woken?:boolean}) => <Navigation current={current} awaiting={awaiting} running={runningCount(workspace)} preview={preview} desktop/>;
 const railStatus = <WorkspaceStatus status={workspace}/>;
 // The phone drawer (design `.cvh`, `.inav`): brand and a search icon on top, the primary items as icons at the foot.
 const chatHead = <div class="shell-rail-head"><Brand/><button type="button" class="shell-rail-search" aria-label="Search" aria-haspopup="dialog" title="Search (Ctrl/⌘ K)" onClick={openSearch}><Icon name="search" size={18}/></button></div>;
 const chatNav = (label:string) => <Navigation current={current} awaiting={awaiting} icons label={label}/>;
 return <div class={`shell${current.screen === "sessions" ? " shell-sessions" : current.screen === "report" ? " shell-report" : ""}`}><header class={`shell-header${current.screen === "files" ? " shell-files-header" : subpage ? " shell-header-subpage" : ""}`}>
  {subpage ? <><a href="#more" aria-label="Back to More" class="shell-back"><Icon name="back"/></a><Brand/></> : current.screen === "job" || current.screen === "report" ? <><a class="shell-back" href={current.screen === "report" && current.jobId ? jobHref(current.jobId) : "#jobs"} aria-label={current.screen === "report" ? "Back to the job" : "Back to jobs"}><Icon name="back"/></a><code class="shell-detail-title">{current.jobId ?? "command-post"}</code></> : <Brand/>}
  <div class="shell-header-right">{plain ? live : when}<button type="button" aria-label="Search navigation and in-flight jobs" aria-haspopup="dialog" title="Search" onClick={openSearch} class="shell-search"><Icon name="search"/></button><MoreMenu control={control} version={version} updatedAt={updatedAt}/></div>
 </header>
  {railClaims === 0 && <aside class="shell-sidebar">{railHead}{railNav()}<SidebarGroups running={runningCount(workspace)}/>{railStatus}</aside>}
  {railClaims === 0 && sidebar.handle(260)}
  <main class={`shell-main${current.screen === "board" ? " shell-main-board" : ""}`}><DeviceNotices updatedAt={updatedAt}/><ShellContext.Provider value={{status,openSearch:() => setSearchOpen(true),finders,control,version,updatedAt,rail:{head:railHead,nav:railNav,status:railStatus},drawer:{head:chatHead,nav:chatNav},claimRail,resizer:sidebar.handle}}><HeaderSlot.Provider value={headerSlot.current}>{children}<FallbackHeader current={current}/></HeaderSlot.Provider></ShellContext.Provider></main><Navigation current={current} awaiting={awaiting}/>
  {searchOpen && <SearchDialog jobs={search.jobs} landed={search.landed} error={search.error} onClose={() => setSearchOpen(false)} onFind={finders.length ? query => { setSearchOpen(false); finder()?.open(query); } : undefined}/>}
 </div>;
}
