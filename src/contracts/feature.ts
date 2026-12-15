import { type Static, Type } from "typebox";
import { createHash } from "node:crypto";
import { JobIdSchema, PROJECT_NAME_PATTERN } from "./core.ts";
import { MandateIdSchema } from "./mandates.ts";
import { StringEnum } from "./string-enum.ts";

const strict = { additionalProperties: false };
const text = Type.String({ minLength: 1, maxLength: 2000, pattern: "\\S" });
const name = Type.String({ pattern: "^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$" });
const project = Type.String({ pattern: PROJECT_NAME_PATTERN });
const digest = Type.String({ pattern: "^[a-f0-9]{64}$" });
const target = Type.String({ minLength: 1, maxLength: 255 });
const base_sha = Type.String({ pattern: "^[a-f0-9]{40,64}$" });
const list = Type.Array(text, { minItems: 1, maxItems: 24 });
const strategies = ["single", "collaborative", "independent", "sequential", "hybrid"] as const;
export const StrategySchema = StringEnum(strategies);
export type Strategy = Static<typeof StrategySchema>;

const slice = {
	slice_id: name,
	responsibility: text,
	paths: Type.Optional(Type.Array(text, { minItems: 1, maxItems: 64, uniqueItems: true })),
	outputs: Type.Optional(Type.Array(Type.Object({
		name, path: text, format: StringEnum(["file", "json", "openapi", "git"] as const),
		schema: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
	}, strict), { maxItems: 16 })),
	inputs: Type.Optional(Type.Array(Type.Object({ from: name, output: name }, strict), { maxItems: 16 })),
};
const shared = {
	feature: text,
	strategy: StrategySchema,
	delivery: StringEnum(["single_pr", "independent"] as const),
	interfaces: Type.Array(text, { maxItems: 24 }),
	acceptance: list,
};
export const FeatureRequestSchema = Type.Object({
	...shared, owner: name,
	members: Type.Array(Type.Object({
		...slice, project: Type.Optional(project), target: Type.Optional(target),
		depends_on: Type.Optional(Type.Array(name, { uniqueItems: true, maxItems: 15 })),
	}, strict), { minItems: 2, maxItems: 16 }),
	dedicated: Type.Optional(Type.Boolean()),
}, strict);
export type FeatureRequest = Static<typeof FeatureRequestSchema>;

export const FeatureManifestSchema = Type.Object({
	...shared, schema_version: Type.Literal(1),
	owner_id: JobIdSchema, research_id: Type.Optional(JobIdSchema),
	project, target, base_sha, mandate_id: MandateIdSchema, digest, request_digest: digest,
	task: Type.String({ minLength: 1, maxLength: 20000 }),
	risk: Type.Optional(StringEnum(["low", "high"] as const)),
	members: Type.Array(Type.Object({
		...slice, project, target, base_sha, job_id: JobIdSchema,
		role: StringEnum(["lead", "integrator", "contributor", "independent"] as const),
		depends_on: Type.Array(JobIdSchema, { uniqueItems: true }),
	}, strict), { minItems: 2, maxItems: 16 }),
}, strict);
export type FeatureManifest = Static<typeof FeatureManifestSchema>;
export type FeatureMember = FeatureManifest["members"][number];

export function featureDigest(value: unknown) {
	return createHash("sha256").update(JSON.stringify(value, (_key, item) =>
		item && typeof item === "object" && !Array.isArray(item)
			? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item)).digest("hex");
}
