import { CronExpressionParser } from 'cron-parser';

/** Next fire instant strictly after `from`, honouring the IANA tz + DST. Throws on an invalid cron. */
export function cronNext(cron: string, timezone: string, from: Date): Date {
  const interval = CronExpressionParser.parse(cron, { currentDate: from, tz: timezone || 'UTC' });
  return interval.next().toDate();
}

/** Observe at most ~400 days / 10k fires when looking for the true minimum gap. */
const FLOOR_CHECK_WINDOW_MS = 400 * 24 * 60 * 60 * 1000;
const FLOOR_CHECK_MAX_ITERS = 10_000;

/**
 * Floor check: walk consecutive fires and reject if ANY consecutive gap is below
 * `floorSeconds`. Unlike a fixed-K sample, this scans a bounded window (≈400 days
 * or 10k fires, whichever comes first) so an unevenly-spaced cron whose small gap
 * falls outside the first few fires is still caught. Early-exits on the first
 * sub-floor gap, so dense/abusive crons reject immediately while sparse legitimate
 * crons walk the window cheaply. Works for 5- and 6-field crons (cron-parser
 * auto-detects the optional seconds field). Returns `minGapSeconds` for the
 * user-facing rejection message; when fewer than 2 fires land in the window the
 * schedule is sparser than the window (trivially ok) and the window length in
 * seconds is reported as a non-Infinity sentinel.
 */
export function validateScheduleFloor(cron: string, timezone: string, floorSeconds: number): { ok: boolean; minGapSeconds: number } {
  const interval = CronExpressionParser.parse(cron, { currentDate: new Date(), tz: timezone || 'UTC' });
  const start = interval.next().toDate();
  const deadline = start.getTime() + FLOOR_CHECK_WINDOW_MS;
  let prev = start;
  let minGap = Number.POSITIVE_INFINITY;
  for (let i = 0; i < FLOOR_CHECK_MAX_ITERS; i++) {
    const next = interval.next().toDate();
    if (next.getTime() > deadline) break;
    const gap = (next.getTime() - prev.getTime()) / 1000;
    if (gap < floorSeconds) return { ok: false, minGapSeconds: Math.floor(gap) };
    if (gap < minGap) minGap = gap;
    prev = next;
  }
  const reported = Number.isFinite(minGap) ? Math.floor(minGap) : Math.floor(FLOOR_CHECK_WINDOW_MS / 1000);
  return { ok: true, minGapSeconds: reported };
}
