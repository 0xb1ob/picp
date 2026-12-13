/**
 * The isolated Codex image turn: a fresh `codex app-server` with `image_generation` on and no shell, hook, MCP server or
 * dynamic tool; one fixed public preset; the saved PNG read back from the Codex home and verified before anyone sees it.
 */
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { crc32 } from "node:zlib";
import { CodexSpikeError, codexLoginRefusal, defaultCodexHome, resolveCodex } from "./codex-cli.ts";
import { resolveCodexContainment } from "./codex-containment.ts";
import { buildCodexChildEnv, codexImageArgs, codexPermissionProfile } from "./codex-launch.ts";
import { codexImageLockdownVerdict } from "./codex-lockdown.ts";
import { codexErrorCode, codexRunUsage, type CodexRunUsage, type CodexTokenTotals, codexTotals, USAGE_LIMIT, ZERO_TOTALS } from "./codex-observation.ts";
import {
	CODEX_METHODS as M, type ConfigReadResponse, type GetAccountResponse, type HooksListResponse, type ItemNotification, type ListMcpServerStatusResponse,
	type SkillsListResponse, type ThreadStartedNotification, type ThreadStartResponse, type TokenUsageUpdatedNotification, type Turn,
	type TurnCompletedNotification, type TurnStartResponse,
} from "./codex-protocol.ts";
import { spawnCodexRpc } from "./codex-rpc.ts";
import { closeRpc, initialize, listFeatures } from "./codex-spike.ts";

/** Fixed public presets: the prompt never carries project text, names or caller input. */
export const CODEX_IMAGE_PRESETS: Readonly<Record<string, { prompt: string; alt: string }>> = {
	"blue-circle": { prompt: "One flat blue circle centered on white, square PNG, no text.", alt: "A flat blue circle centered on a white square" },
};
export const IMAGE_MAX_BYTES = 8 * 1024 * 1024;
const IMAGE_MAX_SIDE = 2048;
const IMAGE_MAX_PIXELS = 4_000_000;
const IMAGE_TIMEOUT_MS = 180_000;
/** The completed image item may trail `turn/completed`; this long, then the turn has no image. */
const AFTER_TURN_MS = 5_000;
const INSTRUCTION = "Generate exactly one image with the image generation tool, then stop. Run no command and call no other tool. Image:";
/** Items the image turn may show; any other (a command, a patch, a tool) fails it closed. */
const IMAGE_ITEMS: readonly string[] = ["userMessage", "agentMessage", "reasoning", "imageGeneration"];

export type CodexImageResult =
	| { ok: true; png: Buffer; width: number; height: number; sha256: string; usage: CodexRunUsage; codexVersion: string }
	/** `spent` is false when the refusal came before `turn/start`: nothing reached the model. */
	| { ok: false; error: string; usage: CodexRunUsage; spent: boolean };

export interface CodexImageOptions { preset: string; codexHome?: string; hostEnv?: NodeJS.ProcessEnv; timeoutMs?: number }

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const KEEP = new Set(["IHDR", "PLTE", "tRNS", "IDAT", "IEND"]);
const ANIMATION = new Set(["acTL", "fcTL", "fdAT"]);

/**
 * A static PNG within the caps, its CRCs checked, ancillary chunks (text, EXIF, ICC) dropped; else the reason.
 * shortcut: structural check, no pixel decode; upgrade to a vetted decoder before unattended use.
 */
export function verifyPng(buf: Buffer): { png: Buffer; width: number; height: number } | string {
	if (buf.length > IMAGE_MAX_BYTES) return "the image is over 8 MiB";
	if (buf.length < 8 || !buf.subarray(0, 8).equals(SIGNATURE)) return "not a PNG (bad signature)";
	const out: Buffer[] = [SIGNATURE];
	let [at, width, height, idat, ended] = [8, 0, 0, false, false];
	while (at < buf.length) {
		if (ended) return "data after IEND";
		if (at + 12 > buf.length) return "a truncated chunk";
		const length = buf.readUInt32BE(at);
		const type = buf.toString("latin1", at + 4, at + 8);
		if (length > 0x7fffffff || at + 12 + length > buf.length) return "a truncated chunk";
		if (!/^[A-Za-z]{4}$/.test(type)) return "a malformed chunk type";
		if (crc32(buf.subarray(at + 4, at + 8 + length)) !== buf.readUInt32BE(at + 8 + length)) return `a bad CRC in ${type}`;
		if ((at === 8) !== (type === "IHDR")) return at === 8 ? "IHDR is not the first chunk" : "a second IHDR";
		if (type === "IHDR") {
			if (length !== 13) return "a malformed IHDR";
			[width, height] = [buf.readUInt32BE(at + 8), buf.readUInt32BE(at + 12)];
			if (width < 1 || height < 1 || width > IMAGE_MAX_SIDE || height > IMAGE_MAX_SIDE || width * height > IMAGE_MAX_PIXELS) return `${width}x${height} is over the size cap`;
		}
		if (ANIMATION.has(type)) return "an animated PNG";
		if ((type.charCodeAt(0) & 0x20) === 0 && !KEEP.has(type)) return `an unknown critical chunk ${type}`;
		idat ||= type === "IDAT";
		ended = type === "IEND";
		if (KEEP.has(type)) out.push(buf.subarray(at, at + 12 + length));
		at += 12 + length;
	}
	if (!ended || !idat) return ended ? "no image data" : "no IEND";
	return { png: Buffer.concat(out), width, height };
}

