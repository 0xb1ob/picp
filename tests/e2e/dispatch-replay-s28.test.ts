import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { isoTimestamp, LAYOUT } from "../../src/contracts.ts";
import { ScheduleRunStore } from "../../src/schedule-runs.ts";
import { policyFromLegacy } from "../../src/viewer/schedule-policy.ts";
import { COMMAND_POST_EXTENSION, createAgentDir, createScratchHome, createScratchLedger, MockProvider, startPiChild, waitFor } from "../harness/index.ts";
import { dispatchS29 } from "../harness/dispatch-s29.ts";
import { addTaskAddendum } from "../../src/task-addenda.ts";
import { paths } from "../../src/contracts.ts";
import { FleetStore } from "../../src/fleet.ts";
import { git, leaseState } from "../harness/index.ts";
import { chmodSync, existsSync, rmSync } from "node:fs";

for (const corrupt of [false, true, "missing"] as const) {
	test(`S28: restarted dispatch uses the bound task and attachment (corrupt=${corrupt})`, { timeout: 120_000 }, async t => {
		const b = await dispatchS29(t);
		const blocker = await b.ledger.create({ title: "first", project: "demo", delivery: "local", kind: "ship" });
		const job = await b.ledger.create({ title: "next", project: "demo", delivery: "local", kind: "ship" });
		const model = b.provider.addScript("snapshot", [
			{ kind: "tool_calls", calls: [{ name: "bash", args: { command: "test -z \"$(git status --porcelain --untracked-files=all)\" && echo edited >> README.md && git add -- README.md && git commit -qm edited && git push -qu origin HEAD" } }] },
			{ kind: "tool_calls", calls: [{ name: "report_result", args: () => ({ job_id: job.id, kind: "ship", status: "done", branch: job.id, head_sha: git(b.clone, "ls-remote", "origin", `refs/heads/${job.id}`).split("\t")[0], summary: "Edited README." }) }] },
			{ kind: "text", text: "received" },
		]);
		await b.ledger.addDep(job.id, blocker.id);
		const task = join(b.home, "task.md"), file = join(b.clone, "contract.md");
		writeFileSync(task, "task A"); writeFileSync(file, "approved A");
		const args = { job_id: job.id, task_file: task, attachments: [file], model };
		const amend = (text: string) => addTaskAddendum({ ledger: b.ledger, jobId: job.id, text, quote: text, reason: "scope", operatorTexts: [text] });
		if (!corrupt) await amend("Approved at admission");
		const first = await b.run([{ kind: "tool_calls", calls: [{ name: "cp_dispatch", args }] }]);
		assert.equal(first[0]?.result.details?.state, "armed", JSON.stringify(first));
		await b.closeParents();
		const root = join(b.home, paths.runDir(job.id), "approved-inputs");
		const armed = JSON.parse(readFileSync(join(b.home, LAYOUT.armedDispatchFile), "utf8"));
		const digest = armed.entries[0].request.approved_generation;
		assert.match(digest, /^[a-f0-9]{64}$/);
		const blob = join(root, digest, "attachment-1-contract.md");
		writeFileSync(task, "task B"); writeFileSync(file, "unapproved B");
		if (!corrupt) await amend("Later journal addition");
		if (corrupt === "missing") rmSync(root, { recursive: true });
		else if (corrupt) { chmodSync(blob, 0o600); writeFileSync(blob, "corrupt"); }
		await b.ledger.close(blocker.id, "completed");
		await b.run([]);
		if (corrupt) {
			if (corrupt === true) await waitFor(() => JSON.stringify(b.provider.requests("s29-parent-1")), s => s.includes("attachment-1-contract.md: corrupt approved input"), { what: "replay refusal names the corrupt attachment" });
			else assert.equal(existsSync(root), false, "missing approved bytes were not recaptured");
			await waitFor(() => readFileSync(join(b.home, LAYOUT.wakeupsFile), "utf8"), s => s.includes(`armed-dispatch:dropped:${job.id}`), { what: "corrupt replay dropped" });
			assert.equal(requireBrief(), undefined);
		} else {
			await waitFor(requireBrief, s => !!s?.includes(digest), { what: "bound generation in first brief" });
			assert.equal(readFileSync(join(b.home, paths.originalTaskFile(job.id)), "utf8"), "task A");
			assert.equal(readFileSync(blob, "utf8"), "approved A");
			const lease = await waitFor(() => new FleetStore({ home: b.home }).get(job.id)?.worktree, Boolean, { what: "replayed lease" });
			await waitFor(() => new FleetStore({ home: b.home }).get(job.id)?.phase, phase => phase === "held", { what: "reported replay commit" });
			assert.equal(git(lease!, "status", "--porcelain", "--untracked-files=all"), "");
			assert.equal(git(lease!, "diff", "--name-only", "HEAD^", "HEAD"), "README.md");
			await b.closeParents();
			const [end] = await b.run([{ kind: "tool_calls", calls: [{ name: "cp_teardown", args: { job_id: job.id } }] }]);
			assert.equal(end?.result.details?.lease_returned, true, JSON.stringify(end));
			assert.notEqual(leaseState(b.clone, lease!), "held");
			const frozen = readFileSync(join(root, digest, "addenda.md"), "utf8");
			assert.match(frozen, /Approved at admission/);
			assert.doesNotMatch(frozen, /Later journal addition/);
		}
		function requireBrief() { try { return readFileSync(join(b.home, paths.briefFile(job.id)), "utf8"); } catch { return undefined; } }
	});
}

