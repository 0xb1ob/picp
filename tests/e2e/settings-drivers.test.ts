/**
 * Settings Parent CLI and Worker CLIs through `bin/cp-view`'s HTTP routes and served page, into the operator session's
 * real dashboard-control server and settings ports. `pi --list-models` is a stub on PATH; no model runs.
 */
import assert from "node:assert/strict";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { LAYOUT } from "../../src/contracts.ts";
import type { ControlPorts } from "../../src/dashboard-control.ts";
import { ProjectRegistry } from "../../src/projects.ts";
import { settingsPorts } from "../../src/settings-control.ts";
import { settingsAuditFile } from "../../src/settings-write.ts";
import { readControlRecord } from "../../src/viewer/control-files.ts";
import { NATIVE_DRIVERS } from "../../src/worker-driver.ts";
import { operatorSession, startViewer, until } from "../harness/dashboard.ts";
import { createScratchHome, REPO_ROOT } from "../harness/index.ts";
import type { Init } from "../harness/remote.ts";

type Json = Record<string, any>;
const MODELS = "provider model\nopenai gpt-5\nanthropic claude-opus-5-5\nanthropic claude-haiku-5\n";
const CLAUDE_EFFORTS = ["off", "low", "medium", "high", "xhigh", "max"];
const put = (file: string, text: string) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); };
const settle = () => new Promise((done) => setTimeout(done, 150));
const optionValues = (select: Element) => [...select.querySelectorAll("option")].map((option) => option.getAttribute("value"));
const groupLabels = (select: Element) => [...select.querySelectorAll("optgroup")].map((group) => group.getAttribute("label"));
const labels = (select: Element) => [...select.querySelectorAll("option")].map((option) => [option.getAttribute("value"), option.textContent]);

