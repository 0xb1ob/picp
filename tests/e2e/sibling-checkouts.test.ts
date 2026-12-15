/**
 * Sibling snapshots (SIB-1 to SIB-7) through the real cp_dispatch, cp_revive, cp_send and cp_teardown of a pi parent:
 * only the models are mocked; git and tar faults are PATH wrappers at the process boundary.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { LAYOUT, paths } from "../../src/contracts.ts";
import { isPidAlive } from "../../src/fleet.ts";
import { dispatchS29 } from "../harness/dispatch-s29.ts";
import { git, readFleet, readRunEvents, type ScriptStep, treehouse, treehouseAvailable, waitFor } from "../harness/index.ts";
import { ENV_SENTINEL, READ_SENTINEL, SECOND_SENTINEL, siblingFixtures } from "../harness/siblings.ts";

const skip = treehouseAvailable() ? false : "needs treehouse on PATH";
const nonRoot = skip || (process.getuid?.() === 0 ? "a permission fault cannot hold for root" : false);
type B = Awaited<ReturnType<typeof dispatchS29>>;
type Payload = Record<string, unknown>;

const strings = (value: unknown): string[] =>
	typeof value === "string" ? [value] : Array.isArray(value) ? value.flatMap(strings) : value && typeof value === "object" ? Object.values(value).flatMap(strings) : [];
/** The worker's first model request: its brief, as the worker read it. */
const brief = async (b: B, script: string) => {
	await waitFor(() => b.provider.requests(script).length, (n) => n > 0, { timeoutMs: 60_000, what: `${script}'s first request` });
	return strings(b.provider.requests(script)[0]?.body.messages).join("\n");
};
const rootOf = (b: B, id: string) => join(b.home, paths.siblingsDir(id));
const logOf = (b: B, id: string) => join(b.home, paths.siblingsLog(id));
const ofType = (b: B, id: string, type: string) => readRunEvents(b.home, id).filter((event) => event.type === type).map((event) => event.payload as Payload);
const tarsUnder = (dir: string) => (existsSync(dir) ? readdirSync(dir, { recursive: true }).map(String).filter((name) => name.endsWith(".tar")) : []);
const gone = (path: string) => {
	try {
		lstatSync(path);
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT";
	}
};
/** A worker tool call's result, from the job's own run log. */
const toolEnd = (b: B, id: string, callId: string) => {
	const end = readRunEvents(b.home, id).map((event) => event.payload as Payload).find((p) => p.type === "tool_execution_end" && p.toolCallId === callId);
	const content = ((end?.result as { content?: Array<{ text?: string }> } | undefined)?.content ?? []).map((part) => part.text ?? "").join("");
	return { found: end !== undefined, isError: end?.isError === true, text: content };
};
const calls = (...list: Array<{ id: string; name: string; args: unknown }>): ScriptStep => ({ kind: "tool_calls", calls: list });
const bash = (id: string, command: string) => ({ id, name: "bash", args: { command } });
const dispatch = (id: string, model: string) => calls({ id: `dispatch-${id}`, name: "cp_dispatch", args: { job_id: id, task: "Plan against the named projects.", model, queue: false, when_ready: false } });
const awaitFile = (file: string) => calls({ id: `await-${Math.random()}`, name: "bash", args: { command: `for i in $(seq 450); do [ -e "${file}" ] && break; sleep 0.2; done; sleep 1` } });
const awaitEnvelope = (b: B, id: string) => awaitFile(join(b.home, paths.envelopeFile(id)));
/** Writes the artifact and files the envelope: the two steps every finishing planner here ends with. */
const finish = (b: B, id: string): ScriptStep[] => [
	// The absolute path, not $CP_ARTIFACT_PATH: a revived pi worker's identity carries no artifact path.
	calls(bash(`artifact-${id}`, `cat > "${join(b.home, paths.artifactFile(id))}" <<'EOF'\n# plan\nEOF`)),
	calls({ id: `report-${id}`, name: "report_result", args: { job_id: id, kind: "research", status: "done", summary: "Planned.", artifact_path: join(b.home, paths.artifactFile(id)),
		plan_summary: { goal: "g", approach: ["a"], acceptance: ["x"], risk: "r", touched: ["t"] } } }),
	{ kind: "text", text: "Reported." },
];
const research = (b: B, title: string) => b.ledger.create({ title, project: "demo", delivery: "local", kind: "research" });
const dispatchEnd = (ends: Awaited<ReturnType<B["run"]>>) => ends.find((end) => end.toolName === "cp_dispatch");
/** A PATH dir holding `name` as an executable shell script. */
function wrapper(b: B, name: string, body: string): Record<string, string> {
	const bin = join(b.home, "bin");
	mkdirSync(bin, { recursive: true });
	writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o700 });
	return { PATH: `${bin}:${process.env.PATH}` };
}

