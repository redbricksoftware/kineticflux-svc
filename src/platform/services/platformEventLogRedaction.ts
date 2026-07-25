// svc/src/platform/services/platformEventLogRedaction.ts
import { looksLikeSecret } from '../../assist/tools/mutation/secret-pattern-detector.js';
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
 * SVC-XUX-002: this fallback previously only inspected KEYS (SENSITIVE_KEY),
 * never string leaf VALUES — so a credential landing in a payload under a
 * benign key name (e.g. `{ error: 'auth failed for token sk-ant-api03-...' }`)
 * passed through unredacted into platform_event_logs and the admin SSE tail.
 * The codebase's own canonical redactor (looksLikeSecret /
 * secret-pattern-detector.ts) and the MCP output gate
 * (deepScanForbiddenKeys) both additionally scan string values for exactly
 * this reason (ASMISC-10). Mirror that here: redact when EITHER the key name
 * looks sensitive OR the string value itself looks secret-shaped.
 */
export function defaultRedact(value: unknown, depth = 0): unknown {
  if (depth > 8) return '[redacted:depth]';
  if (typeof value === 'string') return looksLikeSecret(value) ? '[redacted]' : value;
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => defaultRedact(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (SENSITIVE_KEY.test(k)) {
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
