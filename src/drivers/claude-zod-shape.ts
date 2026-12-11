import { z } from "zod";

/** TypeBox properties as zod for the MCP listing; one zod cannot express becomes any (pi validates after). */
export function zodShape(schema: unknown): Record<string, z.ZodType> {
	const object = JSON.parse(JSON.stringify(schema), (key, value) => (key.startsWith("~") ? undefined : value)) as { properties?: Record<string, unknown>; required?: string[] };
	const required = new Set(object.required ?? []);
	return Object.fromEntries(Object.entries(object.properties ?? {}).map(([key, property]) => {
		let field: z.ZodType;
		try {
			field = z.fromJSONSchema(property as Parameters<typeof z.fromJSONSchema>[0]);
		} catch {
			field = z.any();
		}
		return [key, required.has(key) ? field : field.optional()];
	}));
}