test("SIB-1: a named sibling is readable, unnamed absent, write and push reach nothing, secrets and links gone, skips logged, teardown removes it", { skip, timeout: 300_000 }, async (t) => {
	const b = await dispatchS29(t);
	const f = siblingFixtures(t, b.home);
	const sib = await f.sibSetup();
	// Review 2: a symlink named U+FEFF + "bom-twin" next to a regular "bom-twin"; a BOM-stripping decode aliased them.
	writeFileSync(join(sib.repo.path, "bom-twin"), "regular twin\n");
	symlinkSync("secrets/key.txt", join(sib.repo.path, "\uFEFFbom-twin"));
	sib.repo.commitAll("bom twins");
	sib.repo.git("push", "--quiet", "origin", "main");
	git(sib.clone, "fetch", "--quiet", "origin");
	await f.cloneAs("unnamed-proj");
	await f.cloneAs("old"); // its own remote: the registry refuses a second name for sib's
	const grant = f.grantFor(["demo", "sib", "ghost", "old"]);
	await f.registry.setArchived("old", true);
	const before = sib.state();
	const sha = sib.sha();
	const job = await research(b, "plan with siblings");
	const root = rootOf(b, job.id), dir = join(root, "sib");
	const worker = b.provider.addScript("sib1-worker", [
		calls({ id: "ls", name: "ls", args: { path: root } }),
		calls({ id: "read", name: "read", args: { path: join(dir, "README.md") } }),
		calls(bash("write", `echo owned > ${dir}/README.md`)),
		calls(bash("push-c", `git -C ${dir} push origin HEAD:refs/heads/owned`)),
		calls(bash("push-cd", `cd ${dir} && git push`)),
		calls(bash("env", "printenv CP_SIBLINGS_DIR")),
		...finish(b, job.id),
	]);
	const ends = await b.run([dispatch(job.id, worker), awaitEnvelope(b, job.id)]);
	const dispatched = dispatchEnd(ends);
	assert.notEqual(dispatched?.isError, true, JSON.stringify(dispatched));
	assert.equal(dispatched?.result.details?.mandate_id, grant.id);

	const text = await brief(b, "sib1-worker");
	for (const needle of ["Sibling projects (read-only snapshots)", dir, `origin/main @ ${sha}`, "Not provided:", "`ghost` (unregistered)", "`old` (archived)", logOf(b, job.id)]) {
		assert.ok(text.includes(needle), needle);
	}
	assert.ok(!text.includes("unnamed-proj") && !text.includes(ENV_SENTINEL));
	const prepared = ofType(b, job.id, "siblings_prepared");
	assert.deepEqual(prepared, [{
		root, ready: [{ project: "sib", path: dir, ref: "origin/main", sha, scrubbed: 3, links_dropped: 4 }],
		skipped: [{ project: "ghost", why: "unregistered" }, { project: "old", why: "archived" }], at: "dispatch",
	}]);
	assert.ok(existsSync(logOf(b, job.id)), "the log exists wherever the brief points to it");
	const logged = readFileSync(logOf(b, job.id), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Payload).map(({ at: _at, ...rest }) => rest);
	assert.deepEqual(logged, [{ project: "ghost", step: "skip", error: "unregistered" }, { project: "old", step: "skip", error: "archived" }]);

	assert.match(toolEnd(b, job.id, "ls").text.trim(), /^sib\/?$/);
	assert.ok(toolEnd(b, job.id, "read").text.includes(READ_SENTINEL));
	for (const id of ["push-c", "push-cd"]) assert.match(toolEnd(b, job.id, id).text, /not a git repository/, id);
	assert.equal(toolEnd(b, job.id, "env").text.trim(), root);
	assert.ok(!b.provider.requests("sib1-worker").some((request) => JSON.stringify(request.body).includes(ENV_SENTINEL)), "no secret reached the model");
	for (const path of [".env", "config/.env.production", "secrets/key.txt", ".git", "token-link", "ext-link", "readme-link", "\uFEFFbom-twin"]) assert.ok(gone(join(dir, path)), path);
	assert.ok(lstatSync(join(dir, "bom-twin")).isFile(), "the regular twin survives");
	assert.ok(!existsSync(join(root, "unnamed-proj")) && !existsSync(join(root, "old")));
	assert.deepEqual(tarsUnder(root), []);
	assert.deepEqual(sib.state(), before, "the canonical sibling clone is untouched");

	await b.closeParents();
	const down = (await b.run([calls({ id: "teardown", name: "cp_teardown", args: { job_id: job.id } })])).find((end) => end.toolName === "cp_teardown");
	assert.notEqual(down?.isError, true, JSON.stringify(down));
	assert.deepEqual(ofType(b, job.id, "siblings_removed"), [{ path: root, removed: true, at: "teardown" }]);
	assert.ok(gone(root));
});

