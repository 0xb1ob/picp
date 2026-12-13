import type { ComponentChildren } from "preact";
import { useContext, useState } from "preact/hooks";
import type { RoutingRule, SettingField, SettingFieldView, SettingKey, SettingValue, ThinkingLevel } from "../../src/contracts.ts";
import type { ModelApplyRow, SettingsAuditRow, SettingsResponse } from "../../src/viewer/api-types.ts";
import { PageHeader } from "../components/PageHeader.tsx";
import { ParentRestart } from "../components/ParentRestart.tsx";
import { RestartSession } from "../components/RestartSession.tsx";
import { ShellContext } from "../components/Shell.tsx";
import {
 autoChoices, bindExposure, boardsText, type Cli, type CliChoices, cliChoices, cliError, clisRunning, type Drafts, fieldError,
 fieldOf, type ModelsStatus, type RestoreSelector, type SettingsView, valueOf,
} from "../settings-control.ts";
import "./settings.css";

/** The browser bundle takes no values from src/contracts.ts; the type pins this list to `ThinkingLevel`. */
const THINKING: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const MODEL_PATTERN = "[^\\s/]+/\\S+";
/** The "Custom…" option's value: never a model id, which always has a slash. */
const CUSTOM = "custom";
const MAX_FALLBACKS = 7;
const PEOPLE_MODELS: SettingKey[] = ["models.parent_driver", "models.parent", "models.parent_thinking", "models.operator_driver", "models.operator", "models.operator_thinking"];
const ROUTING: SettingKey[] = ["models.rubric", "workers.clis"];
const CLI_LABEL: Record<string, string> = {pi: "pi", claude: "Claude CLI", codex: "Codex CLI"};
/** The shipped and flip-era rubric ids in words; any other row shows its id alone. */
const ROW_LABEL: Record<string, string> = {"planner-default": "Planner", "implementer-small": "Small implementer", "implementer-default": "Implementer", "small-ship": "Small ship", "big-ship": "Big ship", "risky-any": "Risky (any job)", "risky-ship": "Risky ship", reviews: "Reviews", "research-big": "Big research", "native-research": "Native research"};
const rowName = (id: string) => ROW_LABEL[id] ? `${ROW_LABEL[id]} (${id})` : id;
const GRANTS: SettingKey[] = ["grants.expiry_hours", "grants.spend_usd", "grants.spend_tokens", "grants.token_ceiling", "grants.job_cap", "grants.dispatch_parallelism", "grants.allowed_actions", "grants.ask_on", "grants.exclude_paths"];
const COMPACTION: SettingKey[] = ["sessions.parent_compact_at_tokens", "sessions.operator_compact_at_tokens", "sessions.native_compact_at_tokens"];
const OPERATOR_MESSAGES: SettingKey[] = ["sessions.operator_busy_delivery"];
const VIEWER: SettingKey[] = ["viewer.public_url", "viewer.strict_host"];
const BOARDS: SettingKey[] = ["boards.port", "boards.host", "boards.index", "boards.public_url"];
const LIMITS: SettingKey[] = ["budgets.per_job_cost_usd", "budgets.per_job_tokens", "budgets.warn_ratio", "budgets.spawn_cap", "budgets.claude_max_concurrent"];
const BOUNDS: SettingKey[] = ["sessions.wall_clock_seconds", "sessions.tool_call_cap"];
const REVIEWS: SettingKey[] = ["review.timeout_ms", "review.quality_verify", "review.quality_completeness", "review.quality_voters", "review.quality_threshold"];
const QUOTA: SettingKey[] = ["capacity.five_hour", "capacity.seven_day", "capacity.balance_margin"];
const UPDATES: SettingKey[] = ["maintenance.update_enabled", "maintenance.update_interval_min"];
const BOARDS_WARNING = "Anyone who can reach the boards port can read every published board, with no login:"
 + " response reports and schedule results included, and job-id slugs are guessable. Opening a firewall or router is"
 + " your own step. A save moves the listener in this dashboard at once; nothing restarts.";
const lines = (text: string): string[] => text.split(/[\n,]/).map(line => line.trim()).filter(Boolean);
const pick = (drafts: Drafts, keys: SettingKey[]): Drafts => Object.fromEntries(keys.filter(key => key in drafts).map(key => [key, drafts[key]]));
const omit = (drafts: Drafts, keys: SettingKey[]): Drafts => Object.fromEntries(Object.entries(drafts).filter(([key]) => !keys.includes(key as SettingKey)));

function auditLine(row: SettingsAuditRow | ModelApplyRow): string {
 if (row.type === "model_apply") return `${row.at} · ${row.session} model ${row.state}${row.reason ? `: ${row.reason}` : ""}`;
 const reason = typeof row.reason === "string" ? `: ${row.reason}` : "";
 const mode = typeof row.mode === "string" ? ` ${row.mode}` : "";
 return `${row.at} · ${row.type}${mode}${reason}`;
}

