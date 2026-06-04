export interface CursorPayload {
  occurredAt: Date;
  id: string;
}

/**
 * Thrown by validateListInput for malformed query params. Carries a fixed
 * HTTP 400 status so the controller can map it to a BadRequestException via
 * an instanceof narrow (no untyped `err.status` probing).
 */
export class ListInputValidationError extends Error {
  readonly status = 400 as const;

  constructor(code: string) {
    super(code);
    this.name = 'ListInputValidationError';
  }
}

/** Decoded JSON shape of an opaque pagination cursor. */
interface RawCursor {
  o: string;
  i: string;
}

function isRawCursor(v: unknown): v is RawCursor {
  return typeof v === 'object' && v !== null && typeof (v as Record<string, unknown>).o === 'string' && typeof (v as Record<string, unknown>).i === 'string';
}

export function encodeCursor(occurredAt: Date, id: string): string {
  return Buffer.from(JSON.stringify({ o: occurredAt.toISOString(), i: id })).toString('base64url');
}

export function decodeCursor(cursor: string | null | undefined): CursorPayload | null {
  if (!cursor) return null;
  try {
    const raw = Buffer.from(cursor, 'base64url').toString('utf8');
    const obj: unknown = JSON.parse(raw);
    if (!isRawCursor(obj)) return null;
    return { occurredAt: new Date(obj.o), id: obj.i };
  } catch {
    return null;
  }
}

export interface ListInput {
  cursor?: string;
  limit?: number;
  eventName?: string;
  organizationId?: string;
  actorUserId?: string;
  since?: string;
  until?: string;
  redactionStatus?: string; // CSV
}

export function validateListInput(input: ListInput, now: Date): void {
  // Mid-path wildcard rejection.
  if (input.eventName) {
    if (input.eventName.includes('*')) {
      // Allowed only if '*' is the trailing character.
      if (!input.eventName.endsWith('*') || input.eventName.slice(0, -1).includes('*')) {
        throw new ListInputValidationError('EVENT_NAME_WILDCARD_INVALID');
      }
    }
  }

  // Reject non-finite (NaN / ±Infinity) date values from malformed ISO strings
  // such as "not-a-date" or empty string. Passing NaN to a Postgres timestamptz
  // bind param produces an "invalid input syntax" DB error — reject early with a
  // 400 instead.
  if (input.since !== undefined) {
    const d = new Date(input.since);
    if (!isFinite(d.getTime())) throw new ListInputValidationError('INVALID_SINCE_DATE');
  }
  if (input.until !== undefined) {
    const d = new Date(input.until);
    if (!isFinite(d.getTime())) throw new ListInputValidationError('INVALID_UNTIL_DATE');
  }

  // Too-broad check.
  const since = input.since ? new Date(input.since) : new Date(now.getTime() - 24 * 3600_000);
  const until = input.until ? new Date(input.until) : now;
  const windowMs = until.getTime() - since.getTime();
  const TWENTY_FOUR_H = 24 * 3600_000;
  if (windowMs > TWENTY_FOUR_H && !input.eventName && !input.organizationId && !input.actorUserId) {
    throw new ListInputValidationError('REFINE_QUERY_TOO_BROAD');
  }
}
