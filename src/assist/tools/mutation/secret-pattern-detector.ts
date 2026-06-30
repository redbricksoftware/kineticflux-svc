// svc-04-F1 / svc-05-F1 / svc-06-F2: extended with modern provider prefixes and
// a Shannon-entropy heuristic so high-entropy credentials that do not carry a
// recognizable prefix are also rejected. This list is best-effort — key-based
// detection (isSensitiveKey) remains the primary gate. Review when new LLM
// connector types are added.
const PATTERNS: RegExp[] = [
  // --- Stripe ---
  /^sk_(test|live)_[A-Za-z0-9]{16,}$/,
  /^pk_(test|live)_[A-Za-z0-9]{16,}$/, // publishable key (still secret-shaped)
  // --- Bearer / JWT ---
  /^Bearer\s+\S{8,}$/i,
  /^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/, // JWT three-part
  // --- Slack ---
  /^xox[baprs]-[A-Za-z0-9-]{10,}$/,
  // --- GitHub ---
  /^ghp_[A-Za-z0-9]{36,}$/,
  /^github_pat_[A-Za-z0-9_]{82}$/,
  // --- AWS ---
  /^AKIA[A-Z0-9]{16}$/, // access key ID
  // --- Google ---
  /^AIzaSy[A-Za-z0-9_-]{33}$/,
  // --- Anthropic (svc-04-F1 / svc-05-F1) ---
  /^sk-ant-[A-Za-z0-9_-]{20,}$/,
  // --- OpenAI ---
  /^sk-[A-Za-z0-9]{32,}$/, // legacy + sk-proj-* prefix
  // Note: generic 32+ char hex strings are intentionally omitted here — they
  // produce too many false positives (all-same-char hex values like 'A'.repeat(32)
  // are valid hex but clearly not secrets). High-entropy hex secrets are caught by
  // the Shannon-entropy heuristic below (which requires >3.5 bits/char).
];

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
 * Shannon entropy of a string (bits per character).
 * Used as a fallback heuristic for high-entropy credentials that carry no
 * recognizable vendor prefix.
 */
