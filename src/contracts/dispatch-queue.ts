/**
 * `state/dispatch-queue.json` — `cp_dispatch` requests refused only by the spawn cap or a full native slot
 * (cp-itl4 4b-2). Import via src/contracts.ts.
 */

import { type Static, Type } from "typebox";
import { IsoTimestampSchema, JobIdSchema, SkillNameSchema, validate, type ValidationResult } from "./core.ts";
import { OperatorModelPickReferenceSchema } from "./operator-model-pick.ts";

/** At most this many queued dispatches; a full queue refuses the enqueue (today's spawn_cap refusal stands). */
export const DISPATCH_QUEUE_MAX = 32;

/** The `cp_dispatch` parameters a queued entry replays, verbatim (tool names, snake_case). */
export const QueuedDispatchRequestSchema = Type.Object(
	{
		task: Type.Optional(Type.String()),
		task_file: Type.Optional(Type.String({ minLength: 1 })),
		attachments: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 4096 }), { maxItems: 32, uniqueItems: true })),
		approved_generation: Type.Optional(Type.String({ pattern: "^[a-f0-9]{64}$" })),
		scope: Type.Optional(Type.Union([Type.Literal("S"), Type.Literal("M"), Type.Literal("L")])),
		risk: Type.Optional(Type.Union([Type.Literal("low"), Type.Literal("high")])),
		model: Type.Optional(Type.String({ minLength: 1 })),
		thinking: Type.Optional(Type.String({ minLength: 1 })),
		profile: Type.Optional(Type.String({ minLength: 1 })),
		base: Type.Optional(Type.String({ minLength: 1 })),
		wall_clock_seconds: Type.Optional(Type.Integer({ minimum: 1 })),
		tool_call_cap: Type.Optional(Type.Integer({ minimum: 1 })),
		skills: Type.Optional(Type.Array(SkillNameSchema, { minItems: 1, maxItems: 8, uniqueItems: true })),
		/** `cp_dispatch pr` (picp-d0p): a queued/armed bound dispatch replays bound. */
		pr: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
		/** R1 D2: a reference only, never renewable authority; re-verified and claimed at admission. */
		operator_quote: Type.Optional(OperatorModelPickReferenceSchema),
		/** PR-2: the parent's tools named `model`, so the release re-runs the human-choice check. */
		model_from: Type.Optional(Type.Literal("parent")),
		/** N3b: replayed so the release re-runs driver selection; a pi pin replays as pi, never a native run. */
		driver: Type.Optional(Type.Union([Type.Literal("pi"), Type.Literal("claude"), Type.Literal("codex")])),
		/** A queued pipeline planner that skipped the fetch (cp-912x R2) replays without it. */
		fetch: Type.Optional(Type.Literal(false)),
	},
	{ additionalProperties: false },
);
export type QueuedDispatchRequest = Static<typeof QueuedDispatchRequestSchema>;

export const DispatchQueueEntrySchema = Type.Object(
	{
		job_id: JobIdSchema,
		request: QueuedDispatchRequestSchema,
		queued_at: IsoTimestampSchema,
		/** The CLI whose full slots parked it; absent means the spawn cap (or an entry written before this field). */
		waiting_driver: Type.Optional(Type.Union([Type.Literal("claude"), Type.Literal("codex")])),
		/** Drop/start bookkeeping only; a head kept by spawn_cap/parallelism_full is never rewritten. */
		attempts: Type.Integer({ minimum: 0 }),
	},
	{ additionalProperties: false },
);
export type DispatchQueueEntry = Static<typeof DispatchQueueEntrySchema>;

export const DispatchQueueFileSchema = Type.Object(
	{
		schema_version: Type.Literal(1),
		entries: Type.Array(DispatchQueueEntrySchema, { maxItems: DISPATCH_QUEUE_MAX }),
	},
	{ additionalProperties: false },
);
export type DispatchQueueFile = { schema_version: 1; entries: DispatchQueueEntry[] };

/** Schema plus the one rule a schema cannot say: each `job_id` appears once. */
export function validateDispatchQueueFile(value: unknown): ValidationResult<DispatchQueueFile> {
	const result = validate<DispatchQueueFile>(DispatchQueueFileSchema, value);
	if (!result.ok) return result;
	const ids = result.value.entries.map((entry) => entry.job_id);
	const duplicate = ids.find((id, index) => ids.indexOf(id) !== index);
	return duplicate === undefined ? result : { ok: false, errors: [`/entries: job_id ${duplicate} is queued twice`] };
}
