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
 * Key names that semantically indicate a credential field. When a property key
 * matches this regex, its leaf value is redacted regardless of value shape. This
 * catches formats that `looksLikeSecret` misses: Anthropic sk-ant-api03-…
 * tokens, short passwords, numeric tokens, base64 blobs, etc.
 *
 * @deprecated Use isSensitiveKey() instead. This regex is retained only so that
 * callers that reference it directly continue to compile; new code must call
 * isSensitiveKey() which uses the safer segment-split approach.
 */
export const SENSITIVE_KEY_REGEX = /token|secret|password|key|authorization|bearer|credential/i;

/**
 * Sensitive word segments. A property key is considered sensitive when any of
 * its camelCase/snake_case segments exactly matches one of these words.
 * Segment-splitting prevents the original regex over-matches:
 *   - `key` no longer matches `monkey`, `keywords`, `jockey`, `donkey`
 *     because those are single segments that do not equal `key`.
 *   - `token` no longer matches `tokenCount` or `tokenLimit` if we
 *     decide those are non-sensitive; it DOES match `accessToken` and
 *     `authToken` (which split to […, 'token']).
 *
 * (AS1-FU1 tightening — replaces the bare substring regex in isSecretLeaf.)
 */
const SENSITIVE_KEY_SEGMENTS = new Set(['token', 'secret', 'password', 'key', 'authorization', 'bearer', 'credential', 'credentials']);

/**
 * All-caps concatenations of known sensitive terms that produce no split
 * boundary (e.g. `APIKEY`, `ACCESSTOKEN`, `APITOKEN`). After the four boundary
 * passes, these collapse to a single lowercase segment that does not equal any
 * entry in SENSITIVE_KEY_SEGMENTS. This table catches them directly.
 */
const SENSITIVE_KEY_COMPOUNDS = new Set(['apikey', 'accesstoken', 'apitoken', 'apisecret', 'authtoken', 'clientsecret', 'refreshtoken', 'idtoken']);

/**
 * Returns true when `key` contains a sensitive segment. Segments are derived
 * by splitting the key on camelCase boundaries (e.g. `apiKey` → `['api','key']`)
 * and on underscores/hyphens. Each segment is compared case-insensitively to
 * the SENSITIVE_KEY_SEGMENTS set.
 *
 * This prevents false positives on keys like `monkey`, `keywords`, `jockey`
 * while correctly matching `apiKey`, `accessToken`, `authToken`, `secretKey`.
 */
export function isSensitiveKey(key: string): boolean {
  // Four boundary passes to handle all common naming conventions:
  //   1. lower→UPPER camelCase:    apiKey      → api_Key
  //   2. UPPER_run:                APIKey      → API_Key
  //   3. letter→digit boundary:   oauth2Token → oauth2_Token  (and api1Key → api1_Key)
  //   4. digit→letter boundary:   token2      → token_2  (maps to segment 'token')
  const normalised = key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/([a-zA-Z])(\d)/g, '$1_$2')
    .replace(/(\d)([a-zA-Z])/g, '$1_$2')
    .toLowerCase();
  const segments = normalised.split(/[^a-z0-9]+/).filter(Boolean);
  // Primary check: each segment is a known sensitive word.
  if (segments.some((seg) => SENSITIVE_KEY_SEGMENTS.has(seg))) return true;
  // Compound check: all-caps concatenations like APIKEY/ACCESSTOKEN collapse to
  // a single segment with no internal boundary. Check against the known-compound
  // table using the full lowercased original key (no boundary passes needed).
  const lowerKey = key.toLowerCase();
  return SENSITIVE_KEY_COMPOUNDS.has(lowerKey);
}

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

/** Maximum recursion depth for the walk functions. Guards against deeply-nested
 *  (or maliciously crafted) inputs causing stack overflow. */
const MAX_DEPTH = 64;

/**
 * Returns true if a leaf with the given key+value should be treated as a secret.
 * Redacts when:
 *  - the property key semantically names a credential (isSensitiveKey), OR
 *  - the string value matches a known secret pattern (looksLikeSecret).
 */
function isSecretLeaf(key: string | undefined, value: unknown): boolean {
  if (key !== undefined && isSensitiveKey(key)) return true;
  if (typeof value === 'string') return looksLikeSecret(value);
  return false;
}

/**
 * Recursively walks an arbitrary JSON-ish value and returns true if any leaf
 * is secret-shaped — either by value pattern (looksLikeSecret) or by property
 * key semantics (SENSITIVE_KEY_REGEX). Used as a defense-in-depth gate before
 * a tool-call argument object is streamed to the browser SSE channel or
 * persisted to the conversation DB.
 *
 * Cycle-safe via a visited set; bounded to plain objects / arrays / primitives.
 * Depth-capped at MAX_DEPTH to guard against stack overflow.
 */
export function deepScanForSecret(value: unknown, seen: WeakSet<object> = new WeakSet(), key?: string, depth = 0): boolean {
  if (depth > MAX_DEPTH) return false;
  // Primitive leaf: check key + value together.
  if (typeof value !== 'object' || value === null) return isSecretLeaf(key, value);
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    // Arrays don't carry key context for individual elements.
    return value.some((v) => deepScanForSecret(v, seen, undefined, depth + 1));
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (deepScanForSecret(v, seen, k, depth + 1)) return true;
  }
  return false;
}

/**
 * Returns a structurally-identical DEEP COPY of `value` with every secret-shaped
 * leaf replaced by `SECRET_REDACTION_SENTINEL`. A leaf is redacted when:
 *  - its property key matches SENSITIVE_KEY_REGEX, OR
 *  - its string value matches a known secret pattern (looksLikeSecret).
 *
 * The input is never mutated, so the caller can keep the original (real) object
 * for the actual tool dispatch while emitting/persisting the redacted copy.
 *
 * Only plain objects, arrays, and primitives are traversed; class instances are
 * returned by reference unchanged (the LLM tool-call args are always plain JSON).
 * Depth-capped at MAX_DEPTH to guard against stack overflow.
 */
export function redactSecretsDeep(value: unknown, seen: WeakSet<object> = new WeakSet(), key?: string, depth = 0): unknown {
  if (depth > MAX_DEPTH) return value;
  // Primitive leaf: redact when key is sensitive or value looks like a secret.
  if (typeof value !== 'object' || value === null) {
    return isSecretLeaf(key, value) ? SECRET_REDACTION_SENTINEL : value;
  }
  if (seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    const arr: unknown[] = value;
    return arr.map((v) => redactSecretsDeep(v, seen, undefined, depth + 1));
  }
  const proto = Object.getPrototypeOf(value) as object | null;
  if (proto !== Object.prototype && proto !== null) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = redactSecretsDeep(v, seen, k, depth + 1);
  }
  return out;
}