/** The latest `state/model-apply.jsonl` row of one session, in words. */
function applyText(row: ModelApplyRow): string {
 if (row.state === "queued") return `Applies to the ${row.session} when its current turn ends (a stopped ${row.session} takes it at its next start)`;
 if (row.state === "applied") return `Applied ${row.model ?? "the running model"} · thinking ${row.thinking ?? "unchanged"} at ${row.at}`;
 if (row.state === "cancelled") return row.reason === "changed back before it applied" ? "Cancelled: changed back before it applied" : `Cancelled: ${row.reason ?? "no reason recorded"}`;
 return `Not applied: ${row.reason ?? "no reason recorded"}`;
}

function ApplyStatus({rows}: {rows: ModelApplyRow[]}) {
 const latest = (["parent", "operator"] as const).flatMap(session => rows.filter(row => row.session === session).slice(-1));
 return <>{latest.map(row => <p key={row.session} class={`settings-apply settings-apply-${row.state}`} role="status" data-session={row.session}>{row.session === "parent" ? "Parent" : "Operator"}: {applyText(row)}</p>)}</>;
}
const rowEdited = (row: RoutingRule, was: RoutingRule | undefined): boolean => JSON.stringify(row) !== JSON.stringify(was);


/** `confirmSave`: a question Save asks first (null: none); declined, nothing is posted. */
function Section({
 title, help, keys, drafts, setDrafts, view, restore, restoreText, disabled, invalid, unsavedCount, confirmSave,
 children,
}: {
 title: string; help: string; keys: SettingKey[]; drafts: Drafts; setDrafts: (next: (drafts: Drafts) => Drafts) => void;
 view: SettingsView; restore: RestoreSelector | null; restoreText: string; disabled: boolean; invalid?: boolean;
 unsavedCount?: number; confirmSave?: (changes: Drafts) => string | null; children: ComponentChildren;
}) {
 const changes = pick(drafts, keys);
 const unsaved = unsavedCount ?? Object.keys(changes).length;
 const [busy, setBusy] = useState(false);
 // Only this section's own write locks its buttons: another section's click queues behind it instead of being dropped.
 const run = async (write: () => Promise<boolean>) => {
  if (busy) return;
  setBusy(true);
  try { if (await write()) setDrafts(current => omit(current, keys)); } finally { setBusy(false); }
 };
 const reset = () => { if (restore && (globalThis.confirm?.(restoreText) ?? true)) void run(() => view.restore(restore)); };
 const save = () => {
  const question = confirmSave?.(changes) ?? null;
  if (question === null || (globalThis.confirm?.(question) ?? true)) void run(() => view.save(changes));
 };
 return <section class="settings-section" aria-label={title}>
  <h2>{title}</h2>
  <p class="settings-help">{help}</p>
  <div class="settings-body">{children}</div>
  {restore && <div class="settings-actions">
   <button type="button" class="settings-primary" disabled={disabled || busy || invalid || !Object.keys(changes).length}
    onClick={save}>Save</button>
   <button type="button" disabled={disabled || busy} onClick={reset}>Restore defaults</button>
   {unsaved > 0 && <span class="settings-unsaved">{unsaved} unsaved change{unsaved === 1 ? "" : "s"}</span>}
  </div>}
 </section>;
}
/** The pickers' list state per section: loading, refreshing or a failure note, and Refresh (Retry after a failure). */
function ModelsState({status, refresh, disabled}: {status: ModelsStatus | null; refresh: () => void; disabled: boolean}) {
 const pi = status && !("error" in status) ? status.pi : null;
 const error = status && "error" in status ? status.error : pi?.loading ? null : pi?.error ?? null;
 const state = !status || pi?.loading ? "loading" : error ? "error" : "ready";
 const text = state === "loading" ? (pi?.models ? "Refreshing the model list…" : "Loading the model list…") : error ? `Model list unavailable (${error}): type a provider/model.` : null;
 return <div class="settings-models" data-models={state}>
  {text && <p class="settings-readonly" role="status">{text}</p>}
  <button type="button" disabled={disabled || state === "loading"} onClick={refresh}>{error ? "Retry" : "Refresh"}</button>
 </div>;
}
/** The inline note under a model input: unlisted values (free text stays allowed) or an unavailable list. */
function ModelNote({models, values}: {models: string[] | null | undefined; values: string[]}) {
 const unlisted = models ? values.filter(value => value && !models.includes(value)) : [];
 return unlisted.length ? <small class="settings-warn" role="status">Not in pi's model list: {unlisted.join(", ")}. It can still be saved.</small> : null;
}

/** pi's models as `<optgroup>`s per provider (the part before the first slash), each alphabetical. */
function ModelGroups({models}: {models: string[]}) {
 const groups = new Map<string, string[]>();
 for (const model of [...models].sort((a, b) => a.localeCompare(b))) {
  const provider = model.includes("/") ? model.slice(0, model.indexOf("/")) : "other";
  groups.set(provider, [...(groups.get(provider) ?? []), model]);
 }
 return <>{[...groups].sort(([a], [b]) => a.localeCompare(b)).map(([provider, ids]) => <optgroup key={provider} label={provider}>{ids.map(id => <option key={id} value={id}>{id}</option>)}</optgroup>)}</>;
}