/** The CLI's saved file, only as a fresh single-link regular file under the Codex home's `generated_images`. */
export function readGenerated(savedPath: unknown, codexHome: string, since: number): Buffer | string {
	if (typeof savedPath !== "string" || !isAbsolute(savedPath)) return "the image item named no absolute saved path";
	let root: string;
	try {
		root = realpathSync(join(codexHome, "generated_images"));
	} catch {
		return "the Codex home holds no generated_images dir";
	}
	const link = lstatSync(savedPath, { throwIfNoEntry: false });
	if (link === undefined || !link.isFile()) return "the saved image is not a regular file";
	if (link.nlink !== 1) return "the saved image has another link";
	const rel = relative(root, realpathSync(savedPath));
	if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return "the saved image is outside the Codex home's generated_images";
	if (link.mtimeMs < since - 1000) return "the saved image predates this turn";
	if (link.size > IMAGE_MAX_BYTES) return "the image is over 8 MiB";
	const fd = openSync(savedPath, constants.O_RDONLY | constants.O_NOFOLLOW);
	try {
		const stat = fstatSync(fd);
		const bytes = stat.ino === link.ino && stat.size === link.size ? readFileSync(fd) : undefined;
		return bytes !== undefined && bytes.length === link.size ? bytes : "the saved image changed while it was read";
	} finally {
		closeSync(fd);
	}
}

