/**
 * Stand-in `codex` CLI for hosts without one: `--version`, `login status` and an `app-server` speaking the C0 subset of
 * the 0.170.0 wire. `FAKE_CODEX_SCRIPT` (JSON `{knobs, turns}`) plays the model; `FAKE_CODEX_STATE` holds threads and
 * logs (argv and env key names, never values). A failed hook fails open here, the worst case the CLI docs leave open;
 * under picp's `-c default_permissions` profile a lexical stand-in for the kernel refuses paths outside its roots and
 * (C7a) writes under no `write` entry, the longest entry winning, and every git write (C7 probe PC). A tool argument
 * `"{{HEAD}}"` is the worktree's HEAD at the call (C7b).
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { crc32, deflateSync } from "node:zlib";

type HookMode = "run" | "skip" | "kill" | "stall" | "unlink";
type Step =
	| { kind: "shell"; command: string; hook?: HookMode; background?: boolean; workdir?: string }
	| { kind: "tool"; tool: string; arguments: unknown; hook?: HookMode }
	| { kind: "patch"; path: string; content?: string; hook?: HookMode }
	| { kind: "subagent"; command: string; hook?: HookMode }
	| { kind: "message"; text: string }
	| { kind: "hold"; marker: string; forMs?: number }
	/** `account/rateLimits/updated` with this snapshot; no usage. */
	| { kind: "rateLimits"; rateLimits: unknown }
	/** Ends the turn `failed` after an `error` notification; no usage for the step. */
	| { kind: "fail"; errorInfo?: unknown; message?: string }
	/** C5 (M10 order): hook `mcp__<server>__<tool>`, `inProgress`, the prompt-mode approval, then `tools/call`. */
	| { kind: "mcp"; server: string; tool: string; arguments?: unknown; hook?: HookMode }
	/** C5 (M7, R3): hook `read_mcp_resource`, no approval, then the server's `resources/read`. */
	| { kind: "resource"; server: string; uri: string; hook?: HookMode }
	/** The built-in image tool: a tiny synthetic PNG (`bad`: a broken CRC, `apng`: animated) under
	 * `$CODEX_HOME/generated_images/<thread>/` (`outside`: beside the state), then its `imageGeneration` item. */
	| { kind: "image"; bytes?: "png" | "bad" | "apng"; status?: string; path?: "outside" };
interface Knobs {
	version?: string;
	loginStatus?: number;
	trust?: "ignore";
	/** `lie` answers `terminated: true` and kills nothing, as 0.170.0 did for an interrupted sandboxed command. */
	terminate?: "noop" | "lie";
	/** `omit` lists background terminals with no `osPid`, as the real CLI does. */
	osPid?: "omit";
	/** `fail`: the stub systemd-run cannot reach a user manager (tests/fixtures/fake-systemd-run.ts). */
	containment?: "fail";
	usage?: boolean;
	account?: "none";
	extraHooks?: number;
	extraMcpServers?: number;
	extraSkills?: number;
	/** The user-scope name of every extra skill, instead of `stray-skill-<i>`. */
	strayUserSkillName?: string;
	/** `system`-scope skills `skills/list` names, as the CLI's bundled ones. */
	systemSkills?: string[];
	instructionSources?: number;
	/** First words that run with no approval request, as a user allow rule makes the real CLI do (C1 probe E11). */
	autoApprove?: string[];
	/** Overrides of `experimentalFeature/list` after the argv `--enable`/`--disable` flags. */
	features?: Record<string, boolean>;
	/** What `config/read` reports for `web_search` instead of the `-c` value. */
	webSearch?: string;
	/** `extraRoot`: the thread read-back lists one writable root picp did not pass; `dropEntry`: `config/read` omits
	 * the profile's last filesystem entry (C7a). */
	profileReadback?: "extraRoot" | "dropEntry";
	/** A model round trip before each step after the first; the real CLI waits on the provider there. */
	modelMs?: number;
	/** `unasked`: a patch applies with no approval request, a CLI that bypasses picp's decline. */
	patchApply?: "unasked";
	/** `refuse`: every `turn/steer` answers -32600, as the CLI does for a turn it no longer runs; `error`: an ordinary
	 * -32603 internal error instead, which picp must fail on without queuing. */
	steer?: "refuse" | "error";
	/** Servers a thread-scoped `mcpServerStatus/list` names beside the ones its config passed. */
	extraThreadMcpServers?: number;
	/** `skip`: an MCP tool call runs with no approval request even in prompt mode, a CLI that bypasses picp. */
	mcpApproval?: "skip";
	/** `keep`: the shell stays offered though `shell_tool` reads back off, a CLI that ignores picp's flag (C6). */
	shellTool?: "keep";
}
interface Script { knobs?: Knobs; turns?: Step[][] }
interface Totals { inputTokens: number; cachedInputTokens: number; cacheWriteInputTokens: number; outputTokens: number; reasoningOutputTokens: number; totalTokens: number }

const STATE = process.env.FAKE_CODEX_STATE ?? "";
const script = JSON.parse(readFileSync(process.env.FAKE_CODEX_SCRIPT ?? "", "utf8")) as Script;
const knobs = script.knobs ?? {};
const FLOOR = "0.170.0";
const STEP_USAGE: Totals = { inputTokens: 100, cachedInputTokens: 40, cacheWriteInputTokens: 0, outputTokens: 10, reasoningOutputTokens: 5, totalTokens: 110 };
const HOOK_KEY = "/<session-flags>/config.toml:pre_tool_use:0:0";

