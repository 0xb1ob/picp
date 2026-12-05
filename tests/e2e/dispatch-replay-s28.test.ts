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
import { acquireLockAt } from "../../src/settings-lock.ts";
import { paths } from "../../src/contracts.ts";
import { chmodSync, existsSync, rmSync } from "node:fs";

for (const corrupt of [false, true, "missing", "journal"] as const) {
	test(`S28: restarted dispatch uses the bound task and attachment (corrupt=${corrupt})`, { timeout: 120_000 }, async t => {
		const b = await dispatchS29(t), model = b.provider.addScript("snapshot", [{ kind: "text", text: "received" }]);
		const blocker = await b.ledger.create({ title: "first", project: "demo", delivery: "local", kind: "ship" });
		const job = await b.ledger.create({ title: "next", project: "demo", delivery: "local", kind: "ship" });
		await b.ledger.addDep(job.id, blocker.id);
		const task = join(b.home, "task.md"), file = join(b.clone, "contract.md");
		writeFileSync(task, "task A"); writeFileSync(file, "approved A");
		const args = { job_id: job.id, task_file: task, attachments: [file], model };
		const first = await b.run([{ kind: "tool_calls", calls: [{ name: "cp_dispatch", args }] }]);
		assert.equal(first[0]?.result.details?.state, "armed", JSON.stringify(first));
		await b.closeParents();
		const root = join(b.home, paths.runDir(job.id), "approved-inputs");
		const { digest } = JSON.parse(readFileSync(join(root, "dispatch.json"), "utf8"));
		const armed = JSON.parse(readFileSync(join(b.home, LAYOUT.armedDispatchFile), "utf8"));
		assert.equal(armed.entries[0].request.approved_generation, digest);
		const blob = join(root, digest, "attachment-1-contract.md");
		writeFileSync(task, "task B"); writeFileSync(file, "unapproved B");
		if (corrupt === "missing") rmSync(root, { recursive: true });
		else if (corrupt === "journal") {
			const binding = join(root, "dispatch.json"), before = readFileSync(binding);
			await addTaskAddendum({ ledger: b.ledger, jobId: job.id, text: "Include tests", quote: "Include tests", reason: "scope", operatorTexts: ["Include tests"] });
			writeFileSync(binding, before); // State left by a crash between journal append and binding replacement.
		}
		else if (corrupt) { chmodSync(blob, 0o600); writeFileSync(blob, "corrupt"); }
		await b.ledger.close(blocker.id, "completed");
		const outcomes = await b.run(corrupt === true || corrupt === "journal" ? [{ kind: "tool_calls", calls: [{ name: "cp_dispatch", args }] }] : []);
		if (corrupt) {
			if (corrupt === true) {
				assert.equal(outcomes[0]?.isError, true);
				assert.match(JSON.stringify(outcomes[0]?.result), /attachment-1-contract\.md: corrupt approved input/);
			} else if (corrupt === "missing") assert.equal(existsSync(root), false, "missing approved bytes were not recaptured");
			await waitFor(() => readFileSync(join(b.home, LAYOUT.wakeupsFile), "utf8"), s => s.includes(`armed-dispatch:dropped:${job.id}`), { what: "corrupt replay dropped" });
			if (corrupt === "journal") assert.match(JSON.stringify(outcomes[0]?.result), /addenda\.md differs from the authorized amendment journal/);
			assert.equal(requireBrief(), undefined);
		} else {
			await waitFor(requireBrief, s => !!s?.includes(digest), { what: "bound generation in first brief" });
			assert.equal(readFileSync(join(b.home, paths.originalTaskFile(job.id)), "utf8"), "task A");
			assert.equal(readFileSync(blob, "utf8"), "approved A");
		}
		function requireBrief() { try { return readFileSync(join(b.home, paths.briefFile(job.id)), "utf8"); } catch { return undefined; } }
	});
}

test("S28: first binding and amendment contend on one job lock across processes before replay", { timeout: 120_000 }, async t => {
	const b = await dispatchS29(t), model = b.provider.addScript("locked", [{ kind: "text", text: "received" }]);
	const create = (title: string) => b.ledger.create({ title, project: "demo", kind: "ship", delivery: "local" });
	const job = await create("dependent"), blocker = await create("first");
	await b.ledger.addDep(job.id, blocker.id);
	const run = join(b.home, paths.runDir(job.id)), task = join(b.home, "task.md");
	writeFileSync(task, "approved task");
	const call = { name: "cp_dispatch", args: { job_id: job.id, task_file: task, model } };
	const lock = acquireLockAt(join(run, "approved-inputs.lock"));
	assert.ok(lock.ok);
	try {
		const [armed, amend] = await b.run([{ kind: "tool_calls", calls: [call] }, { kind: "tool_calls", calls: [{ name: "cp_job", args: { action: "amend", job_id: job.id, text: "Include tests", quote: "Include tests", reason: "scope" } }] }], {}, "Include tests");
		assert.equal(armed?.result.details?.state, "armed");
		assert.match(JSON.stringify(armed?.result), /binding deferred to replay/);
		assert.match(JSON.stringify(amend?.result), /approved-inputs.lock/);
		assert.equal(existsSync(join(run, "approved-inputs", "dispatch.json")), false);
		assert.equal(existsSync(join(b.home, paths.taskAddendaFile(job.id))), false);
	} finally { lock.release(); }
	await b.closeParents();
	await b.run([{ kind: "tool_calls", calls: [call] }]);
	await b.closeParents();
	await addTaskAddendum({ ledger: b.ledger, jobId: job.id, text: "Include tests", quote: "Include tests", reason: "scope", operatorTexts: ["Include tests"] });
	await b.ledger.close(blocker.id, "completed");
	await b.run([]);
	await waitFor(() => existsSync(join(b.home, paths.briefFile(job.id))), Boolean, { what: "replayed worker brief" });
	assert.match(readFileSync(join(b.home, paths.briefFile(job.id)), "utf8"), /Include tests/);
});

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
