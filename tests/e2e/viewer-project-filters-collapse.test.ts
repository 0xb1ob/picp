/**
 * The operator chat's collapsible project filter list, through `bin/cp-view` on a scratch home, its real
 * dashboard-control owner and the served app in its linkedom tab (DOM and localStorage; no layout).
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { operatorSessionsFile } from "../../src/viewer/operator-sessions.ts";
import { browserShims, dashboard, openTab, operatorSession, type Tab, until } from "../harness/dashboard.ts";

process.env.TZ = "UTC";
const NOON = Date.parse(`${new Date().toISOString().slice(0, 10)}T12:00:00Z`);
const iso = (minutes: number) => new Date(NOON - minutes * 60_000).toISOString();
const CHAT = "#sessions?view=you&transcript=1";
const PROJECTS = ["auth-api", "docs", "eigen-proofs-api", "eth2-oracle", "merkle-proofs-cli", "unified-staking-api"];
const HEAD = ".session-sidebar .project-rows-head";
const LIST = ".session-sidebar .project-rows";
const ROWS = ".session-sidebar .project-row";
const KEY = "cp-sessions-projects-collapsed";

const say = (minutes: number, role: string, text: string) => `${JSON.stringify({ type: "message", timestamp: iso(minutes), message: { role, content: [{ type: "text", text }] } })}\n`;
/** Six registered projects, each named by one chat message: past the five-project default. */
function seed(stateDir: string, home: string) {
	const put = (file: string, text: string) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); };
	const chat = join(home, "pi-sessions", "chat.jsonl");
	put(chat, say(20, "assistant", "REPLY-CARD") + PROJECTS.map((name, i) => say(10 - i, "user", `[${name}] ASK-${name}`)).join(""));
	put(operatorSessionsFile(join(stateDir, "sessions")), `${JSON.stringify({ at: iso(30), session_file: chat })}\n`);
	put(join(dirname(stateDir), "data", "projects.json"), JSON.stringify({ projects: PROJECTS.map((name) => ({ name })) }));
	for (const name of PROJECTS) mkdirSync(join(dirname(stateDir), "projects", name), { recursive: true });
}
const state = (tab: Tab) => {
	const head = tab.$(HEAD), list = tab.$(LIST);
	return { expanded: head?.getAttribute("aria-expanded"), hidden: list?.hasAttribute("hidden"), label: head?.querySelector(".project-rows-name")?.textContent };
};
const pick = (tab: Tab, name: string) => {
	tab.click(tab.$$(ROWS).find((a) => a.textContent === `#${name}`)!);
	tab.go(tab.window.location.hash);
};

// Scenario: a long project list starts folded behind its Projects header, which names an active filter
//   Given six registered projects named in the chat and no remembered state
//   When the operator opens the chat on a desktop, expands, picks a project and reloads
//   Then the list starts collapsed, expands on click, the header follows the pick and the open state survives reload
test("project-filters-collapse: >5 projects start collapsed; header names the filter; expand, pick, reload keeps state", { timeout: 180_000 }, async (t) => {
	const d = await dashboard(t, { at: new Date(NOON).toISOString(), seed });
	await operatorSession(t, d.stateDir);
	const storage = new Map<string, string>();
	let tab = await openTab(t, d.port, `${CHAT}&session=chat.jsonl`, storage, undefined, {}, true);
	await tab.waitText(/REPLY-CARD/);
	await tab.find(HEAD);
	await until(() => tab.$$(ROWS).length, (n) => n === PROJECTS.length + 1, "every project row");
	const head = tab.$(HEAD)!, id = tab.$(LIST)!.getAttribute("id");
	assert.ok(id, "the list has an id");
	assert.deepEqual([head.tagName, head.getAttribute("type"), head.getAttribute("aria-controls")], ["BUTTON", "button", id],
		"a native button (Enter and Space activate it) controlling the list by id");
	assert.deepEqual(state(tab), { expanded: "false", hidden: true, label: "All projects" }, "collapsed by default, naming All");
	assert.equal(storage.has(KEY), false, "the default is not written");

	tab.click(head);
	await until(() => state(tab).expanded, (v) => v === "true", "the header expands the list");
	assert.deepEqual([state(tab).hidden, storage.get(KEY)], [false, "0"], "the list shows and the open state is remembered");
	assert.deepEqual([head.textContent, state(tab).label, !!head.querySelector(".shell-group-chevron")], ["Projects", undefined, true],
		"Apple v2 .sec: open on All, the header is just Projects");

	pick(tab, "eth2-oracle");
	await until(() => state(tab).label, (v) => v === "eth2-oracle", "the header names the picked project");
	await tab.waitText(/ASK-eth2-oracle/);
	assert.equal(tab.window.location.hash, `${CHAT}&session=chat.jsonl&project=eth2-oracle`, "the pick applies the filter");
	assert.deepEqual([state(tab).expanded, tab.$(`${ROWS}[aria-current="page"]`)?.textContent], ["true", "#eth2-oracle"], "a desktop pick keeps the list open");
	assert.deepEqual(tab.$$(`${ROWS} svg`).map((s) => s.closest("a")?.textContent), ["#eth2-oracle"],
		"only the picked row carries the check");

	tab = await tab.reopen(tab.window.location.hash);
	await tab.find(HEAD);
	assert.deepEqual(state(tab), { expanded: "true", hidden: false, label: "eth2-oracle" }, "reload keeps the list open and the filter named");
	tab.click(tab.$(HEAD)!);
	await until(() => state(tab).expanded, (v) => v === "false", "the header collapses the list");
	tab = await tab.reopen();
	await tab.find(HEAD);
	assert.deepEqual([state(tab), storage.get(KEY)], [{ expanded: "false", hidden: true, label: "eth2-oracle" }, "1"], "reload keeps the list collapsed");
});

// Scenario: on a phone, choosing a filter folds the list again
//   Given six projects and a narrow tab with the list expanded
//   When the operator picks a project
//   Then the filter applies and the list collapses, its header naming the pick
test("project-filters-collapse: a narrow-screen pick applies the filter and collapses the list", { timeout: 180_000 }, async (t) => {
	const d = await dashboard(t, { at: new Date(NOON).toISOString(), seed });
	await operatorSession(t, d.stateDir);
	const tab = await openTab(t, d.port, `${CHAT}&session=chat.jsonl`, new Map([[KEY, "0"]]));
	browserShims(t, tab);
	await tab.waitText(/REPLY-CARD/);
	tab.click(await tab.find(".session-bar .workspace-sessions-open"));
	const drawer = ".workspace-sessions .project-rows-head";
	await until(() => tab.$(drawer)?.getAttribute("aria-expanded"), (v) => v === "true", "the remembered open list");
	tab.click(tab.$$(".workspace-sessions .project-row").find((a) => a.textContent === "#docs")!);
	tab.go(tab.window.location.hash);
	await tab.waitText(/ASK-docs/);
	assert.equal(tab.window.location.hash, `${CHAT}&session=chat.jsonl&project=docs`, "the pick applies the filter");
	await until(() => tab.storage.get(KEY), (v) => v === "1", "a narrow pick remembers the list collapsed");
	if (!tab.$("dialog.workspace-sessions[open]")) tab.click(await tab.find(".session-bar .workspace-sessions-open"));
	await until(() => tab.$(drawer)?.getAttribute("aria-expanded"), (v) => v === "false", "a narrow pick collapses the list");
	assert.deepEqual([tab.$(drawer)?.querySelector(".project-rows-name")?.textContent, tab.$(".workspace-sessions .project-rows")?.hasAttribute("hidden")], ["docs", true],
		"the collapsed header names the pick");
});
