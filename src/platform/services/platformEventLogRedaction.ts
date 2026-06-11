// svc/src/platform/services/platformEventLogRedaction.ts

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
export const SENSITIVE_KEY =
  /password|secret[_-]?key|secret|token|api[_-]?key|hashed|signing[_-]?key|bearer|authorization|private[_-]?key|passphrase|credential|access[_-]?key|pem|cert(ificate)?|mnemonic|client[_-]?secret/i;
export const PAYLOAD_MAX_BYTES = Number(process.env['PLATFORM_EVENT_LOG_MAX_PAYLOAD_BYTES'] ?? 16 * 1024);

export function defaultRedact(value: unknown, depth = 0): unknown {
  if (depth > 8) return '[redacted:depth]';
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => defaultRedact(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = SENSITIVE_KEY.test(k) ? '[redacted]' : defaultRedact(v, depth + 1);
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
