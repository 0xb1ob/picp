/** Host-controlled project preparation. Receipts describe one invocation and never authorize a command. */
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, lstatSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { paths, type Project, type FleetRecord } from "./contracts.ts";
import { atomicWriteJson } from "./json-store.ts";
import { DispatchError } from "./dispatch-error.ts";
import type { DepsOutcome } from "./worktree-deps.ts";
import { PermitError, withPermit, type PermitHandle } from "./resource-permits.ts";
import { featureForJob } from "./feature-plan.ts";
import { FleetStore } from "./fleet.ts";
import { ledgerJobsView } from "./ledger.ts";
import { assertNoAuthorityHold } from "./authority-hold.ts";
import { MandateStore } from "./mandate.ts";
import { ProjectRegistry } from "./projects.ts";
import { workspaceCommands, workspaceDigest, type WorkspaceCommand, type WorkspacePhase } from "./workspace-config.ts";

export { workspaceCommands, workspaceDigest };
export type { WorkspaceCommand, WorkspacePhase };

export interface WorkspaceInput {
	home: string;
	jobId: string;
	project: Project;
	worktree: string;
	leaseId?: string;
	expectedHead?: string;
	combined?: boolean;
}

interface Step {
	resources: string[];
	permit_id?: string;
	index: number;
	mode: WorkspaceCommand["mode"];
	command_sha256: string;
	cwd: string;
	timeout_seconds: number;
	outcome: "passed" | "failed" | "skipped";
	detail?: string;
	duration_ms: number;
}

export interface WorkspaceReceipt {
	phase: WorkspacePhase;
	job_id: string;
	project: string;
	lease_id: string | null;
	head: string | null;
	digest: string;
	dependencies: Record<string, string>;
	started_at: string;
	finished_at: string;
	steps: Step[];
	outcome: "passed" | "warning" | "failed";
	error?: string;
}

const exec = promisify(execFile);
const HOST_PATH = [dirname(process.execPath), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"];
const COMMON_INPUTS = ["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "Packages/manifest.json", "ProjectSettings/ProjectVersion.txt"];

class WorkspaceFailure extends Error {}

export function workspaceScratch(purpose: "environment" | "combined") {
	return mkdtempSync(join(realpathSync(tmpdir()), `picp-${purpose}-`));
}

function localPath(root: string, path: string, directory: boolean, optional = false): string | undefined {
	if (path === "." && directory) return root;
	let current = root;
	for (const part of path.split("/")) {
		current = join(current, part);
		const stat = lstatSync(current, { throwIfNoEntry: false });
		if (!stat && optional) return undefined;
		if (!stat || stat.isSymbolicLink()) throw new WorkspaceFailure(`missing or linked project path: ${path}`);
	}
	const stat = lstatSync(current);
	if (!(directory ? stat.isDirectory() : stat.isFile()) || !realpathSync(current).startsWith(root + sep)) {
		throw new WorkspaceFailure(`unsafe project path: ${path}`);
	}
	return current;
}

async function dependencies(project: Project, root: string): Promise<Record<string, string>> {
	const inputs = new Set(project.workspace?.inputs ?? []);
	const result: Record<string, string> = Object.create(null);
	for (const path of new Set([...inputs, ...COMMON_INPUTS])) {
		const file = localPath(root, path, false, !inputs.has(path));
		if (!file) continue;
		const hash = createHash("sha256");
		for await (const bytes of createReadStream(file)) hash.update(bytes);
		result[path] = hash.digest("hex");
	}
	return result;
}

function executable(program: string, root: string, clone: string): string {
	for (const candidate of isAbsolute(program) ? [program] : HOST_PATH.map((path) => join(path, program))) {
		if (!lstatSync(candidate, { throwIfNoEntry: false })) continue;
		const resolved = realpathSync(candidate);
		if (resolved.startsWith(root + sep) || resolved.startsWith(clone + sep)) throw new WorkspaceFailure("project executable refused");
		return candidate;
	}
	throw new WorkspaceFailure("executable not found on host");
}

async function runStep(command: WorkspaceCommand, root: string, clone: string, env: NodeJS.ProcessEnv, permit?: PermitHandle): Promise<string | undefined> {
	const cwd = localPath(root, command.cwd, true)!;
	const program = executable(command.argv[0]!, root, clone);
	return new Promise((resolve) => {
		const options = { cwd, env, shell: false, detached: true };
		const args = command.argv.slice(1);
		const child = permit
			? spawn(process.execPath, [fileURLToPath(new URL("./permit-runner.ts", import.meta.url))],
				{ ...options, stdio: ["ignore", "ignore", "ignore", "ipc"] })
			: spawn(program, args, { ...options, stdio: "ignore" });
		let failure: string | undefined;
		const timer = setTimeout(() => {
			failure = "timeout";
			if (!child.pid) return;
			try { process.kill(-child.pid, "SIGKILL"); }
			catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
					failure = "timeout, process group cleanup failed";
					child.kill("SIGKILL");
				}
			}
		}, command.timeout_seconds * 1000);
		child.on("error", (error: NodeJS.ErrnoException) => { failure = `spawn failed (${error.code ?? "unknown"})`; });
		let reported = !permit;
		if (permit && child.pid) {
			try {
				permit.starting(child.pid);
				child.once("message", (result: { failure: string | null }) => {
					reported = true;
					failure ??= result.failure ?? undefined;
				});
				child.send({ program, args });
			} catch (error) {
				failure = `permit launch: ${describe(error)}`;
				child.kill("SIGKILL");
			}
		}
		child.once("close", (code, signal) => {
			clearTimeout(timer);
			if (permit && child.pid) {
				// A child that daemonizes within our group must not block permit release forever.
				try {
					process.kill(-child.pid, "SIGKILL");
					failure ??= "child process outlived command";
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ESRCH") failure ??= "process group cleanup failed";
				}
			}
			resolve(failure ?? (!reported ? "supervisor interrupted" : signal ? `signal ${signal}` : code === 0 ? undefined : `exit ${code}`));
		});
	});
}

