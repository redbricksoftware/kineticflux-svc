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
