import { CronExpressionParser } from 'cron-parser';

/** Next fire instant strictly after `from`, honouring the IANA tz + DST. Throws on an invalid cron. */
export function cronNext(cron: string, timezone: string, from: Date): Date {
  const interval = CronExpressionParser.parse(cron, { currentDate: from, tz: timezone || 'UTC' });
  return interval.next().toDate();
}

/**
 * Floor check: compute the next K fires and reject if the minimum gap between
 * consecutive fires is below `floorSeconds`. Works for both structured-compiled
 * and raw crons. K=10 covers weekday-adjacency cases (e.g. MON+TUE => 1-day gap).
 */
export function validateScheduleFloor(
  cron: string,
  timezone: string,
  floorSeconds: number,
): { ok: boolean; minGapSeconds: number } {
  const interval = CronExpressionParser.parse(cron, { currentDate: new Date(), tz: timezone || 'UTC' });
  let prev = interval.next().toDate();
  let minGap = Number.POSITIVE_INFINITY;
  for (let i = 0; i < 10; i++) {
    const next = interval.next().toDate();
    minGap = Math.min(minGap, (next.getTime() - prev.getTime()) / 1000);
    prev = next;
  }
  return { ok: minGap >= floorSeconds, minGapSeconds: Math.floor(minGap) };
}