/** One model dropdown: (unset) where allowed, the current value kept even when pi lacks it, pi's models, then "Custom…" for a typed id. */
function ModelSelect({id, name, label, value, set, models, unset, required, disabled, outside = "not in pi's list"}: {id?: string; name?: string; label: string; value: string; set: (value: string) => void; models: string[] | null | undefined; unset?: boolean; required?: boolean; disabled: boolean; outside?: string}) {
 const [custom, setCustom] = useState(false);
 const list = models?.length ? models : null;
 return <div class="settings-model">
  <select id={id} aria-label={name} value={custom ? CUSTOM : value} disabled={disabled} onChange={event => {
   const next = event.currentTarget.value;
   setCustom(next === CUSTOM);
   if (next !== CUSTOM) set(next);
  }}>
   {unset && <option value="">(unset)</option>}
   {value && !list?.includes(value) && <option value={value}>{list ? `${value} (${outside})` : value}</option>}
   {list && <ModelGroups models={list}/>}
   <option value={CUSTOM}>Custom…</option>
  </select>
  {custom && <input type="text" aria-label={`${label}: custom id`} value={value} pattern={MODEL_PATTERN} required={required} placeholder="provider/model" disabled={disabled} spellcheck={false} onInput={event => set(event.currentTarget.value.trim())}/>}
 </div>;
}

/** The "+ Allow model" dropdown: picking a model appends it; "Custom…" takes a typed id, appended on change. */
function AddFallback({rowId, models, add, disabled}: {rowId: string; models: string[] | null | undefined; add: (model: string) => void; disabled: boolean}) {
 const [custom, setCustom] = useState(false);
 const list = models?.length ? models : null;
 return <div class="settings-model settings-chip settings-add">
  <select aria-label={`Allow a model on ${rowId}`} value={custom ? CUSTOM : ""} disabled={disabled} onChange={event => {
   const next = event.currentTarget.value;
   setCustom(next === CUSTOM);
   if (next && next !== CUSTOM) add(next);
  }}>
   <option value="">Allow model…</option>
   {list && <ModelGroups models={list}/>}
   <option value={CUSTOM}>Custom…</option>
  </select>
  {custom && <input type="text" aria-label={`Allow a model on ${rowId}: custom id`} pattern={MODEL_PATTERN} placeholder="provider/model" disabled={disabled} spellcheck={false} onChange={event => {
   const added = event.currentTarget.value.trim();
   if (!added) return;
   setCustom(false);
   add(added);
  }}/>}
 </div>;
}

/** The worker CLIs as checkboxes; `stranded` names the rules the checked set leaves with no CLI (Save stays off). */
function WorkerClis({field, value, saved, set, stranded, disabled}: {field: SettingField | undefined; value: string[]; saved: SettingFieldView | undefined; set: (clis: string[]) => void; stranded: string[]; disabled: boolean}) {
 if (!field) return null;
 const all = field.enum ?? [];
 return <fieldset class="settings-field settings-cli" disabled={disabled}>
  <legend>{field.label} <span class="settings-meta">{saved?.source ? `from ${saved.source}` : ""}</span></legend>
  <p class="settings-help">{field.help}</p>
  <div class="settings-checks">{all.map(cli => <label key={cli}><input type="checkbox" value={cli} checked={value.includes(cli)} onChange={event => {
   const on = event.currentTarget.checked;
   set(all.filter(item => item === cli ? on : value.includes(item)));
  }}/>{CLI_LABEL[cli] ?? cli}</label>)}</div>
  {saved?.diagnostic && <small class="settings-meta settings-cli-note">{saved.diagnostic}</small>}
  {stranded.length > 0 && <p class="settings-warn settings-cli-stranded" role="alert">No checked worker CLI is left for: {stranded.join(", ")}. Set those rules to Auto, pick another model, or keep the CLI checked.</p>}
 </fieldset>;
}

/** A rule's CLI select: Auto (the CLI it resolves to, if any) and the checked CLIs that run its model and thinking. */
type RowCli = {auto: Cli | undefined; offered: Cli[]; enabled: string[]};

