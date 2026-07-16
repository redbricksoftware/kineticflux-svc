import { isSensitiveKey, looksLikeSecret } from '../../assist/tools/mutation/secret-pattern-detector.js';

/**
 * Keys that must never appear in MCP tool output. Any hit causes the
 * dispatcher to short-circuit with an internal_error rather than leak
 * sensitive data to the MCP client.
 *
 * Conservative set — we intentionally omit `key` and `authorization`:
 *   - `key`           — too generic; catalog tools return component input
 *                       descriptors where `key` means "input field name"
 *                       (e.g. the `key` property on get_credential_schema /
 *                       get_component_schema field descriptors holds an
 *                       identifier string like "apiKey" or "spaceId", NOT
 *                       the secret value itself). These descriptor-structural
 *                       key names are carved out via DESCRIPTOR_KEY_EXEMPTIONS
 *                       rather than defeating the full isSensitiveKey net.
 *   - `authorization` — too generic; headers/policies can surface this
 *                       innocuously (e.g. OAuth scope names).
 * If future tools are added that carry these fields with sensitive meaning,
 * revisit then with a focused audit of all mcpReadOnly handler outputs.
 *
 * `bearer` and `accessToken` added (AS1 W10): bearer-token patterns and
 * camelCase access-token fields are a common credential shape in OAuth tool
 * responses.
 */
const FORBIDDEN_OUTPUT_KEYS = new Set(['value', 'secret', 'plaintext', 'password', 'token', 'apiKey', 'credential', 'bearer', 'accessToken']);

/**
 * Descriptor-structural property names exempted from the isSensitiveKey check.
 *
 * These two names are the ONLY ones that caused H47/svc-20-F1 over-blocking:
 *   - `key`      — every field descriptor in get_credential_schema /
 *                  get_component_schema output has a property literally named
 *                  `key` that holds a field IDENTIFIER (e.g. "apiKey",
 *                  "spaceId"), not a secret value.
 *   - `fieldKey` — requiredWhen descriptor (e.g. `{ fieldKey: 'authMode' }`)
 *                  names the controlling field, not a credential.
 *
 * isSensitiveKey segments both on camelCase/snake boundaries and flags them
 * because their segments include 'key'. The exemption is deliberately minimal:
 * ONLY these two structural descriptor names. Any other sensitive-named key
 * in tool output (refreshToken, clientSecret, access_token, private_key, …)
 * is still caught by isSensitiveKey.
 *
 * To extend: add a name here ONLY if it is a schema/descriptor structural
 * property (never carries a credential value) AND isSensitiveKey trips on it.
 */
const DESCRIPTOR_KEY_EXEMPTIONS = new Set(['key', 'fieldKey']);

/**
 * Marker substituted for each value the MCP-server output redactor withholds.
 * Deliberately distinct from Assist's `SECRET_REDACTION_SENTINEL` so the two
 * redaction paths stay independently greppable in logs/output.
 */
export const MCP_OUTPUT_REDACTION_MARKER = '[withheld: value matched secret heuristics]';

/**
 * Which detector tripped for a single redacted node:
 *  - `key`   — the property name is credential-shaped (FORBIDDEN_OUTPUT_KEYS or
 *              isSensitiveKey, minus DESCRIPTOR_KEY_EXEMPTIONS); its ENTIRE value
 *              is replaced.
 *  - `value` — a string LEAF matched a secret pattern / entropy heuristic
 *              (looksLikeSecret).
 *  - `cycle` — a true back-edge was hit; the sub-tree is withheld fail-closed.
 */
export type RedactionDetector = 'key' | 'value' | 'cycle';

/** One redaction record. Carries the path + which detector — NEVER the value. */
export interface OutputRedaction {
  /** Dot/bracket path to the redacted node, e.g. `config.apiKey` / `items[2].password`. */
  path: string;
  detector: RedactionDetector;
}

/**
 * Redacting counterpart to `deepScanForbiddenKeys`. Where the scan returns the
 * first offending key (which the MCP-server dispatcher used to treat as a signal
 * to WITHHOLD the entire payload as an opaque internal_error — making legitimate
 * results with a single false-positive field permanently unretrievable), this
 * returns a deep-copied `sanitized` structure with ONLY the offending values
 * replaced by `MCP_OUTPUT_REDACTION_MARKER`, plus a `redactions` list
 * (path + which detector) for audit logging.
 *
 * Uses the SAME two detectors as `deepScanForbiddenKeys` (no detection drift):
 *  - key-based: FORBIDDEN_OUTPUT_KEYS membership, or isSensitiveKey minus
 *    DESCRIPTOR_KEY_EXEMPTIONS — replaces the ENTIRE value at that key WITHOUT
 *    descending (mirrors the scan returning on the key hit).
 *  - value-based: a string LEAF matching looksLikeSecret is replaced.
 *
 * The input is NEVER mutated — stored run results must be preserved verbatim.
 * Cycle-safe via an active-path WeakSet: a true back-edge is withheld fail-closed
 * (cannot occur in DB-sourced JSON — defensive only), while DAG-shared
 * sub-objects reachable by multiple paths are re-walked so every occurrence is
 * independently sanitized.
 */