function describe(error: unknown): string {
	if (error instanceof WorkspaceFailure || error instanceof PermitError || error instanceof DispatchError) return error.message;
	return `host check failed (${(error as NodeJS.ErrnoException).code ?? "unknown"})`;
}

async function checkHead(root: string, clone: string, env: NodeJS.ProcessEnv, phase: WorkspacePhase): Promise<string> {
	const out = await exec("git", ["rev-parse", "--show-toplevel", "--git-common-dir", "--verify", "HEAD^{commit}"], { cwd: root, env, timeout: 15_000 });
	const [dir, common, head] = out.stdout.trimEnd().split("\n");
	if (!common || root === clone || realpathSync(resolve(root, common)) !== realpathSync(join(clone, ".git"))) {
		throw new WorkspaceFailure("expected a linked checkout of the registered project");
	}
	if (!dir || realpathSync(dir) !== root || !head || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head)) {
		throw new WorkspaceFailure("invalid checkout or HEAD");
	}
	if (phase !== "setup") {
		const status = await exec("git", ["-c", "core.fsmonitor=false", "status", "--porcelain", "--untracked-files=normal"],
			{ cwd: root, env, timeout: 30_000 });
		if (status.stdout) throw new WorkspaceFailure("validation requires a clean checkout of the selected commit");
	}
	return head;
}

export function workspaceReceiptPath(input: Pick<WorkspaceInput, "home" | "jobId" | "combined">, phase: WorkspacePhase): string {
	const file = phase === "setup" ? (input.combined ? "combined-setup.json" : "workspace.json")
		: phase === "combined_validate" ? "combined-checks.json" : "workspace-validation.json";
	return join(input.home, paths.runDir(input.jobId), file);
}

async function runWorkspace(input: WorkspaceInput, phase: WorkspacePhase): Promise<WorkspaceReceipt | undefined> {
	const { leaseId, jobId, home } = input;
	const project = structuredClone(input.project);
	if (!project.workspace || (phase !== "setup" && !project.workspace[phase]?.length)) return undefined;
	const file = workspaceReceiptPath(input, phase);
	const registry = new ProjectRegistry({ home });
	const digest = workspaceDigest(project);
	const check = () => {
		const current = registry.require(project.name);
		if (current.archived || workspaceDigest(current) !== digest) throw new WorkspaceFailure("workspace configuration changed");
	};
	const commands = workspaceCommands(project, phase);
	const receipt: WorkspaceReceipt = {
		phase, job_id: jobId, project: project.name, digest, lease_id: leaseId ?? null, head: null, dependencies: {},
		started_at: new Date().toISOString(), finished_at: "", outcome: "failed",
		steps: commands.map(({ argv, cwd, timeout_seconds, mode, resources }, index) => ({
			index, cwd, timeout_seconds, mode, resources, outcome: "skipped", duration_ms: 0,
			command_sha256: createHash("sha256").update(JSON.stringify(argv)).digest("hex"),
		})),
	};
	// A crash during preparation must not leave the previous lease looking ready.
	atomicWriteJson(file, { ...receipt, outcome: "running" });
	let scratch: string | undefined;
	try {
		check();
		const root = realpathSync(input.worktree);
		const clone = registry.assertCanonicalClone(project.name);
		scratch = workspaceScratch("environment");
		const env = {
			HOME: scratch, TMPDIR: scratch, PATH: HOST_PATH.join(":"), LANG: "en_US.UTF-8", CI: "true",
			GIT_CONFIG_GLOBAL: "/dev/null", GIT_NO_REPLACE_OBJECTS: "1", GIT_TERMINAL_PROMPT: "0", GIT_PAGER: "cat",
		};
		receipt.head = await checkHead(root, clone, env, phase);
		if (input.expectedHead && receipt.head !== input.expectedHead) throw new WorkspaceFailure("HEAD differs from requested commit");
		receipt.dependencies = await dependencies(project, root);
		const run = async (step: Step) => {
			const started = performance.now();
			try {
				step.detail = await withPermit(home, jobId, step.resources, async (permit) => {
					step.permit_id = permit?.id;
					check();
					return runStep(commands[step.index]!, root, clone, env, permit);
				});
			} catch (error) {
				step.detail = describe(error);
			}
			step.duration_ms = Math.round(performance.now() - started);
			step.outcome = step.detail ? "failed" : "passed";
		};
		// Only steps explicitly independent of the readiness chain may overlap it. Never outlive the lease.
		const background = receipt.steps.filter((s) => s.mode === "background").map(run);
		for (const step of receipt.steps) {
			if (step.mode === "background") continue;
			await run(step);
			if (step.outcome === "failed" && step.mode === "required") {
				receipt.error = `${phase} step ${step.index + 1} failed: ${step.detail}`;
				break;
			}
		}
		await Promise.all(background);
		if (receipt.error) throw new WorkspaceFailure(receipt.error);
		if (await checkHead(root, clone, env, phase) !== receipt.head) throw new WorkspaceFailure("HEAD changed");
		if (JSON.stringify(await dependencies(project, root)) !== JSON.stringify(receipt.dependencies)) {
			throw new WorkspaceFailure("workspace inputs changed");
		}
		check();
		receipt.outcome = receipt.steps.some((step) => step.outcome === "failed") ? "warning" : "passed";
	} catch (error) {
		receipt.error = describe(error);
	} finally {
		if (scratch) {
			try { rmSync(scratch, { recursive: true, force: true }); }
			catch (error) {
				receipt.outcome = "failed";
				receipt.error = `${receipt.error ?? phase}: temporary home cleanup failed: ${describe(error)}`;
			}
		}
		receipt.finished_at = new Date().toISOString();
		atomicWriteJson(file, receipt);
	}
	return receipt;
}

