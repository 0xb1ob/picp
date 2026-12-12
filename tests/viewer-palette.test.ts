import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { REPO_ROOT } from "./harness/index.ts";
// Evidenced in design screens 00, 03, 04, 05, 06, 07, 10, 11, 14, 16, plus awaiting trail (09/15), decided badge (01), and Sessions/Files (02/08/13).
// Sessions chat v2 (second line): computed properties of the four new-sessions-chat.html artboards, measured in Chrome
// by cp-sessions-chat-v2-plan-rl8c: light palette, own bubble, avatar gradient, CP avatar, code ink.
const palette = new Set(("#0b0b0a #111110 #141413 #191917 #1f1f1d #22221f #2a2926 #2c2b27 #eceae4 #d6d4cd #c9c7bf #a3a198 #8a887f #55544e #7fd49b #f0b35a #1c1810 #4d3b1f #93b4f5 #f2917f #5a2f28 #ffffff #20201d #131613 #243027 #2f4a37 #17201a #b9b7b0 #e2e0d9 #262521 #1a1408 #161615 #34332f #3a3322 #3a3935 #1a1a18 #6b6a64 #151514 #1b1b19 #6f6e67 #8a6a33 #34425e #ecebe6 #b5b3aa #8f8d84 #24241f #161614 #1c1c1a #7f9fd8 #5d5c56 " +
 "#f4f2ed #ebe8e1 #e0dcd2 #d6d2c8 #e2ded5 #1d1c1a #4f4c45 #6b675f #2c3a55 #eef2fb #2d5aa8 #2f6f4a #9a5b00 #d98b5f #b9654a #d9d4c8 #000000 " +
 // M3: the dark-only palette of new-design-picp-2026-11-01.html
 // (bg, panel, card, raised, selected, borders, text, success).
 "#0d0d0d #121212 #161616 #1b1b1b #232323 #2a2a2a #1e1e1e #ededed #b4b4b4 #8a8a8a #5fd39a #10291d #1f4a35 " +
 // M3 fidelity D: the open-ask card's `.ask` fill, design frames 1 and 7.
 "#1f1a12 " +
 // Apple minimal v2 (picp-new-design-2026-12-11.html `:root`/`.light`, final cascade): dark, light, then avatars;
 // rgba tokens as 8-digit hex (fill2, l2, l3, sep, the orange/green tints).
 "#1c1c1e #232325 #28282b #313135 #ffffff1c #f5f5f7 #ebebf5a8 #ebebf594 #ffffff14 #0a84ff #30d158 #ff9f0a #ff9f0a1f #ff453a #30d15824 " +
 "#00000014 #1d1d1f #3c3c43db #3c3c43c2 #0068d9 #1a7f37 #a85600 #a856001a #d70015 #28a7451f " +
 "#ffb36b #ff6a3d #636366 #8e8e93 " +
 // Apple v2 `--fill` (the sidebar search field `.sf`): rgba(255,255,255,.07) dark, rgba(0,0,0,.045) light.
 "#ffffff12 #0000000b " +
 // Apple v2 More (screens 06/18): indigo and cyan tiles, `.sw:after` knob shadow, phone `.light .ph.grpd` canvas.
 // The cyan #64d2ff also starts the worker avatar `.av.wo` (screens 04, 16): linear-gradient(160deg, #64d2ff, #0a84ff).
 "#5e5ce6 #64d2ff #00000033 #f2f2f7 " +
 // Session menu (design `.pop` shadow rgba(0,0,0,.5), light .16), cp-design-pr5-menu-19pi.
 "#00000080 #00000029").split(" "));