/** `choicesOf` filter each row's model and thinking by its CLI; fallbacks keep pi's whole list. */
function Rubric({rows, original, setRow, disabled, models, choicesOf, cliOf, errors}: {rows: RoutingRule[]; original: RoutingRule[]; setRow: (index: number, patch: Partial<RoutingRule>) => void; disabled: boolean; models: string[] | null | undefined; choicesOf: (row: RoutingRule) => CliChoices; cliOf: (row: RoutingRule) => RowCli; errors: (string | null)[]}) {
 return <ol class="settings-rules"><li class="settings-rules-head" aria-hidden="true"><span>Rule</span><span>Default</span><span>Allowed on request (failover order)</span><span>Thinking</span><span>CLI</span></li>{rows.map((row, index) => {
  const fallbacks = row.fallbacks ?? [];
  const drivers = row.drivers ?? {};
  // cp-nxpu: an allowed model's CLI pin follows its model; Auto drops the key.
  const pins = (list: string[], model?: string, cli?: string) => ({drivers: Object.fromEntries([...Object.entries(drivers).filter(([key]) => key !== model), ...(model && cli ? [[model, cli] as [string, string]] : [])]
   .filter(([key]) => list.includes(key))) as Record<string, Cli>});
  const error = errors[index];
  const choices = choicesOf(row);
  const {auto, offered, enabled} = cliOf(row);
  const pinned = row.driver;
  const outside = choices.cli === "claude" && choices.native && !choices.native.test(row.model) ? "not a Claude model"
   : choices.cli === "codex" && choices.native && !choices.native.test(row.model) ? "not a Codex model" : undefined;
  return <li key={row.id} class={`settings-rule${rowEdited(row, original[index]) ? " settings-rule-edited" : ""}${error ? " settings-rule-invalid" : ""}`}>
  <div class="settings-rule-head">{ROW_LABEL[row.id] && <strong class="settings-rule-name">{ROW_LABEL[row.id]}</strong>}<code>{row.id}</code><span class="settings-chips" title={row.note}>{[row.role, row.scope?.join("/"), row.risk && `risk:${row.risk}`, row.project].filter(Boolean).join(" · ")}</span></div>
  <label><span class="settings-label">Default</span><ModelSelect label={`Model of ${row.id}`} value={row.model} set={model => setRow(index, {model})} models={choices.models} required disabled={disabled} outside={outside}/><ModelNote models={models} values={[row.model]}/></label>
  <div class="settings-fallbacks" role="group" aria-label={`Allowed models of ${row.id}`}><span class="settings-label">Allowed on request (failover order)</span>
   {fallbacks.map((fallback, at) => { const pin = drivers[fallback]; return <span key={at} class="settings-chip">
    <ModelSelect name={`Allowed model ${at + 1} of ${row.id}`} label={`Allowed model ${at + 1} of ${row.id}`} value={fallback} set={next => { const list = fallbacks.map((item, i) => i === at ? next : item); setRow(index, {fallbacks: list, ...pins(list, next, pin)}); }} models={models} required disabled={disabled}/>
    <select aria-label={`CLI of ${fallback || `allowed model ${at + 1}`} in ${row.id}`} class="settings-chip-cli" value={pin ?? ""} disabled={disabled} onChange={event => setRow(index, pins(fallbacks, fallback, event.currentTarget.value))}>
     <option value="">Auto</option>
     {pin && !enabled.includes(pin) && <option value={pin}>{CLI_LABEL[pin]} (unchecked)</option>}
     {enabled.map(cli => <option key={cli} value={cli}>{CLI_LABEL[cli] ?? cli}</option>)}
    </select>
    <button type="button" aria-label={`Remove allowed model ${fallback || at + 1} from ${row.id}`} disabled={disabled} onClick={() => { const list = fallbacks.filter((_, i) => i !== at); setRow(index, {fallbacks: list, ...pins(list)}); }}>×</button>
   </span>; })}
   {fallbacks.length < MAX_FALLBACKS && <AddFallback rowId={row.id} models={models} disabled={disabled} add={added => { if (!fallbacks.includes(added)) setRow(index, {fallbacks: [...fallbacks, added]}); }}/>}
   <ModelNote models={models} values={fallbacks}/></div>
  <label><span class="settings-label">Thinking</span><select value={row.thinking ?? ""} disabled={disabled} onChange={event => setRow(index, {thinking: (event.currentTarget.value || undefined) as ThinkingLevel | undefined})}>
   <option value="">profile default</option>
   {row.thinking && !choices.efforts.includes(row.thinking) && <option value={row.thinking}>{row.thinking}</option>}
   {choices.efforts.map(level => <option key={level} value={level}>{level}</option>)}
  </select></label>
  <label><span class="settings-label">CLI</span><select aria-label={`CLI of ${row.id}`} value={pinned ?? ""} disabled={disabled} onChange={event => setRow(index, {driver: (event.currentTarget.value || undefined) as Cli | undefined})}>
   <option value="">Auto (→ {auto ? CLI_LABEL[auto] : "no checked CLI"})</option>
   {pinned && !offered.includes(pinned) && <option value={pinned}>{CLI_LABEL[pinned]} ({enabled.includes(pinned) ? "cannot run this model" : "unchecked"})</option>}
   {offered.map(cli => <option key={cli} value={cli}>{CLI_LABEL[cli]}</option>)}
  </select></label>
  {error && <small class="settings-warn settings-rule-error" role="alert">{error}</small>}
 </li>;
 })}</ol>;
}

/** What is in force now and where it comes from; an off or fallen-back value says why. */
function Effective({field}: {field: SettingFieldView | undefined}) {
 if (!field) return null;
 const why = field.diagnostic ? `: ${field.diagnostic}` : "";
 return <p class="settings-meta settings-effective" role="status">{field.status === "disabled" ? `Off${why}` : `In force: ${String(field.value)} tokens, from ${field.source}${why}`}</p>;
}