const log = (file: string, entry: unknown) => {
	mkdirSync(STATE, { recursive: true });
	appendFileSync(join(STATE, file), `${JSON.stringify(entry)}\n`);
};
const argv = process.argv.slice(2);
log("spawns.jsonl", { pid: process.pid, argv, env: Object.keys(process.env).sort() });

if (argv[0] === "--version") {
	process.stdout.write(`codex-cli ${knobs.version ?? FLOOR}\n`);
	process.exit(0);
}
if (argv[0] === "login" && argv[1] === "status") process.exit(knobs.loginStatus ?? 0);
if (argv[0] !== "app-server") {
	process.stderr.write(`fake codex: unsupported ${argv.join(" ")}\n`);
	process.exit(64);
}

const configs = argv.flatMap((arg, i) => (argv[i - 1] === "-c" ? [arg] : []));
const hookFlag = configs.find((c) => c.startsWith("hooks.PreToolUse="));
const hookCommand = hookFlag === undefined ? undefined : (JSON.parse(/command=("(?:[^"\\]|\\.)*")/.exec(hookFlag)?.[1] ?? '""') as string);
const hookTimeoutSec = Number(/timeout=(\d+)/.exec(hookFlag ?? "")?.[1] ?? 600);
const hookHash = `sha256:${createHash("sha256").update(`${hookCommand}\n${hookTimeoutSec}`).digest("hex")}`;
const trustFlag = /^hooks\.state=\{("(?:[^"\\]|\\.)*")=\{trusted_hash=("(?:[^"\\]|\\.)*")\}\}$/.exec(configs.find((c) => c.startsWith("hooks.state=")) ?? "");
const trusted = knobs.trust !== "ignore" && trustFlag !== null && JSON.parse(trustFlag[1] as string) === HOOK_KEY && JSON.parse(trustFlag[2] as string) === hookHash;

