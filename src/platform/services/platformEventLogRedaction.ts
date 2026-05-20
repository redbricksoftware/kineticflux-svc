// svc/src/platform/services/platformEventLogRedaction.ts

export type RedactionStatus = 'redacted' | 'unredacted_safe' | 'dropped';
export interface RedactResult {
  payload: Record<string, unknown>;
  status: RedactionStatus;
}
export type EventRedactor = (payload: unknown) => RedactResult;

export const SENSITIVE_KEY = /password|secret|token|api[_-]?key|hashed|signing[_-]?key|bearer|authorization/i;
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

export const EVENT_REDACTORS: Record<string, EventRedactor> = {
  'assist.message_sent': (p: any) => ({
    payload: { length: typeof p?.body === 'string' ? p.body.length : 0, role: p?.role ?? null },
    status: 'redacted',
  }),
  'secret.created': (p: any) => ({
    payload: { refName: p?.refName ?? null, organizationId: p?.organizationId ?? null },
    status: 'redacted',
  }),
  'run.completed': (p) => ({ payload: p as Record<string, unknown>, status: 'unredacted_safe' }),
};

export function redactEvent(eventName: string, payload: unknown): RedactResult {
  const transformer = EVENT_REDACTORS[eventName];
  if (transformer) return transformer(payload);
  return { payload: defaultRedact(payload) as Record<string, unknown>, status: 'redacted' };
}