export const prepareWorkspace = (input: WorkspaceInput) => runWorkspace(input, "setup");
export const validateContribution = (input: WorkspaceInput) => runWorkspace(input, "contribution_validate");
export const validateCombinedWorkspace = (input: WorkspaceInput) => runWorkspace(input, "combined_validate");
export const validateWorkspace = (input: WorkspaceInput) => runWorkspace(input, "validate");

export async function requireWorkspace(input: WorkspaceInput): Promise<DepsOutcome> {
	const receipt = await prepareWorkspace(input);
	if (!receipt || receipt.outcome === "failed") {
		throw new DispatchError(`${input.jobId}: environment failure: ${receipt?.error ?? "no configuration"}; see ${workspaceReceiptPath(input, "setup")}`);
	}
	const warnings = receipt.steps.filter((step) => step.outcome === "failed").map((step) => `step ${step.index + 1}: ${step.detail}`);
	const detail = `Host workspace setup ${receipt.outcome} (${receipt.steps.length} steps; ${receipt.digest.slice(0, 12)})`;
	const contributor = input.project.workspace?.contribution_validate && featureForJob(input.home, input.jobId)?.member.role === "contributor";
	const validate = workspaceCommands(input.project, contributor ? "contribution_validate" : "validate").map(({ argv, cwd }) => `${JSON.stringify(argv)} in ${cwd}`);
	const note = [detail, ...warnings, ...(validate.length ? [`Project validation: ${validate.join(", ")}`] : [])].join(". ");
	return { outcome: receipt.steps.length ? "current" : "skipped", detail, note };
}

export async function prepareRelaunchWorkspace(home: string, record: FleetRecord, store?: MandateStore): Promise<void> {
	if (record.kind !== "ship") return;
	const project = new ProjectRegistry({ home }).get(record.project);
	if (!project?.workspace) return;
	const fleet = new FleetStore({ home });
	const mandates = store ?? new MandateStore(home);
	const jobId = record.job_id;
	const subject = { jobId, project: record.project, kind: record.kind };
	const before = mandates.selection("promote", subject, fleet.read().jobs)?.grant.id;
	await requireWorkspace({ home, jobId, project, worktree: record.worktree, leaseId: record.lease_id });
	const jobs = fleet.read().jobs;
	const active = fleet.require(jobId);
	const issue = ledgerJobsView(home).find(job => job.id === jobId);
	if (!issue || ["closed", "deferred"].includes(issue.status) || active.phase !== record.phase ||
		active.lease_id !== record.lease_id || active.worktree !== record.worktree || active.worker.pid !== record.worker.pid) {
		throw new DispatchError(`${jobId}: job or lease changed during workspace setup`);
	}
	assertNoAuthorityHold(mandates, subject);
	if (record.phase === "awaiting_contributions") {
		const { bindFeatureDispatch, verifyFeatureAdmission } = await import("./feature-dispatch.ts");
		const bound = bindFeatureDispatch(home, { jobId });
		const access = await mandates.assertDispatchAllowed({ ...subject, risk: bound.risk ?? record.routing?.risk }, jobs);
		verifyFeatureAdmission(home, issue, mandates, access.selected?.id, fleet);
	} else if (mandates.assertPermitted("promote", subject, jobs).selected?.id !== before) {
		throw new DispatchError(`${jobId}: authority changed during workspace setup`);
	}
}