/** `choices` (a parent field's CLI) filter its models and levels; `models` stays pi's list for the note. */
function Field({field, value, source, error, set, disabled, models, choices}: {field: SettingField; value: SettingValue | undefined; source: string | undefined; error?: string | null; set: (value: SettingValue) => void; disabled: boolean; models: string[] | null | undefined; choices?: CliChoices}) {
 const id = `setting-${field.key.replace(/\./g, "-")}`;
 const meta = <span class="settings-meta">{source ? `from ${source}` : ""}</span>;
 if (field.type === "enum_list") {
  const chosen = Array.isArray(value) ? value as string[] : [];
  return <fieldset class="settings-field" disabled={disabled}><legend>{field.label} {meta}</legend><p class="settings-help">{field.help}</p>
   <div class="settings-checks">{(field.enum ?? []).map(option => <label key={option}><input type="checkbox" checked={chosen.includes(option)} onChange={event => set(event.currentTarget.checked ? [...chosen, option] : chosen.filter(item => item !== option))}/>{option}</label>)}</div>
  </fieldset>;
 }
 const input = field.type === "string_list"
  ? <textarea id={id} rows={3} disabled={disabled} onChange={event => set(lines(event.currentTarget.value))} value={Array.isArray(value) ? (value as string[]).join("\n") : ""}/>
  : field.type === "model_ref"
   ? <ModelSelect id={id} label={field.label} value={typeof value === "string" ? value : ""} set={next => set(next || null)} models={choices?.models ?? models} unset disabled={disabled} outside={choices?.cli === "claude" && choices.native && typeof value === "string" && !choices.native.test(value) ? "not a Claude model" : undefined}/>
   : field.type === "thinking_level"
   ? <select id={id} value={typeof value === "string" ? value : ""} disabled={disabled} onChange={event => set(event.currentTarget.value || null)}><option value="">(unset)</option>{typeof value === "string" && choices && !choices.efforts.includes(value) && <option value={value}>{value}</option>}{(choices?.efforts ?? THINKING).map(level => <option key={level} value={level}>{level}</option>)}</select>
   : field.type === "driver" || field.type === "enum"
   ? <select id={id} value={typeof value === "string" ? value : ""} disabled={disabled} onChange={event => set(event.currentTarget.value)}>{(field.enum ?? []).map(cli => <option key={cli} value={cli}>{CLI_LABEL[cli] ?? cli}</option>)}</select>
   : field.type === "url"
   ? <input id={id} type="text" inputMode="url" spellcheck={false} autoComplete="off" placeholder="https://dash.example.test/" value={typeof value === "string" ? value : ""} aria-invalid={error ? true : undefined} disabled={disabled} onInput={event => set(event.currentTarget.value.trim() || null)}/>
   : field.type === "ip"
   ? <input id={id} type="text" inputMode="decimal" spellcheck={false} autoComplete="off" placeholder="127.0.0.1"
    value={typeof value === "string" ? value : ""} aria-invalid={error ? true : undefined} disabled={disabled}
    onInput={event => set(event.currentTarget.value.trim() || null)}/>
   : field.type === "boolean"
   ? <div class="settings-checks"><label><input id={id} type="checkbox" checked={value === true} disabled={disabled} onChange={event => set(event.currentTarget.checked)}/>{value === true ? "On" : "Off"}</label></div>
   : <input id={id} type="number" value={typeof value === "number" ? String(value) : ""}
    min={field.minimum ?? field.exclusive_minimum} max={field.maximum}
    step={field.type === "integer" || field.type === "port" ? 1 : "any"}
    placeholder={field.type === "port" || field.type === "nullable_number" ? "off" : undefined} aria-invalid={error ? true : undefined} disabled={disabled}
    onInput={event => set(event.currentTarget.value === "" ? null : Number(event.currentTarget.value))}/>;
 return <div class="settings-field"><label for={id}>{field.label} {meta}</label><p class="settings-help">{field.help}</p>{input}{error && <small class="settings-warn" role="alert">{error}</small>}{field.type === "model_ref" && typeof value === "string" && <ModelNote models={models} values={[value]}/>}</div>;
}

