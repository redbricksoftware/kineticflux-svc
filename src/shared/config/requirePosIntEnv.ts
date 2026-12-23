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
 * WS-A follow-up (2026-08): the default `min=1` means passing `"0"` THROWS
 * rather than being accepted as an "0 = disabled" sentinel. Verified (repo-wide
 * grep of every `requirePosIntEnv(...)` call site, 2026-08-02): no caller in
 * svc relies on 0-as-disable semantics — every usage is a strictly-positive
 * duration/count/threshold, and the handful of call sites that need a lower
 * floor than 1 (buffer sizes, batch pages) pass an explicit smaller `min`
 * already, never rely on 0 meaning "off". If a future "0 disables this
 * feature" knob is ever wanted, it must NOT reuse this helper's default
 * `min=1` — pass `min: 0` explicitly and have the CALLER branch on `=== 0`,
 * so the "malformed value" and "intentionally disabled" cases stay distinct.
 *
 * @param name    env var name, used only for the error message
 * @param raw     the raw string value (e.g. `process.env.X` / `config.get('X')`)
 * @param fallback value to use when `raw` is `undefined` (unset)
 * @param min     minimum accepted integer (default 1 — positive)
 * @param max     maximum accepted integer, for a value that a larger one would break
 */
export function requirePosIntEnv(name: string, raw: string | undefined, fallback: number, min = 1, max = Number.MAX_SAFE_INTEGER): number {
  if (raw === undefined) return fallback;
  // Number('') is 0, which a caller with `min: 0` would take for a real value (svc-925-03).
  const n = raw.trim() === '' ? NaN : Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`Invalid ${name}="${raw}": expected an integer >= ${min}${max < Number.MAX_SAFE_INTEGER ? ` and <= ${max}` : ''}. ` + `Refusing to start rather than run with a silently-wrong value.`);
  }
  return n;
}
