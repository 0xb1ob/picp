/**
 * An implementer's write guard binds only the home default and the exclusions of grants covering its own job:
 * `.github/workflows/` is writable unless one of those lists it, and another job's grant never taints it.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_ORIGIN, EMPTY_USAGE, isoTimestamp } from "../../src/contracts.ts";
import { implementerExclusions, writeScopeGuard } from "../../src/drivers/claude-roles.ts";
import { FleetStore } from "../../src/fleet.ts";
import { MandateStore } from "../../src/mandate.ts";
import { createScratchHome } from "../harness/index.ts";

const WORKFLOWS = ".github/workflows/";

// Scenario: Given jobs A and B each under their own grant and only B's grant lists .github/workflows/, When each
//   implementer's exclusions are read, Then A's omit it and B's keep it; a home default listing it binds both.
test("implementer exclusions: workflows writable when no covering grant lists it, refused when one does", async () => {
	const home = createScratchHome();
	const root = mkdtempSync(join(tmpdir(), "cp-impl-excl-"));
	try {
		const fleet = new FleetStore({ home: home.path });
		const mandates = new MandateStore(home.path);
		for (const id of ["cp-job-a", "cp-job-b"]) {
			await fleet.add({ job_id: id, project: "demo", kind: "ship", delivery: "pr", origin: DEFAULT_ORIGIN, phase: "held", reported_at: isoTimestamp(), worker: { pid: process.pid, session_id: "s", session_file: join(home.path, "s.jsonl"), profile: "implementer", role: "implementer", model: "mock/implementer", started_at: isoTimestamp() }, worktree: join(root, id), branch: id, dispatched_at: isoTimestamp(), usage: EMPTY_USAGE });
			mandates.issue({
				projects: ["demo"], objective: id, job_ids: [id], expiry: isoTimestamp(new Date(Date.now() + 86_400_000)),
				spend_cap: { usd: 5, tokens: 100_000 }, job_cap: 2, ...(id === "cp-job-b" ? { exclusions: { paths: [WORKFLOWS] } } : {}),
			});
		}
		const a = implementerExclusions(home.path, "cp-job-a");
		const b = implementerExclusions(home.path, "cp-job-b");
		assert.equal(a.includes(WORKFLOWS), false, `A: ${a}`);
		assert.equal(b.includes(WORKFLOWS), true, `B: ${b}`);

		const worktree = join(root, "cp-job-a");
		mkdirSync(join(worktree, ".github", "workflows"), { recursive: true });
		const write = (excludePaths: readonly string[]) => writeScopeGuard(
			{ job_id: "cp-job-a", kind: "ship", role: "implementer", delivery: "pr", runDir: root, worktree, excludePaths }, [], "implementer",
		)({ name: "write", input: { path: join(worktree, ".github", "workflows", "ci.yml") } });
		assert.equal(write(a), undefined);
		assert.match(write(b) ?? "", /an excluded path/);
	} finally {
		rmSync(root, { recursive: true, force: true });
		home.cleanup();
	}
});
