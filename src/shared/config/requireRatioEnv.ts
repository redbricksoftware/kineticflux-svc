/**
 * Parse a bounded-ratio env var (a finite number in `[min, max)`), FAIL-CLOSED
 * on a malformed or out-of-range value.
 *
 * Sibling of {@link requirePosIntEnv} (SVC-BUG-208): the raw
 * `parseFloat(env ?? default)` pattern fails OPEN — a typo yields `NaN`, and
 * `parseFloat` also silently accepts a garbage tail (`parseFloat("0.25x")` →
 * `0.25`). A `NaN` then propagates into whatever the ratio scales; for the retry
 * backoff jitter it makes `retryAvailableAt` an `Invalid Date` (a NULL write →
 * immediate re-dispatch with no backoff, or a 500 that strands the run until the
 * sweeper rescues it).
 *
 * This variant throws at parse time (i.e. at service construction) when the
 * operator-set value is present but not a finite number in `[min, max)`. The
 * failure is on the CONFIG VALUE the operator controls — never on runtime data
 * state — so it refuses to boot loudly rather than run with a silently-wrong
 * value. An ABSENT value still falls back to the caller-supplied default (that is
 * a deliberate default, not a typo).
 *
 * `Number()` (not `parseFloat`) is used so a garbage tail is rejected rather than
 * truncated. `Number('')`/`Number('  ')` are `0`, so an empty/blank value is
 * treated as malformed rather than as a deliberate `0`.
 *
 * The default range is `[0, 1)`: a proportion/ratio. `min` is INCLUSIVE (0 = "no
 * jitter" is a legitimate setting); `max` is EXCLUSIVE (a jitter ratio of 1.0
 * would let the ± term drive the backoff to 0 and is not meaningful).
 *
 * @param name     env var name, used only for the error message
 * @param raw      the raw string value (e.g. `process.env.X`)
 * @param fallback value to use when `raw` is `undefined` (unset)
 * @param min      minimum accepted value, INCLUSIVE (default 0)
 * @param max      maximum accepted value, EXCLUSIVE (default 1)
 */
export function requireRatioEnv(name: string, raw: string | undefined, fallback: number, min = 0, max = 1): number {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (raw.trim() === '' || !Number.isFinite(n) || n < min || n >= max) {
    throw new Error(`Invalid ${name}="${raw}": expected a finite number in [${min}, ${max}). ` + `Refusing to start rather than run with a silently-wrong value.`);
  }
  return n;
}
