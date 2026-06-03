const PATTERNS: RegExp[] = [
  /^sk_(test|live)_[A-Za-z0-9]{16,}$/,
  /^Bearer\s+\S{8,}$/i,
  /^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/, // JWT-ish three-part
  /^pk_(test|live)_[A-Za-z0-9]{16,}$/, // Stripe publishable
  /^xox[baprs]-[A-Za-z0-9-]{10,}$/, // Slack tokens
  /^ghp_[A-Za-z0-9]{36,}$/, // GitHub classic PAT
  /^AKIA[A-Z0-9]{16}$/, // AWS access key ID
  /^AIzaSy[A-Za-z0-9_-]{33}$/, // Google API key
  /^github_pat_[A-Za-z0-9_]{82}$/, // GitHub fine-grained PAT
];

/**
 * Returns true when `value` matches a pattern that strongly suggests it is a
 * raw secret. Used by set_field_value to reject LLM-proposed values that
 * smell like secrets — the LLM should use request_user_input instead.
 *
 * Input is trimmed before matching so leading/trailing whitespace does not
 * defeat the anchored regexes.
 */
export function looksLikeSecret(value: string): boolean {
  if (typeof value !== 'string') return false;
  return PATTERNS.some((rx) => rx.test(value.trim()));
}

/** Sentinel substituted for any secret-shaped leaf value found by deepScanForSecret. */
export const SECRET_REDACTION_SENTINEL = '[REDACTED]';

/**
 * Recursively walks an arbitrary JSON-ish value and returns true if any leaf
 * string `looksLikeSecret`. Used as a defense-in-depth gate before a tool-call
 * argument object is streamed to the browser SSE channel or persisted to the
 * conversation DB — credentials must never leak through either surface.
 *
 * Cycle-safe via a visited set; bounded to plain objects / arrays / primitives.
 */
export function deepScanForSecret(value: unknown, seen: WeakSet<object> = new WeakSet()): boolean {
  if (typeof value === 'string') return looksLikeSecret(value);
  if (value === null || typeof value !== 'object') return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    return value.some((v) => deepScanForSecret(v, seen));
  }
  return Object.values(value as Record<string, unknown>).some((v) => deepScanForSecret(v, seen));
}

/**
 * Returns a structurally-identical DEEP COPY of `value` with every secret-shaped
 * leaf string replaced by `SECRET_REDACTION_SENTINEL`. The input is never
 * mutated, so the caller can keep the original (real) object for the actual
 * tool dispatch while emitting/persisting the redacted copy.
 *
 * Only plain objects, arrays, and primitives are traversed; class instances are
 * returned by reference unchanged (the LLM tool-call args are always plain JSON).
 */
export function redactSecretsDeep(value: unknown, seen: WeakSet<object> = new WeakSet()): unknown {
  if (typeof value === 'string') {
    return looksLikeSecret(value) ? SECRET_REDACTION_SENTINEL : value;
  }
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    const arr: unknown[] = value;
    return arr.map((v) => redactSecretsDeep(v, seen));
  }
  const proto = Object.getPrototypeOf(value) as object | null;
  if (proto !== Object.prototype && proto !== null) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = redactSecretsDeep(v, seen);
  }
  return out;
}
