/** Repository filters may execute during reads as well as writes. */
export function gitEnv(env: NodeJS.ProcessEnv, identity: Record<string, string> = {}, signing: Record<string, string> = {}): NodeJS.ProcessEnv {
	const kept: NodeJS.ProcessEnv = {};
	for (const key of ["PATH", "LANG", "LC_ALL", "LC_CTYPE", "TZ"]) if (env[key] !== undefined) kept[key] = env[key];
	return { ...kept, ...identity, ...signing };
}
