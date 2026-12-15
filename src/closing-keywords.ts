/**
 * Worker text never closes an issue or PR: GitHub closes the target of close/fix/resolve (any form, optional colon)
 * before #n, owner/repo#n or an issue/PR URL when the PR merges (snipeclub #304 closed PR #296 that way).
 */
import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const CLOSING_REF = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)(?::\s*|\s+)(?:(?:[\w.-]+\/[\w.-]+)?#|https?:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:issues|pull)\/)(\d+)\b/gi;

/** The refusal for the first closing phrase in any one of `texts` (each checked on its own), else undefined. */
export function closingRefusal(tool: string, texts: ReadonlyArray<string | undefined>): string | undefined {
	const [phrase, n] = texts.flatMap((text) => [...(text ?? "").matchAll(CLOSING_REF)])[0] ?? [];
	if (phrase === undefined) return undefined;
	return `${tool}: "${phrase}" would close that issue or PR when this merges, and worker text never closes one. ` +
		`Reword it without close/fix/resolve before the reference, e.g. "see #${n}".`;
}

/** The refusal for a closing phrase in a commit of `revs` on no origin ref; `git` is the caller's protected runner. */
export async function outgoingRefusal(tool: string, git: (args: string[]) => Promise<{ ok: boolean; out: string }>, revs: string[]): Promise<string | undefined> {
	const log = await git(["log", "-z", "--format=%B", ...revs, "--not", "--remotes=origin"]);
	if (!log.ok) return `${tool}: reading the outgoing commit messages failed:\n${log.out}`;
	const refused = closingRefusal(`${tool} (an outgoing commit message)`, log.out.split("\0"));
	return refused && `${refused} Amend or recommit it, then push again.`;
}

/**
 * A pi worker's shells (pi copies process.env per bash call) get src/closing-guard.ts twice: as a `gh` shim first on
 * PATH and as the pre-push hook (core.hooksPath via GIT_CONFIG_*), chaining the hooks in effect before, bound ones too.
 */
export function installPublishGuards(runDir: string, cwd: string, env: NodeJS.ProcessEnv = process.env): void {
	if (env.CP_CLOSING_ORIG_HOOKS !== undefined) return; // installed already; a second pass would chain the hook to itself
	const git = (args: string[]) => spawnSync("git", args, { cwd, env, encoding: "utf8" });
	const common = git(["rev-parse", "--git-common-dir"]);
	if (common.status !== 0) return; // no repository here, so nothing to push
	const configured = git(["config", "--get", "core.hooksPath"]).stdout.trim();
	const orig = configured ? resolve(git(["rev-parse", "--show-toplevel"]).stdout.trim(), configured) : resolve(cwd, common.stdout.trim(), "hooks");
	const root = join(runDir, "publish-guard"), hooks = join(root, "hooks"), bin = join(root, "bin");
	rmSync(root, { recursive: true, force: true });
	mkdirSync(hooks, { recursive: true });
	mkdirSync(bin, { recursive: true });
	const q = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
	// A disabled path (core.hooksPath=/dev/null) or a missing one holds no hooks; the pre-push chain then finds none.
	for (const name of existsSync(orig) && statSync(orig).isDirectory() ? readdirSync(orig) : []) {
		if (name === "pre-push" || name.endsWith(".sample")) continue;
		const file = join(orig, name);
		try {
			if (!statSync(file).isFile()) continue;
			accessSync(file, constants.X_OK);
			// exec by its own path, so a hook resolving helpers from `$0` still finds them
			writeFileSync(join(hooks, name), `#!/bin/sh\nexec ${q(file)} "$@"\n`, { mode: 0o755 });
		} catch {} // git skips a missing or non-executable hook too
	}
	const node = basename(process.execPath).startsWith("node") ? process.execPath : "node";
	const cli = fileURLToPath(new URL("./closing-guard.ts", import.meta.url));
	const shim = (mode: string) => `#!/bin/sh\nexec ${q(node)} ${q(cli)} ${mode} "$@"\n`;
	writeFileSync(join(hooks, "pre-push"), shim("pre-push"), { mode: 0o755 });
	writeFileSync(join(bin, "gh"), shim("gh"), { mode: 0o755 });
	const gh = spawnSync("sh", ["-c", "command -v gh"], { env, encoding: "utf8" }).stdout.trim();
	const n = Number(env.GIT_CONFIG_COUNT ?? 0) || 0;
	Object.assign(env, {
		GIT_CONFIG_COUNT: String(n + 1), [`GIT_CONFIG_KEY_${n}`]: "core.hooksPath", [`GIT_CONFIG_VALUE_${n}`]: hooks,
		CP_CLOSING_ORIG_HOOKS: orig, CP_CLOSING_REAL_GH: gh, PATH: `${bin}${delimiter}${env.PATH ?? ""}`,
	});
}
