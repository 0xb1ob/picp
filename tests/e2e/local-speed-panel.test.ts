import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { CommandPost } from "../../src/command-post.ts";
import { DEFAULT_BUDGET_CONFIG, LAYOUT, paths } from "../../src/contracts.ts";
import { readProc } from "../../src/local-host-sample.ts";
import { dispatchS29 } from "../harness/dispatch-s29.ts";
import { readRunEvents, readRunStatus, REPO_ROOT, routeNamed, waitFor, type ScriptStep } from "../harness/index.ts";

const DIR = join(REPO_ROOT, "docs", "observability");
interface Panel { title: string; description: string; targets: Array<{ expr: string }>; fieldConfig: { defaults: { links?: Array<{ url: string }> } };
	transformations?: Array<{ id: string; options: { sort?: Array<{ field: string }> } }> }
const DASHBOARD = JSON.parse(readFileSync(join(DIR, "local-worker-speed.json"), "utf8")) as { panels: Panel[]; templating: { list: Array<{ name: string }> } };
const SELECTOR = "{service_name=\"picp-local-timing\"}";
const COMPARISON = ["project_alias", "job_key", "observation_epoch", "workload_ordinal"];

type Labels = Record<string, string>;
interface Entry { line: string; labels: Labels; value?: number }

/** Top-level `|` stages of a LogQL pipeline; "quoted" or `backticked` text never splits. */
function stages(pipeline: string): string[] {
	const out: string[] = [];
	let current = "", quote = "";
	for (const ch of pipeline) {
		if (ch === quote) quote = "";
		else if (!quote && (ch === "\"" || ch === "`")) quote = ch;
		if (ch !== "|" || quote) current += ch;
		else {
			out.push(current.trim());
			current = "";
		}
	}
	return [...out, current.trim()];
}

/** One Go text/template expression of the subset `label_format` uses here: `and`, `eq`, `ne`, "strings", `.label`. */
function goExpr(src: string, labels: Labels): unknown {
	const words = src.match(/"(?:[^"\\]|\\.)*"|\(|\)|[^\s()]+/g) ?? [];
	let k = 0;
	const operand = (): unknown => {
		const word = words[k++] as string;
		if (word === "(") {
			const value = call();
			assert.equal(words[k++], ")");
			return value;
		}
		if (word.startsWith("\"")) return JSON.parse(word);
		// A missing label is Go's invalid value: equal to nothing, so `ne` is true and `eq` false.
		if (word.startsWith(".")) return labels[word.slice(1)];
		return assert.fail(`unsupported template operand ${word}`);
	};
	const call = (): unknown => {
		const fn = words[k] as string;
		if (!["and", "eq", "ne"].includes(fn)) return operand();
		k++;
		const args: unknown[] = [];
		while (k < words.length && words[k] !== ")") args.push(operand());
		if (fn === "and") return args.every((arg) => arg === true);
		const equal = args[0] !== undefined && args[0] === args[1];
		return fn === "eq" ? equal : !equal;
	};
	const value = call();
	assert.equal(k, words.length, `whole template expression consumed: ${src}`);
	return value;
}

/** Renders a template of text and `{{ if }}`/`{{ else }}`/`{{ end }}` actions; any other action fails the test. */
function render(template: string, labels: Labels): string {
	const parts = template.split(/(\{\{.*?\}\})/).filter(Boolean);
	let i = 0;
	const action = (part: string | undefined) => /^\{\{\s*(.*?)\s*\}\}$/.exec(part ?? "")?.[1];
	const block = (): string => {
		let out = "";
		for (let act = action(parts[i]); i < parts.length && act !== "else" && act !== "end"; act = action(parts[i])) {
			const cond = act === undefined ? undefined : /^if (.+)$/.exec(act)?.[1];
			if (act !== undefined && cond === undefined) assert.fail(`unsupported template action ${act}`);
			if (cond === undefined) out += parts[i++];
			else {
				i++;
				const yes = block();
				let no = "";
				if (action(parts[i]) === "else") {
					i++;
					no = block();
				}
				assert.equal(action(parts[i++]), "end");
				out += goExpr(cond, labels) === true ? yes : no;
			}
		}
		return out;
	};
	const out = block();
	assert.equal(i, parts.length, "every template action is balanced");
	return out;
}

/**
 * Runs the LogQL subset the dashboard uses (selector, explicit `json`, `=`/`!=` filters, `label_format`, `unwrap`)
 * over raw lines; a JSON null is an absent label, as in Loki. Any other stage fails the test.
 */