/** A home with the shipped routing.json, `pi` stubbed and a live session whose parent restarts are recorded. */
async function home(t: TestContext, seed: (home: string) => void = () => {}) {
	const scratch = createScratchHome();
	t.after(() => scratch.cleanup());
	const root = scratch.path;
	const bin = join(root, "stub-bin");
	put(join(bin, "pi"), `#!/bin/sh\ncat "$(dirname "$0")/out"\n`);
	chmodSync(join(bin, "pi"), 0o755);
	put(join(bin, "out"), MODELS);
	mkdirSync(join(root, LAYOUT.state), { recursive: true });
	put(join(root, LAYOUT.routingFile), readFileSync(join(REPO_ROOT, "defaults/routing.default.json"), "utf8"));
	seed(root);
	const view = await startViewer(t, { home: root, env: { PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin` } });
	const restarts: string[] = [];
	const ports: Partial<ControlPorts> = {
		...settingsPorts({ target: () => ({ home: root, mode: "multi" }), env: {} }),
		parentRestartState: () => ({ safe: true, reason: "drained: no live worker", last: null }),
		parentRestart: async (mode) => { restarts.push(mode); return { done: Promise.resolve(`restarted ${mode}`) }; },
	};
	await operatorSession(t, join(root, LAYOUT.state), () => true, ports);
	const csrf = (readControlRecord(join(root, LAYOUT.state)) as { record: { csrf: string } }).record.csrf;
	await until(() => view.get("/api/settings/models").then((reply) => (reply.body.pi as Json).loading), (loading) => loading === false, "the model listing");
	const read = async () => (await view.get("/api/settings")).body as Json;
	const field = async (key: string) => ((await read()).snapshot.fields as Json[]).find((row) => row.key === key);
	const post = async (path: string, body: Json, dryRun = false) => {
		const revision = (await read()).snapshot.revision as string;
		const init: Init = { method: "POST", body: JSON.stringify({ ...body, request_id: `req-${Math.random().toString(36).slice(2, 12)}`, ...(dryRun ? { dry_run: true } : {}) }),
			headers: { origin: view.origin, "content-type": "application/json", "sec-fetch-site": "same-origin", "x-cp-control-token": csrf, ...(dryRun ? {} : { "if-match": `"${revision}"` }) } };
		return await view.get(path, init);
	};
	const json = (file: string) => JSON.parse(readFileSync(join(root, file), "utf8")) as Json;
	return { root, view, csrf, restarts, read, field, post, json };
}

async function settingsTab(h: Awaited<ReturnType<typeof home>>) {
	const tab = await h.view.open("#settings");
	await tab.find('section[aria-label="Model routing"] li.settings-rule');
	await tab.find('.settings-models[data-models="ready"]');
	const section = (title: string) => tab.$(`section[aria-label="${title}"]`)!;
	const row = (id: string) => [...section("Model routing").querySelectorAll("li.settings-rule")].find((li) => li.querySelector("code")?.textContent === id)!;
	const choose = async (select: Element, value: string) => {
		for (const option of select.querySelectorAll("option")) option.toggleAttribute("selected", option.getAttribute("value") === value);
		select.dispatchEvent(new tab.window.Event("change", { bubbles: true }));
		await settle();
	};
	const button = (scope: Element, label: string) => [...scope.querySelectorAll("button")].find((b) => b.textContent === label)!;
	const press = async (scope: Element, label: string) => { tab.click(button(scope, label)); await settle(); };
	const posts = () => tab.requests.filter((r) => r.method === "POST").map((r) => ({ ...r, json: JSON.parse(r.body ?? "{}") as Json }));
	const thinking = (li: Element) => [...li.querySelectorAll("label")].find((label) => label.textContent?.startsWith("Thinking"))!.querySelector("select")!;
	const cli = (id: string) => row(id).querySelector(`select[aria-label="CLI of ${id}"]`)!;
	const boxes = () => [...section("Model routing").querySelectorAll(".settings-cli input[type=checkbox]")] as HTMLInputElement[];
	// linkedom has no `checked` property: preact renders it as the attribute, and the handler reads a one-off own property.
	const checked = (box: Element) => box.hasAttribute("checked");
	const toggle = async (value: string) => {
		const box = boxes().find((each) => each.value === value)!;
		Object.assign(box, { checked: !checked(box) });
		box.dispatchEvent(new tab.window.Event("change", { bubbles: true }));
		delete (box as { checked?: boolean }).checked;
		await settle();
	};
	return { tab, section, row, choose, button, press, posts, thinking, cli, boxes, checked, toggle };
}

// Scenario (A1/A3/A4): Worker CLIs are checkboxes, an Auto rule resolves native-first and the pickers follow the set
//   Given the shipped rubric (anthropic rows, no driver) with only pi checked
//   When the operator checks the Claude CLI and saves, then pins one rule to pi and sets it back to Auto
//   Then native.json gains the claude switches with the rows untouched, the pin stores driver pi and Auto deletes it
test("Worker CLIs: checkboxes, Auto rows and union pickers", { timeout: 120_000 }, async (t) => {
	const h = await home(t);
	const ui = await settingsTab(h);
	const routing = ui.section("Model routing");
	assert.equal(routing.querySelector("#setting-workers-driver"), null, "no single Workers CLI select");
	assert.equal(ui.section("Native workers"), null, "no Native workers section");
	assert.deepEqual(await h.field("workers.clis"), { key: "workers.clis", value: ["pi"], source: "code", status: "ok" });
	assert.deepEqual(ui.boxes().map((box) => [box.value, ui.checked(box), box.parentElement?.textContent]), [["pi", true, "pi"], ["claude", false, "Claude CLI"], ["codex", false, "Codex CLI"]]);
	const ids = ["reviews", "implementer-small", "implementer-default", "planner-default"];
	for (const id of ids) {
		assert.deepEqual(labels(ui.cli(id)), [["", "Auto (→ pi)"], ["pi", "pi"]], id);
		assert.deepEqual(groupLabels(ui.row(id).querySelector("select")!), ["anthropic", "openai"], `${id}: pi's whole list`);
	}

	await ui.toggle("claude");
	for (const id of ids) assert.deepEqual(labels(ui.cli(id)), [["", "Auto (→ Claude CLI)"], ["claude", "Claude CLI"], ["pi", "pi"]], id);
	assert.deepEqual(optionValues(ui.thinking(ui.row("implementer-default"))), ["", ...CLAUDE_EFFORTS], "an Auto rule on the Claude CLI offers its efforts");
	await ui.toggle("pi");
	assert.deepEqual(groupLabels(ui.row("reviews").querySelector("select")!), ["anthropic"], "without pi, only the models a checked CLI runs");
	await ui.toggle("pi");
	assert.deepEqual(groupLabels(ui.row("reviews").querySelector("select")!), ["anthropic", "openai"]);
	await ui.press(routing, "Save");
	await ui.tab.find(".settings-ok");
	assert.deepEqual(ui.posts().map((post) => [post.status, post.json.changes]), [[200, { "workers.clis": ["pi", "claude"] }]]);
	assert.deepEqual(h.json(`${LAYOUT.data}/native.json`), { claude_research: true, claude_ship: true, claude_review: true });
	assert.ok((h.json(LAYOUT.routingFile).rubric as Json[]).every((row) => !("driver" in row)), "the rows stay Auto");
	assert.deepEqual([(await h.field("workers.clis"))?.value, (await h.field("workers.clis"))?.source], [["pi", "claude"], "file"]);

	await until(() => labels(ui.cli("implementer-small"))[0]?.[1], (label) => label === "Auto (→ Claude CLI)", "the re-read after the save");
	await ui.choose(ui.cli("implementer-small"), "pi");
	await ui.press(routing, "Save");
	await until(() => ui.posts().length, (n) => n === 2, "the pin save");
	const small = () => (h.json(LAYOUT.routingFile).rubric as Json[]).find((row) => row.id === "implementer-small")!;
	await until(small, (row) => row.driver === "pi", "the pi pin");
	await until(() => (ui.cli("implementer-small") as HTMLSelectElement).value, (value) => value === "pi", "the re-read after the pin");
	await ui.choose(ui.cli("implementer-small"), "");
	await ui.press(routing, "Save");
	await until(() => ui.posts().length, (n) => n === 3, "the Auto save");
	assert.equal(ui.posts()[2]?.status, 200);
	await until(small, (row) => !("driver" in row), "Auto deletes the key");
});

// Scenario (A6): unchecking a CLI a rule needs is refused, naming the rules
//   Given pi and the Claude CLI checked and implementer-small on openai/gpt-5 (Auto, so on pi)
//   When the page unchecks pi, or the API posts workers.clis without it; then reviews is pinned to the Codex CLI
//   Then the alert names the rule and Save stays off; the API is a 400 naming each rule with nothing written;
//   unchecking a CLI no rule needs saves (the negative control)
test("Worker CLIs: unchecking a CLI a rule needs is refused, naming the rules", { timeout: 120_000 }, async (t) => {
	const claude = { claude_research: true, claude_ship: true, claude_review: true };
	const h = await home(t, (root) => {
		const routing = JSON.parse(readFileSync(join(root, LAYOUT.routingFile), "utf8")) as Json;
		(routing.rubric as Json[]).find((row) => row.id === "implementer-small")!.model = "openai/gpt-5";
		put(join(root, LAYOUT.routingFile), JSON.stringify(routing));
		put(join(root, LAYOUT.data, "native.json"), JSON.stringify(claude));
	});
	let ui = await settingsTab(h);
	await ui.toggle("pi");
	const alert = () => ui.section("Model routing").querySelector(".settings-cli-stranded")?.textContent ?? "";
	assert.match(alert(), /^No checked worker CLI is left for: Small implementer \(implementer-small\)\./);
	assert.match(ui.row("implementer-small").querySelector(".settings-rule-error")?.textContent ?? "", /No checked worker CLI runs openai\/gpt-5 at thinking high/);
	assert.ok(ui.button(ui.section("Model routing"), "Save").hasAttribute("disabled"), "Save stays off");
	assert.equal(ui.posts().length, 0);

	const files = () => [readFileSync(join(h.root, LAYOUT.data, "native.json"), "utf8"), readFileSync(join(h.root, LAYOUT.routingFile), "utf8")];
	const auditTail = () => readFileSync(settingsAuditFile(h.root), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Json).at(-1);
	const refuse = async (clis: string[], errors: string[]) => {
		const before = files();
		assert.equal((await h.post("/api/settings/apply", { changes: { "workers.clis": clis } }, true)).status, 400, "a dry run refuses too");
		const reply = await h.post("/api/settings/apply", { changes: { "workers.clis": clis } });
		assert.deepEqual([reply.status, reply.body.error, reply.body.errors], [400, "workers.clis: unchecking would leave rows with no worker CLI", errors]);
		assert.deepEqual(files(), before, "nothing written");
		assert.deepEqual([auditTail()?.type, auditTail()?.status], ["refused", 400]);
	};
	await refuse(["claude"], ["row implementer-small: no checked worker CLI runs openai/gpt-5 at thinking high; check Codex CLI or pi or pick another model"]);

	put(join(h.root, LAYOUT.data, "native.json"), JSON.stringify({ ...claude, codex_review: true }));
	const routing = h.json(LAYOUT.routingFile);
	Object.assign((routing.rubric as Json[]).find((row) => row.id === "reviews")!, { model: "openai/gpt-5", driver: "codex" });
	put(join(h.root, LAYOUT.routingFile), JSON.stringify(routing));
	ui = await settingsTab(h);
	await ui.toggle("codex");
	assert.match(alert(), /^No checked worker CLI is left for: Reviews \(reviews\)\./);
	assert.match(ui.row("reviews").querySelector(".settings-rule-error")?.textContent ?? "", /Pinned to Codex CLI, which is unchecked/);
	assert.ok(ui.button(ui.section("Model routing"), "Save").hasAttribute("disabled"));
	await refuse(["pi", "claude"], ["row reviews is pinned to the Codex CLI; set it to Auto or keep Codex CLI checked"]);

	const saved = await h.post("/api/settings/apply", { changes: { "workers.clis": ["pi", "codex"] } });
	assert.deepEqual([saved.status, saved.body.state], [200, "applied"], JSON.stringify(saved.body).slice(0, 400));
	assert.deepEqual(h.json(`${LAYOUT.data}/native.json`), { codex_review: true }, "only the unchecked CLI's switches go");
	assert.deepEqual((await h.field("workers.clis"))?.value, ["pi", "codex"]);
});

// Scenario (review 1, finding 1): Given only pi checked, When one Save checks the Codex CLI and pins reviews to it on
//   openai/gpt-5, Then it saves: the codex switches go on and the row stores driver codex. Regression: the row check read
//   codex_review from the file (still off), so the single Save was a 400.
test("Worker CLIs: one Save that checks the Codex CLI and pins a rule to it saves", { timeout: 120_000 }, async (t) => {
	const h = await home(t);
	const ui = await settingsTab(h);
	await ui.toggle("codex");
	await ui.choose(ui.row("reviews").querySelector("select")!, "openai/gpt-5");
	await ui.choose(ui.cli("reviews"), "codex");
	await ui.press(ui.section("Model routing"), "Save");
	await until(() => ui.posts().length, (n) => n === 1, "the save");
	const [saved] = ui.posts();
	assert.deepEqual([saved?.status, Object.keys(saved?.json.changes ?? {})], [200, ["models.rubric", "workers.clis"]], String(saved?.body));
	assert.deepEqual(h.json(`${LAYOUT.data}/native.json`), { codex_research: true, codex_ship: true, codex_review: true });
	const reviews = (h.json(LAYOUT.routingFile).rubric as Json[]).find((row) => row.id === "reviews");
	assert.deepEqual([reviews?.model, reviews?.driver], ["openai/gpt-5", "codex"]);
});

// Scenario (review 1, finding 2; A6 over the API): Given reviews pinned to the Claude CLI and claude_research the only claude
//   switch on, When the API turns claude_research off, Then it is a 400 naming the rule with nothing written; with claude_ship
//   also on the same write saves (the Claude CLI stays checked). Regression: only a workers.clis write ran the check.
test("Worker CLIs: turning off a CLI's last class switch a rule needs is refused over the API", { timeout: 120_000 }, async (t) => {
	const h = await home(t, (root) => {
		const routing = JSON.parse(readFileSync(join(root, LAYOUT.routingFile), "utf8")) as Json;
		(routing.rubric as Json[]).find((row) => row.id === "reviews")!.driver = "claude";
		put(join(root, LAYOUT.routingFile), JSON.stringify(routing));
		put(join(root, LAYOUT.data, "native.json"), JSON.stringify({ claude_research: true }));
	});
	const native = join(h.root, LAYOUT.data, "native.json");
	const before = readFileSync(native, "utf8");
	const off = { changes: { "workers.native_claude_research": false } };
	assert.equal((await h.post("/api/settings/apply", off, true)).status, 400, "a dry run refuses too");
	const reply = await h.post("/api/settings/apply", off);
	assert.deepEqual([reply.status, reply.body.error, reply.body.errors], [400, "turning off a CLI's last class switch would leave rows with no worker CLI",
		["row reviews is pinned to the Claude CLI; set it to Auto or keep Claude CLI checked"]]);
	assert.equal(readFileSync(native, "utf8"), before, "nothing written");
	const restore = await h.post("/api/settings/restore", { keys: ["workers.native_claude_research"] });
	assert.equal(restore.status, 400, "a restore that unchecks it is refused the same way");
	assert.equal(readFileSync(native, "utf8"), before, "nothing written");

	put(native, JSON.stringify({ claude_research: true, claude_ship: true }));
	const saved = await h.post("/api/settings/apply", off);
	assert.deepEqual([saved.status, saved.body.state], [200, "applied"], JSON.stringify(saved.body).slice(0, 400));
	assert.deepEqual(h.json(`${LAYOUT.data}/native.json`), { claude_research: false, claude_ship: true });
});

// Scenario (review 1, finding 3): Given reviews pinned to the Claude CLI, When a rubric write sends that row without a
//   driver while changing its thinking, Then the pin stays; When it sends driver null, Then the row is Auto again.
//   Regression: an absent driver silently deleted the pin.
test("models.rubric: an absent driver keeps the pin; driver null is Auto", { timeout: 120_000 }, async (t) => {
	const h = await home(t, (root) => {
		const routing = JSON.parse(readFileSync(join(root, LAYOUT.routingFile), "utf8")) as Json;
		(routing.rubric as Json[]).find((row) => row.id === "reviews")!.driver = "claude";
		put(join(root, LAYOUT.routingFile), JSON.stringify(routing));
		put(join(root, LAYOUT.data, "native.json"), JSON.stringify({ claude_research: true, claude_ship: true, claude_review: true }));
	});
	const write = async (over: Json) => {
		const shown = (await h.field("models.rubric"))?.value as Json[];
		return await h.post("/api/settings/apply", { changes: { "models.rubric": shown.map((row) => {
			if (row.id !== "reviews") return row;
			const { driver: _driver, ...rest } = row;
			return { ...rest, ...over };
		}) } });
	};
	const reviews = () => (h.json(LAYOUT.routingFile).rubric as Json[]).find((row) => row.id === "reviews")!;
	const kept = await write({ thinking: "low" });
	assert.deepEqual([kept.status, kept.body.state], [200, "applied"], JSON.stringify(kept.body).slice(0, 400));
	assert.deepEqual([reviews().thinking, reviews().driver], ["low", "claude"], "the pin stays");
	const auto = await write({ driver: null });
	assert.deepEqual([auto.status, auto.body.state], [200, "applied"], JSON.stringify(auto.body).slice(0, 400));
	assert.equal("driver" in reviews(), false, "driver null unpins");
});

// Scenario (PR #906 review 1): Given reviews pinned to the Claude CLI on disk, When the page sets its CLI to Auto and
//   saves, Then the post sends driver null for that row and the stored row has no driver; the page's CLI order is
//   clisFor's (native CLIs in NATIVE_DRIVERS order, then pi). Regression: Auto dropped the key, so the pin stayed.
test("models.rubric: Auto on a pinned rule in the page sends driver null and unpins it", { timeout: 120_000 }, async (t) => {
	const h = await home(t, (root) => {
		const routing = JSON.parse(readFileSync(join(root, LAYOUT.routingFile), "utf8")) as Json;
		(routing.rubric as Json[]).find((row) => row.id === "reviews")!.driver = "claude";
		put(join(root, LAYOUT.routingFile), JSON.stringify(routing));
		put(join(root, LAYOUT.data, "native.json"), JSON.stringify({ claude_research: true, claude_ship: true, claude_review: true }));
	});
	assert.deepEqual(((await h.read()).drivers.clis as Json[]).map((choice) => choice.cli), [...NATIVE_DRIVERS, "pi"]);
	const ui = await settingsTab(h);
	await ui.choose(ui.cli("reviews"), "");
	await ui.press(ui.section("Model routing"), "Save");
	await until(() => ui.posts().length, (n) => n === 1, "the Auto save");
	const [saved] = ui.posts();
	assert.equal(saved?.status, 200, String(saved?.body));
	assert.equal((saved?.json.changes["models.rubric"] as Json[]).find((row) => row.id === "reviews")?.driver, null);
	assert.equal("driver" in (h.json(LAYOUT.routingFile).rubric as Json[]).find((row) => row.id === "reviews")!, false, "the pin is gone");
});

// Scenario (cp-nxpu A1/A7): Settings saves and refuses per-model CLIs
//   Given pi and the Claude CLI checked, the Codex CLI unchecked, and implementer-default allowing openai/gpt-6.1-sol
//   When the allowed model's CLI is set to pi in the page and saved, Then the row stores drivers {sol: pi}
//   And a write pinning it to the unchecked Codex CLI is refused; a key outside the allowed list is pruned on write
test("models.rubric drivers: an allowed model's CLI saves as drivers; an unchecked CLI is refused, an unlisted key pruned", { timeout: 120_000 }, async (t) => {
	const SOL = "openai/gpt-6.1-sol";
	const h = await home(t, (root) => put(join(root, LAYOUT.data, "native.json"), JSON.stringify({ claude_research: true, claude_ship: true, claude_review: true })));
	const ui = await settingsTab(h);
	const row = ui.row("implementer-default");
	assert.equal(row.querySelector('[role="group"] .settings-label')?.textContent, "Allowed on request (failover order)");
	const pick = row.querySelector(`select[aria-label="CLI of ${SOL} in implementer-default"]`)!;
	assert.deepEqual(optionValues(pick), ["", "pi", "claude"], "Auto plus the checked CLIs");
	await ui.choose(pick, "pi");
	await ui.press(ui.section("Model routing"), "Save");
	await until(() => ui.posts().length, (n) => n === 1, "the drivers save");
	assert.equal(ui.posts()[0]?.status, 200, String(ui.posts()[0]?.body));
	const stored = () => (h.json(LAYOUT.routingFile).rubric as Json[]).find((each) => each.id === "implementer-default")!;
	assert.deepEqual(stored().drivers, { [SOL]: "pi" });
	const write = async (drivers: Json) => h.post("/api/settings/apply", { changes: { "models.rubric": ((await h.field("models.rubric"))?.value as Json[])
		.map((each) => (each.id === "implementer-default" ? { ...each, drivers } : each)) } });
	const codex = await write({ [SOL]: "codex" });
	assert.equal(codex.status, 400, JSON.stringify(codex.body).slice(0, 400));
	assert.match(JSON.stringify(codex.body), /allowed model openai\/gpt-6\.1-sol is pinned to Codex CLI; set its CLI to Auto/);
	assert.deepEqual(stored().drivers, { [SOL]: "pi" }, "a refused write leaves the file");
	const stray = await write({ "openai/gpt-5": "pi" });
	assert.equal(stray.status, 200, JSON.stringify(stray.body).slice(0, 400));
	assert.equal(stored().drivers, undefined, "a key outside the allowed list is pruned, and the empty map goes with it");
});

// Scenario: the parent CLI switch writes driver and reports restart-needed
//   Given a parent on pi with anthropic/claude-opus-5-5
//   When the operator picks the Claude CLI for the parent and saves
//   Then parent.json says driver claude, the answer says restart parent, and the page offers the drain-gated restart
test("Parent CLI: native narrows the parent pickers, writes driver, reports restart and restarts only on request", { timeout: 120_000 }, async (t) => {
	const h = await home(t, (root) => put(join(root, LAYOUT.data, "parent.json"), JSON.stringify({ compact_at_tokens: 150000, model: "anthropic/claude-opus-5-5" })));
	const ui = await settingsTab(h);
	const people = ui.section("Parent and operator models");
	const cli = people.querySelector("#setting-models-parent_driver")!;
	assert.deepEqual([(await h.field("models.parent_driver"))?.value, optionValues(cli)], ["pi", ["pi", "claude"]]);
	assert.deepEqual(groupLabels(people.querySelector("#setting-models-parent")!), ["anthropic", "openai"]);
	await ui.choose(cli, "claude");
	assert.deepEqual(groupLabels(people.querySelector("#setting-models-parent")!), ["anthropic"], "native offers only anthropic/claude-*");
	assert.deepEqual(optionValues(people.querySelector("#setting-models-parent_thinking")!), ["", ...CLAUDE_EFFORTS]);
	assert.deepEqual(groupLabels(people.querySelector("#setting-models-operator")!), ["anthropic", "openai"], "the operator keeps pi's list");
	await ui.press(people, "Save");
	await ui.tab.find(".settings-ok");
	const [saved] = ui.posts();
	assert.deepEqual([saved?.status, saved?.json.changes], [200, { "models.parent_driver": "claude" }]);
	assert.deepEqual(h.json(`${LAYOUT.data}/parent.json`), { compact_at_tokens: 150000, model: "anthropic/claude-opus-5-5", driver: "claude" });
	const restart = await ui.tab.find(".settings-restart");
	assert.match(restart.textContent ?? "", /keeps its current CLI until it restarts/);
	assert.deepEqual(h.restarts, [], "a save never restarts the parent");
	await ui.press(restart, "Restart parent");
	await ui.press(restart, "Tap again to restart the parent · resumes its session");
	await until(() => h.restarts, (calls) => calls.length === 1, "the restart through the parent-restart route");
	assert.deepEqual([h.restarts, ui.posts().at(-1)?.path], [["resume"], "/api/parent/restart"]);

	const dry = await h.post("/api/settings/apply", { changes: { "models.parent_driver": "pi" } }, true);
	assert.deepEqual([dry.status, dry.body.state, dry.body.restart], [200, "planned", "parent"], "a dry run says a restart is needed too");
});

// Scenario: native + an openai model is refused
//   Given a parent on openai/gpt-5, a rubric row on openai/gpt-5 and only the Claude CLI checked as a worker CLI
//   When a write asks for the claude parent, or a rubric write moves an Auto rule to openai/gpt-5
//   Then each is a 400 naming the model (the rule: no checked CLI runs it), nothing is written and the audit records it
test("native + an openai model is refused before any write, for the parent and for a worker row", { timeout: 120_000 }, async (t) => {
	const h = await home(t, (root) => {
		put(join(root, LAYOUT.data, "parent.json"), JSON.stringify({ compact_at_tokens: 150000, model: "openai/gpt-5" }));
		put(join(root, LAYOUT.data, "native.json"), JSON.stringify({ claude_research: true, claude_ship: true, claude_review: true, pi_workers: false }));
		const routing = JSON.parse(readFileSync(join(root, LAYOUT.routingFile), "utf8")) as Json;
		(routing.rubric as Json[])[0]!.model = "openai/gpt-5";
		put(join(root, LAYOUT.routingFile), JSON.stringify(routing));
	});
	const files = [join(LAYOUT.data, "parent.json"), LAYOUT.routingFile, join(LAYOUT.data, "native.json")];
	const before = files.map((file) => readFileSync(join(h.root, file), "utf8"));
	const parent = await h.post("/api/settings/apply", { changes: { "models.parent_driver": "claude" } });
	assert.equal(parent.status, 400, JSON.stringify(parent.body));
	assert.deepEqual(parent.body.errors, ['models.parent: the claude parent runs only an anthropic/claude-… model, not "openai/gpt-5"']);
	const both = await h.post("/api/settings/apply", { changes: { "models.parent_driver": "claude", "models.parent": "openai/gpt-5", "models.parent_thinking": "minimal" } });
	assert.equal(both.status, 400);
	assert.equal((both.body.errors as string[]).length, 2, "the model and the effort, each named");
	const shown = (await h.field("models.rubric"))?.value as Json[];
	const rubric = { "models.rubric": shown.map((row) => (row.id === "implementer-small" ? { ...row, model: "openai/gpt-5" } : row)) };
	const workers = await h.post("/api/settings/apply", { changes: rubric });
	assert.equal(workers.status, 400);
	assert.deepEqual(workers.body.errors, ["row implementer-small: no checked worker CLI runs openai/gpt-5 at thinking high; check Codex CLI or pi or pick another model"]);
	assert.equal((await h.post("/api/settings/apply", { changes: rubric }, true)).status, 400, "a dry run refuses the same way");
	assert.deepEqual(files.map((file) => readFileSync(join(h.root, file), "utf8")), before, "nothing written");
	const audit = readFileSync(settingsAuditFile(h.root), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Json);
	assert.deepEqual(audit.map((line) => [line.type, line.status]), [["refused", 400], ["refused", 400], ["refused", 400]]);

	const ui = await settingsTab(h);
	const people = ui.section("Parent and operator models");
	await ui.choose(people.querySelector("#setting-models-parent_driver")!, "claude");
	assert.match(people.querySelector(".settings-warn[role=alert]")?.textContent ?? "", /anthropic\/claude-… model, not openai\/gpt-5/);
	assert.ok(ui.button(people, "Save").hasAttribute("disabled"), "the page blocks the pair before posting");
	assert.equal(ui.posts().length, 0);
});

// Scenario: C1b B11 and main-session condition 2 — a codex rubric row is model-checked, never vendor-checked
//   Given a hand-written codex row (no class switch on) and codex_research off, then on
//   When a rubric write moves that row to another openai/gpt-… model, then to an Anthropic model
//   Then off refuses naming the switch, on saves the first and refuses the second naming the Codex CLI
test("C1b codex row: a changed codex row is refused while codex_research is off; with it on, openai/gpt-… saves and anthropic refuses", { timeout: 120_000 }, async (t) => {
	let id = "";
	const h = await home(t, (root) => {
		const routing = JSON.parse(readFileSync(join(root, LAYOUT.routingFile), "utf8")) as Json;
		const row = (routing.rubric as Json[]).find((each) => each.role === "planner")!;
		Object.assign(row, { model: "openai/gpt-5", thinking: "high", driver: "codex" });
		id = row.id as string;
		put(join(root, LAYOUT.routingFile), JSON.stringify(routing));
	});
	const withModel = (model: string) => (h.json(LAYOUT.routingFile).rubric as Json[]).map((row) => (row.id === id ? { id: row.id, role: row.role, ...(row.risk ? { risk: row.risk } : {}), ...(row.scope ? { scope: row.scope } : {}), model, fallbacks: row.fallbacks, thinking: "high", driver: "codex" } : row));
	assert.match(String((await h.field("workers.clis"))?.diagnostic), new RegExp(`row ${id} is pinned to the Codex CLI; set it to Auto or keep Codex CLI checked`));
	const before = readFileSync(join(h.root, LAYOUT.routingFile), "utf8");
	const off = await h.post("/api/settings/apply", { changes: { "models.rubric": withModel("openai/gpt-6.1-sol") } });
	assert.equal(off.status, 400, JSON.stringify(off.body));
	assert.match((off.body.errors as string[]).join("\n"), new RegExp(`row ${id} names the codex driver while codex_research is off`));
	assert.equal(readFileSync(join(h.root, LAYOUT.routingFile), "utf8"), before, "nothing written");
	put(join(h.root, LAYOUT.data, "native.json"), JSON.stringify({ codex_research: true }));
	const saved = await h.post("/api/settings/apply", { changes: { "models.rubric": withModel("openai/gpt-6.1-sol") } });
	assert.equal(saved.status, 200, JSON.stringify(saved.body).slice(0, 400));
	const row = (h.json(LAYOUT.routingFile).rubric as Json[]).find((each) => each.id === id);
	assert.deepEqual([row?.model, row?.driver], ["openai/gpt-6.1-sol", "codex"]);
	const anthropic = await h.post("/api/settings/apply", { changes: { "models.rubric": withModel("anthropic/claude-opus-5-5") } });
	assert.equal(anthropic.status, 400, JSON.stringify(anthropic.body).slice(0, 400));
	assert.deepEqual(anthropic.body.errors, [`row ${id}: the Codex CLI runs only an openai/gpt-… model, not anthropic/claude-opus-5-5`]);
});

// Scenario: C1b review item 2 — a legacy-role home keeps its hand-written codex row through an unrelated write
//   Given planner-default spelled with the legacy role `researcher`, hand-written onto codex, and no native.json
//   When a rubric write changes only implementer-small's model, then one changes the codex row's model
//   Then the first saves with the codex row as spelled; the second is refused naming codex_research
test("SD-legacy: a legacy-role codex row while codex is off does not refuse an unrelated rubric write", { timeout: 120_000 }, async (t) => {
	const h = await home(t, (root) => {
		const routing = JSON.parse(readFileSync(join(root, LAYOUT.routingFile), "utf8")) as Json;
		const row = (routing.rubric as Json[]).find((each) => each.id === "planner-default")!;
		Object.assign(row, { role: "researcher", model: "openai/gpt-5", thinking: "high", driver: "codex" });
		put(join(root, LAYOUT.routingFile), JSON.stringify(routing));
	});
	const seeded = (h.json(LAYOUT.routingFile).rubric as Json[]).find((row) => row.id === "planner-default");
	// The UI submits the snapshot's rows, legacy roles already mapped forward.
	const shown = (await h.field("models.rubric"))?.value as Json[];
	assert.equal(shown.find((row) => row.id === "planner-default")?.role, "planner");
	const rubric = (over: Record<string, Json>) => shown.map((row) => (over[row.id as string] ? { ...row, ...over[row.id as string] } : row));
	const saved = await h.post("/api/settings/apply", { changes: { "models.rubric": rubric({ "implementer-small": { model: "anthropic/claude-haiku-5" } }) } });
	assert.equal(saved.status, 200, JSON.stringify(saved.body).slice(0, 400));
	const after = h.json(LAYOUT.routingFile).rubric as Json[];
	assert.equal(after.find((row) => row.id === "implementer-small")?.model, "anthropic/claude-haiku-5");
	assert.deepEqual(after.find((row) => row.id === "planner-default"), seeded, "the codex row stays as spelled, role researcher included");
	assert.equal(existsSync(join(h.root, LAYOUT.data, "native.json")), false);
	const changed = await h.post("/api/settings/apply", { changes: { "models.rubric": rubric({ "planner-default": { model: "openai/gpt-6.1-sol" } }) } });
	assert.equal(changed.status, 400, JSON.stringify(changed.body).slice(0, 400));
	assert.match((changed.body.errors as string[]).join("\n"), /row planner-default names the codex driver while codex_research is off/);
});

// Scenario (C8 h): Given codex rows on reviews, planner-default and implementer-small; only codex_review on, then codex_ship
//   When a rubric write changes one codex row's model at a time
//   Then reviews saves under codex_review and implementer-small under codex_ship; any other is refused naming its own switch,
//   with nothing written. Before C8 every row keyed on codex_research and the first save was refused.
test("SD-codex-class: a changed codex row saves under its own class switch and is refused naming it otherwise", { timeout: 120_000 }, async (t) => {
	const ids = ["reviews", "planner-default", "implementer-small"];
	const h = await home(t, (root) => {
		const routing = JSON.parse(readFileSync(join(root, LAYOUT.routingFile), "utf8")) as Json;
		for (const row of routing.rubric as Json[]) if (ids.includes(row.id as string)) Object.assign(row, { model: "openai/gpt-5", thinking: "high", driver: "codex" });
		put(join(root, LAYOUT.routingFile), JSON.stringify(routing));
		put(join(root, LAYOUT.data, "native.json"), JSON.stringify({ codex_review: true }));
	});
	const write = async (id: string, model = "openai/gpt-6.1-sol") => {
		const shown = (await h.field("models.rubric"))?.value as Json[];
		return await h.post("/api/settings/apply", { changes: { "models.rubric": shown.map((row) => (row.id === id ? { ...row, model } : row)) } });
	};
	const modelOf = (id: string) => (h.json(LAYOUT.routingFile).rubric as Json[]).find((row) => row.id === id)?.model;
	const refused = async (id: string, codexClass: string) => {
		const before = readFileSync(join(h.root, LAYOUT.routingFile), "utf8");
		const reply = await write(id, "openai/gpt-6.2");
		assert.equal(reply.status, 400, JSON.stringify(reply.body).slice(0, 400));
		assert.match((reply.body.errors as string[]).join("\n"), new RegExp(`row ${id} names the codex driver while ${codexClass} is off`));
		assert.equal(readFileSync(join(h.root, LAYOUT.routingFile), "utf8"), before, "nothing written");
	};
	const saved = await write("reviews");
	assert.equal(saved.status, 200, JSON.stringify(saved.body).slice(0, 400));
	assert.equal(modelOf("reviews"), "openai/gpt-6.1-sol");
	await refused("planner-default", "codex_research");
	put(join(h.root, LAYOUT.data, "native.json"), JSON.stringify({ codex_ship: true }));
	const ship = await write("implementer-small");
	assert.equal(ship.status, 200, JSON.stringify(ship.body).slice(0, 400));
	assert.deepEqual([modelOf("implementer-small"), (h.json(LAYOUT.routingFile).rubric as Json[]).find((row) => row.id === "implementer-small")?.driver], ["openai/gpt-6.1-sol", "codex"]);
	await refused("reviews", "codex_review");
});

// Scenario (C8 A2, C1): Given a fresh home with no data/native.json
//   When the API turns codex_ship on, then the other two, then codex_ship off, then the three are restored
//   Then each write reads back with one intent and one applied audit line, and off and restore delete the key, so the
//   file holds no codex text; an operator's max_concurrent and claude_research stay. Storing false fails the off step.
//   The page has no Native workers section, and one request naming workers.clis beside a switch is refused.
test("SD-codex-switches: the three Codex switches read off; on writes true, off and restore delete the key", { timeout: 120_000 }, async (t) => {
	const h = await home(t);
	const keys = ["workers.native_codex_research", "workers.native_codex_ship", "workers.native_codex_review"];
	const native = `${LAYOUT.data}/native.json`;
	const catalog = ((await h.read()).catalog as Json[]).filter((field) => keys.includes(field.key as string));
	assert.deepEqual(catalog.map((field) => [field.key, field.type, field.default, field.section]), keys.map((key) => [key, "boolean", false, "workers"]));
	for (const field of catalog) assert.match(field.help as string, /driver "codex" with an OpenAI GPT model \(provider openai, id gpt-…\) and this switch is on\. An Auto rule \(no driver\) on such a model runs there too, and on pi when the Codex CLI refuses it\. Tokens only: cost reads unknown.*never move to pi/);
	for (const key of keys) assert.deepEqual(await h.field(key), { key, value: false, source: "code", status: "ok" });

	// The page shows them as the Codex CLI box under Worker CLIs; the per-class keys stay API-only.
	assert.equal((await settingsTab(h)).section("Native workers"), null);
	const ship = await h.post("/api/settings/apply", { changes: { "workers.native_codex_ship": true } });
	assert.deepEqual([ship.status, ship.body.state], [200, "applied"], JSON.stringify(ship.body));
	assert.deepEqual(h.json(native), { codex_ship: true });
	const both = await h.post("/api/settings/apply", { changes: { "workers.native_codex_review": true, "workers.clis": ["pi", "codex"] } });
	assert.deepEqual([both.status, both.body.error], [400, "workers.clis sets the class switches itself; send one of them"]);

	const on = await h.post("/api/settings/apply", { changes: { "workers.native_codex_research": true, "workers.native_codex_review": true } });
	assert.deepEqual([on.status, on.body.state], [200, "applied"], JSON.stringify(on.body));
	assert.deepEqual(h.json(native), { codex_ship: true, codex_research: true, codex_review: true });
	for (const key of keys) assert.deepEqual([(await h.field(key))?.value, (await h.field(key))?.source], [true, "file"]);
	writeFileSync(join(h.root, native), JSON.stringify({ ...h.json(native), max_concurrent: 2, claude_research: true }));
	const off = await h.post("/api/settings/apply", { changes: { "workers.native_codex_ship": false } });
	assert.deepEqual([off.status, (off.body.changes as Json[]).map((change) => [change.key, change.action])], [200, [["workers.native_codex_ship", "delete"]]], JSON.stringify(off.body));
	assert.deepEqual(h.json(native), { codex_research: true, codex_review: true, max_concurrent: 2, claude_research: true });
	assert.deepEqual(await h.field("workers.native_codex_ship"), { key: "workers.native_codex_ship", value: false, source: "code", status: "ok" });
	const restored = await h.post("/api/settings/restore", { keys });
	assert.deepEqual([restored.status, restored.body.state], [200, "applied"], JSON.stringify(restored.body));
	assert.doesNotMatch(readFileSync(join(h.root, native), "utf8"), /codex/);
	assert.deepEqual(h.json(native), { max_concurrent: 2, claude_research: true });
	const audit = readFileSync(settingsAuditFile(h.root), "utf8").trim().split("\n").map((line) => (JSON.parse(line) as Json).type);
	assert.deepEqual(audit, ["intent", "applied", "refused", ...Array(3).fill(["intent", "applied"]).flat()], "one intent and one applied line per write");
});

// Scenario (SD-codex-rule): Given the shipped rubric and only codex_review on (Codex CLI checked), When a rule moves to
//   an openai/gpt-… model, is pinned to the Codex CLI and saved, refused (switch off, off-model, role deny) and pinned to
//   pi, Then Auto resolves it to the Codex CLI, the pin writes driver codex on that row alone with native.json untouched,
//   refusals write nothing and pi pins the row. Without the driver-move deny check (`toCodex`) the denied save would land.
test("SD-codex-rule: a rule's CLI offers the Codex CLI for its model, saves driver codex, refuses what its guards refuse and pins pi", { timeout: 180_000 }, async (t) => {
	const nativeFile = join(LAYOUT.data, "native.json");
	const h = await home(t, (root) => put(join(root, LAYOUT.data, "native.json"), JSON.stringify({ codex_review: true, codex_max_concurrent: 1 })));
	const nativeBytes = readFileSync(join(h.root, nativeFile), "utf8");
	const routingText = () => readFileSync(join(h.root, LAYOUT.routingFile), "utf8");
	const fileRows = () => h.json(LAYOUT.routingFile).rubric as Json[];
	const fileRow = (id: string) => fileRows().find((row) => row.id === id);
	const shipped = JSON.parse(readFileSync(join(REPO_ROOT, "defaults/routing.default.json"), "utf8")).rubric as Json[];
	const auditTypes = () => readFileSync(settingsAuditFile(h.root), "utf8").trim().split("\n").map((line) => (JSON.parse(line) as Json).type as string);
	let ui = await settingsTab(h);
	const save = () => ui.button(ui.section("Model routing"), "Save");

	assert.deepEqual(labels(ui.cli("reviews")), [["", "Auto (→ pi)"], ["pi", "pi"]], "the Codex CLI runs no anthropic model");
	await ui.choose(ui.row("reviews").querySelector("select")!, "openai/gpt-5");
	assert.deepEqual(labels(ui.cli("reviews")), [["", "Auto (→ Codex CLI)"], ["codex", "Codex CLI"], ["pi", "pi"]]);
	await ui.choose(ui.cli("reviews"), "codex");
	assert.deepEqual(groupLabels(ui.row("reviews").querySelector("select")!), ["openai"], "only openai/gpt-… under the Codex CLI");
	assert.deepEqual(optionValues(ui.thinking(ui.row("reviews"))), ["", "low", "medium", "high", "xhigh", "max"]);
	assert.equal(save().hasAttribute("disabled"), false);
	await ui.press(ui.section("Model routing"), "Save");
	await ui.tab.find(".settings-ok");
	const want = { ...shipped.find((row) => row.id === "reviews"), model: "openai/gpt-5", driver: "codex" };
	const [saved] = ui.posts();
	assert.equal(saved?.status, 200);
	assert.deepEqual(saved?.json.changes, { "models.rubric": shipped.map((row) => (row.id === "reviews" ? want : row)) });
	assert.deepEqual(fileRows(), shipped.map((row) => (row.id === "reviews" ? want : row)), "only reviews moved; its fallbacks kept");
	assert.equal(readFileSync(join(h.root, nativeFile), "utf8"), nativeBytes, "native.json, codex_max_concurrent included, untouched");
	assert.deepEqual((await h.field("workers.clis"))?.value, ["pi", "codex"]);
	assert.deepEqual(auditTypes(), ["intent", "applied"]);

	const refused = async (over: Record<string, Json>, pattern: RegExp) => {
		const before = routingText();
		const rows = ((await h.field("models.rubric"))?.value as Json[]).map((row) => (over[row.id as string] ? { ...row, ...over[row.id as string] } : row));
		const reply = await h.post("/api/settings/apply", { changes: { "models.rubric": rows } });
		assert.equal(reply.status, 400, JSON.stringify(reply.body).slice(0, 400));
		assert.match((reply.body.errors as string[]).join("\n"), pattern);
		assert.equal(routingText(), before, "nothing written");
		assert.equal(auditTypes().at(-1), "refused");
	};
	await refused({ "planner-default": { driver: "codex", model: "openai/gpt-5" } }, /row planner-default names the codex driver while codex_research is off/);
	await refused({ "implementer-small": { driver: "codex" } }, /row implementer-small: the Codex CLI runs only an openai\/gpt-… model, not anthropic\/claude-sonnet-5-5/);

	ui = await settingsTab(h);
	await ui.choose(ui.cli("reviews"), "pi");
	assert.deepEqual(groupLabels(ui.row("reviews").querySelector("select")!), ["anthropic", "openai"], "pi lists every model again");
	await ui.press(ui.section("Model routing"), "Save");
	await ui.tab.find(".settings-ok");
	assert.equal((ui.posts().at(-1)?.json.changes["models.rubric"] as Json[]).find((row) => row.id === "reviews")?.driver, "pi");
	assert.deepEqual(fileRow("reviews"), { ...want, driver: "pi" }, "a pi pin: Auto would resolve this openai row to codex");
	await until(() => (ui.cli("reviews") as HTMLSelectElement).value, (value) => value === "pi", "the re-read after the pi save");
	await ui.choose(ui.cli("reviews"), "codex");
	assert.equal(ui.section("Model routing").querySelector(".settings-unsaved")?.textContent, "1 unsaved change");
	await ui.choose(ui.cli("reviews"), "pi");
	assert.equal(ui.section("Model routing").querySelector(".settings-unsaved"), null, "codex then pi leaves nothing to save");
	assert.ok(save().hasAttribute("disabled"), "nothing to save");

	const routing = h.json(LAYOUT.routingFile);
	put(join(h.root, LAYOUT.routingFile), JSON.stringify({ ...routing, deny_by_role: { "gate-reviewer": ["openai/*"] } }));
	await refused({ reviews: { driver: "codex" } }, /row reviews: deny_by_role\.gate-reviewer matches openai\/\* for openai\/gpt-5/);
});

// Scenario: restore works
//   Given the parent on the Claude CLI, pi and the Claude CLI checked and every rule pinned to the Claude CLI
//   When the operator restores the Model routing and the parent keys
//   Then the rules go back to Auto, the claude switches go (only pi checked), the parent is back on pi
test("restore puts every rule back to Auto with only pi checked, and the parent back on pi", { timeout: 120_000 }, async (t) => {
	const h = await home(t, (root) => {
		put(join(root, LAYOUT.data, "parent.json"), JSON.stringify({ compact_at_tokens: 150000, model: "anthropic/claude-opus-5-5" }));
		put(join(root, LAYOUT.data, "native.json"), JSON.stringify({ max_concurrent: 2 }));
	});
	const pinned = ((await h.field("models.rubric"))?.value as Json[]).map((row) => ({ ...row, driver: "claude" }));
	const set = await h.post("/api/settings/apply", { changes: { "workers.clis": ["pi", "claude"], "models.rubric": pinned, "models.parent_driver": "claude" } });
	assert.deepEqual([set.status, set.body.state, set.body.restart], [200, "applied", "parent"], JSON.stringify(set.body));
	assert.deepEqual(h.json(`${LAYOUT.data}/native.json`), { max_concurrent: 2, claude_research: true, claude_ship: true, claude_review: true });
	assert.ok((h.json(LAYOUT.routingFile).rubric as Json[]).every((row) => row.driver === "claude"));
	assert.deepEqual([(await h.field("workers.clis"))?.value, (await h.field("models.parent_driver"))?.value], [["pi", "claude"], "claude"]);

	const ui = await settingsTab(h);
	await ui.press(ui.section("Model routing"), "Restore defaults");
	await until(() => ui.posts().length, (n) => n === 1, "the routing restore");
	assert.deepEqual([ui.posts()[0]?.path, ui.posts()[0]?.json.keys], ["/api/settings/restore", ["models.rubric", "workers.clis"]]);
	await until(() => h.json(LAYOUT.routingFile), (doc) => (doc.rubric as Json[]).every((row) => !("driver" in row)), "rules back to Auto");
	assert.deepEqual(h.json(LAYOUT.routingFile), JSON.parse(readFileSync(join(REPO_ROOT, "defaults/routing.default.json"), "utf8")), "the shipped routing, byte for byte in value");
	assert.deepEqual(h.json(`${LAYOUT.data}/native.json`), { max_concurrent: 2 }, "only the three switches go");

	const parent = await h.post("/api/settings/restore", { keys: ["models.parent_driver"] });
	assert.deepEqual([parent.status, parent.body.state, parent.body.restart], [200, "applied", "parent"]);
	assert.deepEqual(h.json(`${LAYOUT.data}/parent.json`), { compact_at_tokens: 150000, model: "anthropic/claude-opus-5-5" });
	assert.deepEqual([(await h.field("workers.clis"))?.value, (await h.field("models.parent_driver"))?.value], [["pi"], "pi"]);
	assert.equal((await h.post("/api/settings/restore", { keys: ["workers.clis", "models.parent_driver"] })).body.state, "unchanged");
});

// Scenario: the claude option is labelled "Claude CLI" and still saves `claude`
//   Given a parent on anthropic/claude-opus-5-5 and the shipped rubric
//   When the operator checks "Claude CLI" under Worker CLIs and picks it as the Parent CLI, and saves each
//   Then both read "Claude CLI", no label keeps the old name, and the saved values are still `claude`
test("Worker CLIs and Parent CLI label the claude option Claude CLI and save the value claude", { timeout: 120_000 }, async (t) => {
	const h = await home(t, (root) => put(join(root, LAYOUT.data, "parent.json"), JSON.stringify({ compact_at_tokens: 150000, model: "anthropic/claude-opus-5-5" })));
	const ui = await settingsTab(h);
	const people = ui.section("Parent and operator models");
	const parent = people.querySelector("#setting-models-parent_driver")!;
	assert.deepEqual(labels(parent), [["pi", "pi"], ["claude", "Claude CLI"]]);
	assert.deepEqual(ui.boxes().map((box) => [box.value, box.parentElement?.textContent]), [["pi", "pi"], ["claude", "Claude CLI"], ["codex", "Codex CLI"]]);
	assert.match(ui.section("Model routing").querySelector(".settings-cli legend")?.textContent ?? "", /^Worker CLIs/);
	assert.doesNotMatch(ui.tab.$(".settings-screen")?.textContent ?? "", /native[ -]claude/i);

	await ui.toggle("claude");
	await ui.press(ui.section("Model routing"), "Save");
	await until(() => ui.posts().length, (n) => n === 1, "the workers save");
	await ui.choose(people.querySelector("#setting-models-parent_driver")!, "claude");
	await ui.press(people, "Save");
	await until(() => ui.posts().length, (n) => n === 2, "the parent save");
	assert.deepEqual(ui.posts().map((post) => [post.status, post.json.changes]), [[200, { "workers.clis": ["pi", "claude"] }], [200, { "models.parent_driver": "claude" }]]);
	assert.deepEqual([(await h.field("workers.clis"))?.value, (await h.field("models.parent_driver"))?.value], [["pi", "claude"], "claude"]);
	assert.equal(h.json(`${LAYOUT.data}/parent.json`).driver, "claude");
});

// Scenario (NO-10): Given an operator on anthropic/claude-opus-5-5, When "Claude CLI" is saved as its Operator CLI,
//   Then operator.json says driver claude, the answer says restart operator and the page offers Restart session
//   (never pressing it); openai/gpt-5 under the Claude CLI is a 400 with nothing written; restore puts it back on pi.
test("NO-10 Operator CLI: labels Claude CLI, narrows the operator pickers, saves driver claude and offers Restart session", { timeout: 120_000 }, async (t) => {
	const h = await home(t, (root) => put(join(root, LAYOUT.data, "operator.json"), JSON.stringify({ model: "anthropic/claude-opus-5-5" })));
	const ui = await settingsTab(h);
	const people = ui.section("Parent and operator models");
	const cli = people.querySelector("#setting-models-operator_driver")!;
	assert.match(people.querySelector('label[for="setting-models-operator_driver"]')?.textContent ?? "", /^Operator CLI/);
	assert.deepEqual([...cli.querySelectorAll("option")].map((option) => [option.getAttribute("value"), option.textContent]), [["pi", "pi"], ["claude", "Claude CLI"]]);
	assert.equal((await h.field("models.operator_driver"))?.value, "pi");
	await ui.choose(cli, "claude");
	assert.deepEqual(groupLabels(people.querySelector("#setting-models-operator")!), ["anthropic"], "native offers only anthropic/claude-*");
	assert.deepEqual(optionValues(people.querySelector("#setting-models-operator_thinking")!), ["", ...CLAUDE_EFFORTS]);
	assert.deepEqual(groupLabels(people.querySelector("#setting-models-parent")!), ["anthropic", "openai"], "the parent keeps pi's list");
	await ui.press(people, "Save");
	await ui.tab.find(".settings-ok");
	assert.deepEqual(ui.posts().map((post) => [post.status, post.json.changes]), [[200, { "models.operator_driver": "claude" }]]);
	assert.deepEqual(h.json(`${LAYOUT.data}/operator.json`), { model: "anthropic/claude-opus-5-5", driver: "claude" });
	const restart = await ui.tab.find(".settings-restart");
	assert.match(restart.textContent ?? "", /Operator CLI saved: this operator session keeps its current CLI until it restarts/);
	assert.ok(ui.button(restart, "Restart session"), "the page offers Restart session");
	assert.ok(!ui.posts().some((post) => post.path === "/api/operator/restart"), "a save never restarts the operator");
	const dry = await h.post("/api/settings/apply", { changes: { "models.operator_driver": "pi" } }, true);
	assert.deepEqual([dry.status, dry.body.state, dry.body.restart], [200, "planned", "operator"]);

	const saved = readFileSync(join(h.root, LAYOUT.data, "operator.json"), "utf8");
	const refused = await h.post("/api/settings/apply", { changes: { "models.operator": "openai/gpt-5" } });
	assert.deepEqual([refused.status, refused.body.errors], [400, ['models.operator: the claude operator runs only an anthropic/claude-… model, not "openai/gpt-5"']]);
	assert.equal(readFileSync(join(h.root, LAYOUT.data, "operator.json"), "utf8"), saved, "nothing written");

	const restored = await h.post("/api/settings/restore", { keys: ["models.operator_driver"] });
	assert.deepEqual([restored.status, restored.body.state, restored.body.restart], [200, "applied", "operator"]);
	assert.deepEqual(h.json(`${LAYOUT.data}/operator.json`), { model: "anthropic/claude-opus-5-5" });
	assert.equal((await h.field("models.operator_driver"))?.value, "pi");
});

// Scenario: Given data/operator.json with no model and no CP_OPERATOR_MODEL, When the Claude CLI is saved as the
//   Operator CLI, or a claude operator's model is restored away, Then each is a 400 before any write (Restart session
//   would start nothing). Negative control: the same switch beside an anthropic/claude-* model in the request saves.
test("Operator CLI: the Claude CLI with no operator model resolving is refused before any write; beside a Claude model it saves", { timeout: 120_000 }, async (t) => {
	const h = await home(t, (root) => put(join(root, LAYOUT.data, "operator.json"), JSON.stringify({ compact_at_tokens: 175000 })));
	const file = join(h.root, LAYOUT.data, "operator.json");
	const before = readFileSync(file, "utf8");
	const refused = await h.post("/api/settings/apply", { changes: { "models.operator_driver": "claude" } });
	assert.deepEqual([refused.status, refused.body.errors], [400, ["models.operator: the claude operator needs an anthropic/claude-… model; none is set in data/operator.json or CP_OPERATOR_MODEL"]]);
	assert.equal(readFileSync(file, "utf8"), before, "nothing written");
	const saved = await h.post("/api/settings/apply", { changes: { "models.operator_driver": "claude", "models.operator": "anthropic/claude-opus-5-5" } });
	assert.deepEqual([saved.status, saved.body.state], [200, "applied"], JSON.stringify(saved.body));
	assert.deepEqual(h.json(`${LAYOUT.data}/operator.json`), { compact_at_tokens: 175000, driver: "claude", model: "anthropic/claude-opus-5-5" });
	const unset = await h.post("/api/settings/restore", { keys: ["models.operator"] });
	assert.equal(unset.status, 400, JSON.stringify(unset.body));
	assert.equal(h.json(`${LAYOUT.data}/operator.json`).model, "anthropic/claude-opus-5-5", "the model stays");
});

// Scenario: Given the Operator CLI on the Claude CLI with compact_at_tokens 175000, When Auto-compaction is restored,
//   Then the key goes, the read-back passes and In force says 150000 from code; on pi the same absent key says 200000.
//   Regression: the restore expected the catalog's 200000, so its read-back failed and the file rolled back.
test("Operator CLI: with compact_at_tokens absent the operator threshold in force is 150000 on the Claude CLI and 200000 on pi", { timeout: 120_000 }, async (t) => {
	const model = "anthropic/claude-opus-5-5";
	const h = await home(t, (root) => put(join(root, LAYOUT.data, "operator.json"), JSON.stringify({ driver: "claude", model, compact_at_tokens: 175000 })));
	const restored = await h.post("/api/settings/restore", { keys: ["sessions.operator_compact_at_tokens"] });
	assert.deepEqual([restored.status, restored.body.state], [200, "applied"], JSON.stringify(restored.body));
	assert.deepEqual(h.json(`${LAYOUT.data}/operator.json`), { driver: "claude", model });
	const inForce = async () => [...(await settingsTab(h)).section("Auto-compaction").querySelectorAll(".settings-effective")].map((p) => p.textContent)[1];
	assert.equal(await inForce(), "In force: 150000 tokens, from code");
	assert.equal((await h.post("/api/settings/apply", { changes: { "models.operator_driver": "pi" } })).status, 200);
	assert.deepEqual(h.json(`${LAYOUT.data}/operator.json`), { driver: "pi", model });
	assert.equal(await inForce(), "In force: 200000 tokens, from code");
});

// Scenario: Given a hand-set busy_delivery queue in data/operator.json, When another operator setting is saved, Then
//   the key survives and reads queue from file; set to steer then queue from Settings, the next save keeps it too;
//   restore deletes it and steer (code) is in force. Catches a write that rebuilds the file from catalog keys alone.
test("Operator messages: a Settings save keeps busy_delivery, hand-set or saved from Settings; restore puts back steer", { timeout: 120_000 }, async (t) => {
	const h = await home(t, (root) => put(join(root, LAYOUT.data, "operator.json"), JSON.stringify({ busy_delivery: "queue" })));
	const saved = (changes: Record<string, unknown>) => h.post("/api/settings/apply", { changes }).then((reply) => assert.equal(reply.status, 200, JSON.stringify(reply.body)));
	await saved({ "models.operator_thinking": "low" });
	assert.deepEqual(h.json(`${LAYOUT.data}/operator.json`), { busy_delivery: "queue", thinking: "low" }, "a hand-set queue survives");
	assert.deepEqual(await h.field("sessions.operator_busy_delivery"), { key: "sessions.operator_busy_delivery", value: "queue", source: "file", status: "ok" });
	await saved({ "sessions.operator_busy_delivery": "steer" });
	await saved({ "sessions.operator_busy_delivery": "queue" });
	await saved({ "sessions.operator_compact_at_tokens": 175000 });
	assert.equal(h.json(`${LAYOUT.data}/operator.json`).busy_delivery, "queue", "a Settings-set queue survives the next save");
	assert.equal((await h.post("/api/settings/apply", { changes: { "sessions.operator_busy_delivery": "later" } })).status, 400, "only steer or queue");
	assert.equal((await h.post("/api/settings/restore", { keys: ["sessions.operator_busy_delivery"] })).status, 200);
	assert.equal("busy_delivery" in h.json(`${LAYOUT.data}/operator.json`), false);
	assert.deepEqual(await h.field("sessions.operator_busy_delivery"), { key: "sessions.operator_busy_delivery", value: "steer", source: "code", status: "ok" });
});

// Scenario (review 1): Given a home worker-clis-v1 left all-claude with pi unchecked (pi_workers false), When pi is
//   checked again under Worker CLIs, or Model routing is restored, Then pi_workers goes; the check keeps the claude
//   switches and pins, and the restore also drops them and puts every rule back to Auto.
test("Worker CLIs: checking pi, and restore, re-check pi on a home migrated to pi_workers false", { timeout: 120_000 }, async (t) => {
	const switches = { claude_research: true, claude_ship: true, claude_review: true };
	const allClaude = (root: string) => {
		const routing = JSON.parse(readFileSync(join(REPO_ROOT, "defaults/routing.default.json"), "utf8")) as Json;
		for (const row of routing.rubric as Json[]) row.driver = "claude";
		put(join(root, LAYOUT.routingFile), JSON.stringify(routing));
		put(join(root, LAYOUT.data, "native.json"), JSON.stringify({ ...switches, pi_workers: false, max_concurrent: 2 }));
	};
	const h = await home(t, allClaude);
	assert.deepEqual((await h.field("workers.clis"))?.value, ["claude"]);
	const saved = await h.post("/api/settings/apply", { changes: { "workers.clis": ["pi", "claude"] } });
	assert.deepEqual([saved.status, saved.body.state], [200, "applied"], JSON.stringify(saved.body).slice(0, 400));
	assert.deepEqual(h.json(`${LAYOUT.data}/native.json`), { ...switches, max_concurrent: 2 }, "pi_workers goes; the claude switches stay");
	assert.ok((h.json(LAYOUT.routingFile).rubric as Json[]).every((row) => row.driver === "claude"), "every rule keeps its pin");

	allClaude(h.root);
	const restored = await h.post("/api/settings/restore", { keys: ["models.rubric", "workers.clis"] });
	assert.deepEqual([restored.status, restored.body.state], [200, "applied"], JSON.stringify(restored.body).slice(0, 400));
	assert.deepEqual(h.json(`${LAYOUT.data}/native.json`), { max_concurrent: 2 }, "a restore re-checks pi and unchecks the Claude CLI");
	assert.ok((h.json(LAYOUT.routingFile).rubric as Json[]).every((row) => !("driver" in row)), "every rule back to Auto");
});

// Scenario (Routing PR-3 addendum 1): a stored reviewer model off the Reviews rule is visible in Settings
//   Given the shipped Reviews rule and projects demo (reviewer_model on the rule's fallback) and plain (none)
//   Then /api/settings lists demo's override against the rule's default, and Model routing shows it; plain is absent
test("Model routing: a project reviewer_model that outranks the Reviews rule is listed", { timeout: 120_000 }, async (t) => {
	const h = await home(t);
	const registry = new ProjectRegistry({ home: h.root });
	for (const name of ["demo", "plain"]) await registry.register({ name, clone_url: `https://github.com/o/${name}.git` });
	await registry.setReviewerModel("demo", "openai/gpt-6.1-sol");
	assert.deepEqual((await h.read()).reviewer_overrides, [{ scope: "project", id: "demo", model: "openai/gpt-6.1-sol", outranks: "anthropic/claude-opus-5-5" }]);
	const ui = await settingsTab(h);
	const note = await ui.tab.find('section[aria-label="Model routing"] .settings-reviewer-overrides');
	assert.match(note.textContent ?? "", /project demo: openai\/gpt-6\.1-sol instead of anthropic\/claude-opus-5-5/);
	assert.doesNotMatch(note.textContent ?? "", /plain/);
});