for (const [kind, variant, title] of [
	["queue", "stale", "S28: queue startup drops stale requests"],
	["queue", "scheduler-fault", "S28: scheduler ledger fault still drains queue requests"],
	["armed", "scheduler-fault", "S28: scheduler ledger fault still releases armed requests"],
	["queue", "corrupt", "S28: queue startup preserves corrupt requests"],
	["queue", "foreign-owner", "S28: queue startup respects a foreign owner"],
	["armed", "stale", "S28: armed startup drops stale requests and keeps blocked ones"],
	["armed", "corrupt", "S28: armed startup preserves corrupt requests"],
	["armed", "foreign-owner", "S28: armed startup respects a foreign owner"],
] as const) {
		test(title, { timeout: 120_000 }, async (t) => {
			const home = createScratchHome();
			const scratch = createScratchLedger({ home: home.path, knownProjects: ["demo"] });
			const closed = await scratch.ledger.create({ title: "closed", project: "demo", kind: "ship", delivery: "local" });
			await scratch.ledger.close(closed.id, "dropped: superseded");
			const open = await scratch.ledger.create({ title: "preflight refusal", project: "demo", kind: "ship", delivery: "local" });
			const blocked = await scratch.ledger.create({ title: "waiting", project: "demo", kind: "ship", delivery: "local" });
			await scratch.ledger.addDep(blocked.id, closed.id);
			const ids = [closed.id, "cp-missing", open.id, ...(kind === "armed" ? [blocked.id] : [])];
			const file = join(home.path, kind === "queue" ? LAYOUT.dispatchQueueFile : LAYOUT.armedDispatchFile);
			const at = "2026-10-04T15:00:00Z";
			const entries = ids.map((id) => ({ job_id: id, request: { task: "retained task" }, ...(kind === "queue" ? { queued_at: at, attempts: 0 } : { armed_at: at, blockers: [closed.id] }) }));
			mkdirSync(dirname(file), { recursive: true });
			const before = variant === "corrupt" ? "{ not json" : JSON.stringify({ schema_version: 1, entries });
			writeFileSync(file, before);
			if (variant === "foreign-owner") writeFileSync(join(home.path, LAYOUT.parentLock), JSON.stringify({ schema_version: 1, pid: process.pid, started_at: isoTimestamp(), home: home.path }));
			if (variant === "scheduler-fault") {
				const runs = new ScheduleRunStore({ home: home.path });
				const policy = policyFromLegacy({ id: "sch-123456", name: "S28 result", project: "demo", mandate_id: "md-123456", enabled: true, created_at: at, trigger: { type: "manual" }, job: { title: "S28 result", kind: "research", delivery: "answer" } }, {
					seed_mandate_id: "md-123456", channel: "operator_chat", objective: "S28 result", expiry_hours: 1, spend_usd: 10, spend_tokens: 1000, job_cap: 6,
					allowed_actions: ["plan", "review"], ask_on: ["merge", "risk:high"], approval: { operator_quote: "Run the report", decided_by: "operator-quote", approved_at: at },
				});
				await runs.createRun({ schema_version: 1, id: "run-20261004150000-abcdef", schedule_id: policy.schedule_id, policy_revision: 1, policy, trigger: { via: "slot", at }, anchor_job_id: null, members: [], phase: "accepted", outcome: null, started_at: at, deadline_at: "2026-10-04T16:00:00Z", risk_preapproved: [], authority_log: [], cap_notices: [],
					result: { source_key: "s28-pending-result", job_id: null, generation: null, outcome: "completed", headline: "S28 completed before the ledger fault", at, links: [], answer_id: null, delivered_at: null },
				});
			}
			if (variant === "scheduler-fault") writeFileSync(join(home.path, LAYOUT.jobsFile), "{ corrupt ledger");
			const provider = await MockProvider.start();
			const model = provider.addScript(`startup-${kind}-${variant}`, [
				...(variant === "corrupt" ? [{ kind: "tool_calls" as const, calls: [{ name: "cp_dispatch", args: { job_id: blocked.id, task: "do not overwrite corrupt state" } }] }] : []),
				{ kind: "text", text: "checked" },
			]);
			const agent = createAgentDir({ provider });
			const child = startPiChild({ cwd: home.path, model, env: { ...agent.env, CP_HOME: home.path }, extensions: [COMMAND_POST_EXTENSION] });
			t.after(async () => { await child.close(); agent.cleanup(); await provider.stop(); scratch.cleanup(); home.cleanup(); });
			await child.prompt("inspect startup");
			await child.waitForSettled(60_000);
			if (variant === "foreign-owner") {
				assert.equal(JSON.parse(readFileSync(join(home.path, LAYOUT.parentLock), "utf8")).pid, process.pid);
				assert.equal(readFileSync(file, "utf8"), before, "foreign owner cannot drain");
				return;
			}
			const wakes = await waitFor(() => {
				try { return readFileSync(join(home.path, LAYOUT.wakeupsFile), "utf8"); } catch { return ""; }
			}, (text) => text.includes(variant === "corrupt" ? "failed:" : open.id), { timeoutMs: 15_000, what: `${kind} startup wake` });
			if (variant === "corrupt") {
				assert.match(wakes, /refusing to read an unparseable/);
				assert.equal(readFileSync(file, "utf8"), before, "corrupt state is never overwritten");
				const end = child.eventsOfType("tool_execution_end").find((event) => event.toolName === "cp_dispatch") as { isError?: boolean; result?: unknown };
				assert.equal(end.isError, true);
				assert.match(JSON.stringify(end.result), /unparseable/);
			} else {
				for (const id of ids.slice(0, variant === "scheduler-fault" ? ids.length : 3)) assert.ok(wakes.includes(`dropped:${id}:`), `terminal outcome for ${id}`);
				const after = JSON.parse(readFileSync(file, "utf8"));
				assert.deepEqual(after.entries.map((entry: { job_id: string }) => entry.job_id), kind === "armed" && variant !== "scheduler-fault" ? [blocked.id] : []);
				assert.equal((wakes.match(/:dropped:/g) ?? []).length, variant === "scheduler-fault" ? ids.length : 3, "one terminal wake per request");
			}
			if (variant === "scheduler-fault") {
				// M2 PR2: a short result is delivered inline on its run (no answers journal), never as a report.
				const result = await waitFor(() => new ScheduleRunStore({ home: home.path }).run("run-20261004150000-abcdef")!.result!, (row) => !!row.delivered_at, { timeoutMs: 5_000, what: "schedule result delivered despite scheduler ledger fault" });
				assert.equal(result.source_key, "s28-pending-result");
				assert.match(result.headline, /S28 completed before the ledger fault/);
				assert.equal(result.report_href, undefined);
			}
		});
}