export function redactForbiddenValues(value: unknown): { sanitized: unknown; redactions: OutputRedaction[] } {
  const redactions: OutputRedaction[] = [];
  const sanitized = redactWalk(value, '', redactions, new WeakSet());
  return { sanitized, redactions };
}

function redactWalk(value: unknown, path: string, redactions: OutputRedaction[], active: WeakSet<object>): unknown {
  // String LEAF: value-pattern / entropy detector.
  if (typeof value === 'string') {
    if (looksLikeSecret(value)) {
      redactions.push({ path: path || '(root)', detector: 'value' });
      return MCP_OUTPUT_REDACTION_MARKER;
    }
    return value;
  }
  // Non-string primitives (number/boolean/null/undefined) are never secret-scanned.
  if (value === null || typeof value !== 'object') return value;
  // True back-edge → withhold fail-closed rather than risk infinite recursion.
  if (active.has(value)) {
    redactions.push({ path: path || '(root)', detector: 'cycle' });
    return MCP_OUTPUT_REDACTION_MARKER;
  }
  active.add(value);
  let out: unknown;
  if (Array.isArray(value)) {
    out = value.map((v, i) => redactWalk(v, `${path}[${i}]`, redactions, active));
  } else {
    const obj: Record<string, unknown> = {};
    for (const k of Object.keys(value)) {
      const childPath = path ? `${path}.${k}` : k;
      // Key-based detector: forbidden/sensitive key → replace the ENTIRE value
      // (matches deepScanForbiddenKeys returning on the key hit without descending).
      if (FORBIDDEN_OUTPUT_KEYS.has(k) || (!DESCRIPTOR_KEY_EXEMPTIONS.has(k) && isSensitiveKey(k))) {
        redactions.push({ path: childPath, detector: 'key' });
        obj[k] = MCP_OUTPUT_REDACTION_MARKER;
        continue;
      }
      obj[k] = redactWalk((value as Record<string, unknown>)[k], childPath, redactions, active);
    }
    out = obj;
  }
  // Leave the active-path set clean so DAG-shared refs are re-walked, not skipped.
  active.delete(value);
  return out;
}

export function deepScanForbiddenKeys(value: unknown, seen: WeakSet<object> = new WeakSet()): string | null {
  // ASMISC-10: also flag secret-SHAPED string LEAF VALUES, not just key names.
  // A tool returning `{ result: 'sk-ant-api03-…' }` (non-sensitive key, secret
  // value) previously passed the key-only scan. Mirror redactSecretsDeep's
  // value-pattern check (looksLikeSecret) so the MCP output gate blocks it too.
  if (typeof value === 'string') return looksLikeSecret(value) ? '<secret-shaped value>' : null;
  if (value === null || typeof value !== 'object') return null;
  if (seen.has(value)) return null;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const v of value) {
      const hit = deepScanForbiddenKeys(v, seen);
      if (hit) return hit;
    }
    return null;
  }
  for (const k of Object.keys(value)) {
    // Primary: exact-case membership in the known-bad set.
    // Secondary: camelCase/UPPER/snake segment matching via isSensitiveKey
    //   catches variants the Set misses: access_token, refreshToken,
    //   refresh_token, id_token, client_secret, clientSecret, Token (title-case),
    //   APIKey, ACCESSTOKEN, oauth2Token, private_key, secretKey, etc.
    //   DESCRIPTOR_KEY_EXEMPTIONS carves out structural schema property names
    //   (`key`, `fieldKey`) that isSensitiveKey would otherwise flag but that
    //   hold field IDENTIFIERS, not credential values (H47 / svc-20-F1).
    if (FORBIDDEN_OUTPUT_KEYS.has(k) || (!DESCRIPTOR_KEY_EXEMPTIONS.has(k) && isSensitiveKey(k))) return k;
    const hit = deepScanForbiddenKeys((value as Record<string, unknown>)[k], seen);
    if (hit) return hit;
  }
  return null;
}
