/** Executable policy belongs to the operator's project registry. No repository or task provides defaults. */
import { createHash } from "node:crypto";
import { type Static, Type } from "typebox";
import type { Project } from "./contracts.ts";
import { SECRET_PATTERNS } from "./secret-patterns.ts";
import { StringEnum } from "./contracts/string-enum.ts";

const Argv = Type.Array(Type.String({ maxLength: 2048, pattern: "^[^\\u0000]*$" }), { minItems: 1, maxItems: 64 });
const Path = Type.String({ minLength: 1, maxLength: 512 });
const Command = {
	resources: Type.Optional(Type.Array(Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$" }), { minItems: 1, maxItems: 8, uniqueItems: true })),
	argv: Argv,
	cwd: Type.Optional(Path),
	timeout_seconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 7200 })),
};
const Setup = Type.Object({
	...Command,
	mode: Type.Optional(StringEnum(["required", "optional", "background"] as const)),
	independent: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });
const Validation = Type.Object(Command, { additionalProperties: false });

export const WorkspaceSchema = Type.Object({
	setup: Type.Optional(Type.Array(Type.Union([Argv, Setup]), { maxItems: 32 })),
	validate: Type.Optional(Type.Array(Type.Union([Argv, Validation]), { maxItems: 32 })),
	contribution_validate: Type.Optional(Type.Array(Type.Union([Argv, Validation]), { minItems: 1, maxItems: 32 })),
	combined_validate: Type.Optional(Type.Array(Type.Union([Argv, Validation]), { minItems: 1, maxItems: 32 })),
	inputs: Type.Optional(Type.Array(Path, { maxItems: 64, uniqueItems: true })),
}, { additionalProperties: false });

type Workspace = Static<typeof WorkspaceSchema>;
export type WorkspacePhase = "setup" | "validate" | "contribution_validate" | "combined_validate";
export interface WorkspaceCommand {
	argv: string[];
	resources: string[];
	cwd: string;
	timeout_seconds: number;
	mode: "required" | "optional" | "background";
}

function commands(workspace: Workspace | undefined, phase: WorkspacePhase): WorkspaceCommand[] {
	return (workspace?.[phase] ?? []).map((step) => {
		const spec: Static<typeof Setup> = Array.isArray(step) ? { argv: step } : step;
		return {
			argv: spec.argv,
			resources: [...(spec.resources ?? [])].sort(),
			cwd: spec.cwd ?? ".",
			timeout_seconds: spec.timeout_seconds ?? 600,
			mode: spec.mode ?? "required",
		};
	});
}

const relativePath = (value: string) => !/[\x00-\x1f\\]/.test(value)
	&& value.split("/").every((part) => part && part !== "." && part !== ".." && part.toLowerCase() !== ".git");

export function workspaceErrors(spec: Workspace): string[] {
	const errors: string[] = [];
	if (SECRET_PATTERNS.some(({ re }) => re.test(JSON.stringify(spec)))) errors.push("credentials do not belong in workspace settings");
	for (const [i, file] of (spec.inputs ?? []).entries()) {
		if (!relativePath(file)) errors.push(`inputs/${i}: expected a repository-relative file`);
	}
	for (const phase of ["setup", "validate", "contribution_validate", "combined_validate"] as const) {
		for (const [i, { argv, cwd, mode }] of commands(spec, phase).entries()) {
			const program = argv[0]!;
			const at = `${phase}/${i}`;
			if (!/^[a-zA-Z0-9_][a-zA-Z0-9_+.-]*$/.test(program) && !(program.startsWith("/") && relativePath(program.slice(1)))) {
				errors.push(`${at}: argv[0] must be a host executable name or absolute path`);
			}
			if (cwd !== "." && !relativePath(cwd)) errors.push(`${at}: cwd must be "." or a repository-relative directory`);
			const raw = spec.setup?.[i];
			if (phase === "setup" && !Array.isArray(raw) && (mode === "background") !== (raw?.independent === true)) {
				errors.push(`${at}: background requires independent: true and only background may declare independence`);
			}
		}
	}
	return errors;
}

export function workspaceCommands(project: Project, phase: WorkspacePhase): WorkspaceCommand[] {
	return commands(project.workspace, phase);
}

export function workspaceDigest(project: Project): string {
	return createHash("sha256").update(JSON.stringify([
		project.name, project.clone_url, project.registered_at,
		project.workspace ? [workspaceCommands(project, "setup"), workspaceCommands(project, "validate"), project.workspace.inputs ?? [],
			...(project.workspace.contribution_validate ? [{ contribution: workspaceCommands(project, "contribution_validate") }] : []),
			...(project.workspace.combined_validate ? [workspaceCommands(project, "combined_validate")] : [])] : null,
	])).digest("hex");
}
