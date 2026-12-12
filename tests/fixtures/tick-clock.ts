/**
 * `--import` preload: every `Date.now()` and `new Date()` reading is strictly later than the one before, so two clock
 * reads that the code under test expects to be one never land on the same millisecond by luck.
 */
const Real = Date;
let last = 0;
const tick = (): number => (last = Math.max(Real.now(), last + 1));
globalThis.Date = new Proxy(Real, {
	construct: (target, args, newTarget) => Reflect.construct(target, args.length === 0 ? [tick()] : args, newTarget),
	apply: () => new Real(tick()).toString(),
	get: (target, prop, receiver) => (prop === "now" ? tick : Reflect.get(target, prop, receiver)),
});