/** `children`: Devices and Notifications (remote dashboard PR 3), shown even while operator Settings are loading or unavailable. */
export function Settings({view, children}: {view: SettingsView; children?: ComponentChildren}) {
 const [drafts, setDrafts] = useState<Drafts>({});
 const shell = useContext(ShellContext);
 const status = view.status;
 const header = <header class="settings-heading"><PageHeader title="Settings" context="This machine"/></header>;
 if (!status) return <div class="settings-screen">{header}<p role="status">Loading</p>{children}</div>;
 if ("error" in status || !status.snapshot || !status.catalog) return <div class="settings-screen">{header}<p role="alert" class="overview-error">Settings unavailable: {"error" in status ? status.error : status.reason ?? "no snapshot"}</p>{children}</div>;
 const data: SettingsResponse = status;
 const disabled = !data.writable || !view.token;
 const editing = disabled || view.busy;
 const set = (key: SettingKey, value: SettingValue) => setDrafts(current => ({...current, [key]: value}));
 const view_ = (key: SettingKey) => data.snapshot?.fields.find(field => field.key === key);
 const routingAbsent = status.snapshot.owners.find(owner => owner.owner === "routing")?.state === "absent";
 const rows = (valueOf(data, drafts, "models.rubric") ?? []) as RoutingRule[];
 const original = (view_("models.rubric")?.value ?? []) as RoutingRule[];
 const setRow = (index: number, patch: Partial<RoutingRule>) => {
  const next = rows.map((row, at) => {
   if (at !== index) return row;
   const edited: RoutingRule = {...row, ...patch};
   if (!edited.thinking) delete edited.thinking;
   if (!edited.fallbacks?.length) delete edited.fallbacks;
   // As with driver: an emptied pin map on a row that had one sends null.
   if (!Object.keys(edited.drivers ?? {}).length) {
    if (original[index]?.drivers) (edited as {drivers?: Record<string, string> | null}).drivers = null;
    else delete edited.drivers;
   }
   // An absent driver keeps the saved pin: Auto on a pinned rule sends null.
   if (!edited.driver) {
    if (original[index]?.driver) (edited as {driver?: string | null}).driver = null;
    else delete edited.driver;
   }
   return edited;
  });
  // Every row back to its saved value drops the draft, so Save has nothing to post (as with the Workers CLI).
  if (next.length === original.length && next.every((row, at) => !rowEdited(row, original[at]))) setDrafts(current => omit(current, ["models.rubric"]));
  else set("models.rubric", next as SettingValue);
 };
 const list = view.models && !("error" in view.models) ? view.models : null;
 const models = list?.pi.models ?? null;
 const cliOf = (key: SettingKey): Cli | null => { const cli = valueOf(data, drafts, key); return cli === "pi" || cli === "claude" ? cli : null; };
 // Picking the saved CLI again drops the draft, so an unchanged switch never posts.
 const setCli = (key: SettingKey, cli: SettingValue) => setDrafts(current => cli === view_(key)?.value ? omit(current, [key]) : {...current, [key]: cli});
 const enabled = (valueOf(data, drafts, "workers.clis") ?? []) as string[];
 const setClis = (clis: string[]) => setDrafts(current => clis.join() === (view_("workers.clis")?.value as string[] | null)?.join() ? omit(current, ["workers.clis"]) : {...current, "workers.clis": clis});
 const rowCli = (row: RoutingRule): RowCli => { const offered = clisRunning(data, row, enabled); return {auto: offered[0], offered, enabled}; };
 const rowChoices = (row: RoutingRule): CliChoices => row.driver ? cliChoices(data, row.driver, THINKING, list) : autoChoices(data, enabled, rowCli(row).auto, THINKING, list);
 // The server's `strandedRows`: every rule once the set changes, else only the rules edited here.
 const strandedOf = (row: RoutingRule, index: number): string | null => {
  if (!("workers.clis" in drafts) && !rowEdited(row, original[index])) return null;
  if (row.driver) return enabled.includes(row.driver) ? null : `Pinned to ${CLI_LABEL[row.driver]}, which is unchecked: set it to Auto or check ${CLI_LABEL[row.driver]}`;
  return rowCli(row).auto ? null : `No checked worker CLI runs ${row.model}${row.thinking ? ` at thinking ${row.thinking}` : ""}: check one that does, or pick another model`;
 };
 const stranded = rows.map(strandedOf);
 const rowErrors = rows.map((row, index) => stranded[index] ?? cliError(rowChoices(row), row.model, row.thinking));
 const strandedNames = rows.filter((_, index) => stranded[index]).map(row => rowName(row.id));
 const needNew = rows.filter((_, index) => rowErrors[index] && !stranded[index]).map(row => rowName(row.id));
 const parentChoices = cliChoices(data, cliOf("models.parent_driver"), THINKING, list);
 const operatorChoices = cliChoices(data, cliOf("models.operator_driver"), THINKING, list);
 const choicesOf = (key: SettingKey): CliChoices | undefined => key === "models.parent" || key === "models.parent_thinking" ? parentChoices
  : key === "models.operator" || key === "models.operator_thinking" ? operatorChoices : undefined;
 const text = (key: SettingKey) => { const value = valueOf(data, drafts, key); return typeof value === "string" ? value : null; };
 const cliErrors: Partial<Record<SettingKey, string | null>> = {
  "models.parent": cliError(parentChoices, text("models.parent"), null),
  "models.parent_thinking": cliError(parentChoices, null, text("models.parent_thinking")),
  "models.operator": cliError(operatorChoices, text("models.operator"), null),
  "models.operator_thinking": cliError(operatorChoices, null, text("models.operator_thinking")),
 };
 const field = (key: SettingKey) => {
  const spec = fieldOf(data, key);
  // A server refusal (a bad Public URL) shows under its field too, beside the notice's list.
  const refused = view.notice?.kind === "error" ? view.notice.errors.find(error => error.includes(key)) ?? null : null;
  return spec && <Field key={key} field={spec} value={valueOf(data, drafts, key)} source={view_(key)?.source} error={cliErrors[key] ?? (key in drafts ? fieldError(spec, drafts[key]) ?? refused : null)} set={value => spec.type === "driver" ? setCli(key, value) : set(key, value)} disabled={editing} models={models} choices={choicesOf(key)}/>;
 };
 const invalid = (keys: SettingKey[]) => keys.some(key => { const spec = fieldOf(data, key); return !!cliErrors[key] || (!!spec && key in drafts && fieldError(spec, drafts[key]) !== null); });
 const daemonAbsent = status.snapshot.owners.find(owner => owner.owner === "daemon")?.state === "absent";
 const capacityAbsent = status.snapshot.owners.find(owner => owner.owner === "capacity")?.state === "absent";
 const boardsKeys: SettingKey[] = daemonAbsent ? ["boards.public_url"] : BOARDS;
 const savedPort = view_("boards.port")?.value, savedHost = String(view_("boards.host")?.value ?? "127.0.0.1");
 const savedBind = `${savedHost.includes(":") ? `[${savedHost}]` : savedHost}:${String(savedPort)}`;
 const savedIndex = `index ${view_("boards.index")?.value === true ? "on" : "off"}`;
 const boardsSaved = typeof savedPort === "number" ? `Set to ${savedBind}, ${savedIndex}` : "Off";
 const boardsLive = data.boards_listener ? boardsText(data.boards_listener) : "This dashboard runs no boards listener";
 const boardsReach = " on the boards port can read every board, with no login. Save?";
 // Only a move from this machine or a private network to every interface or a public address asks first.
 const boardsConfirm = (changes: Drafts): string | null => {
  const next = changes["boards.host"];
  const was = bindExposure(savedHost);
  if (typeof next !== "string" || was === "wildcard" || was === "public") return null;
  const reach = bindExposure(next);
  if (reach === "wildcard") {
   return `Boards will be reachable on all interfaces (${next}): anyone who can reach this machine${boardsReach}`;
  }
  return reach === "public"
   ? `Boards will be reachable on a public address (${next}): anyone who can reach it${boardsReach}`
   : null;
 };
 const modelsState = <ModelsState status={view.models} refresh={view.refreshModels} disabled={disabled}/>;
 const notice = view.notice;
 const recent = [...data.audit, ...(data.model_apply ?? [])].sort((a, b) => a.at.localeCompare(b.at)).slice(-5).reverse();
 return <div class="settings-screen">
  {header}
  {!data.writable || !view.token ? <p role="status" class="settings-readonly">Read only: {data.reason ?? "no operator session serves dashboard control; start it to change settings"}</p> : null}
  {notice && <div role={notice.kind === "ok" ? "status" : "alert"} class={`settings-notice settings-${notice.kind}`}><p>{notice.text}</p>{notice.errors.length > 0 && <ul>{notice.errors.map(error => <li key={error}>{error}</li>)}</ul>}</div>}
  <Section title="Model routing" help="First matching rule wins. The worker CLIs and each rule's model, fallbacks, thinking and CLI apply from the next job or review; role, scope and risk stay fixed." keys={ROUTING} drafts={drafts} setDrafts={setDrafts} view={view} restore={routingAbsent ? null : {keys: ROUTING}} restoreText="Restore the shipped model, fallbacks and thinking on every rubric row whose id matches, and only pi checked (every rule back to Auto)? Rows you added stay." disabled={disabled} invalid={needNew.length > 0 || strandedNames.length > 0} unsavedCount={rows.filter((row, index) => rowEdited(row, original[index])).length + ("workers.clis" in drafts ? 1 : 0)}>
   {routingAbsent ? <p class="settings-readonly">No data/routing.json: every worker route is refused until it exists.</p> : <>
    {modelsState}
    <WorkerClis field={fieldOf(data, "workers.clis")} value={enabled} saved={view_("workers.clis")} set={setClis} stranded={strandedNames} disabled={editing}/>
    {needNew.length > 0 && <p class="settings-warn settings-cli-block" role="alert">These rules need a new model, effort or CLI: {needNew.join(", ")}. Save stays off until each row is valid.</p>}
    <Rubric rows={rows} original={original} setRow={setRow} disabled={editing} models={models} choicesOf={rowChoices} cliOf={rowCli} errors={rowErrors}/>
    {data.reviewer_overrides?.length ? <div class="settings-warn settings-reviewer-overrides" role="status"><p>These reviewer models outrank the Reviews rule (clear one with cp_project or cp_mandate reviewer_model null):</p><ul>{data.reviewer_overrides.map(o => <li key={`${o.scope}:${o.id}`}>{o.scope} {o.id}: {o.model} instead of {o.outranks}</li>)}</ul></div> : null}
   </>}
  </Section>
  <Section title="Parent and operator models" help="Empty means unset. A model or thinking change switches the running session at its next idle point. The Parent CLI and Operator CLI apply only when that session restarts; nothing restarts on its own." keys={PEOPLE_MODELS} drafts={drafts} setDrafts={setDrafts} view={view} restore={{keys: PEOPLE_MODELS}} restoreText="Unset the parent and operator models and thinking, and put the parent and operator back on pi (from their next start)?" disabled={disabled} invalid={invalid(PEOPLE_MODELS)}>
   {modelsState}
   {PEOPLE_MODELS.map(field)}
   <ApplyStatus rows={data.model_apply ?? []}/>
   {view.restart && <div class="settings-restart"><p class="settings-meta" role="status">Parent CLI saved: the parent keeps its current CLI until it restarts. Restart it here once the fleet is drained.</p><ParentRestart status={view.control}/></div>}
   {view.operatorRestart && <div class="settings-restart"><p class="settings-meta" role="status">Operator CLI saved: this operator session keeps its current CLI until it restarts. Use Restart session once it is idle.</p>{shell.control && <RestartSession control={shell.control}/>}</div>}
  </Section>
  <Section title="Operator messages" help="How a dashboard message sent while the operator is mid-turn is delivered (data/operator.json busy_delivery)." keys={OPERATOR_MESSAGES} drafts={drafts} setDrafts={setDrafts} view={view} restore={{keys: OPERATOR_MESSAGES}} restoreText="Restore steer (a busy-time message joins the running turn)?" disabled={disabled} invalid={invalid(OPERATOR_MESSAGES)}>
   {OPERATOR_MESSAGES.map(field)}
  </Section>
  <Section title="Grant defaults" help="What a new grant starts with (data/mandate-defaults.json); grants already issued keep theirs." keys={GRANTS} drafts={drafts} setDrafts={setDrafts} view={view} restore={{section: "grants"}} restoreText="Restore every grant default?" disabled={disabled} invalid={invalid(GRANTS)}>
   {GRANTS.map(field)}
  </Section>
  <Section title="Job limits" help="What each new job may spend and how many workers run at once (data/budgets.json; the Claude CLI limit is data/native.json). A job past its budget asks you before it goes on. Changes apply from the next dispatch." keys={LIMITS} drafts={drafts} setDrafts={setDrafts} view={view} restore={{section: "budgets"}} restoreText="Restore the per-job budgets, the spawn cap and the Claude CLI limit (1) to their defaults?" disabled={disabled} invalid={invalid(LIMITS)}>
   {LIMITS.map(field)}
  </Section>
  <Section title="Job bounds" help="Hard limits per job, fixed when the job is dispatched (data/worker-bounds.json); a job that crosses one is stopped. A value here beats CP_JOB_WALL_CLOCK_SECONDS and CP_JOB_TOOL_CALL_CAP." keys={BOUNDS} drafts={drafts} setDrafts={setDrafts} view={view} restore={{keys: BOUNDS}} restoreText="Restore the job wall clock (5400 s) and tool-call cap (900)?" disabled={disabled} invalid={invalid(BOUNDS)}>
   {BOUNDS.map(field)}
  </Section>
  <Section title="Auto-compaction" help="A session compacts once its context reaches this many tokens. Parent and operator: from the next compaction check; a whole number of at least 1, and an invalid parent value turns parent auto-compaction off. Claude CLI workers: from the next worker start, no restart needed; running workers keep theirs." keys={COMPACTION} drafts={drafts} setDrafts={setDrafts} view={view} restore={{keys: COMPACTION}} restoreText="Restore the parent, operator and Claude CLI worker compaction thresholds to their defaults?" disabled={disabled} invalid={invalid(COMPACTION)}>
   {COMPACTION.flatMap(key => [field(key), <Effective key={`${key}-effective`} field={view_(key)}/>])}
  </Section>
  <Section title="Reviews" help="How long one review attempt may run (data/gate.json), and the optional cheap-voter checks run on a research report before its gate (data/quality.json). Applies from the next review or pipeline." keys={REVIEWS} drafts={drafts} setDrafts={setDrafts} view={view} restore={{section: "review"}} restoreText="Restore the review timeout and quality checks to their defaults?" disabled={disabled} invalid={invalid(REVIEWS)}>
   {REVIEWS.map(field)}
  </Section>
  <Section title="Provider quota" help="When a provider counts as nearly out of quota (data/capacity.json). Read at the next quota check." keys={QUOTA} drafts={drafts} setDrafts={setDrafts} view={view} restore={capacityAbsent ? null : {section: "capacity"}} restoreText="Restore the quota thresholds to their defaults?" disabled={disabled} invalid={invalid(QUOTA)}>
   {capacityAbsent
    ? <p class="settings-readonly">No data/capacity.json: quota reads are off. Configure the gateway first (cp-install --gateway-url).</p>
    : QUOTA.map(field)}
  </Section>
  <Section title="Automatic updates" help="Whether the daemon updates this home by itself, and how often it checks (data/update.json)." keys={UPDATES} drafts={drafts} setDrafts={setDrafts} view={view} restore={{section: "maintenance"}} restoreText="Restore automatic updates (on every 15 minutes on a cp-install home, otherwise off)?" disabled={disabled} invalid={invalid(UPDATES)}>
   {UPDATES.map(field)}
  </Section>
  <Section title="Dashboard address" help="Public URL applies to the next board or report link; the Host pin applies to the next dashboard request. Neither restarts anything." keys={VIEWER} drafts={drafts} setDrafts={setDrafts} view={view} restore={{keys: VIEWER}} restoreText="Unset the public URL and turn the Host pin off?" disabled={disabled}>
   {VIEWER.map(field)}
  </Section>
  <Section title="Boards" help={BOARDS_WARNING} keys={boardsKeys} drafts={drafts} setDrafts={setDrafts} view={view}
   restore={daemonAbsent ? {keys: boardsKeys} : {section: "boards"}}
   restoreText={daemonAbsent ? "Clear the boards public URL?"
    : "Turn the boards listener off and clear its address, index and public URL?"}
   disabled={disabled} invalid={invalid(BOARDS)} confirmSave={boardsConfirm}>
   <p class="settings-meta settings-boards-state" role="status">{boardsSaved} · {boardsLive}</p>
   {daemonAbsent && <p class="settings-readonly">
    No data/daemon.json: the port, address and index are set on a cp-install home; a hand-run cp-view reads
    CP_BOARDS_PORT, CP_BOARDS_HOST and CP_BOARDS_INDEX.
   </p>}
   {boardsKeys.map(field)}
  </Section>
  {children}
  <footer class="settings-audit"><h2>Recent changes</h2>{recent.length ? <ul>{recent.map((row, index) => <li key={`${row.at}-${index}`} class="job-meta">{auditLine(row)}</li>)}</ul> : <p class="job-meta">No settings change recorded</p>}</footer>
 </div>;
}
