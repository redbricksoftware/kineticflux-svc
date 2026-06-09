import { cronNext, validateScheduleFloor } from './scheduleCron.util.js';

describe('cronNext', () => {
  it('returns the next instant strictly after `from`', () => {
    const from = new Date('2026-06-09T08:59:00Z');
    const next = cronNext('0 9 * * *', 'UTC', from);
    expect(next.toISOString()).toBe('2026-06-09T09:00:00.000Z');
  });
  it('respects DST: 9am America/New_York stays 9am local across the spring-forward boundary', () => {
    // 2026 US DST starts Sun Mar 8. 09:00 ET = 14:00Z before, 13:00Z after.
    const beforeDst = cronNext('0 9 * * *', 'America/New_York', new Date('2026-03-07T12:00:00Z'));
    expect(beforeDst.toISOString()).toBe('2026-03-07T14:00:00.000Z'); // EST = UTC-5
    const afterDst = cronNext('0 9 * * *', 'America/New_York', new Date('2026-03-09T12:00:00Z'));
    expect(afterDst.toISOString()).toBe('2026-03-09T13:00:00.000Z'); // EDT = UTC-4
  });
});

describe('validateScheduleFloor', () => {
  it('rejects */5 when floor is 900s (15min)', () => {
    expect(validateScheduleFloor('*/5 * * * *', 'UTC', 900).ok).toBe(false);
  });
  it('accepts a daily cron under a 900s floor', () => {
    expect(validateScheduleFloor('0 9 * * *', 'UTC', 900).ok).toBe(true);
  });
  it('rejects an invalid cron', () => {
    expect(() => cronNext('not a cron', 'UTC', new Date('2026-06-09T00:00:00Z'))).toThrow();
  });
});