test("SIB-1b: a sibling whose remote normalizes to a protected command-post repo is skipped in every URL form; a lookalike owner is not", { skip, timeout: 300_000 }, async (t) => {
	const b = await dispatchS29(t);
	const f = siblingFixtures(t, b.home);
	await f.sibSetup();
	const protectedForms: Record<string, string> = {
		"p-https": "https://github.com/0xb1ob/pi-command-post",
		"p-https-git": "https://github.com/0xB1ob/Pi-Command-Post.git",
		"p-scp": "git@github.com:0xb1ob/pi-command-post-system",
		"p-scp-git": "git@github.com:0XB1OB/pi-command-post-system.git",
		"p-ssh": "ssh://git@github.com/0xb1ob/pi-command-post",
		"p-ssh-git": "ssh://git@github.com/0xb1ob/PI-COMMAND-POST-SYSTEM.git",
	};
	for (const [name, url] of Object.entries(protectedForms)) await f.cloneAs(name, url);
	await f.cloneAs("lookalike", "https://github.com/someone-else/pi-command-post.git");
	f.grantFor(["demo", ...Object.keys(protectedForms), "lookalike"]);
	const job = await research(b, "plan beside protected repos");
	const worker = b.provider.addScript("sib1b-worker", [{ kind: "text", text: "received" }]);
	assert.notEqual(dispatchEnd(await b.run([dispatch(job.id, worker)]))?.isError, true);
	const [prepared] = ofType(b, job.id, "siblings_prepared");
	assert.deepEqual(prepared?.skipped, Object.keys(protectedForms).map((project) => ({ project, why: "protected command-post repo" })));
	assert.deepEqual((prepared?.ready as Payload[]).map((each) => each.project), ["lookalike"]);
	for (const name of Object.keys(protectedForms)) assert.ok(!existsSync(join(rootOf(b, job.id), name)), name);
	assert.doesNotMatch(await brief(b, "sib1b-worker"), /0xb1ob/i);
});

test("SIB-2: a single-project research dispatch and a multi-project ship dispatch are unchanged", { skip, timeout: 300_000 }, async (t) => {
	for (const kind of ["research", "ship"] as const) {
		const b = await dispatchS29(t);
		const f = siblingFixtures(t, b.home);
		await f.sibSetup();
		f.grantFor(kind === "research" ? ["demo"] : ["demo", "sib"]);
		const job = await b.ledger.create({ title: `unchanged ${kind}`, project: "demo", delivery: "local", kind });
		const worker = b.provider.addScript(`sib2-${kind}`, [calls(bash("env", "printenv CP_SIBLINGS_DIR")), { kind: "text", text: "done" }]);
		assert.notEqual(dispatchEnd(await b.run([dispatch(job.id, worker)]))?.isError, true, kind);
		assert.ok(!(await brief(b, `sib2-${kind}`)).includes("Sibling projects"), kind);
		assert.ok(!existsSync(rootOf(b, job.id)), kind);
		assert.deepEqual(ofType(b, job.id, "siblings_prepared"), [], kind);
		const env = await waitFor(() => toolEnd(b, job.id, "env"), (end) => end.found, { timeoutMs: 60_000, what: `${kind} printenv` });
		assert.equal(env.isError, true, kind);
		assert.ok(!env.text.includes("siblings"), kind);
		await b.closeParents();
	}
});

test("SIB-3(i): a stale snapshot that cannot be removed fails the dispatch with the event on disk, the lease returned and no fleet record", { skip: nonRoot, timeout: 300_000 }, async (t) => {
	const b = await dispatchS29(t);
	const f = siblingFixtures(t, b.home);
	await f.sibSetup();
	f.grantFor(["demo", "sib"]);
	const job = await research(b, "stale unremovable");
	const root = rootOf(b, job.id), locked = join(root, "sib", "locked");
	mkdirSync(locked, { recursive: true });
	writeFileSync(join(locked, "f"), "stale");
	chmodSync(locked, 0o555);
	t.after(() => { if (existsSync(locked)) chmodSync(locked, 0o755); });
	const worker = b.provider.addScript("sib3i-worker", [{ kind: "text", text: "must not start" }]);
	const end = dispatchEnd(await b.run([dispatch(job.id, worker)]));
	assert.equal(end?.isError, true);
	assert.match(JSON.stringify(end?.result), /could not remove stale sibling snapshots/);
	assert.ok(existsSync(join(locked, "f")), "the fault was reached");
	const removed = ofType(b, job.id, "siblings_removed");
	assert.equal(removed.length, 1);
	assert.deepEqual([removed[0]?.path, removed[0]?.removed, removed[0]?.at], [root, false, "dispatch"]);
	assert.match(String(removed[0]?.error), /EACCES|EPERM/);
	assert.ok(!existsSync(join(b.home, LAYOUT.fleetFile)) || !readFleet(b.home).jobs.some((record) => record.job_id === job.id));
	assert.ok(!/leased/.test(treehouse(b.clone, "status")));
	assert.equal((await b.ledger.show(job.id)).status, "open");
	assert.deepEqual(tarsUnder(root), []);
	assert.equal(b.provider.remaining("sib3i-worker"), 1);
	chmodSync(locked, 0o755);
});

