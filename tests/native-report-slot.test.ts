/**
 * The queued-turn report-slot step a stop can interrupt. A unit on purpose: the parent answers the handshake within
 * milliseconds, so no entry point can land a SIGTERM or stdin end inside the wait (Q4 e2e pins the timeout branch).
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { claimFollowUps, enqueueFollowUp, NATIVE_FOLLOWUPS_FILE, queuedFollowUps, reportSlotHandshake, slotForQueuedTurn } from "../src/drivers/claude-followup.ts";

test("a stop during the slot wait starts no turn and returns the claim undelivered", async (t) => {
	const runDir = mkdtempSync(join(tmpdir(), "cp-report-slot-"));
	t.after(() => rmSync(runDir, { recursive: true, force: true }));
	const envelopeFile = join(runDir, "envelope.json");
	writeFileSync(envelopeFile, "{}");
	for (const halt of [false, true]) {
		enqueueFollowUp(runDir, "Queued follow-up.");
		const claimed = claimFollowUps(runDir);
		let stopping = false;
		const written: Array<Record<string, unknown>> = [];
		// The parent's ok arrives after the stop landed: the reopen succeeded, but the worker is going away.
		const slot = reportSlotHandshake((record) => {
			written.push(record);
			setImmediate(() => { stopping = halt; slot.answer(String(record.id), { ok: true }); });
		});
		const result = await slotForQueuedTurn(slot, { runDir, envelopeFile, claimed, halted: () => stopping, write: (record) => written.push(record) });
		assert.deepEqual(written.map((record) => record.type), ["native_report_slot"]);
		assert.equal(result.reopened, true);
		if (halt) {
			assert.deepEqual(result.claimed, [], "a stopped worker kept the claim for a turn");
			assert.deepEqual(queuedFollowUps(runDir), ["Queued follow-up."], "the claim was not returned");
			assert.equal(existsSync(join(runDir, `${NATIVE_FOLLOWUPS_FILE}.claimed`)), false);
		} else {
			assert.deepEqual(result.claimed, ["Queued follow-up."], "the control: no stop keeps the claim for its turn");
			rmSync(join(runDir, `${NATIVE_FOLLOWUPS_FILE}.claimed`));
		}
	}
});
