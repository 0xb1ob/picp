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

const LONG: Record<string, string> = { "--title": "t", "--body": "b", "--body-file": "F" };
// gh pr create|edit's valueless flags; every other flag takes a value (gh itself rejects an unknown one)
const BOOL_SHORT = "dfweh";
const BOOL_LONG = /^--(?:draft|fill|fill-first|fill-verbose|web|dry-run|no-maintainer-edit|editor|remove-milestone|help)$/;

/**
 * A `gh pr create|edit` argv's title/body texts (pflag forms: `--body=x`, `-bx`, `-b=x`, `-db x`), else undefined.
 * Each body file is read once and the argv rewritten to `--body-file -`, so gh gets exactly the checked bytes on stdin.
 */
function prTexts(args: string[], stdin: () => Buffer): { texts: string[]; argv: string[]; input?: Buffer } | undefined {
	let i = 0;
	// repo selectors before the command: `-R x`, `--repo x`, `--hostname x`, or attached (`-Rx`, `--repo=x`)
	while (args[i]?.startsWith("-")) i += /^(?:-R|--repo|--hostname)$/.test(args[i]!) ? 2 : 1;
	if (args[i] !== "pr" || !["create", "edit"].includes(args[i + 1] ?? "")) return undefined;
	const texts: string[] = [], argv = args.slice(0, i + 2);
	let input: Buffer | undefined;
	const take = (flag: string, value: string, token: string[]) => {
		if (flag !== "F") {
			texts.push(value);
			argv.push(...token);
			return;
		}
		try {
			input = value === "-" ? stdin() : readFileSync(value);
		} catch (error) {
			refuse(`gh: reading --body-file ${value} failed: ${(error as Error).message}`);
		}
		texts.push(input!.toString("utf8"));
		argv.push("--body-file", "-");
	};
	let j = i + 2;
	const next = (flag: string) => {
		if (++j >= args.length) refuse(`gh: ${flag} needs a value.`);
		return args[j]!;
	};
	for (; j < args.length; j++) {
		const arg = args[j]!;
		if (arg === "--") return { texts, argv: [...argv, ...args.slice(j)], input };
		const long = /^(--[^=]+)(?:=([\s\S]*))?$/.exec(arg);
		if (long) {
			const valued = long[2] === undefined && !BOOL_LONG.test(arg);
			const value = valued ? next(arg) : long[2] ?? "";
			const token = valued ? [arg, value] : [arg];
			if (LONG[long[1]!]) take(LONG[long[1]!]!, value, token);
			else argv.push(...token);
			continue;
		}
		const group = /^-([^-][\s\S]*)$/.exec(arg)?.[1];
		let k = 0;
		while (group && k < group.length && BOOL_SHORT.includes(group[k]!)) k++;
		const short = group?.[k];
		if (!group || short === undefined) { argv.push(arg); continue; }
		const attached = group.slice(k + 1).replace(/^=/, "");
		const value = group.length > k + 1 ? attached : next(`-${short}`);
		if (!"tbF".includes(short)) { argv.push(...(group.length > k + 1 ? [arg] : [arg, value])); continue; }
		if (k > 0) argv.push(`-${group.slice(0, k)}`);
		take(short, value, group.length > k + 1 ? [`-${short}${group.slice(k + 1)}`] : [`-${short}`, value]);
	}
	return { texts, argv, input };
}

async function gh(args: string[]): Promise<void> {
	let stdinBytes: Buffer | undefined;
	const pr = prTexts(args, () => (stdinBytes ??= readFileSync(0)));
	const refused = pr && closingRefusal(`gh pr ${args.includes("edit") ? "edit" : "create"}`, pr.texts);
	if (refused) refuse(refused);
	const input = pr?.input ?? stdinBytes;
	if (pr) args = pr.argv;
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