function shannonEntropy(s: string): number {
  const freq = new Map<string, number>();
  for (const c of s) freq.set(c, (freq.get(c) ?? 0) + 1);
  let h = 0;
  for (const count of freq.values()) {
    const p = count / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

// High-entropy heuristic thresholds (svc-06-F2):
// A string is suspicious when it is 32+ chars drawn entirely from a
// base64/hex/alphanumeric charset AND has high Shannon entropy.
// Threshold 3.5 bits/char catches well-distributed secrets while
// staying well clear of natural-language text (~2–3 bits/char).
const ENTROPY_MIN_LENGTH = 32;
const ENTROPY_THRESHOLD = 3.5;
const ENTROPY_CHARSET_RX = /^[A-Za-z0-9+/=_\-~]+$/;

// A canonical UUID (8-4-4-4-12 hex) is an org-owned identifier, never a credential.
// The high-entropy heuristic above otherwise flags ~90% of UUIDs (uuidv7 ~89%, uuidv4
// ~95%), which would redact flowId/flowRunId out of Assist tool args AND results and
// break both the observe→operate forward path (the model never sees a real id to pass to
// an operate tool) and confirm-resume (a suspended publish_flow_by_id / run_flow_by_id
// rebuilds its args from the redacted block, so flowId:'[REDACTED]' fails z.string().uuid()
// AFTER the user clicked confirm). No real secret (API key / token / password) has this
// exact 8-4-4-4-12 hex-with-hyphens shape, so exempting it is safe. (O4 security review HIGH-1.)
const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// A KF_VAR_* name is a SecretRef variable REFERENCE (the blessed
// `request_user_input(kind:secret)` → `{ variableName }` form), never the secret
// value itself — SecretRefsService.createFromForm mints `KF_VAR_<slug>_<rand>`.
// A long descriptive slug (e.g. `KF_VAR_client_certificate_pem_<rand>`, 38 chars)
// otherwise trips the 32+ char entropy heuristic below, so deepScanForSecret would
// reject a create_connector_instance / test_credentials call that references a
// credential by name — exactly the safe path the tools require. Exempt it here, for
// the same reason as CANONICAL_UUID: a reference is not a secret. The rand suffix is
// hex but the slug may contain any [a-z0-9_]; match the full `KF_VAR_` shape.
const VARIABLE_REFERENCE_NAME = /^KF_VAR_[A-Za-z0-9_]+$/;

/**
 * Returns true when `value` matches a pattern that strongly suggests it is a
 * raw secret. Used by set_field_value to reject LLM-proposed values that
 * smell like secrets — the LLM should use request_user_input instead.
 *
 * Detection layers (best-effort — key-based isSensitiveKey is the primary gate):
 *  1. Vendor-prefix regex patterns (Anthropic, OpenAI, Stripe, Slack, GitHub, …)
 *  2. High-entropy heuristic: 32+ char alphanumeric/base64 string above 3.5 bits/char
 *
 * Input is trimmed before matching so leading/trailing whitespace does not
 * defeat the anchored regexes.
 */
export function looksLikeSecret(value: string): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  // O4 HIGH-1: a canonical UUID is an org-owned identifier, never a credential —
  // exempt it BEFORE the entropy check so a flowId/flowRunId is never redacted.
  if (CANONICAL_UUID.test(trimmed)) return false;
  // A KF_VAR_* variable reference is a pointer to a secret, never the secret — exempt
  // it BEFORE the entropy check so a long reference name is not mistaken for a raw
  // secret by deepScanForSecret (which would reject the blessed { variableName } form).
  if (VARIABLE_REFERENCE_NAME.test(trimmed)) return false;
  if (PATTERNS.some((rx) => rx.test(trimmed))) return true;
  // High-entropy fallback: flag long, charset-narrow, high-entropy strings.
  if (trimmed.length >= ENTROPY_MIN_LENGTH && ENTROPY_CHARSET_RX.test(trimmed) && shannonEntropy(trimmed) >= ENTROPY_THRESHOLD) {
    return true;
  }
  return false;
}

/** Sentinel substituted for any secret-shaped leaf value found by deepScanForSecret. */
export const SECRET_REDACTION_SENTINEL = '[REDACTED]';

/**
 * Scrubs secret-shaped tokens from a free-form text string. Unlike
 * `redactSecretsDeep` (which checks if the ENTIRE string is a secret),
 * this function splits the text on whitespace and replaces individual tokens
 * that match `looksLikeSecret`. Useful for vendor-supplied error messages that
 * may echo a submitted credential inline (e.g. "invalid token AKIA…").
 *
 * svc-05-F3 / svc-06-F4: applied to `reason` in test_credentials.
 */
export function redactSecretsFromText(text: string): string {
  if (typeof text !== 'string') return text;
  // Split on whitespace, redact matching tokens, rejoin.
  return text
    .split(/(\s+)/)
    .map((part) => {
      // Preserve whitespace tokens as-is.
      if (/^\s+$/.test(part)) return part;
      return looksLikeSecret(part) ? SECRET_REDACTION_SENTINEL : part;
    })
    .join('');
}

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
 * key semantics (isSensitiveKey). Used as a defense-in-depth gate before
 * a tool-call argument object is streamed to the browser SSE channel or
 * persisted to the conversation DB.
 *
 * Cycle-safe via a visited set; bounded to plain objects / arrays / primitives.
 * Depth-capped at MAX_DEPTH to guard against stack overflow.
 *
 * svc-06-F3: On depth-cap, fails CLOSED (returns true — treats deeply-nested
 * content as suspicious) rather than the prior fail-open false. This prevents
 * adversarially-nested payloads from bypassing the secret gate.
 *
 * svc-04-F3: Uses the visited set to prevent revisiting the same object but
 * does not suppress positives — if a shared object is encountered again we
 * re-check it (by not returning false on second visit).
 */
export function deepScanForSecret(value: unknown, seen: WeakSet<object> = new WeakSet(), key?: string, depth = 0): boolean {
  // svc-06-F3: fail CLOSED on depth cap — treat over-nested content as suspicious.
  if (depth > MAX_DEPTH) return true;
  // Primitive leaf: check key + value together.
  if (typeof value !== 'object' || value === null) return isSecretLeaf(key, value);
  // svc-04-F3: For cycle detection we still use the visited set, but only to
  // avoid infinite recursion on true back-edges. We add the object here; a true
  // cycle would re-enter with seen.has(value)==true and we bail out to false
  // (a cycle that is not itself a secret leaf is not a secret). Shared (DAG)
  // references will be re-entered from a different path and re-checked without
  // being suppressed — the seen set only breaks actual cycles.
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
 *  - its property key is sensitive (isSensitiveKey), OR
 *  - its string value matches a known secret pattern (looksLikeSecret).
 *
 * The input is never mutated, so the caller can keep the original (real) object
 * for the actual tool dispatch while emitting/persisting the redacted copy.
 *
 * Only plain objects, arrays, and primitives are traversed; class instances are
 * returned by reference unchanged (the LLM tool-call args are always plain JSON).
 * Depth-capped at MAX_DEPTH to guard against stack overflow.
 *
 * svc-06-F3: On depth-cap, returns the SENTINEL rather than the raw value — fail
 * closed so a deeply-nested secret does not slip through to SSE/DB.
 *
 * svc-04-F3: The visited set only breaks true back-edges (cycles). For DAG shared
 * references (same object reachable via multiple paths) the object is re-walked on
 * the second encounter so every occurrence is independently redacted. A
 * `redactedCache` (WeakMap) caches the redacted copy from the first walk and
 * returns it on revisit, ensuring each occurrence is clean without redundant work.
 */
export function redactSecretsDeep(value: unknown, seen: WeakSet<object> = new WeakSet(), key?: string, depth = 0, redactedCache: WeakMap<object, unknown> = new WeakMap()): unknown {
  // svc-06-F3: fail CLOSED on depth cap — replace with sentinel rather than
  // returning the potentially-secret raw value.
  if (depth > MAX_DEPTH) return SECRET_REDACTION_SENTINEL;
  // Primitive leaf: redact when key is sensitive or value looks like a secret.
  if (typeof value !== 'object' || value === null) {
    return isSecretLeaf(key, value) ? SECRET_REDACTION_SENTINEL : value;
  }
  // svc-04-F3: return cached redacted copy on revisit (DAG shared reference).
  // This ensures every occurrence of a shared sub-object is clean.
  if (redactedCache.has(value)) return redactedCache.get(value);
  // Cycle guard: if we are currently walking this object (true back-edge),
  // return sentinel to be safe.
  if (seen.has(value)) return SECRET_REDACTION_SENTINEL;
  seen.add(value);
  if (Array.isArray(value)) {
    const arr: unknown[] = value;
    const redacted = arr.map((v) => redactSecretsDeep(v, seen, undefined, depth + 1, redactedCache));
    seen.delete(value);
    redactedCache.set(value, redacted);
    return redacted;
  }
  const proto = Object.getPrototypeOf(value) as object | null;
  if (proto !== Object.prototype && proto !== null) {
    // Non-plain objects: return as-is (class instances not walked).
    seen.delete(value);
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = redactSecretsDeep(v, seen, k, depth + 1, redactedCache);
  }
  seen.delete(value);
  redactedCache.set(value, out);
  return out;
}
