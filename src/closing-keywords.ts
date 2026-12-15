/**
 * Worker text never closes an issue or PR: GitHub closes the target of close/fix/resolve (any form, optional colon)
 * before #n, owner/repo#n or an issue/PR URL when the PR merges (snipeclub #304 closed PR #296 that way).
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";

const CLOSING_REF = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)(?::\s*|\s+)(?:(?:[\w.-]+\/[\w.-]+)?#|https?:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:issues|pull)\/)(\d+)\b/gi;

/** The refusal for the first closing phrase in any one of `texts` (each checked on its own), else undefined. */
export function closingRefusal(tool: string, texts: ReadonlyArray<string | undefined>): string | undefined {
	const [phrase, n] = texts.flatMap((text) => [...(text ?? "").matchAll(CLOSING_REF)])[0] ?? [];
	if (phrase === undefined) return undefined;
	return `${tool}: "${phrase}" would close that issue or PR when this merges, and worker text never closes one. ` +
		`Reword it without close/fix/resolve before the reference, e.g. "see #${n}".`;
}

const OUTGOING = (revs: string[]) => ["log", "-z", "--format=%B", ...revs, "--not", "--remotes=origin"];
const outgoing = (tool: string, log: { ok: boolean; out: string }) => {
	if (!log.ok) return `${tool}: reading the outgoing commit messages failed:\n${log.out}`;
	const refused = closingRefusal(`${tool} (an outgoing commit message)`, log.out.split("\0"));
	return refused && `${refused} Amend or recommit it, then push again.`;
};

/** The refusal for a closing phrase in a commit of `revs` on no origin ref; `git` is the caller's protected runner. */
export async function outgoingRefusal(tool: string, git: (args: string[]) => Promise<{ ok: boolean; out: string }>, revs: string[]): Promise<string | undefined> {
	return outgoing(tool, await git(OUTGOING(revs)));
}

const CMD_POS = "(?:^|[;&|(\\n]|\\bdo\\b|\\bthen\\b|\\bwhile\\b|\\buntil\\b)[ \\t]*";
const GIT_PUBLISH = new RegExp(`${CMD_POS}git(?:\\s+(?:-[cC]\\s+\\S+|--?[\\w-]+(?:=\\S+)?))*\\s+(commit|push)\\b`, "gi");
const GH_PUBLISH = new RegExp(`${CMD_POS}gh(?:\\s+(?:-R|--repo|--hostname)(?:\\s+|=)\\S+)*\\s+pr\\s+(?:create|edit)\\b`, "i");
// Heredoc bodies are blanked only to find commands: a commit message that mentions `git push` is prose.
const HEREDOC_BODY_RE = /(?<!<)(<<-?\s*(['"]?)(\w+)\2[^\n]*\n)[\s\S]*?(?:\n[ \t]*\3[ \t]*(?=\n|$)|$)/g;
const MESSAGE_FILE = /(?:^|\s)(?:--body-file|--file|-F)(?:=|\s+)(?:'([^']*)'|"([^"]*)"|([^\s;&|)]+))/g;
const HOOKS_OFF = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];

/**
 * A pi worker's shell publication (`git commit|push`, `gh pr create|edit`): refused when the command text or a
 * message file it names holds a closing phrase, or when a push would send a commit whose message holds one.
 */
export function shellPublishRefusal(command: string, cwd: string): string | undefined {
	const commands = command.replace(HEREDOC_BODY_RE, "$1");
	const git = [...commands.matchAll(GIT_PUBLISH)].map((match) => match[1]?.toLowerCase());
	if (git.length === 0 && !GH_PUBLISH.test(commands)) return undefined;
	const files = [...command.matchAll(MESSAGE_FILE)].map((m) => resolve(cwd, m[1] ?? m[2] ?? m[3] ?? ""))
		.filter((file) => file !== resolve(cwd, "-") && existsSync(file) && statSync(file).isFile()).map((file) => readFileSync(file, "utf8"));
	const text = closingRefusal("this command", [command, ...files]);
	if (text || !git.includes("push")) return text && `Refused: ${text}`;
	let log: { ok: boolean; out: string };
	try {
		log = { ok: true, out: execFileSync("git", [...HOOKS_OFF, ...OUTGOING(["HEAD"])], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) };
	} catch (error) {
		log = { ok: false, out: (error as Error).message };
	}
	const refused = outgoing("git push", log);
	return refused && `Refused: ${refused}`;
}