function evaluate(pipeline: string, lines: readonly string[]): Entry[] {
	const [selector, ...rest] = stages(pipeline);
	assert.equal(selector, SELECTOR, "the dashboard reads only the timing stream");
	let entries: Entry[] = lines.map((line) => ({ line, labels: {} }));
	for (const stage of rest) {
		const filter = /^(\w+)(!?=)"([^"]*)"$/.exec(stage), unwrap = /^unwrap (\w+)$/.exec(stage), format = /^label_format (\w+)=`([^`]*)`$/.exec(stage);
		if (stage.startsWith("json ")) {
			const fields = [...stage.slice(5).matchAll(/(\w+)="(\w+)(?:\[(\d+)\])?"/g)];
			assert.equal(fields.length, stage.split(",").length, `every json field is explicit: ${stage}`);
			for (const entry of entries) {
				let row: Record<string, unknown>;
				try { row = JSON.parse(entry.line) as Record<string, unknown>; } catch { entry.labels.__error__ = "JSONParserErr"; continue; }
				for (const [, label, key, index] of fields) {
					const value = index === undefined ? row[key as string] : (row[key as string] as unknown[] | null)?.[Number(index)];
					if (value !== null && value !== undefined) entry.labels[label as string] = String(value);
				}
			}
		} else if (filter) {
			const [, name, op, want] = filter as unknown as [string, string, string, string];
			entries = entries.filter((entry) => ((entry.labels[name] ?? "") === want) === (op === "="));
		} else if (format) {
			for (const entry of entries) entry.labels[format[1] as string] = render(format[2] as string, entry.labels);
		} else if (unwrap) {
			for (const entry of entries) {
				entry.value = Number(entry.labels[unwrap[1] as string] ?? Number.NaN);
				if (!Number.isFinite(entry.value)) entry.labels.__error__ = "SampleExtractionErr";
			}
		} else assert.fail(`unsupported LogQL stage in the dashboard: ${stage}`);
	}
	return entries;
}

/** Grafana's `${name:json}` interpolation of a single-value variable: a JSON string literal. */
const interpolate = (expr: string, vars: Labels) => expr.replace(/\$\{(\w+):json\}/g, (_, name: string) => JSON.stringify(vars[name] ?? ""));
const panel = (title: RegExp) => DASHBOARD.panels.find((p) => title.test(p.title)) as Panel;
const sortFields = (p: Panel) => (p.transformations?.find((tr) => tr.id === "sortBy")?.options.sort ?? []).map((s) => s.field);

/** The table query's rows with the panel's own sortBy applied (numeric when both values are numbers). */
function table(p: Panel, lines: readonly string[], vars: Labels = {}): Labels[] {
	const rows = evaluate(interpolate(p.targets[0]?.expr as string, vars), lines).map((entry) => entry.labels);
	const cmp = (a = "", b = "") => (a !== "" && b !== "" && !Number.isNaN(Number(a)) && !Number.isNaN(Number(b)) ? Number(a) - Number(b) : a.localeCompare(b));
	return rows.sort((a, b) => sortFields(p).reduce((order, field) => order || cmp(a[field], b[field]), 0));
}

/** Grouped samples of one summary target: a `sum by` count or a `quantile_over_time ... by`. */
function summary(expr: string, lines: readonly string[]): { by: string[]; groups: Map<string, number[]> } {
	const count = /^sum by \(([^)]*)\) \(count_over_time\((.*) \[\$__range\]\)\)$/.exec(expr);
	const quantile = /^quantile_over_time\([\d.]+, (.*) \[\$__range\]\) by \(([^)]*)\)$/.exec(expr);
	assert.ok(count || quantile, `unexpected summary shape: ${expr}`);
	const [pipeline, by] = count ? [count[2], count[1]] : [quantile?.[1], quantile?.[2]];
	const labels = (by as string).split(",").map((s) => s.trim());
	const groups = new Map<string, number[]>();
	for (const entry of evaluate(pipeline as string, lines)) {
		if (!count) assert.equal(entry.labels.__error__, undefined, "unwrap errors are filtered before the quantile");
		const key = labels.map((label) => entry.labels[label] ?? "").join("|");
		groups.set(key, [...(groups.get(key) ?? []), count ? 1 : (entry.value as number)]);
	}
	return { by: labels, groups };
}

