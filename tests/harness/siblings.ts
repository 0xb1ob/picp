/**
 * Sibling-snapshot fixtures: a registered `sib` project whose default branch holds a read sentinel, env/secret files
 * and three symlinks; `cloneAs` for other registered projects; multi-project grants with explicit fixture caps.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { isoTimestamp } from "../../src/contracts.ts";
import { MandateStore } from "../../src/mandate.ts";
import { ProjectRegistry } from "../../src/projects.ts";
import { createScratchRepo, git } from "./index.ts";

export const READ_SENTINEL = "SIBLING-READ-SENTINEL";
export const ENV_SENTINEL = "SIBLING-ENV-SENTINEL";
export const SECOND_SENTINEL = "SIBLING-SECOND-SENTINEL";
const FAR = () => isoTimestamp(new Date(Date.now() + 7 * 24 * 3600_000));

export function siblingFixtures(t: TestContext, home: string) {
	const registry = new ProjectRegistry({ home });
	const mandates = new MandateStore(home);
	const repos: Array<ReturnType<typeof createScratchRepo>> = [];
	t.after(() => { for (const repo of repos) repo.cleanup(); });
	/** Registers `name`, clones its scratch repo into the canonical clone, then points origin at `url` when given. */
	async function cloneAs(name: string, url?: string, files?: Record<string, string>) {
		const repo = createScratchRepo({ name, ...(files ? { files } : {}) });
		repos.push(repo);
		await registry.register({ name, clone_url: url ?? (repo.remote as string), delivery: "local" });
		execFileSync("git", ["clone", "--quiet", repo.remote as string, registry.pathOf(name)]);
		if (url) git(registry.pathOf(name), "remote", "set-url", "origin", url);
		return repo;
	}
	async function sibSetup() {
		const secrets = Object.fromEntries([".env", "config/.env.production", "secrets/key.txt"].map((file) => [file, `${ENV_SENTINEL}\n`]));
		const repo = createScratchRepo({ name: "sib", files: { "README.md": `# sib ${READ_SENTINEL}\n`, ...secrets } });
		repos.push(repo);
		symlinkSync("secrets/key.txt", join(repo.path, "token-link"));
		symlinkSync("/etc/hostname", join(repo.path, "ext-link"));
		symlinkSync("README.md", join(repo.path, "readme-link"));
		repo.commitAll("sibling fixture");
		repo.git("push", "--quiet", "origin", "main");
		await registry.register({ name: "sib", clone_url: repo.remote as string, delivery: "local" });
		const clone = registry.pathOf("sib");
		execFileSync("git", ["clone", "--quiet", repo.remote as string, clone]);
		const sha = () => git(clone, "rev-parse", "origin/main");
		/** What the canonical clone holds, so a test can prove nothing a worker did reached it. */
		const state = () => ({
			refs: git(clone, "for-each-ref"), remote: git(clone, "ls-remote", "origin"), status: git(clone, "status", "--porcelain"),
			readme: readFileSync(join(clone, "README.md"), "utf8"),
		});
		/** Moves sib's origin/main to a second-sentinel README and fetches it: the test fetches, the product never does. */
		const advance = () => {
			repo.write("README.md", `# sib ${SECOND_SENTINEL}\n`);
			repo.commitAll("second");
			repo.git("push", "--quiet", "origin", "main");
			git(clone, "fetch", "--quiet", "origin");
			return sha();
		};
		return { repo, clone, sha, state, advance };
	}
	const grantFor = (projects: string[]) =>
		mandates.issue({ projects, objective: "plan", expiry: FAR(), spend_cap: { usd: 100, tokens: 10_000_000 }, job_cap: 10 });
	return { registry, mandates, cloneAs, sibSetup, grantFor };
}