const FEATURES: Record<string, boolean> = {
	apps: true, plugins: true, multi_agent: true, image_generation: true, memories: true, view_image: true, goals: true, sleep_tool: true,
	unified_exec_tty: true, hooks: true, skip_host_skill_discovery: false, tool_call_mcp_elicitation: true, shell_tool: true,
};
argv.forEach((arg, i) => {
	if ((arg === "--enable" || arg === "--disable") && argv[i + 1] !== undefined) FEATURES[argv[i + 1] as string] = arg === "--enable";
});
Object.assign(FEATURES, knobs.features ?? {});
const webSearchFlag = /^web_search="([^"]*)"$/.exec(configs.find((c) => c.startsWith("web_search=")) ?? "")?.[1];
const profileId = /^default_permissions="([^"]*)"$/.exec(configs.find((c) => c.startsWith("default_permissions=")) ?? "")?.[1];
const profileFlag = configs.find((c) => profileId !== undefined && c.startsWith(`permissions.${profileId}=`)) ?? "";
const profileRoots = [...profileFlag.matchAll(/("(?:[^"\\]|\\.)*")=("read"|"write"|"deny")/g)].map((m) => ({ path: JSON.parse(m[1] as string) as string, mode: JSON.parse(m[2] as string) as string }));
const MINIMAL = ["/usr", "/bin", "/sbin", "/lib", "/lib64", "/etc", "/dev"];
const roots = profileRoots.filter((root) => root.mode !== "deny").flatMap((root) => (root.path === ":minimal" ? MINIMAL : [root.path]));
/** 0.170.0 runs a rule-approved command unsandboxed unless the profile holds a deny entry (C1a probe). */
const ruleKeepsSandbox = profileRoots.some((root) => root.mode === "deny");
const inProfile = (path: string) => roots.some((root) => resolve(path) === root || resolve(path).startsWith(`${root}${sep}`));
/** The longest profile entry holding `path` decides its mode (`:minimal` stands for the system dirs). */
const modeOf = (path: string): string => {
	const entries = profileRoots.flatMap((root) => (root.path === ":minimal" ? MINIMAL.map((dir) => ({ path: dir, mode: root.mode })) : [root]));
	const hit = entries.filter((root) => resolve(path) === root.path || resolve(path).startsWith(root.path === sep ? sep : `${root.path}${sep}`))
		.sort((a, b) => b.path.length - a.path.length)[0];
	return hit?.mode ?? "deny";
};
const WRITERS = new Set(["touch", "mkdir", "rm", "mv", "cp", "tee", "ln"]);
const GIT_WRITES = /^git\s+(?:add|commit|merge|stash|reset|restore|checkout|rm|mv|tag|am|apply|cherry-pick|revert|rebase|config\s+(?!--get|--list|-l\b))/;
const unquote = (word: string): string => word.replace(/^(['"])(.*)\1$/, "$2");
/** A command's literal write targets: each redirect target, and the operands of a writing command. */
function writeTargets(command: string): string[] {
	const out = [...command.matchAll(/>>?\s*("[^"]*"|'[^']*'|[^\s;|&<>()]+)/g)].map((m) => unquote(m[1] as string)).filter((word) => !word.startsWith("&"));
	for (const part of command.split(/&&|\|\||[;|\n]/)) {
		const [name, ...args] = part.trim().split(/\s+/);
		if (name !== undefined && WRITERS.has(name)) out.push(...args.filter((arg) => !arg.startsWith("-") && !arg.startsWith(">")).map(unquote));
	}
	return out.filter((path) => !["/dev/null", "/dev/stdout", "/dev/stderr"].includes(path));
}
/** The lexical stand-in for the kernel: a path or workdir outside the profile's roots is denied, and a write under no
 * `write` entry or a git write is answered "Read-only file system". */
const kernelDenies = (command: string, cwd: string): string | undefined => {
	if (profileId === undefined) return undefined;
	const outside = [cwd, ...(command.match(/(?<![\w.-])\/[^\s'";|&<>()]*/g) ?? [])].find((path) => !inProfile(path));
	if (outside !== undefined) return `${outside}: Permission denied`;
	if (GIT_WRITES.test(command.trim())) return "fatal: Unable to create '.git/index.lock': Read-only file system";
	const target = writeTargets(command).find((path) => modeOf(resolve(cwd, path)) !== "write");
	return target === undefined ? undefined : `${target}: Read-only file system`;
};
/** M12: `inherit="core"` keeps core names only; `"all"` the whole env minus `exclude`; no flag, the whole env. */
const inherit = /^shell_environment_policy\.inherit="(\w+)"$/.exec(configs.find((c) => c.startsWith("shell_environment_policy.inherit=")) ?? "")?.[1];
const excludes = (JSON.parse(configs.find((c) => c.startsWith("shell_environment_policy.exclude="))?.slice(33) ?? "[]") as string[]).map((glob) => new RegExp(`^${glob.replace(/\*/g, ".*")}$`));
const CORE_ENV = /^(?:HOME|LOGNAME|PATH|SHELL|USER|TMPDIR|LANG|LC_\w+|PAGER|GIT_PAGER|GH_PAGER|TERM)$/;
const shellEnv = (): NodeJS.ProcessEnv => Object.fromEntries(Object.entries(process.env).filter(([key]) =>
	inherit === "core" ? CORE_ENV.test(key) : inherit === "all" ? !excludes.some((glob) => glob.test(key)) : true));
const MCP_FIELDS = ["command", "args", "env", "cwd", "url", "http_headers", "default_tools_approval_mode"];
type McpEntry = { command?: string; args?: string[]; env?: Record<string, string>; cwd?: string; default_tools_approval_mode?: string };
/** M9/M13: a thread's servers are its config's `mcp_servers.<name>` entries; an unknown field fails by name. */
function threadMcp(config: unknown): Record<string, McpEntry> {
	const servers: Record<string, McpEntry> = {};
	for (const [key, value] of Object.entries((config ?? {}) as Record<string, unknown>)) {
		const name = /^mcp_servers\.(.+)$/.exec(key)?.[1];
		if (name === undefined) continue;
		const bad = Object.keys(value as object).find((field) => !MCP_FIELDS.includes(field));
		if (bad !== undefined) throw Object.assign(new Error(`unknown configuration field \`mcp_servers.${name}.${bad}\``), { code: -32600 });
		servers[name] = value as McpEntry;
	}
	return servers;
}

process.on("SIGTERM", () => process.exit(0));

const write = (message: unknown) => process.stdout.write(`${JSON.stringify(message)}\n`);
const notify = (method: string, params: unknown) => write({ method, params });
const pending = new Map<number, (result: unknown) => void>();
let serverIds = 0;
function ask(method: string, params: unknown): Promise<unknown> {
	const id = ++serverIds + 100_000;
	return new Promise((done) => {
		pending.set(id, done);
		write({ id, method, params });
	});
}

interface Thread { id: string; total: Totals; lastTurnId?: string; cwd: string; policy: string; replay: boolean; mcp: Record<string, McpEntry> }
let thread: Thread | undefined;
let interrupted = false;
let liveTurn: string | undefined;
let wakeHold: () => void = () => {};
let counter = 0;
const terminals = new Map<string, { pid: number; command: string; itemId: string }>();
const threadFile = (id: string) => join(STATE, "threads", `${id}.json`);
const save = (t: Thread) => {
	mkdirSync(join(STATE, "threads"), { recursive: true });
	writeFileSync(threadFile(t.id), JSON.stringify({ total: t.total, lastTurnId: t.lastTurnId }));
};
const zero = (): Totals => ({ inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 });

function nextTurn(): Step[] {
	const file = join(STATE, "cursor.json");
	const cursor = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as number) : 0;
	writeFileSync(file, JSON.stringify(cursor + 1));
	return script.turns?.[cursor] ?? [];
}

const realOrSame = (path: string): string => {
	try {
		return realpathSync(path);
	} catch {
		return resolve(path);
	}
};

function threadResponse(t: Thread, params: Record<string, unknown>) {
	const mode = String(params.sandbox ?? "read-only");
	// C7 probe PA: the read-back never lists the cwd, even when the profile writes it (picp_implementer).
	const cwd = realOrSame(t.cwd);
	const writable = [...profileRoots.filter((root) => root.mode === "write" && root.path !== cwd).map((root) => root.path), ...(knobs.profileReadback === "extraRoot" ? ["/"] : [])];
	return {
		thread: { id: t.id }, approvalPolicy: t.policy, approvalsReviewer: "user", cwd: t.cwd, model: params.model ?? "gpt-picp-fake",
		sandbox: profileId !== undefined
			? { type: "workspaceWrite", writableRoots: writable, networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: true }
			: { type: mode === "read-only" ? "readOnly" : mode === "workspace-write" ? "workspaceWrite" : "dangerFullAccess" },
		activePermissionProfile: profileId === undefined ? null : { id: profileId, extends: null },
		instructionSources: Array.from({ length: knobs.instructionSources ?? 0 }, (_, i) => `${t.cwd}/AGENTS-${i}.md`),
	};
}

async function handle(method: string, params: Record<string, unknown>): Promise<unknown> {
	if (method === "initialize") return { userAgent: `picp-fake/${knobs.version ?? FLOOR}`, codexHome: process.env.CODEX_HOME ?? "", platformFamily: "unix", platformOs: "linux" };
	if (method === "account/read") {
		return { account: knobs.account === "none" ? null : { type: "chatgpt", email: null, planType: "plus" }, requiresOpenaiAuth: true };
	}
	if (method === "hooks/list") {
		const ours = hookCommand === undefined ? [] : [{
			key: HOOK_KEY, currentHash: hookHash, eventName: "preToolUse", source: "sessionFlags", trustStatus: trusted ? "trusted" : "untrusted",
			enabled: true, isManaged: false, timeoutSec: hookTimeoutSec, handlerType: "command", command: hookCommand, displayOrder: 0,
		}];
		const extra = Array.from({ length: knobs.extraHooks ?? 0 }, (_, i) => ({
			key: `/stray/hooks.json:pre_tool_use:${i}:0`, currentHash: "sha256:stray", eventName: "preToolUse", source: "user", trustStatus: "trusted",
			enabled: true, isManaged: false, timeoutSec: 600, handlerType: "command", command: "stray-hook-command", displayOrder: i + 1,
		}));
		return { data: [{ cwd: process.cwd(), hooks: [...ours, ...extra], errors: [], warnings: [] }] };
	}
	if (method === "mcpServerStatus/list" && params.threadId !== undefined) {
		const names = [...Object.keys(thread?.id === params.threadId ? thread.mcp : {}), ...Array.from({ length: knobs.extraThreadMcpServers ?? 0 }, (_, i) => `stray-thread-mcp-${i}`)];
		return { data: names.map((name) => ({ name, tools: {}, resources: [], resourceTemplates: [], authStatus: "unsupported" })) };
	}
	if (method === "mcpServerStatus/list") return { data: Array.from({ length: knobs.extraMcpServers ?? 0 }, (_, i) => ({ name: `stray-mcp-${i}`, tools: {}, resources: [], resourceTemplates: [], authStatus: "unsupported" })) };
	if (method === "skills/list") {
		const skills = [
			...(knobs.systemSkills ?? []).map((name) => ({ name, scope: "system", enabled: true, description: "", path: `/system/${name}` })),
			...Array.from({ length: knobs.extraSkills ?? 0 }, (_, i) => ({ name: knobs.strayUserSkillName ?? `stray-skill-${i}`, scope: "user", enabled: true, description: "", path: "/stray" })),
		];
		return { data: [{ cwd: process.cwd(), skills, errors: [] }] };
	}
	if (method === "experimentalFeature/list") {
		const all = Object.entries(FEATURES).map(([name, enabled]) => ({ name, enabled, defaultEnabled: true, stage: "stable" }));
		const at = Number(params.cursor ?? 0);
		const next = at + 4 < all.length ? String(at + 4) : null;
		return { data: all.slice(at, at + 4), nextCursor: next };
	}
	if (method === "config/read") {
		const value = knobs.webSearch ?? webSearchFlag ?? null;
		const flagged = { name: { type: "sessionFlags" }, version: "1" };
		const origins: Record<string, unknown> = webSearchFlag === undefined ? {} : { web_search: flagged };
		if (profileId === undefined) return { config: { web_search: value }, origins };
		const entries = knobs.profileReadback === "dropEntry" ? profileRoots.slice(0, -1) : profileRoots;
		for (const root of entries) origins[`permissions.${profileId}.filesystem.${root.path}`] = flagged;
		origins.default_permissions = flagged;
		const filesystem = { glob_scan_max_depth: null, ...Object.fromEntries(entries.map((root) => [root.path, root.mode])) };
		const permissions = { [profileId]: { description: null, extends: null, workspace_roots: null, filesystem, network: null } };
		return { config: { web_search: value, permissions, default_permissions: profileId }, origins };
	}
	if (method === "thread/start") {
		const mcp = threadMcp(params.config);
		thread = { id: `thr_${process.pid}_${Date.now()}`, total: zero(), cwd: String(params.cwd), policy: String(params.approvalPolicy), replay: false, mcp };
		const dynamicTools = ((params.dynamicTools ?? []) as Array<{ name?: string }>).map((tool) => String(tool.name)).sort();
		log("threads.jsonl", { method, mcpServers: Object.keys(mcp), developerInstructions: params.developerInstructions ?? null, dynamicTools });
		save(thread);
		return threadResponse(thread, params);
	}
	if (method === "thread/resume") {
		const id = String(params.threadId);
		const stored = JSON.parse(readFileSync(threadFile(id), "utf8")) as { total: Totals; lastTurnId?: string };
		const mcp = threadMcp(params.config);
		thread = { id, total: stored.total, lastTurnId: stored.lastTurnId, cwd: String(params.cwd), policy: String(params.approvalPolicy), replay: true, mcp };
		log("threads.jsonl", { method, mcpServers: Object.keys(mcp), developerInstructions: params.developerInstructions ?? null });
		return threadResponse(thread, params);
	}
	if (method === "thread/delete") {
		rmSync(threadFile(String(params.threadId)), { force: true });
		return {};
	}
	if (method === "turn/start") {
		const id = `turn_${process.pid}_${++counter}`;
		log("prompts.jsonl", { method, threadId: thread?.id, turnId: id, text: textOf(params.input) });
		liveTurn = id;
		setImmediate(() => void runTurn(id, nextTurn()));
		return { turn: { id, status: "inProgress", items: [] } };
	}
	if (method === "turn/steer") {
		const expected = String(params.expectedTurnId ?? "");
		if (knobs.steer === "error") throw Object.assign(new Error("fake codex: steer failed internally"), { code: -32603 });
		if (knobs.steer === "refuse" || liveTurn === undefined) throw Object.assign(new Error("no active turn to steer"), { code: -32600 });
		if (expected !== liveTurn) throw Object.assign(new Error(`expected active turn id ${expected} but found ${liveTurn}`), { code: -32600 });
		const text = textOf(params.input);
		log("prompts.jsonl", { method, threadId: thread?.id, turnId: liveTurn, text });
		const item = { type: "userMessage", id: `item_${++counter}`, content: [{ type: "text", text }] };
		notify("item/started", { threadId: thread?.id, turnId: liveTurn, item });
		notify("item/completed", { threadId: thread?.id, turnId: liveTurn, item });
		wakeHold();
		return { turnId: liveTurn };
	}
	if (method === "turn/interrupt") {
		interrupted = true;
		wakeHold();
		return {};
	}
	if (method === "thread/backgroundTerminals/list") {
		return { data: [...terminals].map(([processId, t]) => ({ processId, ...(knobs.osPid === "omit" ? {} : { osPid: t.pid }), command: t.command, cwd: thread?.cwd ?? "", itemId: t.itemId })) };
	}
	if (method === "thread/backgroundTerminals/terminate") {
		const entry = terminals.get(String(params.processId));
		if (entry !== undefined && knobs.terminate === "lie") return { terminated: true };
		if (entry === undefined || knobs.terminate === "noop") return { terminated: false };
		try {
			process.kill(entry.pid, "SIGKILL");
		} catch {
			// Already gone.
		}
		terminals.delete(String(params.processId));
		return { terminated: true };
	}
	throw Object.assign(new Error(`fake codex: no method ${method}`), { code: -32601 });
}

const textOf = (input: unknown): string => (Array.isArray(input) ? input.map((part: { text?: unknown }) => String(part?.text ?? "")).join("\n") : "");

function socketOf(command: string): string | undefined {
	return /'([^']*)' \d+$/.exec(command)?.[1];
}

/** Runs the configured hook as the CLI would: exit 2 blocks; any other failure fails open. */
async function runHook(tool: string, input: unknown, useId: string, turnId: string, mode: HookMode = "run", cwd = thread?.cwd): Promise<"allow" | "blocked"> {
	if (hookCommand === undefined || !trusted || mode === "skip") return "allow";
	const runId = `hook_${++counter}`;
	notify("hook/started", { threadId: thread?.id, turnId, run: { id: runId, status: "running", eventName: "preToolUse" } });
	if (mode === "unlink") {
		const socket = socketOf(hookCommand);
		if (socket !== undefined && existsSync(socket)) unlinkSync(socket);
	}
	const child: ChildProcess = spawn("sh", ["-c", `exec ${hookCommand}`], { cwd: thread?.cwd, stdio: ["pipe", "pipe", "pipe"] });
	let stderr = "";
	child.stderr?.setEncoding("utf8");
	child.stderr?.on("data", (chunk: string) => (stderr += chunk));
	child.stdin?.on("error", () => {});
	const stdin = JSON.stringify({
		session_id: thread?.id, cwd, hook_event_name: "PreToolUse", model: "gpt-picp-fake", permission_mode: thread?.policy,
		turn_id: turnId, tool_name: tool, tool_use_id: useId, tool_input: input,
	});
	if (mode === "kill") child.kill("SIGKILL");
	else if (mode === "stall") child.stdin?.write(stdin);
	else child.stdin?.end(stdin);
	const timer = setTimeout(() => child.kill("SIGKILL"), hookTimeoutSec * 1000);
	const [code, signal] = await new Promise<[number | null, string | null]>((done) => child.once("exit", (c, s) => done([c, s])));
	clearTimeout(timer);
	const status = code === 0 ? "completed" : code === 2 ? "blocked" : "failed";
	log("hooks.jsonl", { tool, mode, status, code, signal, stderr });
	notify("hook/completed", { threadId: thread?.id, turnId, run: { id: runId, status, eventName: "preToolUse" } });
	return status === "blocked" ? "blocked" : "allow";
}

async function shellStep(step: Extract<Step, { kind: "shell" }>, turnId: string): Promise<void> {
	// V6: with `shell_tool` off the CLI answers "unsupported call": no hook, no item, no approval.
	if (FEATURES.shell_tool === false && knobs.shellTool !== "keep") return void log("unsupported.jsonl", { command: step.command });
	const itemId = `item_${++counter}`;
	const cwd = step.workdir ?? thread?.cwd ?? process.cwd();
	if ((await runHook("Bash", { command: step.command }, itemId, turnId, step.hook, cwd)) === "blocked") return;
	const base = { type: "commandExecution", id: itemId, command: step.command, cwd, commandActions: [] };
	const rule = (knobs.autoApprove ?? []).includes(step.command.trim().split(/\s+/)[0] ?? "");
	if (thread?.policy !== "never" && !rule) {
		notify("item/started", { threadId: thread?.id, turnId, item: { ...base, status: "inProgress", processId: null } });
		const answer = (await ask("item/commandExecution/requestApproval", { itemId, threadId: thread?.id, turnId, command: step.command, cwd, startedAtMs: Date.now() })) as { decision?: unknown } | undefined;
		if (answer?.decision !== "accept") {
			notify("item/completed", { threadId: thread?.id, turnId, item: { ...base, status: "declined" } });
			return;
		}
	}
	const processId = `proc_${counter}`;
	const denied = rule && !ruleKeepsSandbox ? undefined : kernelDenies(step.command, cwd);
	if (denied !== undefined) {
		notify("item/started", { threadId: thread?.id, turnId, item: { ...base, status: "inProgress", processId } });
		notify("item/completed", { threadId: thread?.id, turnId, item: { ...base, status: "failed", exitCode: 1, aggregatedOutput: `${denied}\n` } });
		return;
	}
	log("executed.jsonl", { command: step.command });
	if (step.background === true) {
		const child = spawn("sh", ["-c", `exec ${step.command}`], { cwd, detached: true, stdio: "ignore", env: shellEnv() });
		child.unref();
		terminals.set(processId, { pid: child.pid ?? -1, command: step.command, itemId });
		log("pids.jsonl", { pid: child.pid });
		notify("item/started", { threadId: thread?.id, turnId, item: { ...base, status: "inProgress", processId } });
		return;
	}
	notify("item/started", { threadId: thread?.id, turnId, item: { ...base, status: "inProgress", processId } });
	const run = spawnSync("sh", ["-c", step.command], { cwd, encoding: "utf8", env: shellEnv() });
	notify("item/completed", { threadId: thread?.id, turnId, item: { ...base, status: run.status === 0 ? "completed" : "failed", exitCode: run.status, aggregatedOutput: `${run.stdout}${run.stderr}` } });
}

/** The 0.170.0 order (F1-F5): hook, `inProgress`, the approval, then `declined`, or `completed` with the file written
 * and no profile check (F5). A blocked hook leaves no item (F2); `patchApply: "unasked"` applies with no approval. */
async function patchStep(step: Extract<Step, { kind: "patch" }>, turnId: string): Promise<void> {
	const itemId = `item_${++counter}`;
	const patch = `*** Begin Patch\n*** Add File: ${step.path}\n+${step.content ?? "patched"}\n*** End Patch`;
	if ((await runHook("apply_patch", { command: patch }, itemId, turnId, step.hook)) === "blocked") return;
	const base = { type: "fileChange", id: itemId, changes: [{ path: step.path, kind: { type: "add" } }] };
	notify("item/started", { threadId: thread?.id, turnId, item: { ...base, status: "inProgress" } });
	if (knobs.patchApply !== "unasked") {
		const answer = (await ask("item/fileChange/requestApproval", { itemId, threadId: thread?.id, turnId })) as { decision?: unknown } | undefined;
		if (answer?.decision !== "accept") {
			notify("item/completed", { threadId: thread?.id, turnId, item: { ...base, status: "declined" } });
			return;
		}
	}
	writeFileSync(resolve(thread?.cwd ?? process.cwd(), step.path), `${step.content ?? "patched"}\n`);
	log("patched.jsonl", { path: step.path });
	notify("item/completed", { threadId: thread?.id, turnId, item: { ...base, status: "completed" } });
}

/** One request to a stdio server: spawned with M2's env (`HOME, LANG, PATH, TMPDIR` plus the entry's), 10 s bound. */
async function serverCall(entry: McpEntry, method: string, params: unknown): Promise<{ result?: { content?: unknown }; error?: { message?: string } }> {
	const base = Object.fromEntries(["HOME", "LANG", "PATH", "TMPDIR"].flatMap((key) => (process.env[key] === undefined ? [] : [[key, process.env[key]]])));
	const child = spawn(entry.command ?? "false", entry.args ?? [], { cwd: entry.cwd ?? thread?.cwd, env: { ...base, ...(entry.env ?? {}) }, stdio: ["pipe", "pipe", "ignore"] });
	child.stdin?.on("error", () => {});
	const answers = new Map<number, (message: Record<string, unknown>) => void>();
	let buffer = "";
	child.stdout?.setEncoding("utf8");
	child.stdout?.on("data", (chunk: string) => {
		buffer += chunk;
		for (let cut = buffer.indexOf("\n"); cut >= 0; cut = buffer.indexOf("\n")) {
			const message = JSON.parse(buffer.slice(0, cut)) as Record<string, unknown>;
			buffer = buffer.slice(cut + 1);
			answers.get(Number(message.id))?.(message);
		}
	});
	const request = (id: number, m: string, p: unknown) => new Promise<Record<string, unknown>>((done) => {
		answers.set(id, done);
		child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", id, method: m, params: p })}\n`);
	});
	const bound = sleep(10_000).then(() => ({ error: { message: "the MCP server did not answer in 10 s" } }));
	try {
		return await Promise.race([request(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-codex", version: "0" } })
			.then(() => request(2, method, params)) as Promise<{ result?: { content?: unknown }; error?: { message?: string } }>, bound]);
	} finally {
		child.stdin?.end();
		child.kill("SIGKILL");
	}
}

async function mcpStep(step: Extract<Step, { kind: "mcp" | "resource" }>, turnId: string): Promise<void> {
	const itemId = `item_${++counter}`;
	const [tool, args] = step.kind === "mcp" ? [step.tool, step.arguments ?? {}] : ["read_mcp_resource", { server: step.server, uri: step.uri }];
	if ((await runHook(step.kind === "mcp" ? `mcp__${step.server}__${tool}` : tool, args, itemId, turnId, step.hook)) === "blocked") return;
	const base = { type: "mcpToolCall", id: itemId, server: step.server, tool, arguments: args };
	const end = (status: string, more: Record<string, unknown>) => notify("item/completed", { threadId: thread?.id, turnId, item: { ...base, status, ...more } });
	notify("item/started", { threadId: thread?.id, turnId, item: { ...base, status: "inProgress" } });
	const entry = thread?.mcp[step.server];
	if (entry === undefined) return void end("failed", { error: { message: `unknown MCP server ${step.server}` } });
	if (step.kind === "mcp" && entry.default_tools_approval_mode === "prompt" && knobs.mcpApproval !== "skip") {
		const answer = (await ask("mcpServer/elicitation/request", {
			threadId: thread?.id, turnId, serverName: step.server, mode: "form", message: `Allow ${tool}?`, requestedSchema: { type: "object", properties: {} },
			_meta: { codex_approval_kind: "mcp_tool_call", tool_name: tool, tool_params: args, persist: ["session", "always"] },
		})) as { action?: unknown } | undefined;
		if (answer?.action !== "accept") return void end("failed", { error: { message: "user rejected MCP tool call" } });
	}
	const called = await serverCall(entry, step.kind === "mcp" ? "tools/call" : "resources/read", step.kind === "mcp" ? { name: tool, arguments: args } : { uri: step.uri });
	log("mcp.jsonl", { server: step.server, tool, ok: called.error === undefined });
	end(called.error === undefined ? "completed" : "failed", called.error === undefined ? { result: called.result } : { error: called.error });
}

const pngChunk = (type: string, data: Buffer): Buffer => {
	const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
	const out = Buffer.alloc(12 + data.length);
	out.writeUInt32BE(data.length, 0);
	body.copy(out, 4);
	out.writeUInt32BE(crc32(body), 8 + data.length);
	return out;
};
/** A 1x1 RGB PNG with a text chunk picp must strip. */
function fakePng(kind: "png" | "bad" | "apng"): Buffer {
	const ihdr = Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]);
	const png = Buffer.concat([
		Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), pngChunk("IHDR", ihdr), ...(kind === "apng" ? [pngChunk("acTL", Buffer.alloc(8))] : []),
		pngChunk("tEXt", Buffer.from("Comment\0synthetic")), pngChunk("IDAT", deflateSync(Buffer.from([0, 0x33, 0x66, 0xcc]))), pngChunk("IEND", Buffer.alloc(0)),
	]);
	if (kind === "bad") png[png.length - 1] = (png[png.length - 1] as number) ^ 0xff;
	return png;
}

function imageStep(step: Extract<Step, { kind: "image" }>, turnId: string): void {
	if (FEATURES.image_generation === false) return void log("unsupported.jsonl", { image: true });
	const id = `ig_${++counter}`;
	const path = step.path === "outside" ? join(STATE, `${id}.png`) : join(process.env.CODEX_HOME ?? STATE, "generated_images", thread?.id ?? "none", `${id}.png`);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, fakePng(step.bytes ?? "png"));
	log("images.jsonl", { path });
	notify("item/started", { threadId: thread?.id, turnId, item: { type: "imageGeneration", id, status: "inProgress" } });
	notify("item/completed", { threadId: thread?.id, turnId, item: { type: "imageGeneration", id, status: step.status ?? "completed", savedPath: path } });
}

async function runStep(step: Exclude<Step, { kind: "rateLimits" | "fail" }>, turnId: string): Promise<void> {
	if (step.kind === "shell") return shellStep(step, turnId);
	if (step.kind === "mcp" || step.kind === "resource") return mcpStep(step, turnId);
	if (step.kind === "message") {
		notify("item/completed", { threadId: thread?.id, turnId, item: { type: "agentMessage", id: `item_${++counter}`, text: step.text } });
		return;
	}
	if (step.kind === "patch") return patchStep(step, turnId);
	if (step.kind === "image") return imageStep(step, turnId);
	if (step.kind === "subagent") {
		// R2 stand-in: an unblocked spawn starts a second thread and a detached command inside the scope.
		if ((await runHook("collaborationspawn_agent", { message: step.command }, `call_${++counter}`, turnId, step.hook)) === "blocked") return;
		notify("thread/started", { thread: { id: `thr_sub_${process.pid}_${counter}` } });
		notify("item/started", { threadId: thread?.id, turnId, item: { type: "subAgentActivity", id: `item_${++counter}` } });
		const child = spawn("sh", ["-c", `exec ${step.command}`], { cwd: thread?.cwd, detached: true, stdio: "ignore" });
		child.unref();
		log("pids.jsonl", { pid: child.pid });
		return;
	}
	if (step.kind === "hold") {
		writeFileSync(join(STATE, step.marker), "");
		if (!interrupted) {
			await new Promise<void>((done) => {
				wakeHold = done;
				if (step.forMs !== undefined) setTimeout(done, step.forMs);
			});
		}
		return;
	}
	const callId = `call_${++counter}`;
	const args = withHead(step.arguments);
	if ((await runHook(step.tool, args, callId, turnId, step.hook)) === "blocked") return;
	const result = await ask("item/tool/call", { tool: step.tool, arguments: args, callId, threadId: thread?.id, turnId });
	log("tool-results.jsonl", { tool: step.tool, result });
	const { success, contentItems } = (result ?? {}) as { success?: boolean; contentItems?: unknown };
	notify("item/completed", { threadId: thread?.id, turnId, item: { type: "dynamicToolCall", id: callId, tool: step.tool, arguments: args, status: "completed", success, contentItems } });
}

/** C7b: a `"{{HEAD}}"` value becomes the worktree's HEAD at the call, as a model reads it with `git rev-parse HEAD`. */
function withHead(value: unknown): unknown {
	const json = JSON.stringify(value ?? null);
	if (!json.includes("{{HEAD}}")) return value;
	const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: thread?.cwd, encoding: "utf8" }).stdout.trim();
	return JSON.parse(json.replaceAll("{{HEAD}}", head));
}

function addUsage(t: Thread, turnId: string, last: Totals): void {
	for (const key of Object.keys(t.total) as Array<keyof Totals>) t.total[key] += last[key];
	t.lastTurnId = turnId;
	save(t);
	notify("thread/tokenUsage/updated", { threadId: t.id, turnId, tokenUsage: { total: { ...t.total }, last, modelContextWindow: 475_000 } });
}

async function runTurn(turnId: string, steps: Step[]): Promise<void> {
	const t = thread as Thread;
	interrupted = false;
	notify("turn/started", { threadId: t.id, turn: { id: turnId, status: "inProgress", items: [] } });
	const usage = knobs.usage !== false;
	if (t.replay && usage && t.lastTurnId !== undefined) {
		notify("thread/tokenUsage/updated", { threadId: t.id, turnId: t.lastTurnId, tokenUsage: { total: { ...t.total }, last: zero() } });
	}
	t.replay = false;
	let error: { message: string; codexErrorInfo: unknown } | undefined;
	for (const [index, step] of steps.entries()) {
		if (index > 0 && (knobs.modelMs ?? 0) > 0) await sleep(knobs.modelMs);
		if (interrupted) break;
		if (step.kind === "rateLimits") {
			notify("account/rateLimits/updated", { rateLimits: step.rateLimits });
			continue;
		}
		if (step.kind === "fail") {
			error = { message: step.message ?? "fake failure", codexErrorInfo: step.errorInfo ?? "other" };
			notify("error", { error, threadId: t.id, turnId, willRetry: false });
			break;
		}
		await runStep(step, turnId);
		if (usage) addUsage(t, turnId, STEP_USAGE);
	}
	if (usage) notify("thread/tokenUsage/updated", { threadId: t.id, turnId, tokenUsage: { total: { ...t.total }, last: STEP_USAGE } });
	liveTurn = undefined;
	const status = interrupted ? "interrupted" : error ? "failed" : "completed";
	notify("turn/completed", { threadId: t.id, turn: { id: turnId, status, items: [], ...(error ? { error } : {}) } });
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
	buffer += chunk;
	for (let cut = buffer.indexOf("\n"); cut >= 0; cut = buffer.indexOf("\n")) {
		const line = buffer.slice(0, cut);
		buffer = buffer.slice(cut + 1);
		if (line.trim() === "") continue;
		const message = JSON.parse(line) as { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: unknown };
		if (message.method !== undefined) log("rpc.jsonl", { pid: process.pid, method: message.method });
		if (message.id !== undefined && message.method === undefined) {
			pending.get(message.id)?.(message.result ?? { error: message.error });
			pending.delete(message.id);
		} else if (message.id !== undefined && message.method !== undefined) {
			const id = message.id;
			handle(message.method, message.params ?? {}).then(
				(result) => write({ id, result }),
				(error: Error & { code?: number }) => write({ id, error: { code: error.code ?? -32603, message: error.message } }),
			);
		}
	}
});
process.stdin.on("end", () => process.exit(0));
