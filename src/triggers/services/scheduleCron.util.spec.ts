import { CronExpressionParser } from 'cron-parser';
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
  it.each(['America/Nuuk', 'America/Scoresbysund'])('accepts one day of a March in %s, where the clocks change at midnight (svc-115-05)', (tz) => {
    for (const now of ['2026-02-01', '2026-06-09', '2026-11-20', '2027-03-28']) expect(validateScheduleFloor('0 9 1 3 *', tz, 900, new Date(now)).ok).toBe(true);
  });
  it('rejects an invalid cron', () => {
    expect(() => cronNext('not a cron', 'UTC', new Date('2026-06-09T00:00:00Z'))).toThrow();
  });
  it('rejects an unevenly-spaced cron whose small gap is below floor (*/45 sec at a 30s floor)', () => {
    // */45 fires at :00 and :45 every minute -> alternating 45s/15s gaps; the window scan rejects on the 15s gap (which is below a 30s floor).
    expect(validateScheduleFloor('*/45 * * * * *', 'UTC', 30).ok).toBe(false);
  });
  it('accepts */30 seconds at a 30s floor', () => {
    expect(validateScheduleFloor('*/30 * * * * *', 'UTC', 30).ok).toBe(true);
  });
  it('early-exits on a dense cron and reports a small min gap (*/1 sec at a 30s floor)', () => {
    const r = validateScheduleFloor('*/1 * * * * *', 'UTC', 30);
    expect(r.ok).toBe(false);
    expect(r.minGapSeconds).toBe(1);
  });
  it('rejects */30 seconds at a 900s floor and reports the 30s min gap', () => {
    const r = validateScheduleFloor('*/30 * * * * *', 'UTC', 900);
    expect(r.ok).toBe(false);
    expect(r.minGapSeconds).toBe(30);
  });
  it('accepts a sparse cron with fewer than 2 fires in the window (Feb 29, leap-years only)', () => {
    expect(validateScheduleFloor('0 0 29 2 *', 'UTC', 900).ok).toBe(true);
  });
  it('catches a sub-floor gap that appears only after the first 10 fires (fixed-K sampling would miss it)', () => {
    // minutes 0,5,...,55 then 56: ten 5-min (300s) gaps, then a 60s gap (55->56) as
    // the 11th gap. A fixed K=10 sample observes only the 300s gaps and would PASS a
    // 120s floor; the bounded-window scan reaches the 60s gap and rejects. The fixed
    // `now` makes the phase deterministic.
    const now = new Date('2026-01-01T00:00:00Z');
    const r = validateScheduleFloor('0,5,10,15,20,25,30,35,40,45,50,55,56 * * * *', 'UTC', 120, now);
    expect(r.ok).toBe(false);
    expect(r.minGapSeconds).toBe(60);
  });

  // Each fire of 400 days, as it was found before. Too slow for a request (svc-115-05).
  const walked = (cron: string, tz: string, now: Date): number => {
    const fires = CronExpressionParser.parse(cron, { currentDate: now, tz });
    let before = fires.next().getTime();
    const until = before + 400 * 86_400_000;
    let gap = Infinity;
    for (let next = fires.next().getTime(); next <= until; next = fires.next().getTime()) {
      gap = Math.min(gap, (next - before) / 1000);
      before = next;
    }
    return gap;
  };
  const now = new Date('2026-06-09T00:00:00Z');
  it.each([
    ['0 */3 * * *', 'America/New_York', 7_200], // an hour is missing in March
    ['30 1,3 * * *', 'Europe/Berlin', 3_600],
    ['0 0,23 * * *', 'UTC', 3_600],
    ['0 0,23 1 * *', 'UTC', 82_800], // no two days in a row
    ['0 0,23 * * 1,3,5', 'UTC', 82_800],
    ['0 0,23 28,1 * *', 'UTC', 3_600], // the end of a February
    ['0 9 * * 1', 'UTC', 604_800],
    ['0 9 1 * 1', 'UTC', 86_400], // one or the other day
    ['*/40 */6 * * *', 'Asia/Kolkata', 2_400],
    ['30 0,23 * * *', 'America/Nuuk', 3_600], // the clocks change in the evening
    ['*/30 * * * *', 'Australia/Lord_Howe', 1_800], // by half an hour
  ])('%s in %s: the smallest gap is %i s, the same as with each fire of the year (svc-115-05)', (cron, tz, gap) => {
    expect(walked(cron, tz, now)).toBe(gap);
    expect(validateScheduleFloor(cron, tz, gap, now)).toEqual({ ok: true, minGapSeconds: gap });
    expect(validateScheduleFloor(cron, tz, gap + 1, now)).toEqual({ ok: false, minGapSeconds: gap });
  });
});
