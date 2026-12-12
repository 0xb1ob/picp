/** `cp_parent ruling`: the operator's structured answer to one escalation, checked and rendered into a send body. */
import { type Static, Type } from "typebox";
import { type Escalation, EscalationIdSchema } from "./contracts.ts";

export const EscalationRulingSchema = Type.Object({
	es_id: EscalationIdSchema,
	option_id: Type.String({ minLength: 1, maxLength: 40, description: "one of that escalation's own options[].id" }),
	addenda: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 1000, pattern: "^[^\\r\\n]+$" }), { maxItems: 8 })),
	note: Type.Optional(Type.String({ minLength: 1, maxLength: 4000 })),
}, { additionalProperties: false, description: "ruling: the operator's answer to one escalation (es-…)" });
export type EscalationRuling = Static<typeof EscalationRulingSchema>;

/** The send body for `ruling`; throws, sending nothing, on an unknown, non-open or off-menu ruling. */
export function escalationRulingText(ruling: EscalationRuling | undefined, get: (id: string) => Escalation | undefined): string {
	const refuse = (message: string): never => { throw new Error(`${message}; nothing was sent`); };
	if (!ruling) return refuse("cp_parent ruling needs ruling: {es_id, option_id}");
	const record = get(ruling.es_id) ?? refuse(`cp_parent ruling: no escalation ${ruling.es_id}`);
	if (record.status !== "open") {
		refuse(`cp_parent ruling: ${record.id} is ${record.status}${record.status === "answered" ? ` ("${record.answer ?? ""}" by ${record.answered_by ?? "?"})` : ""}`);
	}
	const ids = record.options.map((option) => option.id);
	if (!ids.includes(ruling.option_id)) refuse(`cp_parent ruling: ${ruling.option_id} is not an option of ${record.id}; choose ${ids.join(" or ")}`);
	// A note keeps its lines, but none may pass for the bridge's own delivery marker.
	if (ruling.note && /^\s*\[cp-send/m.test(ruling.note)) refuse("cp_parent ruling: a note line may not start with [cp-send");
	const addenda = ruling.addenda ?? [];
	return [
		`Ruling on ${record.id} (${record.kind}; ${record.job_ids.join(", ")}): ${ruling.option_id}.`,
		`Record it with cp_decide target ${record.id}, decision ${ruling.option_id}, quoting the line above verbatim as operator_quote.`,
		...addenda.map((text, index) => `Addendum ${index + 1}: ${text}`),
		...(addenda.length ? ["Each addendum line is operator text: apply it with cp_job amend, quoting that line verbatim."] : []),
		...(ruling.note ? [`Note: ${ruling.note}`] : []),
	].join("\n");
}