test("SIB-3(ii): a partial tar then a failed git archive skips the sibling with a fixed reason and leaves no tar", { skip, timeout: 300_000 }, async (t) => {
	const b = await dispatchS29(t);
	const f = siblingFixtures(t, b.home);
	await f.sibSetup();
	f.grantFor(["demo", "sib"]);
	const job = await research(b, "archive fault");
	const marker = join(b.home, "archive-called");
	const env = wrapper(b, "git", `if [ "$1" = archive ]; then\ntouch '${marker}'\nprev=; for a in "$@"; do [ "$prev" = -o ] && printf PARTIAL-TAR-BYTES > "$a"; prev=$a; done\necho FIXTURE-GIT-STDERR-SENTINEL >&2\nexit 1\nfi\nexec /usr/bin/git "$@"`);
	const worker = b.provider.addScript("sib3ii-worker", [{ kind: "text", text: "received" }]);
	assert.notEqual(dispatchEnd(await b.run([dispatch(job.id, worker)], env))?.isError, true);
	assert.ok(existsSync(marker), "the fault was reached");
	assert.match(readFileSync(logOf(b, job.id), "utf8"), /FIXTURE-GIT-STDERR-SENTINEL/);
	const [prepared] = ofType(b, job.id, "siblings_prepared");
	assert.deepEqual(prepared?.skipped, [{ project: "sib", why: "export failed" }]);
	const root = rootOf(b, job.id);
	assert.ok(!existsSync(join(root, ".sib.tar")) && !existsSync(join(root, "sib")));
	assert.deepEqual(tarsUnder(root), []);
	const text = await brief(b, "sib3ii-worker");
	assert.ok(text.includes("(export failed)") && text.includes(logOf(b, job.id)));
	assert.ok(!text.includes("FIXTURE-GIT-STDERR-SENTINEL"));
});

test("SIB-3(iii): a partial extract then a failed tar removes the partial copy and the tar", { skip, timeout: 300_000 }, async (t) => {
	const b = await dispatchS29(t);
	const f = siblingFixtures(t, b.home);
	await f.sibSetup();
	f.grantFor(["demo", "sib"]);
	const job = await research(b, "extract fault");
	const marker = join(b.home, "tar-called");
	const env = wrapper(b, "tar", `touch '${marker}'; mkdir -p "$4"; echo x > "$4/partial.txt"; exit 2`);
	const worker = b.provider.addScript("sib3iii-worker", [{ kind: "text", text: "received" }]);
	assert.notEqual(dispatchEnd(await b.run([dispatch(job.id, worker)], env))?.isError, true);
	assert.ok(existsSync(marker), "the fault was reached");
	const root = rootOf(b, job.id);
	assert.ok(!existsSync(join(root, "sib")));
	assert.deepEqual(tarsUnder(root), []);
	assert.deepEqual(ofType(b, job.id, "siblings_prepared")[0]?.skipped, [{ project: "sib", why: "export failed" }]);
});

/** Dispatches each job's holding pi worker, waits for its `sleep` to start, then closes the parent: the worker dies. */
async function dispatchAndKill(b: B, jobs: Array<{ id: string; worker: string }>, env: Record<string, string> = {}) {
	const ends = await b.run(jobs.flatMap(({ id, worker }) => [dispatch(id, worker),
		calls(bash(`wait-${id}`, `for i in $(seq 450); do grep -q tool_execution_start "${join(b.home, paths.eventsFile(id))}" 2>/dev/null && break; sleep 0.2; done; sleep 2`))]), env);
	for (const { id } of jobs) assert.notEqual(ends.find((end) => end.toolName === "cp_dispatch" && end.result.details?.job_id === id)?.isError, true, JSON.stringify(ends));
	await b.closeParents();
	for (const { id } of jobs) {
		const pid = readFleet(b.home).jobs.find((record) => record.job_id === id)?.worker.pid as number;
		await waitFor(() => isPidAlive(pid), (alive) => !alive, { timeoutMs: 30_000, what: `${id}'s worker gone` });
	}
}
const revive = (id: string) => calls({ id: `revive-${id}`, name: "cp_revive", args: { job_id: id, confirm: true } });
const send = (id: string) => calls({ id: `send-${id}`, name: "cp_send", args: { job_id: id, message: "continue" } });

