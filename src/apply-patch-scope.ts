/** apply_patch's write scope: the native implementer's (worktree only, no `.git`, no `exclude_paths`) plus key paths. */
import { worktreePathRefusal } from "./drivers/claude-bash-scope.ts";
import { implementerExclusions } from "./drivers/claude-roles.ts";
import { isKeyPath, keyReadRefusal } from "./worker-host-guard.ts";

/** A refusal per named path; the job's `exclude_paths` are read now, so a grant issued mid-run binds the next patch. */
export function patchPathGuard(home: string, jobId: string, worktree: string): (path: string) => string | undefined {
	const excluded = implementerExclusions(home, jobId);
	return (path) => (isKeyPath(path) ? keyReadRefusal(path) : worktreePathRefusal(path, worktree, excluded));
}