/** One isolated image turn; its scratch (HOME, TMPDIR, an empty cwd) is removed before returning. Never throws. */
export async function runCodexImage(options: CodexImageOptions): Promise<CodexImageResult> {
	const none = codexRunUsage(ZERO_TOTALS, undefined);
	const preset = CODEX_IMAGE_PRESETS[options.preset];
	if (preset === undefined) return { ok: false, error: `Refused: no image preset ${options.preset}; use one of ${Object.keys(CODEX_IMAGE_PRESETS).join(", ")}.`, usage: none, spent: false };
	const hostEnv = options.hostEnv ?? process.env;
	const scratch = mkdtempSync(join(tmpdir(), "cp-codex-image-"));
	try {
		const codex = resolveCodex(hostEnv);
		const containment = resolveCodexContainment(hostEnv);
		const dirs = { home: join(scratch, "home"), tmp: join(scratch, "tmp"), work: join(scratch, "work") };
		for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true, mode: 0o700 });
		const codexHome = options.codexHome ?? defaultCodexHome();
		const login = await codexLoginRefusal(codex.path, { codexHome, home: dirs.home, pathEnv: hostEnv.PATH ?? "" });
		if (login !== undefined) return { ok: false, error: login, usage: none, spent: false };
		const profile = codexPermissionProfile({ worktree: dirs.work, tmp: dirs.tmp });
		const env = buildCodexChildEnv(dirs, hostEnv, codexHome);
		const rpc = spawnCodexRpc({ command: codex.path, args: codexImageArgs(profile), cwd: dirs.work, env, containment });
		const state: { threadId?: string; turnId?: string; turn?: Turn; image?: { id: string; status?: string; savedPath?: string | null }; done?: boolean; bypass?: string; latest?: CodexTokenTotals } = {};
		rpc.onNotification(({ method, params }) => {
			if (method === M.turnCompleted) {
				const done = params as TurnCompletedNotification;
				if (done.threadId === state.threadId && (state.turnId === undefined || done.turn.id === state.turnId)) state.turn = done.turn;
			} else if (method === M.itemStarted || method === M.itemCompleted) {
				const item = (params as ItemNotification).item;
				if (item === undefined) return;
				if (!IMAGE_ITEMS.includes(item.type)) state.bypass ??= item.type;
				else if (item.type === "imageGeneration") {
					if (state.image !== undefined && state.image.id !== item.id) state.bypass ??= "a second imageGeneration";
					state.image = item;
					state.done ||= method === M.itemCompleted;
				}
			} else if (method === M.threadStarted) {
				if (state.threadId !== undefined && (params as ThreadStartedNotification).thread?.id !== state.threadId) state.bypass ??= "another thread";
			} else if (method === M.tokenUsageUpdated) {
				const usage = params as TokenUsageUpdatedNotification;
				const total = codexTotals(usage.tokenUsage.total);
				if (usage.threadId === state.threadId && total.totalTokens >= (state.latest?.totalTokens ?? 0)) state.latest = total;
			}
			if (state.bypass !== undefined) rpc.kill();
		});
		let spent = false;
		let error: string | undefined;
		let png: { png: Buffer; width: number; height: number } | undefined;
		try {
			const init = await initialize(rpc);
			const [account, hooks, mcpServers, skills, features, config] = await Promise.all([
				rpc.request<GetAccountResponse>(M.accountRead, {}),
				rpc.request<HooksListResponse>(M.hooksList, { cwds: [dirs.work] }),
				rpc.request<ListMcpServerStatusResponse>(M.mcpServerStatusList, {}),
				rpc.request<SkillsListResponse>(M.skillsList, { cwds: [dirs.work] }),
				listFeatures(rpc),
				rpc.request<ConfigReadResponse>(M.configRead, { cwd: dirs.work }),
			]);
			const surface = {
				codexHome: { passed: codexHome, reported: init.codexHome }, accountType: account.account?.type, hooks, mcpServers, skills, features, config,
				profile: { id: profile.id, writableRoots: profile.writableRoots },
			};
			let lockdown = codexImageLockdownVerdict(surface);
			if (lockdown.verdict === "ok") {
				const thread = await rpc.request<ThreadStartResponse>(M.threadStart, { cwd: dirs.work, approvalPolicy: "untrusted" });
				state.threadId = thread.thread.id;
				lockdown = codexImageLockdownVerdict({ ...surface, thread: { response: thread, cwd: dirs.work } });
			}
			if (lockdown.verdict === "refused") error = lockdown.refusal;
			else {
				const since = Date.now();
				spent = true;
				const started = await rpc.request<TurnStartResponse>(M.turnStart, { threadId: state.threadId, input: [{ type: "text", text: `${INSTRUCTION} ${preset.prompt}` }] });
				state.turnId = started.turn.id;
				error = await waitForImage(state, rpc.exited, options.timeoutMs ?? IMAGE_TIMEOUT_MS);
				if (error !== undefined && state.turn === undefined) await rpc.request(M.turnInterrupt, { threadId: state.threadId, turnId: state.turnId }).catch(() => undefined);
				if (error === undefined) {
					const read = readGenerated(state.image?.savedPath, codexHome, since);
					const checked = typeof read === "string" ? read : verifyPng(read);
					if (typeof checked === "string") error = `Refused: ${checked}; nothing was published.`;
					else png = checked;
				}
				await rpc.request(M.threadDelete, { threadId: state.threadId }).catch(() => undefined);
			}
		} catch (err) {
			// The CLI's own text never reaches the caller: only picp's refusals and an error's class name do.
			error ??= err instanceof CodexSpikeError ? err.message : `the Codex app-server failed (${(err as Error).name})`;
		}
		await closeRpc(rpc);
		const usage = codexRunUsage(ZERO_TOTALS, state.latest);
		if (error !== undefined || png === undefined) return { ok: false, error: error ?? "no image", usage, spent };
		return { ok: true, ...png, sha256: createHash("sha256").update(png.png).digest("hex"), usage, codexVersion: codex.version };
	} catch (err) {
		return { ok: false, error: err instanceof CodexSpikeError ? err.message : `the Codex image turn failed (${(err as Error).name})`, usage: none, spent: false };
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

/** Waits for `turn/completed` and the completed image item, in either order; the refusal, or undefined when both came. */
async function waitForImage(
	state: { turn?: Turn; image?: { status?: string }; done?: boolean; bypass?: string }, exited: Promise<unknown>, timeoutMs: number,
): Promise<string | undefined> {
	let gone = false;
	void exited.then(() => (gone = true));
	const deadline = Date.now() + timeoutMs;
	let grace: number | undefined;
	while (state.bypass === undefined && !gone && !(state.turn !== undefined && state.done === true)) {
		if (state.turn !== undefined) grace ??= Date.now() + AFTER_TURN_MS;
		if (Date.now() >= Math.min(deadline, grace ?? deadline)) break;
		await sleep(50, undefined, { ref: false });
	}
	if (state.bypass !== undefined) return `Refused: the Codex CLI showed ${state.bypass} in the image turn; it was killed and nothing was published.`;
	const turn = state.turn;
	if (turn === undefined) return gone ? "the Codex app-server exited before the turn completed" : "the image turn timed out";
	if (turn.status !== "completed") {
		const code = codexErrorCode(turn.error?.codexErrorInfo);
		return code === USAGE_LIMIT ? "Refused: the Codex usage limit is reached; no image." : `the image turn ended ${turn.status}${code === undefined ? "" : ` (${code})`}`;
	}
	if (state.done !== true) return "the turn completed without an image";
	return state.image?.status === "completed" ? undefined : `the image item ended ${String(state.image?.status ?? "without a status")}`;
}