test("A4: a revived worker neither completes the interrupted timed call nor inherits its active slot", { skip, timeout: 420_000 }, async (t) => {
	const scripts = { "test:one": "sleep 300", lint: "node -e 0" };
	const b = await dispatchS29(t, { files: { "package.json": `${JSON.stringify({ name: "demo", private: true, scripts })}\n` } });
	writeFileSync(join(b.home, LAYOUT.data, "local-timing.json"), JSON.stringify({ enabled: true, projects: { demo: "demo" } }));
	const job = await research(b, "timed revive");
	const worker = b.provider.addScript("a4-worker", [calls(bash("hold", "npm run test:one")), calls(bash("lint", "npm run lint")), ...finish(b, job.id)]);
	await dispatchAndKill(b, [{ id: job.id, worker }]);
	const ends = await b.run([revive(job.id), send(job.id), awaitEnvelope(b, job.id)], {}, undefined, 180_000);
	for (const end of ends.filter((each) => each.toolName.startsWith("cp_"))) assert.notEqual(end.isError, true, JSON.stringify(end));
	const rows = readFileSync(join(b.home, LAYOUT.state, "local-timing", "commands.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Payload).filter((row) => row.kind === "command");
	assert.deepEqual(rows.map((r) => [r.generation, r.family, r.outcome, r.elapsed_ms === null, r.workload, r.workers_start, r.commands_start]), [
		[1, "test:one", "incomplete", true, "first", 1, 1], [2, "lint", "returned", false, "unknown", 1, 1],
	]);
	assert.notEqual(rows[0]?.observation_epoch, rows[1]?.observation_epoch, "a new parent starts a fresh epoch");
});

// Addendum 6(2) and review 1: a symlink whose raw name `bad-\xff` decodes lossily to a regular file's `bad-�` would
// alias it and survive the scrub; the walk must throw instead, inside the export's cleanup block, so the partial
// snapshot goes on dispatch, on revive, and on a revive whose log append fails after the removal.
test("SIB-3(iv): a non-UTF-8 name fails the scrub walk and removes the partial snapshot, on dispatch and on revive", { skip: nonRoot, timeout: 420_000 }, async (t) => {
	const b = await dispatchS29(t);
	const f = siblingFixtures(t, b.home);
	const sib = await f.sibSetup();
	writeFileSync(join(sib.repo.path, "bad-�"), "regular\n");
	symlinkSync("/etc/hostname", Buffer.from(`${join(sib.repo.path, "bad-")}\xff`, "latin1"));
	sib.repo.commitAll("colliding names");
	sib.repo.git("push", "--quiet", "origin", "main");
	git(sib.clone, "fetch", "--quiet", "origin");
	f.grantFor(["demo", "sib"]);
	const job = await research(b, "walk fault");
	const root = rootOf(b, job.id), log = logOf(b, job.id);
	const failedExport = [{ project: "sib", why: "export failed" }];
	const worker = b.provider.addScript("sib3iv-worker", [calls(bash("hold", "sleep 300")), { kind: "text", text: "idle" }]);
	await dispatchAndKill(b, [{ id: job.id, worker }]);
	assert.deepEqual(ofType(b, job.id, "siblings_prepared").map((p) => [p.at, p.skipped, p.ready]), [["dispatch", failedExport, []]]);
	assert.ok(!existsSync(join(root, "sib")), "dispatch removed the partial snapshot");
	assert.deepEqual(tarsUnder(root), []);

	chmodSync(log, 0o444);
	t.after(() => { if (existsSync(log)) chmodSync(log, 0o644); });
	const refused = (await b.run([revive(job.id)])).find((end) => end.toolName === "cp_revive");
	assert.equal(refused?.isError, true, JSON.stringify(refused));
	assert.match(JSON.stringify(refused?.result), /EACCES/);
	assert.ok(!existsSync(join(root, "sib")), "an unwritable log never leaves the partial snapshot behind");
	assert.deepEqual(tarsUnder(root), []);
	await b.closeParents();

	chmodSync(log, 0o644);
	const ends = await b.run([revive(job.id)]);
	assert.notEqual(ends.find((end) => end.toolName === "cp_revive")?.isError, true, JSON.stringify(ends));
	assert.deepEqual(ofType(b, job.id, "siblings_prepared").map((p) => [p.at, p.skipped, p.ready]), [["dispatch", failedExport, []], ["revive", failedExport, []]]);
	const exports = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Payload).filter((line) => line.step === "export");
	assert.equal(exports.length, 2);
	for (const line of exports) assert.match(String(line.error), /not valid UTF-8/, "the walk itself threw");
	assert.ok(!existsSync(join(root, "sib")));
	assert.deepEqual(tarsUnder(root), []);
});

test("SIB-4: a re-dispatch under a narrower grant over a dangling entry leaves no snapshot, note or env", { skip: nonRoot, timeout: 420_000 }, async (t) => {
	const b = await dispatchS29(t, { files: { "package-lock.json": "{\"packages\":{}}\n" } });
	const f = siblingFixtures(t, b.home);
	await f.sibSetup();
	const wide = f.grantFor(["demo", "sib"]);
	const job = await research(b, "narrower redispatch");
	const root = rootOf(b, job.id), note = join(b.home, paths.siblingsNoteFile(job.id));
	const fleet = join(b.home, LAYOUT.fleetFile), marker = join(b.home, "npm-called");
	const env = wrapper(b, "npm", `touch '${marker}'; chmod 555 '${join(root, "sib")}'; mkdir -p '${fleet}'`);
	t.after(() => { if (existsSync(join(root, "sib"))) chmodSync(join(root, "sib"), 0o755); });
	const first = b.provider.addScript("sib4-first", [{ kind: "text", text: "must not start" }]);
	const failed = dispatchEnd(await b.run([dispatch(job.id, first)], env));
	assert.equal(failed?.isError, true);
	assert.match(JSON.stringify(failed?.result), /EISDIR/);
	assert.ok(existsSync(marker) && existsSync(join(root, "sib")), "the fault was reached: the catch could not remove the 0555 snapshot");
	assert.deepEqual((ofType(b, job.id, "siblings_prepared")[0]?.ready as Payload[]).map((each) => [each.project]), [["sib"]]);
	await b.closeParents();
	chmodSync(join(root, "sib"), 0o755);
	rmSync(fleet, { recursive: true });
	wrapper(b, "npm", "exit 0");
	// Addendum 6(1): the stale root and note are dangling symlinks, which only an lstat sees as present.
	rmSync(root, { recursive: true });
	symlinkSync(join(b.home, "gone-root"), root);
	symlinkSync(join(b.home, "gone-note"), note);
	f.mandates.revoke(wide.id);
	const narrow = f.grantFor(["demo"]);
	const seen = readRunEvents(b.home, job.id).length;
	const second = b.provider.addScript("sib4-second", [calls(bash("env", "printenv CP_SIBLINGS_DIR")), ...finish(b, job.id)]);
	const ends = await b.run([dispatch(job.id, second), awaitEnvelope(b, job.id)], env);
	assert.notEqual(dispatchEnd(ends)?.isError, true, JSON.stringify(ends));
	assert.equal(dispatchEnd(ends)?.result.details?.mandate_id, narrow.id);
	assert.ok(gone(root) && gone(note));
	const later = readRunEvents(b.home, job.id).slice(seen).filter((event) => event.type === "siblings_removed").map((event) => event.payload);
	assert.deepEqual(later, [{ path: root, removed: true, at: "dispatch" }]);
	assert.ok(!(await brief(b, "sib4-second")).includes("Sibling projects"));
	const printed = toolEnd(b, job.id, "env");
	assert.equal(printed.isError, true);
	assert.ok(!printed.text.includes(root));
});

test("SIB-5: a snapshot root inside a git work tree is refused, removed, and named in the brief; the job continues", { skip, timeout: 300_000 }, async (t) => {
	const b = await dispatchS29(t);
	const f = siblingFixtures(t, b.home);
	const sib = await f.sibSetup();
	execFileSync("git", ["init", "-q", join(b.home, LAYOUT.runs)]);
	f.grantFor(["demo", "sib"]);
	const before = sib.state();
	const job = await research(b, "enclosing tree");
	const worker = b.provider.addScript("sib5-worker", [calls(bash("env", "printenv CP_SIBLINGS_DIR")), ...finish(b, job.id)]);
	const ends = await b.run([dispatch(job.id, worker), awaitEnvelope(b, job.id)]);
	assert.notEqual(dispatchEnd(ends)?.isError, true, JSON.stringify(ends));
	const text = await brief(b, "sib5-worker");
	for (const needle of ["Sibling projects not provided.", "inside a git work tree", logOf(b, job.id)]) assert.ok(text.includes(needle), needle);
	const root = rootOf(b, job.id);
	assert.ok(!existsSync(root));
	assert.deepEqual(tarsUnder(join(b.home, paths.runDir(job.id))), []);
	const [prepared] = ofType(b, job.id, "siblings_prepared");
	assert.deepEqual([prepared?.refused, prepared?.ready], ["inside_git_work_tree", []]);
	const printed = toolEnd(b, job.id, "env");
	assert.equal(printed.isError, true, "printenv exits nonzero: CP_SIBLINGS_DIR is unset");
	assert.match(printed.text, /code 1/);
	assert.ok(!printed.text.includes(root));
	assert.deepEqual(sib.state(), before);
});

test("SIB-6: a pi revive refreshes from the grant selected now: fresh snapshots and a note on the next send, or removal", { skip, timeout: 600_000 }, async (t) => {
	const b = await dispatchS29(t);
	const f = siblingFixtures(t, b.home);
	const sib = await f.sibSetup();
	const wide = f.grantFor(["demo", "sib"]);
	const [a, n] = [await research(b, "revive same grant"), await research(b, "revive narrower grant")];
	const holding = (id: string): ScriptStep[] => [calls(bash(`hold-${id}`, "sleep 300")), calls(bash(`env-${id}`, "printenv CP_SIBLINGS_DIR"), bash(`ls-${id}`, `ls ${rootOf(b, id)}`)), ...finish(b, id)];
	await dispatchAndKill(b, [{ id: a.id, worker: b.provider.addScript("sib6-a", holding(a.id)) }, { id: n.id, worker: b.provider.addScript("sib6-n", holding(n.id)) }]);
	const sha = sib.advance();

	// Case A: the same grant. The revive snapshots the new origin/main; the note waits for the next cp_send.
	const endsA = await b.run([revive(a.id), send(a.id), awaitEnvelope(b, a.id)], {}, undefined, 180_000);
	for (const end of endsA.filter((each) => each.toolName.startsWith("cp_"))) assert.notEqual(end.isError, true, JSON.stringify(end));
	assert.equal(ofType(b, a.id, "worker_revived").length, 1);
	const revived = ofType(b, a.id, "siblings_prepared").filter((p) => p.at === "revive");
	assert.deepEqual((revived[0]?.ready as Payload[] | undefined)?.map((each) => each.sha), [sha]);
	assert.match(readFileSync(join(rootOf(b, a.id), "sib", "README.md"), "utf8"), new RegExp(SECOND_SENTINEL));
	const afterSend = b.provider.requests("sib6-a").map((request) => strings(request.body.messages?.at(-1)).join("\n")).find((last) => last.includes(sha)) ?? "";
	const header = afterSend.indexOf("Sibling projects (read-only snapshots)");
	assert.ok(header >= 0 && header < afterSend.lastIndexOf("continue"), `the note leads the first message after the revive: ${afterSend}`);
	assert.ok(!existsSync(join(b.home, paths.siblingsNoteFile(a.id))), "the note is dropped once delivered");
	assert.equal(toolEnd(b, a.id, `env-${a.id}`).text.trim(), rootOf(b, a.id));

	// Case B: a narrower grant. The revive removes the stale snapshot and says so on the next cp_send.
	await b.closeParents();
	f.mandates.revoke(wide.id);
	f.grantFor(["demo"]);
	const endsN = await b.run([revive(n.id), send(n.id), awaitEnvelope(b, n.id)], {}, undefined, 180_000);
	for (const end of endsN.filter((each) => each.toolName.startsWith("cp_"))) assert.notEqual(end.isError, true, JSON.stringify(end));
	assert.deepEqual(ofType(b, n.id, "siblings_removed"), [{ path: rootOf(b, n.id), removed: true, at: "revive" }]);
	assert.ok(!existsSync(rootOf(b, n.id)));
	assert.ok(b.provider.requests("sib6-n").some((request) => JSON.stringify(request.body).includes("Sibling snapshots removed.")));
	const printed = toolEnd(b, n.id, `env-${n.id}`);
	assert.ok(printed.isError && !printed.text.includes(rootOf(b, n.id)));
	assert.equal(toolEnd(b, n.id, `ls-${n.id}`).isError, true);
});

// Reviews 3 and 4: a siblings-note.md planted as a symlink or a hard link to an unrelated file, or as a writerless
// FIFO, is never read: cp_send used to prefix the target's contents, and a FIFO open blocked the whole parent. Each
// plant is verified before its send; the parent's bounded settle is the delivery deadline.
test("SIB-7: a linked, hard-linked or FIFO pending note is discarded by cp_send and never reaches the worker", { skip, timeout: 300_000 }, async (t) => {
	const b = await dispatchS29(t);
	const job = await research(b, "planted notes");
	const secret = join(b.home, "unrelated-secret.txt"), note = join(b.home, paths.siblingsNoteFile(job.id));
	const events = join(b.home, paths.eventsFile(job.id));
	writeFileSync(secret, "LINKED-NOTE-SENTINEL\n");
	// Each unreported round can receive a report reminder before the next send. Exhausting the fake mid-steer loses the input.
	const worker = b.provider.addScript("sib7-worker", ["idle", "ack-1", "ack-2", "ack-3"].flatMap((text): ScriptStep[] =>
		[{ kind: "text", text }, { kind: "text", text: "idle" }]));
	const settled = (n: number) => `for i in $(seq 450); do [ "$(grep -c agent_settled "${events}" 2>/dev/null)" -ge ${n} ] && break; sleep 0.2; done`;
	const plants = [
		`ln -s "${secret}" "${note}" && [ -L "${note}" ] && [ "$(readlink "${note}")" = "${secret}" ]`,
		`ln "${secret}" "${note}" && [ ! -L "${note}" ] && [ "$(stat -c %h "${secret}")" = 2 ]`,
		`mkfifo "${note}" && [ -p "${note}" ]`,
	];
	const ends = await b.run([
		dispatch(job.id, worker),
		...plants.flatMap((plant, i) => [
			calls(bash(`plant-${i}`, `${settled(i + 1)}; ${plant}`)),
			calls({ id: `send-${i}`, name: "cp_send", args: { job_id: job.id, message: `continue-${i}` } }),
		]),
	]);
	for (const end of ends) assert.notEqual(end.isError, true, JSON.stringify(end));
	const bodies = await waitFor(() => b.provider.requests("sib7-worker").map((request) => JSON.stringify(request.body)),
		(all) => [0, 1, 2].every((i) => all.some((body) => body.includes(`continue-${i}`))), { timeoutMs: 60_000, what: "every send was delivered" });
	for (const i of [0, 1, 2]) assert.ok(bodies.some((body) => body.includes(`continue-${i}`)), `send ${i} was delivered`);
	assert.ok(!bodies.some((body) => body.includes("LINKED-NOTE-SENTINEL")), "no planted note's target reached the model");
	assert.ok(gone(note) && gone(`${note}.claimed`), "every planted note was discarded");
	assert.equal(readFileSync(secret, "utf8"), "LINKED-NOTE-SENTINEL\n");
	assert.equal(lstatSync(secret).nlink, 1, "the source file is preserved and only the planted link went");
});

/** Dispatches an idle pi worker, plants a pending note by `plant(note)` (verified in the same step), then cp_sends. */
async function plantAndSend(t: TestContext, title: string, plant: (note: string) => string) {
	const b = await dispatchS29(t);
	const job = await research(b, title);
	const note = join(b.home, paths.siblingsNoteFile(job.id)), script = `note-${title.replaceAll(" ", "-")}`;
	const worker = b.provider.addScript(script, [{ kind: "text", text: "idle" }, { kind: "text", text: "ack" }]);
	const ends = await b.run([
		dispatch(job.id, worker),
		calls(bash("plant", `for i in $(seq 450); do grep -q agent_settled "${join(b.home, paths.eventsFile(job.id))}" 2>/dev/null && break; sleep 0.2; done; ${plant(note)}`)),
		calls({ id: "send", name: "cp_send", args: { job_id: job.id, message: "continue-after-plant" } }),
	]);
	for (const end of ends) assert.notEqual(end.isError, true, JSON.stringify(end));
	// Wait on the sent text, not a request count: an extra request under load (a retried first turn) met `>= 2` early.
	const bodies = await waitFor(() => b.provider.requests(script).map((request) => JSON.stringify(request.body)),
		(all) => all.some((body) => body.includes("continue-after-plant")), { timeoutMs: 60_000, what: "the send was delivered" });
	assert.ok(gone(note) && gone(`${note}.claimed`), "the claimed entry was released");
	const logged = readFileSync(logOf(b, job.id), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Payload).filter((line) => line.step === "note");
	return { bodies, logged };
}

test("SIB-8: an oversized pending note is discarded with a log line and the send is still delivered", { skip, timeout: 300_000 }, async (t) => {
	const { bodies, logged } = await plantAndSend(t, "oversized note",
		(note) => `head -c 70000 /dev/zero | tr '\\0' x > "${note}" && printf OVERSIZED-NOTE-SENTINEL >> "${note}" && [ "$(stat -c %s "${note}")" -gt 65536 ]`);
	assert.ok(!bodies.some((body) => body.includes("OVERSIZED-NOTE-SENTINEL")), "the oversized note never reached the model");
	assert.equal(logged.length, 1);
	assert.match(String(logged[0]?.error), /oversized note/);
});

test("SIB-9: a socket pending note (ENXIO on open) is discarded with a log line and the send is still delivered", { skip, timeout: 300_000 }, async (t) => {
	const { logged } = await plantAndSend(t, "socket note",
		(note) => `python3 -c 'import socket,sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])' "${note}" && [ -S "${note}" ]`);
	assert.equal(logged.length, 1);
	assert.match(String(logged[0]?.error), /unsupported note: ENXIO/);
});

