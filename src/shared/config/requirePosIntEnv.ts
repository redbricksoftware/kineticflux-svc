/**
 * Parse a positive-integer env var, FAIL-CLOSED on a malformed value.
 *
 * SVC-BUG-208: the sibling `posIntEnv` helper (and the raw `Number(env ?? x)`
 * pattern it replaces) fails OPEN — a typo like `"6 months"` → `NaN` or `""` → `0`
 * silently degrades to a default (or, for a raw `Number()`, propagates `NaN`).
 * For config that guards *destructive* behavior (partition retention → DETACH+DROP,
 * offload thresholds, cache TTLs) a silently-wrong value is dangerous: a `NaN`
 * retention made `partDate >= cutoff` false for EVERY partition and dropped the
 * entire table set, including the live current month.
 *
 * This variant instead throws at parse time (i.e. at service construction) when the
 * operator-set value is present but not an integer `>= min`. The failure is on the
 * CONFIG VALUE the operator controls — never on runtime data state — so it refuses
 * to boot loudly rather than run with a value that will quietly destroy data. An
 * *absent* value still falls back to the caller-supplied default (that is a
 * deliberate default, not a typo).
 *
 * @param name    env var name, used only for the error message
 * @param raw     the raw string value (e.g. `process.env.X` / `config.get('X')`)
 * @param fallback value to use when `raw` is `undefined` (unset)
 * @param min     minimum accepted integer (default 1 — positive)
 */
export function requirePosIntEnv(name: string, raw: string | undefined, fallback: number, min = 1): number {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min) {
    throw new Error(`Invalid ${name}="${raw}": expected an integer >= ${min}. ` + `Refusing to start rather than run with a silently-wrong value.`);
  }
  return n;
}
