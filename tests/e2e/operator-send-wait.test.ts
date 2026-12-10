/** `cp_parent send wait_s` through the operator's own pi session, the real cp-bridge and a fake parent (P1, P2). */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import "../harness/fake-parent-tracker.ts";
import { teardownHome } from "../harness/parent-hosts.ts";
import { layoutForHome } from "../../src/contracts.ts";
import { parentSendFile } from "../../src/parent-outbox.ts";
import { createAgentDir, createScratchHome, CP_BRIDGE_EXTENSION, MockProvider, startPiChild, waitFor } from "../harness/index.ts";

const FAKE_PARENT = resolve(import.meta.dirname, "..", "fixtures", "fake-parent.mjs");

// Scenario: Given a parent holding a send's turn (HANG), When the operator sends with wait_s 0, Then the result is
// `receipt: injected` with `pending: ps-…` while that turn runs; a later send with no wait_s (RELEASE) waits and
// returns its reply inline; the held reply then arrives once as a send relay, starts an operator turn, is observed.
test("P9h-send-wait: wait_s 0 returns pending before the parent answers, its outcome relays once; no wait_s returns the reply inline", { timeout: 90_000 }, async (t) => {
	const home = createScratchHome();
	const provider = await MockProvider.start();
	const script = "send-wait";
	const model = provider.addScript(script, [
		{ kind: "tool_calls", calls: [{ name: "cp_parent", args: { action: "start", home: home.path } }] },
		{ kind: "tool_calls", calls: [{ name: "cp_parent", args: { action: "send", text: "WAIT0 HANG ship it", wait_s: 0 } }] },
		{ kind: "text", text: "sent" },
		{ kind: "tool_calls", calls: [{ name: "cp_parent", args: { action: "send", text: "RELEASE now" } }] },
		{ kind: "text", text: "released" },
		{ kind: "text", text: "NO-NEWS" },
	]);
	const agentDir = createAgentDir({ provider });
	const child = startPiChild({
		cwd: home.path, model, extensions: [CP_BRIDGE_EXTENSION],
		env: { ...agentDir.env, PI_HOME: home.path, CP_HOME: home.path, CP_MODE: "multi", CP_PARENT_PI_BIN: FAKE_PARENT },
	});
	t.after(() => teardownHome(home, () => child.close(), () => agentDir.cleanup(), () => provider.stop()));
	const results = () => child.eventsOfType("tool_execution_end").map((row) => JSON.stringify(row));
	const sends = parentSendFile(join(home.path, layoutForHome("multi", home.path).sessions, "cp-parent.jsonl"));
	const entry = (id: string) => (JSON.parse(readFileSync(sends, "utf8")) as { entries: Array<Record<string, unknown>> }).entries.find((row) => row.id === id);

	const settled = (n: number) => child.waitFor(() => child.eventsOfType("agent_settled").length >= n, 45_000);
	await child.prompt("Ship it; I do not need the reply now.");
	await settled(1);
	const quick = results().find((text) => /receipt: injected/.test(text));
	assert.ok(quick, JSON.stringify(results()));
	const id = /pending: (ps-\d{14}-[0-9a-f]{8})/.exec(quick ?? "")?.[1];
	assert.ok(id, "the result names the pending send id");
	assert.equal(entry(id)?.state, "landed", "returned while the parent's turn still runs");
	assert.equal(entry(id)?.short_wait, true);

	await child.prompt("Release it and tell me the reply.");
	await settled(2);
	const release = results().find((text) => /receipt: owner_observed/.test(text) && text.includes("reply: RELEASE now"));
	assert.ok(release, "no wait_s: the reply comes inline");
	const releaseId = /send: (ps-\d{14}-[0-9a-f]{8})/.exec(release)?.[1];
	assert.ok(releaseId, "the inline result names its send id");
	assert.equal("short_wait" in entry(releaseId)!, false, "a send without wait_s carries no short_wait");
	await waitFor(() => provider.requests(script).length, (n) => n >= 6, { timeoutMs: 45_000, what: "the send relay's operator turn" });
	const relayTurn = JSON.stringify(provider.requests(script)[5]!.body);
	assert.equal(relayTurn.split("reply: WAIT0 HANG ship it").length - 1, 1, "the held reply arrives once");
	await waitFor(() => entry(id)?.owner_observed_at, Boolean, { timeoutMs: 30_000, what: "the relayed outcome observed" });
});
