import { encodeCursor, decodeCursor, validateListInput } from './platformEventLogQuery';

describe('cursor', () => {
  it('round-trips occurredAt + id', () => {
    const c = encodeCursor(new Date('2026-05-18T10:00:00Z'), 'row-1');
    const d = decodeCursor(c);
    expect(d?.occurredAt.toISOString()).toBe('2026-05-18T10:00:00.000Z');
    expect(d?.id).toBe('row-1');
  });

  it('returns null for malformed cursor', () => {
    expect(decodeCursor('garbage')).toBeNull();
  });
});

describe('validateListInput', () => {
  it('rejects > 24h window with no filters as too-broad', () => {
    const now = new Date('2026-05-18T10:00:00Z');
    expect(() => validateListInput(
      { since: '2026-05-15T10:00:00Z', until: now.toISOString() },
      now,
    )).toThrow('REFINE_QUERY_TOO_BROAD');
  });

  it('accepts > 24h window when filter present', () => {
    const now = new Date('2026-05-18T10:00:00Z');
    expect(() => validateListInput(
      { since: '2026-05-15T10:00:00Z', until: now.toISOString(), organizationId: '00000000-0000-0000-0000-000000000001' },
      now,
    )).not.toThrow();
  });

  it('rejects mid-path wildcards in eventName', () => {
    const now = new Date();
    expect(() => validateListInput({ eventName: 'run.*.bad' }, now)).toThrow('EVENT_NAME_WILDCARD_INVALID');
  });

  it('accepts trailing wildcards', () => {
    const now = new Date();
    expect(() => validateListInput({ eventName: 'run.*' }, now)).not.toThrow();
  });
});
