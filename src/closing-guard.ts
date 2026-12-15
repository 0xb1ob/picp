/**
 * A pi worker's execution-time publish guard (installPublishGuards): `gh <args>` checks the resolved title and body of
 * `gh pr create|edit` before the real gh runs; `pre-push <remote> <url>` checks every commit the push sends.
 */
import { accessSync, constants, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { closingRefusal, outgoingRefusal } from "./closing-keywords.ts";

const ZERO = /^0+$/;
const refuse = (text: string): never => {
	process.stderr.write(`Refused: ${text}\n`);
	process.exit(1);
};

/** The title/body texts of a `gh pr create|edit` argv (files and stdin read), else undefined; `stdin` reads fd 0. */
function prTexts(args: string[], stdin: () => string): string[] | undefined {
	let i = 0;
	while (/^(?:-R|--repo|--hostname)$/.test(args[i] ?? "")) i += 2;
	while (/^--(?:repo|hostname)=/.test(args[i] ?? "")) i += 1;
	if (args[i] !== "pr" || !["create", "edit"].includes(args[i + 1] ?? "")) return undefined;
	const texts: string[] = [];
	for (let j = i + 2; j < args.length; j++) {
		const flag = /^(--title|--body|--body-file|-t|-b|-F)(?:=([\s\S]*))?$/.exec(args[j] ?? "");
		if (!flag) continue;
		const value = flag[2] ?? args[++j] ?? "";
		if (flag[1] !== "--body-file" && flag[1] !== "-F") texts.push(value);
		else if (value === "-") texts.push(stdin());
		else try { texts.push(readFileSync(value, "utf8")); } catch {} // gh reports an unreadable file itself
	}
	return texts;
}

async function gh(args: string[]): Promise<void> {
	let input: Buffer | undefined;
	const stdin = () => (input ??= readFileSync(0)).toString("utf8");
	const texts = prTexts(args, stdin);
	const refused = texts && closingRefusal(`gh pr ${args.includes("edit") ? "edit" : "create"}`, texts);
	if (refused) refuse(refused);
	const real = process.env.CP_CLOSING_REAL_GH;
	if (!real) refuse("gh is not on this worker's PATH.");
	const ran = spawnSync(real!, args, { stdio: [input ? "pipe" : "inherit", "inherit", "inherit"], ...(input ? { input } : {}) });
	process.exit(ran.status ?? 1);
}

async function prePush(args: string[]): Promise<void> {
	const updates = readFileSync(0, "utf8");
	const git = async (more: string[]) => {
		const ran = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...more], { encoding: "utf8" });
		return { ok: ran.status === 0, out: more.includes("-z") ? ran.stdout : `${ran.stdout}${ran.stderr}`.trim() };
	};
	for (const line of updates.split("\n")) {
		const [, local = "", , remote = ""] = line.trim().split(/\s+/);
		if (local === "" || ZERO.test(local)) continue;
		const known = remote !== "" && !ZERO.test(remote) && (await git(["cat-file", "-e", `${remote}^{commit}`])).ok;
		const refused = await outgoingRefusal("git push", git, [local, ...(known ? [`^${remote}`] : [])]);
		if (refused) refuse(refused);
	}
	const chained = `${process.env.CP_CLOSING_ORIG_HOOKS ?? ""}/pre-push`;
	try { accessSync(chained, constants.X_OK); } catch { process.exit(0); }
	process.exit(spawnSync(chained, args, { input: updates, stdio: ["pipe", "inherit", "inherit"] }).status ?? 1);
}

const [mode, ...rest] = process.argv.slice(2);
await (mode === "pre-push" ? prePush(rest) : mode === "gh" ? gh(rest) : refuse(`closing-guard: unknown mode ${mode}`));
