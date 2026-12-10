/**
 * R: the required pure-function table for quiet relays (plan cp-plan-quiet-relay-csca, addendum 2): `routineClass`
 * with explicit inputs, the thin `routineWake` wrapper over a scratch fleet, and `routineRelay` at delivery.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { EMPTY_USAGE, type FleetRecord, isoTimestamp, LAYOUT } from "../src/contracts.ts";
import type { BridgeRelay } from "../src/cp-bridge.ts";
import { FleetStore } from "../src/fleet.ts";
import { IntegrationHolds } from "../src/integration-hold.ts";
import { routineRelay } from "../src/operator-delivery.ts";
import { type RoutineInput, routineClass, routineWake, wakeTrigger } from "../src/wake-noise.ts";
import { createScratchHome } from "./harness/index.ts";

const ci = (...events: string[]): RoutineInput => ({ trigger: "ci", ci: events });
const envelope = (verdict: string, job?: { kind: string; delivery: string }): RoutineInput => ({ trigger: "envelope", verdict, ...(job ? { job } : {}) });

test("R-class: routineClass is routine only for facts code already handled", () => {
	const rows: Array<[string, RoutineInput, boolean]> = [
		["ci green", ci("ci_green"), true], ["ci green twice", ci("ci_green", "ci_green"), true],
		["ci failed", ci("ci_failed"), false], ["ci green and failed", ci("ci_green", "ci_failed"), false],
		["pr merged", ci("pr_merged"), false], ["pr closed", ci("pr_closed"), false], ["no ci facts", ci(), false],
		["gate proceed", { trigger: "verdict", verdict: "proceed" }, true], ["gate revise", { trigger: "verdict", verdict: "revise" }, true],
		["gate escalate", { trigger: "verdict", verdict: "escalate" }, false], ["gate verdict absent", { trigger: "verdict" }, false],
		["answered", { trigger: "answered" }, true],
		["held PR waiting", { trigger: "recovery", durable: ["continuation:window:x"] }, true],
		["resolve stop", { trigger: "recovery", durable: ["continuation:j:1:abc:ci:resolve"] }, true],
		["held PR landed", { trigger: "recovery", durable: ["continuation:done:x"] }, false],
		["restart recovery", { trigger: "recovery", durable: ["recovery:x"] }, false], ["recovery without id", { trigger: "recovery" }, false],
		...["death", "bound", "wedged", "unreported", "unstamped"].map((trigger): [string, RoutineInput, boolean] => [trigger, { trigger }, false]),
		["revision landed: done ship+pr", envelope("done", { kind: "ship", delivery: "pr" }), true],
		["gate running: done research+pipeline", envelope("done", { kind: "research", delivery: "pipeline" }), true],
		["answer: done research+answer", envelope("done", { kind: "research", delivery: "answer" }), false],
		["done ship+local", envelope("done", { kind: "ship", delivery: "local" }), false],
		["failed ship+pr", envelope("failed", { kind: "ship", delivery: "pr" }), false],
		["done with no job", envelope("done"), false],
	];
	for (const [name, input, expected] of rows) assert.equal(routineClass(input), expected, name);
});

test("R-wake: routineWake reads the fleet for envelope jobs, honours the kill switch and fails open", async (t) => {
	const home = createScratchHome();
	t.after(() => home.cleanup());
	const at = isoTimestamp();
	const fleet = new FleetStore({ home: home.path });
	const record = (job_id: string, kind: FleetRecord["kind"], delivery: FleetRecord["delivery"]): FleetRecord => ({
		job_id, project: "demo", kind, delivery, origin: "terminal", phase: "waiting", worktree: "/wt", branch: job_id, dispatched_at: at, usage: EMPTY_USAGE,
		worker: { pid: process.pid, session_id: job_id, session_file: "/s.jsonl", profile: "implementer", role: "implementer", model: "mock/model", started_at: at },
	});
	await fleet.add(record("cp-pr1", "ship", "pr"));
	await fleet.add(record("cp-ans1", "research", "answer"));
	const message = (kind: string, details: Record<string, unknown>) => ({ role: "custom", customType: `cp-${kind}`, content: "", details: { ...details, cp_wakeup: { kind, job_id: "cp-pr1", issued_at: at } } });
	const green = wakeTrigger(message("ci", { ci: [{ event: "ci_green" }] }), []);
	const report = (job_id: string, accepted = true) => wakeTrigger(message("envelope", { job_id, accepted, status: "done", summary: "s" }), []);
	assert.equal(routineWake(home.path, [green, report("cp-pr1")]), true, "all routine");
	assert.equal(routineWake(home.path, [green, report("cp-ans1")]), false, "a requested answer is actionable");
	assert.equal(routineWake(home.path, [report("cp-pr1", false)]), false, "an envelope trigger with no accepted envelope");
	assert.equal(routineWake(home.path, [report("cp-unknown")]), false, "an envelope with no fleet record");
	assert.equal(routineWake(home.path, []), false, "no triggers");
	const proceed = wakeTrigger(message("verdict", { next: "proceed" }), []);
	assert.equal(routineWake(home.path, [proceed], ["cp-pr1"]), true, "a proceed verdict with no hold stays routine");
	new IntegrationHolds(home.path).hold("cp-pr1", "R hold");
	assert.equal(routineWake(home.path, [proceed], ["cp-pr1"]), false, "a proceed verdict on a held PR is actionable");
	const dir = join(home.path, LAYOUT.data);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "wake-rules.json"), JSON.stringify({ enabled: false }));
	assert.equal(routineWake(home.path, [green]), false, "kill switch off");
	writeFileSync(join(dir, "wake-rules.json"), "{}");
	writeFileSync(fleet.file, "{");
	assert.equal(routineWake(home.path, [report("cp-pr1")]), false, "unreadable fleet.json");
});

test("R-relay: routineRelay checks overdue first and never quiets by age; a first escalation always triggers", () => {
	const relay = (patch: Partial<BridgeRelay>): BridgeRelay => ({ kind: "wake", stale: false, text: "t", receipt: { level: null, reached: [] }, paths: [], ...patch });
	const escalation = relay({ kind: "escalation", escalationId: "es-abcdef", stale: true });
	assert.equal(routineRelay(escalation, true, true), false, "overdue first, even when an earlier relay was acked");
	assert.equal(routineRelay(escalation, false, false), false, "a first, aged (stale) escalation triggers");
	assert.equal(routineRelay(escalation, false, false), false, "a refresh after a discard-only predecessor triggers");
	assert.equal(routineRelay(escalation, false, true), true, "a refresh of an escalation the operator acked");
	assert.equal(routineRelay(relay({ kind: "error", stale: true }), false, false), false, "a stale error");
	assert.equal(routineRelay(relay({ stale: true }), false, false), false, "an old wake with no flag");
	assert.equal(routineRelay(relay({ text: "[demo] HELD PR LANDED — cp-a" }), false, false), false, "a landing with no flag");
	assert.equal(routineRelay(relay({ routine: true }), false, false), true, "a routine wake");
	assert.equal(routineRelay(relay({ informational: true }), false, false), true, "an informational notice");
	assert.equal(routineRelay(relay({ kind: "send", sendId: "ps-1", routine: true }), false, false), true, "a delegated ruling");
});