const PACKAGE = JSON.stringify({ name: "demo", private: true, scripts: { "test:one": "node check.mjs" } });
const CHECK = "if (process.env.FAIL) process.exit(1);\n";
const psi = "some avg10=0.00 avg60=0.00 avg300=0.00 total=1000\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n";
const steadyPressure = (path: string) => (path.startsWith("/proc/pressure/") ? psi : readProc(path));

// Scenario (C1): Given real rows reusing ordinal 1 across targets, jobs and a revived epoch, one decoy per comparison
// field (an alias collision among them) and same-tuple censored rows, When the command table's row link selects
// (demo, J, E, 1), Then that same table shows only T's two returned rows in start order; a blank field keeps it in
// browse mode (every row), and the summary is labelled descriptive and groups different targets by family.
test("C1: the speed dashboard's command table matches only the exact four-field tuple, else browses; the summary stays descriptive", { timeout: 300_000 }, async (t) => {
	const b = await dispatchS29(t, { files: { "package.json": `${PACKAGE}\n`, "check.mjs": CHECK } });
	writeFileSync(join(b.home, LAYOUT.budgetsFile), JSON.stringify({ ...DEFAULT_BUDGET_CONFIG, spawn_cap: 10 }));
	writeFileSync(join(b.home, LAYOUT.data, "local-timing.json"), JSON.stringify({ enabled: true, projects: { demo: "demo" } }));
	const parentEnv = { ...process.env, ...b.agent.env };
	const first = b.ownPost(new CommandPost({ home: b.home, packageRoot: REPO_ROOT, parentEnv, localTiming: { readProc: steadyPressure } }));
	const bash = (command: string): ScriptStep => ({ kind: "tool_calls", calls: [{ name: "bash", args: { command } }] });
	const report = (id: string): ScriptStep[] => [{ kind: "tool_calls", calls: [{ name: "report_result", args: { job_id: id, kind: "ship", status: "blocked", summary: "Panel fixture.", blockers: ["the e2e case ends here"] } }] }, { kind: "text", text: "reported" }];
	const T = "target-tee.test.ts", U = "target-you.test.ts";
	const status = (id: string, what: string, done: (s: ReturnType<typeof readRunStatus>) => boolean) => waitFor(() => readRunStatus(b.home, id), done, { timeoutMs: 90_000, what });
	const start = async (title: string, steps: (id: string) => ScriptStep[]) => {
		const job = await b.ledger.create({ title, project: "demo", delivery: "local", kind: "ship" });
		const model = b.provider.addScript(title, steps(job.id));
		b.agent.writeModels(b.provider);
		routeNamed(b.home, [model]);
		assert.equal((await first.dispatch({ jobId: job.id, task: "Run the fixture checks.", model, fetch: false })).state, "dispatched");
		return job.id;
	};
	const bashEnds = (id: string) => (existsSync(join(b.home, paths.eventsFile(id))) ? readRunEvents(b.home, id) : [])
		.filter((e) => e.type === "tool_execution_end" && (e.payload as { toolName?: string }).toolName === "bash").map((e) => e.payload as { isError?: boolean });

	const j = await start("panel-j", (id) => [bash(`npm run test:one -- ${T}`), bash(`npm run test:one -- ${U}`), bash(`npm run test:one -- ${T}`),
		bash(`FAIL=1 npm run test:one -- ${T}`), bash(`npm run test:one -- ${T} && echo checked`), ...report(id),
		bash(`npm run test:one -- ${T}`), ...report(id)]);
	await waitFor(() => bashEnds(j), (ends) => ends.length === 5, { timeoutMs: 90_000, what: "J's five calls ended" });
	await status(j, "J settled after its first report", (s) => s.reported && s.phase === "idle");
	assert.equal(bashEnds(j)[3]?.isError, true, "the FAIL=1 call is a tool error");
	const k = await start("panel-k", (id) => [bash(`npm run test:one -- ${U}`), ...report(id)]);
	await status(k, "K settled after its report", (s) => s.reported && s.phase === "idle");
	// A restarted parent has a fresh identity map; this one cannot read CPU pressure, so that reading is null.
	await first.shutdown();
	const noCpuPressure = (path: string) => (path === "/proc/pressure/cpu" ? undefined : steadyPressure(path));
	const second = b.ownPost(new CommandPost({ home: b.home, packageRoot: REPO_ROOT, parentEnv, holdsParentLock: () => true, localTiming: { readProc: noCpuPressure } }));
	await second.revive(j);
	await second.send({ jobId: j, message: "Continue." });
	await waitFor(() => readRunEvents(b.home, j), (seen) => seen.filter((e) => e.type === "envelope_received").length === 2, { timeoutMs: 90_000, what: "J's revived report" });
	await status(j, "J idle after its revived report", (s) => s.phase === "idle");

	const file = join(b.home, LAYOUT.state, "local-timing", "commands.jsonl");
	const lines = readFileSync(file, "utf8").trim().split("\n");
	const rows = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
	const key = (id: string) => createHash("sha256").update(id).digest("hex").slice(0, 16);
	const commands = (id: string) => rows.filter((row) => row.kind === "command" && row.job_key === key(id));
	const shape = (row: Record<string, unknown>) => [row.family, row.workload_ordinal, row.workload, row.outcome, row.generation];
	const [jRows, kRows] = [commands(j), commands(k)];
	assert.deepEqual(jRows.map(shape), [["test:one", 1, "first", "returned", 1], ["test:one", 2, "first", "returned", 1], ["test:one", 1, "repeat", "returned", 1],
		["test:one", 1, "repeat", "tool_error", 1], ["unresolved", null, "unknown", "returned", 1], ["test:one", 1, "unknown", "returned", 2]]);
	assert.deepEqual(kRows.map(shape), [["test:one", 1, "first", "returned", 1]]);
	const epochE = jRows[0]?.observation_epoch as string, epoch2 = jRows[5]?.observation_epoch as string;
	assert.ok(jRows.slice(0, 5).every((row) => row.observation_epoch === epochE) && epoch2 !== epochE, "the revived worker starts a new epoch");
	assert.deepEqual([jRows[5]?.cpu_psi_pct, jRows[5]?.pressure_band, (jRows[5]?.missing as string[]).includes("cpu_psi")], [null, null, true]);
	assert.ok(jRows.slice(0, 5).every((row) => row.pressure_band === "<10"));
	assert.ok(rows.some((row) => row.kind === "setup"));
	for (const leak of [T, U, "npm run", "FAIL=1", "checked", j, k, b.home]) assert.ok(!lines.join("\n").includes(leak), `a row leaks ${leak}`);

	// One decoy per comparison field, each a copy of J's first T row with that field alone changed.
	const t1 = jRows[0] as Record<string, unknown>;
	const decoys = { project_alias: "demo-collision", job_key: key(k), observation_epoch: epoch2, workload_ordinal: 2 };
	const decoyLines = Object.entries(decoys).map(([field, value]) => JSON.stringify({ ...t1, [field]: value, seq_start: 9000 }));
	const nullOrdinal = JSON.stringify({ ...t1, workload_ordinal: null, seq_start: 9001 });
	const censored = [JSON.stringify({ ...t1, outcome: "background", seq_start: 9002 }),
		JSON.stringify({ ...t1, outcome: "incomplete", end: null, elapsed_ms: null, seq_end: null, seq_start: 9003 })];
	const input = [...lines, ...decoyLines, nullOrdinal, ...censored];

	const commandsPanel = panel(/^Commands and setup/);
	assert.equal(DASHBOARD.panels.filter((p) => p.targets.some((target) => target.expr.includes("job_key:json"))).length, 1, "one command table holds both modes");
	assert.deepEqual(DASHBOARD.templating.list.map((v) => v.name).sort(), [...COMPARISON].sort());
	const url = commandsPanel.fieldConfig.defaults.links?.[0]?.url as string;
	assert.ok(url.startsWith("/d/picp-local-worker-speed/"), "the link reloads this dashboard, so the same table switches mode");
	const linkVars = [...url.matchAll(/var-(\w+)=\$\{__data\.fields\.(\w+)\}/g)].map(([, name, field]) => [name, field]);
	assert.deepEqual(linkVars, COMPARISON.map((name) => [name, name]), "the row link sets all four fields together, each from itself");
	assert.equal((url.match(/var-/g) ?? []).length, 4);
	const expr = commandsPanel.targets[0]?.expr as string;
	assert.ok(!/=~|!~|\.\*/.test(expr), "no wildcard or regex matching");
	for (const field of COMPARISON) assert.ok(expr.includes(`(ne \${${field}:json} "")`) && expr.includes(`(eq .${field} \${${field}:json})`), `${field} is guarded and exact`);
	assert.deepEqual(sortFields(commandsPanel), ["start", "seq_start"]);

	const view = (vars: Labels = {}) => table(commandsPanel, input, vars);
	const browsed = view();
	assert.equal(browsed.length, input.length, "browse keeps every row");
	assert.ok(browsed.every((row) => row.cp_view === "browse"));
	for (const want of [{ kind: "setup" }, { outcome: "tool_error" }, { family: "unresolved" }, { outcome: "background" }, { outcome: "incomplete" }]) {
		assert.ok(browsed.some((row) => Object.entries(want).every(([field, value]) => row[field] === value)), `browse shows ${JSON.stringify(want)}`);
	}
	const click = (row: Labels | undefined) => Object.fromEntries(linkVars.map(([name, field]) => [name, row?.[field as string] ?? ""]));
	const selected = click(browsed.find((row) => row.job_key === key(j) && row.seq_start === String(t1.seq_start)));
	assert.deepEqual(selected, { project_alias: "demo", job_key: key(j), observation_epoch: epochE, workload_ordinal: "1" });
	const hit = view(selected);
	assert.deepEqual(hit.map((row) => [row.seq_start, row.start]), [jRows[0], jRows[2]].map((row) => [String(row?.seq_start), row?.start]),
		"only T's two returned rows, in order: no error, censored, decoy, other job, epoch or alias row");
	assert.ok(hit.every((row) => row.cp_view === "matched"));
	for (const line of decoyLines) {
		const own = view(click(table(commandsPanel, [line])[0]));
		assert.ok(own.some((row) => row.seq_start === "9000") && own.every((row) => row.cp_view === "matched"), `a decoy is matchable on its own tuple: ${line.slice(0, 80)}`);
	}
	const isBrowse = (shown: Labels[]) => shown.length === input.length && shown.every((row) => row.cp_view === "browse");
	for (const field of COMPARISON) assert.ok(isBrowse(view({ ...selected, [field]: "" })), `a selection without ${field} stays in browse mode`);
	assert.ok(isBrowse(view(click(table(commandsPanel, [nullOrdinal])[0]))), "a null-ordinal row's link stays in browse mode");
	assert.ok(isBrowse(view(click(browsed.find((row) => row.family === "unresolved")))));

	const summaryPanel = panel(/^Descriptive only: mixed targets/);
	assert.match(summaryPanel.description, /^Descriptive only: mixed targets\./);
	assert.match(summaryPanel.description, /not a matched comparison, cache speedup or causal estimate/);
	const summaryInput = [...lines, decoyLines[0] as string];
	const results = summaryPanel.targets.map((target) => summary(target.expr, summaryInput));
	for (const target of summaryPanel.targets) for (const field of COMPARISON.slice(1)) assert.ok(!target.expr.includes(field), `the summary never extracts ${field}`);
	for (const result of results) {
		assert.deepEqual(result.by, ["project_alias", "family", "pressure_band"]);
		assert.deepEqual([...result.groups.keys()].sort(), ["demo-collision|test:one|<10", "demo|test:one|<10", "demo|unresolved|<10"]);
	}
	// T, U and T from J plus U from K: different targets share one descriptive n; errors and null bands stay out.
	assert.equal(results[0]?.groups.get("demo|test:one|<10")?.length, 4);
	assert.deepEqual(results[1]?.groups.get("demo|test:one|<10")?.sort((a, b) => a - b),
		[jRows[0], jRows[1], jRows[2], kRows[0]].map((row) => row?.elapsed_ms as number).sort((a, b) => a - b));

	// The collector example tails only the sanitized file under the same stream label, with no secrets or row labels.
	const alloy = readFileSync(join(DIR, "local-worker-speed.alloy"), "utf8");
	assert.deepEqual([...alloy.matchAll(/__path__\s*=\s*"([^"]*)"/g)].map((m) => m[1]?.endsWith("/.pi-command-post/state/local-timing/commands.jsonl")), [true]);
	assert.match(alloy, /service_name\s*=\s*"picp-local-timing"/);
	assert.match(alloy, /stage\.json \{\s*expressions = \{ start = "" \}\s*\}\s*stage\.timestamp \{\s*source = "start"/, "rows keep their own start time");
	for (const banned of [/\*/, /events\.jsonl/, /sessions/, /^\s*(job|job_key|seq\w*)\s*=/m, /password|token|bearer|basic_auth|api_key/i, /https?:\/\//]) {
		assert.doesNotMatch(alloy.replace(/^\s*\/\/.*$/gm, ""), banned);
	}
});
