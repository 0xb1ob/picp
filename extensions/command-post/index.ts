/**
 * command-post — PARENT extension.
 *
 * Loaded in the operator's pi session (the "parent"). It owns fleet control:
 * classification, leasing, dispatch, envelope intake, gates and teardown.
 *
 * This file is deliberately thin: it adapts pi (commands, tools, events) to the
 * modules in `src/`, which hold the policy and are testable without pi. It only
 * builds the shared session state (./shared.ts) and registers the modules that
 * use it: the wake-up surfaces, the command post and its widget, the session
 * hooks, and the tool and command modules. The pure helpers live in
 * ./helpers.ts and are re-exported here.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { PACKAGE_ROOT, resolveHome } from "../../src/home.ts";
import { currentRuntime } from "./helpers.ts";
import { registerJobs } from "./jobs.ts";
import { registerAwaitingCommand } from "./awaiting-command.ts";
import { registerCommands } from "./commands.ts";
import { registerSessionHooks } from "./session-hooks.ts";
import { createSessionPost, type SessionPost } from "./session-post.ts";
import { createSessionState, type ExtensionDeps, piToolContext, type SessionState, type ToolContextOverride } from "./shared.ts";
import { registerDispatchTools } from "./tools-dispatch.ts";
import { registerImageTools } from "./tools-image.ts";
import { registerIntegrateTools } from "./tools-integrate.ts";
import { registerMandateTools } from "./tools-mandate.ts";
import { registerProjectMemoryTools } from "./tools-project-memory.ts";
import { registerReviewTools } from "./tools-review.ts";
import { registerScheduleTools } from "./tools-schedule.ts";
import { registerAwaitingMergeTick } from "./awaiting-merge-tick.ts";
import { registerPushTick } from "./push-tick.ts";
import { registerServiceAlertTick } from "./service-alert-tick.ts";
import { registerSendStatusTools } from "./tools-send-status.ts";
import { createWakeupSurfaces } from "./wakeup-surfaces.ts";

/**
 * Package root and home come from `src/home.ts`, so the extension, the `cp`
 * CLI and the tests can never disagree about which home they are writing.
 * Re-exported because tests and the T1 acceptance criteria name them here.
 */
export { PACKAGE_ROOT, resolveHome };
export * from "./helpers.ts";

/** The tool and command modules' view of the session: accessors over `s`, so nothing is copied at registration. */
export function extensionDeps(s: SessionState, session: SessionPost, projectOf: ExtensionDeps["projectOf"], override?: ToolContextOverride): ExtensionDeps {
	const setLive = (ctx: ExtensionContext) => {
		s.live = ctx;
	};
	return {
		commandPost: session.commandPost,
		toolContext: (ctx) => {
			const base = piToolContext(ctx, { setLive: () => setLive(ctx), refresh: () => session.refreshWidget(ctx) });
			return override ? override(ctx, base) : base;
		},
		setLive,
		emit: session.emit,
		refreshWidget: session.refreshWidget,
		projectOf,
		planViewerDeps: session.planViewerDeps,
		askQuestion: session.askQuestion,
		get createdThisTurn() {
			return s.createdThisTurn;
		},
		get sessionTools() {
			return s.sessionTools;
		},
		get widgetTimer() {
			return s.widgetTimer;
		},
		get ciWatchTimer() {
			return s.ciWatchTimer;
		},
		get orchestrationTimer() {
			return s.orchestrationTimer;
		},
	};
}

export default function (pi: ExtensionAPI): void {
	registerCommandPost(pi);
}

/** Registers the parent extension on `pi`; a native parent passes its tool context and keeps the session handles. */
export function registerCommandPost(pi: ExtensionAPI, toolContext?: ToolContextOverride): { s: SessionState; session: SessionPost } {
	const s = createSessionState();
	// The wake-up surfaces and the command post call each other; each reads the
	// other lazily, never during construction.
	const wakeups = createWakeupSurfaces(pi, s, {
		commandPost: () => session.commandPost(),
		repaintWidget: () => session.repaintWidget(),
	});
	const session = createSessionPost(pi, s, wakeups);
	const { commandPost, emit } = session;
	registerSessionHooks(pi, s, session, wakeups);

	// Tool and command modules, in their original registration order.
	const deps = extensionDeps(s, session, wakeups.projectOf, toolContext);
	registerCommands(pi, deps);
	registerAwaitingCommand(pi, deps);
	registerProjectMemoryTools(pi, deps);
	registerMandateTools(pi, deps);
	registerDispatchTools(pi, deps);
	registerIntegrateTools(pi, deps);
	registerReviewTools(pi, deps);
	registerImageTools(pi, deps);
	registerSendStatusTools(pi, deps);
	registerScheduleTools(pi, deps, () => s.parentLock !== undefined, (get) => { s.scheduleRunner = get; }, (result) => session.wakeEnvelope(result), (deliver) => {
		if (wakeups.compactHold.offer(deliver) === "send") deliver();
	});
	registerPushTick(pi, deps, () => s.parentLock !== undefined);
	registerServiceAlertTick(pi, deps, () => s.parentLock !== undefined);
	registerAwaitingMergeTick(pi, deps, () => s.parentLock !== undefined);

	// Spec 2026-09-04: the ledger's two surfaces. `emit` and `commandPost` are
	// this closure's; the policy lives in ./jobs.ts so it is testable without pi.
	registerJobs(pi, {
		commandPost: (registry) => commandPost(registry),
		toolContext: deps.toolContext,
		emit,
		runtime: () => currentRuntime(),
		onJobCreated: (id) => {
			if (!s.createdThisTurn.includes(id)) s.createdThisTurn.push(id);
		},
	});
	return { s, session };
}
