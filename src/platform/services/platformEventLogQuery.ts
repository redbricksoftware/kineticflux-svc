export interface CursorPayload { occurredAt: Date; id: string; }

export function encodeCursor(occurredAt: Date, id: string): string {
  return Buffer.from(JSON.stringify({ o: occurredAt.toISOString(), i: id })).toString('base64url');
}

export function decodeCursor(cursor: string | null | undefined): CursorPayload | null {
  if (!cursor) return null;
  try {
    const raw = Buffer.from(cursor, 'base64url').toString('utf8');
    const obj = JSON.parse(raw);
    if (typeof obj?.o !== 'string' || typeof obj?.i !== 'string') return null;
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
  redactionStatus?: string;          // CSV
}

export function validateListInput(input: ListInput, now: Date): void {
  // Mid-path wildcard rejection.
  if (input.eventName) {
    if (input.eventName.includes('*')) {
      // Allowed only if '*' is the trailing character.
      if (!input.eventName.endsWith('*') || input.eventName.slice(0, -1).includes('*')) {
        const err = new Error('EVENT_NAME_WILDCARD_INVALID');
        (err as any).status = 400;
        throw err;
      }
    }
  }

  // Too-broad check.
  const since = input.since ? new Date(input.since) : new Date(now.getTime() - 24 * 3600_000);
  const until = input.until ? new Date(input.until) : now;
  const windowMs = until.getTime() - since.getTime();
  const TWENTY_FOUR_H = 24 * 3600_000;
  if (windowMs > TWENTY_FOUR_H && !input.eventName && !input.organizationId && !input.actorUserId) {
    const err = new Error('REFINE_QUERY_TOO_BROAD');
    (err as any).status = 400;
    throw err;
  }
}
