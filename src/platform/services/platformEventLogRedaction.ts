// svc/src/platform/services/platformEventLogRedaction.ts
import { isSensitiveKey, looksLikeSecret, redactSecretsFromText } from '../../assist/tools/mutation/secret-pattern-detector.js';
import { requirePosIntEnv } from '../../shared/config/requirePosIntEnv.js';

export type RedactionStatus = 'redacted' | 'unredacted_safe' | 'dropped';
export interface RedactResult {
  payload: Record<string, unknown>;
  status: RedactionStatus;
}
export type EventRedactor = (payload: unknown) => RedactResult;

// svc-28-F2: broadened to cover common secret-bearing field names that the
// original regex omitted — privateKey/private_key, passphrase, credential(s),
// accessKey(Id?)/access_key, secretKey/secret_key, pem, cert(ificate)?,
// mnemonic, clientSecret.  The 'token' branch already covers refreshToken.
export const SENSITIVE_KEY = /password|secret[_-]?key|secret|token|api[_-]?key|hashed|signing[_-]?key|bearer|authorization|private[_-]?key|passphrase|credential|access[_-]?key|pem|cert(ificate)?|mnemonic|client[_-]?secret/i;
// Number(env)-fail-open sweep: a malformed value used to silently resolve to
// NaN, and a size comparison against NaN is always false — this payload cap
// (a defense-in-depth bound on what lands in platform_event_logs / the admin
// SSE tail) would be silently DISABLED rather than surfacing the misconfig.
export const PAYLOAD_MAX_BYTES = requirePosIntEnv('PLATFORM_EVENT_LOG_MAX_PAYLOAD_BYTES', process.env['PLATFORM_EVENT_LOG_MAX_PAYLOAD_BYTES'], 16 * 1024);

/**
 * SVC-XUX-002 / SVC-SEC-181: three layers of leaf-value protection.
 *  1. Key-based: a sensitive key name → the ENTIRE value is `[redacted]`. Detection
 *     is the UNION of the canonical segment-aware `isSensitiveKey` and the local
 *     `SENSITIVE_KEY` regex. The regex is kept because it still carries terms the
 *     canonical detector's segment table does NOT (`passphrase`, `pem`, `cert(ificate)`,
 *     `mnemonic`, `hashed`); dropping it would silently REGRESS redaction coverage on a
 *     security path. The canonical pass adds segment-aware compound handling.
 *  2. Whole-string value: a leaf that is ITSELF a secret (`looksLikeSecret`) → `[redacted]`.
 *  3. Embedded-in-prose value (SVC-SEC-181): the previous code stamped every row
 *     `redactionStatus='redacted'` yet a credential inside a larger free-text value
 *     (e.g. `{ error:'auth failed for token sk-ant-api03-… retry' }`) survived — the
 *     whole string has spaces so `looksLikeSecret`=false and it was returned verbatim.
 *     Route such leaves through `redactSecretsFromText`, which isolates the secret core
 *     from surrounding prose/punctuation and redacts only that span (org identifiers /
 *     KF_VAR_* references in prose are preserved via looksLikeSecret's exemptions). This
 *     is the same token-splitting scrub the run-inspector getError path uses.
 */
export function defaultRedact(value: unknown, depth = 0): unknown {
  if (depth > 8) return '[redacted:depth]';
  if (typeof value === 'string') return looksLikeSecret(value) ? '[redacted]' : redactSecretsFromText(value);
  if (value === null || typeof value !== 'object') return value;
  // These have no entries to walk, or one for each byte. An invalid date is null, as in JSON.
  if (value instanceof Date) return value.toJSON();
  if (ArrayBuffer.isView(value)) return `[${value.byteLength} bytes]`;
  if (Array.isArray(value)) return value.map((v) => defaultRedact(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (isSensitiveKey(k) || SENSITIVE_KEY.test(k)) {
      out[k] = '[redacted]';
    } else {
      out[k] = defaultRedact(v, depth + 1);
    }
  }
  return out;
}

export function applySizeCap(payload: unknown): Record<string, unknown> {
  const serialized = JSON.stringify(payload) ?? 'null';
  const size = Buffer.byteLength(serialized, 'utf8');
  if (size <= PAYLOAD_MAX_BYTES) return payload as Record<string, unknown>;
  return {
    _truncated: true,
    _originalSize: size,
    _preview: serialized.slice(0, 1024),
  };
}

/** Narrow an unknown payload to an indexable record for field reads. */
function asRecord(p: unknown): Record<string, unknown> {
  return typeof p === 'object' && p !== null ? (p as Record<string, unknown>) : {};
}

export const EVENT_REDACTORS: Record<string, EventRedactor> = {
  'assist.message_sent': (p) => {
    const rec = asRecord(p);
    return {
      payload: { length: typeof rec.body === 'string' ? rec.body.length : 0, role: rec.role ?? null },
      status: 'redacted',
    };
  },
  'secret.created': (p) => {
    const rec = asRecord(p);
    return {
      payload: { refName: rec.refName ?? null, organizationId: rec.organizationId ?? null },
      status: 'redacted',
    };
  },
  'run.completed': (p) => ({ payload: asRecord(p), status: 'unredacted_safe' }),
};

export function redactEvent(eventName: string, payload: unknown): RedactResult {
  const transformer = EVENT_REDACTORS[eventName];
  if (transformer) return transformer(payload);
  return { payload: defaultRedact(payload) as Record<string, unknown>, status: 'redacted' };
}
