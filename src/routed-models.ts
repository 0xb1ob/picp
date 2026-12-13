/** The models data/routing.json names: an explicit model must be one of them, never a new one. */

import { Value } from "typebox/value";
import { ReviewerModelSchema, RISKS, type Role, ROLES, type RoutingConfig, SCOPES } from "./contracts.ts";
import { boundedList, pickModel, type RouteRequest, rowDefault, RoutingError } from "./routing.ts";

/** Every rubric row's `model` and `fallbacks`, in file order, de-duplicated. */
export function routedModels(config: RoutingConfig): string[] {
	return [...new Set(config.rubric.flatMap((row) => [row.model, ...(row.fallbacks ?? [])]))];
}

/** Throws `RoutingError` (`refusal: "unrouted"`) when `model` is not one `config` routes; `where` names its source. */
export function requireRouted(config: RoutingConfig, model: string, where: string): void {
	if (!routedModels(config).includes(model)) throw new RoutingError(unroutedMessage(config, model, where), { refusal: "unrouted" });
}

/** PR1's routing.json guidance for an unrouted explicit model; an operator-pick refusal appends it too. */
export function unroutedMessage(config: RoutingConfig, model: string, where: string): string {
	return `${where} names ${model}, which data/routing.json does not route: an explicit model must be one routing.json ` +
		`already names (a rubric row's model or fallbacks), so it is refused, never substituted. Omit the model to let ` +
		`routing decide, or add ${model} to a rubric row in data/routing.json (dashboard Settings → models). ` +
		`Routed: ${boundedList(routedModels(config), { max: 8, cap: 400, separator: ", " }) || "(none)"}.`;
}

/**
 * PR-2: a parent may name only the matched row's default; another model needs the human's pick (`picked`). Undefined
 * with no matched row, or when routing refuses the model itself (unrouted, denied): that refusal names the fix.
 */
export function humanChoiceRefusal(config: RoutingConfig, route: RouteRequest, model: string, picked: boolean): RoutingError | undefined {
	const row = rowDefault(config, route);
	if (picked || !row || row.model === model || !routes(config, route, model)) return undefined;
	return new RoutingError(humanChoiceMessage(model, `${route.profile.frontmatter.role} (rule ${row.id})`, `the default ${row.model}`), { refusal: "model_not_human_requested", rule: row.id });
}

function routes(config: RoutingConfig, route: RouteRequest, model: string): boolean {
	try {
		pickModel({ ...route, override: model }, config);
		return true;
	} catch (error) {
		if (error instanceof RoutingError) return false;
		throw error;
	}
}

/** B1's refusal; `where` names the role and rule (or a schedule's project) and `fallback` what omitting the model runs. */
export function humanChoiceMessage(model: string, where: string, fallback: string): string {
	return `model_not_human_requested: ${model} is allowed for ${where} only when the human requests it: ask them to run ` +
		`cp_parent model_pick, then pass operator_quote — or omit model to use ${fallback}.`;
}

/** A reviewer preference's write-time check; a malformed value passes through to its store's own schema refusal. */
export function requireRoutedPreference(config: () => RoutingConfig, model: string, where: string): void {
	if (Value.Check(ReviewerModelSchema, model.trim())) requireRouted(config(), model.trim(), where);
}

/** Roles with a scope/risk cell (`S/low`, …) no project-free rubric row matches: such a job is refused `unrouted`. */
export function uncoveredRoles(config: RoutingConfig): Array<{ role: Role; cells: string[] }> {
	const covers = (role: Role, scope: string, risk: string) => config.rubric.some((row) => row.role === role &&
		row.project === undefined && (!row.scope || row.scope.some((each) => each === scope)) && (row.risk ?? risk) === risk);
	return ROLES.map((role) => ({ role, cells: SCOPES.flatMap((scope) => RISKS.filter((risk) => !covers(role, scope, risk))
		.map((risk) => `${scope}/${risk}`)) })).filter((entry) => entry.cells.length > 0);
}