function violations(path: string, text: string): string[] {
 const out: string[] = [];
 for (const [i,line] of text.split("\n").entries()) {
  for (const match of line.matchAll(/#([\da-f]{8}|[\da-f]{6}|[\da-f]{4}|[\da-f]{3})(?![\w-])/gi)) {
   let hex = match[1]!.toLowerCase(); if (hex.length <= 4) hex = [...hex].map(c => c+c).join("");
   if (!palette.has(`#${hex}`) || !path.endsWith("styles/tokens.css")) out.push(`${path}:${i+1}: ${match[0]}`);
  }
  if (/\b(?:rgba?|hsla?|lab|lch|oklab|oklch|color)\s*\(/i.test(line) || /\bstyle\s*=/.test(line)) out.push(`${path}:${i+1}: bypass`);
 }
 return out;
}
function files(path: string): string[] { return readdirSync(path,{withFileTypes:true}).flatMap(e => e.isDirectory() ? files(join(path,e.name)) : /\.(?:css|tsx?)$/.test(e.name) ? [join(path,e.name)] : []); }
test("app uses only cited design colors in tokens, never inline styles or color-function bypasses", () => {
 const root = join(REPO_ROOT,"viewer-app");
 const tokens = readFileSync(join(root,"styles/tokens.css"),"utf8");
 assert.ok(tokens.includes("--win: #1c1c1e;") && tokens.includes("--background: var(--win);"));
 assert.deepEqual(files(root).flatMap(path => violations(relative(root,path),readFileSync(path,"utf8"))),[]);
});
test("palette guard rejects short, alpha, uppercase and functional bypasses", () => {
 for (const input of ["color:#abc;", "color:#ABCD;", "color:#abcdef01;", "color:rgb(1,2,3)", "color:oklch(1 2 3)", '<p style={{color:"red"}}>']) assert.ok(violations("screen.tsx",input).length,input);
 assert.equal(violations("styles/tokens.css","color:#FFF;").length,0);
 assert.equal(violations("styles/tokens.css","color:#123456;").length,1);
 assert.equal(violations("routes.ts",'"#decided"').length,0);
});

/** Stats charts paint only with the four chart tokens, never amber/coral/hex, whether as fill or stroke. */
test("Stats chart colours are only --blue, --green, --muted and --dim", () => {
 const css = readFileSync(join(REPO_ROOT,"viewer-app/screens/stats.css"),"utf8").replace(/\/\*[\s\S]*?\*\//g,"");
 const series = [...css.matchAll(/\.stats-(fill|stroke)-(\w+)\s*\{([^}]*)\}/g)];
 assert.deepEqual(series.map(m => `${m[1]}-${m[2]}`).sort(),["fill-blue","fill-dim","fill-green","fill-muted","stroke-blue","stroke-dim","stroke-green","stroke-muted"]);
 for (const [,kind,name,body] of series) assert.match(body!,new RegExp(`(?:^|[\\s;])${kind}: var\\(--${name}\\)`),`${kind}-${name}`);
 const tokens = (css.match(/var\(--[\w-]+\)/g) ?? []).map(t => t.slice(6,-1));
 assert.deepEqual([...new Set(tokens)].filter(t => !["blue","green","muted","dim","border","surface","text"].includes(t)),[],"stats.css uses only the card/chart tokens");
 assert.doesNotMatch(css,/--(?:amber|coral|ask-|error-)/);
 const tsx = readFileSync(join(REPO_ROOT,"viewer-app/screens/Stats.tsx"),"utf8");
 assert.deepEqual([...new Set([...tsx.matchAll(/stats-(?:fill|stroke)-(\w+)/g)].map(m => m[1]))].filter(n => !["blue","green","muted","dim"].includes(n!)),[]);
});
/** Amber/coral (and the ask/error/stranded tokens that paint them) only on an open human decision or CI that is actually red. */
const KEEP = [
 /^\.awaiting-(?:card|index|reason|origin)(?![\w-])/,
 /^\.decision-card-option\.decision-card-recommended(?![\w-])/,
 /^\.shell-count(?![\w-])/,
 /^\.overview-square-attention(?![\w-])/,
 /^\.job-question-awaiting(?![\w-])/,
 /^\.session-notice:has\(\.session-awaiting\)/,
 /^\.session-awaiting(?![\w-])/,
 /^\.session-notice \.session-awaiting(?![\w-])/,
 /^\.decision-overdue(?![\w-])/,
 /^\.decisions-handled-overdue(?![\w-])/,
 /^\.workspace-badge-ask(?![\w-])/,
 /^\.question-dock-(?:card|strip|count)(?![\w-])/,
 // Apple v2 Jobs (G-N1 ruled 1:1): the open-question callout and a queued job an open question names.
 /^\.jobs-callout(?![\w-])/,
 /^\.jobs-li-ask(?![\w-])/,
 /^\.job-ci-red(?![\w-])/,
 /^\.job-badge\.job-ci-red(?![\w-])/,
 /^\.job-event-red(?![\w-])/,
 /^\.map-red-text(?![\w-])/,
 /^\.overview-dot-ci-red(?![\w-])/,
 // Session menu (design screens 03/10/20/21, operator ruling G-N1): version attention, Stale/Outdated, the ⊙ dot and
 // Restart clean are orange/red 1:1 with the design.
 /^\.session-menu-(?:dot|warn)(?![\w-])/,
 /^\.session-versions-(?:act|warn|wn)(?![\w-])/,
 /^\.session-menu \.operator-restart-clean(?![\w-])/,
 // More's Decisions count, and its orange/red tiles by the operator's G-N1 ruling (design screens 06/18, 1:1).
 /^\.more-count(?![\w-])/,
 /^\.more-tile-(?:decisions|schedules|push)(?![\w-])/,
];
const PAINT = /var\(--(?:amber|coral|ask-border|ask-background|ask-card|error-border|map-stranded-border|tile-orange|tile-red)\)/;
function painted(css: string): {selector:string; body:string}[] {
 const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
 const out: {selector:string; body:string}[] = [];
 let i = 0;
 while (i < text.length) {
  const open = text.indexOf("{", i);
  if (open < 0) break;
  const selector = text.slice(i, open).trim();
  let depth = 1, j = open + 1;
  while (j < text.length && depth) { if (text[j] === "{") depth++; else if (text[j] === "}") depth--; j++; }
  const inner = text.slice(open + 1, j - 1);
  if (selector.startsWith("@") || inner.includes("{")) out.push(...painted(inner));
  else if (PAINT.test(inner)) out.push({selector, body:inner});
  i = j;
 }
 return out;
}
const allowed = (selector: string) => selector.split(",").every(part => KEEP.some(re => re.test(part.trim())));
test("amber and coral only on open human decisions and CI that is red", () => {
 const root = join(REPO_ROOT, "viewer-app");
 const offenders = files(root).filter(path => path.endsWith(".css")).flatMap(path => painted(readFileSync(path, "utf8")).filter(rule => !allowed(rule.selector)).map(rule => `${relative(root, path)}: ${rule.selector}`));
 assert.deepEqual(offenders, []);
 assert.equal(allowed(".overview-alarm"), false);
 assert.equal(allowed(".job-failure"), false);
 assert.equal(allowed(".job-ci-red > span"), true);
 assert.equal(allowed(".overview-dot-ci-red"), true);
 assert.equal(allowed(".workspace-badge"), false);
 assert.equal(allowed(".workspace-context"), false);
});
/** The design ask fill paints the question dock (card and strip) alone, never a generic context or job surface. */
test("the ask-card token paints only the question dock", () => {
 const root = join(REPO_ROOT, "viewer-app");
 const owners = files(root).filter(path => path.endsWith(".css")).flatMap(path => painted(readFileSync(path, "utf8"))
  .filter(rule => /var\(--ask-card\)/.test(rule.body)).map(rule => `${relative(root, path)}: ${rule.selector}`));
 assert.deepEqual(owners, ["components/dock.css: .question-dock-card, .question-dock-strip"]);
 const askOnly = (selector: string) => selector.split(",").every(part => [".question-dock-card", ".question-dock-strip"].includes(part.trim()));
 for (const generic of [".workspace-context", ".workspace-context-job", ".question-dock-card, .workspace-context-job", ".job-detail"])
  assert.deepEqual([askOnly(generic), allowed(generic)], [false, false], generic);
});

test("Needs-you attention comes only from an available open ask", async t => {
 const {build} = await import("esbuild");
 const {overview} = await import("../src/viewer/overview-view.ts");
 const {createScratchHome} = await import("./harness/index.ts");
 const home = createScratchHome(); t.after(() => home.cleanup());
 const built = await build({stdin:{contents:'import {h} from "preact"; import render from "preact-render-to-string"; import {Overview} from "./viewer-app/screens/Overview.tsx"; export const draw=data=>render(h(Overview,{data}));',resolveDir:REPO_ROOT,loader:"tsx"},bundle:true,platform:"node",format:"esm",write:false,jsx:"automatic",jsxImportSource:"preact"});
 const {draw} = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles![0]!.contents).toString("base64")}`);
 const data = overview({home:home.path,stateDir:join(home.path,".pi-command-post/state")});
 assert.doesNotMatch(draw(data), /overview-square-attention/);
 data.availability.asks = "ok"; data.awaiting.count = 1;
 data.awaiting.items = [{id:"ask-ab",project:"demo",question:"Continue?",created_at:data.generated_at,options:[],recommendation:"Keep",source_escalation:null,job_ids:[],context:null,evidence_paths:[]}];
 assert.match(draw(data), /class="overview-square overview-square-attention"/);
 data.availability.asks = "unavailable"; data.awaiting.count = null;
 assert.doesNotMatch(draw(data), /overview-square-attention/);
 assert.match(draw(data), /Questions unavailable/);
 const css = readFileSync(join(REPO_ROOT,"viewer-app/screens/overview-decisions.css"),"utf8");
 assert.match(css, /\.overview-square \{[^}]*background: var\(--dim\)/);
 assert.match(css, /\.overview-square-attention \{ background: var\(--amber\); \}/);
});
