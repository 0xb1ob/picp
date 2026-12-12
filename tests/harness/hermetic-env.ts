/**
 * Preloaded by `npm test` (`--import`): drop the variables a command-post
 * worker or operator session exports, so the suite reads the same environment
 * inside a worker as it does in CI. Loaded in the runner process first, so
 * every test file's process inherits the scrubbed environment.
 *
 * Only session identity is dropped. PI_LENS_HOME stays: a pi child that loads
 * pi-lens without it logs into its cwd (tests that spawn pi assert a clean
 * tree), so tests/worker-packages-retained.test.ts drops it from its own planned env.
 * Opt-ins a human sets on purpose (CP_LIVE_TESTS, CP_LIVE_MODEL,
 * CP_PARENT_MODEL, …) are left alone.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { STRIPPED_ENV_KEYS } from "../../src/stripped-env.ts";
import { installGhStub } from "./gh-stub.ts";

const SESSION_ENV_KEYS: readonly string[] = [
	...STRIPPED_ENV_KEYS,
	"CP_HOME",
	"CP_MODE",
	"CP_HEADLESS",
	"CP_JOB_ID",
	"CP_KIND",
	"CP_DELIVERY",
	"CP_ROLE",
	"CP_RUN_DIR",
	"CP_WORKTREE",
	"CP_ARTIFACT_PATH",
	"CP_ASK_OPERATOR",
	// #576: a suite run inside a scoped worker must never scope its own fake workers.
	"CP_WORKER_MEMORY_MAX",
];

for (const key of SESSION_ENV_KEYS) delete process.env[key];

// root ignores file modes, so chmod-injected failures silently succeed; fail loudly instead.
if (process.getuid?.() === 0 && !process.env.CP_ALLOW_ROOT_TESTS) {
	process.stderr.write(
		"[hermetic-env] the suite is running as uid 0: chmod-based failure injection does not fail for root, so " +
			"tests would pass or fail wrongly. Run as an unprivileged user (CI: scripts/ci-as-user.sh), " +
			"or set CP_ALLOW_ROOT_TESTS=1 to override.\n",
	);
	process.exit(1);
}

// A CI runner has no global git identity, and scripted workers commit in leased
// worktrees of plain clones. GIT_AUTHOR_*/GIT_COMMITTER_* take precedence over
// any gitconfig user.name/user.email, so every test child commits as this one
// isolated test identity, whatever the host's gitconfig says. `??=` only keeps
// an identity a caller exported in these env vars on purpose.
process.env.GIT_AUTHOR_NAME ??= "cp test";
process.env.GIT_AUTHOR_EMAIL ??= "cp@test.invalid";
process.env.GIT_COMMITTER_NAME ??= "cp test";
process.env.GIT_COMMITTER_EMAIL ??= "cp@test.invalid";

// The real ~/.pi is never a valid test target: any test (or code under test) that
// falls back to `process.env.PI_HOME` without an explicit override must still land in
// a scratch home, never the operator's real one (pi-command-post-6wn). Individual tests
// may still set PI_HOME to their own scratch dir; this is only the default floor.
const scratchHome = mkdtempSync(join(tmpdir(), "cp-hermetic-pi-home-"));
process.env.PI_HOME = scratchHome;
// Dashboard image uploads (src/viewer/uploads.ts) default to /tmp/cp-dashboard-uploads; no test may touch that
// shared production root, so the floor here is a scratch dir. Tests that upload still pass their own uploadRoot.
const scratchUploads = mkdtempSync(join(tmpdir(), "cp-hermetic-uploads-"));
process.env.CP_UPLOAD_ROOT = scratchUploads;

// Refresh frames go out per change, as the existing live-refresh assertions expect; a case opts in via its viewer env.
process.env.CP_VIEWER_REFRESH_WINDOW_MS = "0";

// The host's real gh (and its auth) must never be reachable from a test child: a stub goes first on PATH.
const ghStub = installGhStub();
process.env.PATH = `${ghStub}${delimiter}${process.env.PATH ?? ""}`;
delete process.env.GH_TOKEN;
delete process.env.GITHUB_TOKEN;

// pi-command-post-6wn: guard the real selector across the whole process, not just one
// test file — any test process (this file is preloaded into every one of them) that
// writes to the operator's real ~/.pi/command-post/operator-targets/selected.json is a
// regression, however it got there.
const REAL_SELECTOR = resolve(homedir(), ".pi", "command-post", "operator-targets", "selected.json");

function selectorSnapshot(): { existed: boolean; mtimeMs: number; hash: string } | undefined {
	if (!existsSync(REAL_SELECTOR)) return undefined;
	const stat = statSync(REAL_SELECTOR);
	const hash = createHash("sha256").update(readFileSync(REAL_SELECTOR)).digest("hex");
	return { existed: true, mtimeMs: stat.mtimeMs, hash };
}

const before = selectorSnapshot();

process.on("exit", () => {
	rmSync(scratchHome, { recursive: true, force: true });
	rmSync(ghStub, { recursive: true, force: true });
	rmSync(scratchUploads, { recursive: true, force: true });
	const after = selectorSnapshot();
	const changed = before === undefined ? after !== undefined : after === undefined || after.mtimeMs !== before.mtimeMs || after.hash !== before.hash;
	if (changed) {
		process.stderr.write(`[pi-command-post-6wn] the real operator-target selector changed during this test run: ${REAL_SELECTOR}\n`);
		process.exitCode = 1;
	}
});
