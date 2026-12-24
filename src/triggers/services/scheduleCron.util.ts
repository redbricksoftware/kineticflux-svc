import { CronExpression, CronExpressionParser, CronFieldCollection } from 'cron-parser';

/** Whether a time zone of this name exists. */
export function isTimeZone(name: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

/** Next fire instant strictly after `from`, honouring the IANA tz + DST. Throws on an invalid cron. */
export function cronNext(cron: string, timezone: string, from: Date): Date {
  const interval = CronExpressionParser.parse(cron, { currentDate: from, tz: timezone || 'UTC' });
  return interval.next().toDate();
}

const DAY_SECONDS = 24 * 60 * 60;
const HOUR_MS = 60 * 60 * 1000;
/** Has each day of a year, and each change of the clocks in it. */
const FLOOR_CHECK_DAYS = 400;

/** As `GMT-05:00`. */
function offsetOf(format: Intl.DateTimeFormat, at: number): string {
  return format.formatToParts(at).find(({ type }) => type === 'timeZoneName')?.value ?? '';
}

/** The instants between `from` and `to` at which the clocks of the zone change, to the minute. */
function clockChanges(timezone: string, from: number, to: number): number[] {
  const format = new Intl.DateTimeFormat('en-US', { timeZone: timezone, timeZoneName: 'longOffset' });
  const changes: number[] = [];
  // Every five days: no zone changes there and back in less.
  const step = 5 * 24 * HOUR_MS;
  for (let start = from, before = offsetOf(format, from); start < to; start += step) {
    const after = offsetOf(format, start + step);
    if (after === before) continue;
    let [low, high] = [start, start + step];
    while (high - low > 60_000) {
      const middle = (low + high) / 2;
      if (offsetOf(format, middle) === before) low = middle;
      else high = middle;
    }
    changes.push(high);
    before = after;
  }
  return changes;
}

/**
 * Whether two fires of the schedule are ever closer than `floorSeconds`, and the smallest gap that was found.
 *
 * A schedule has the same times on each of its days. So the gaps are those between the times of a day, the one
 * from the last to the first of the next day if there are two such days in a row, and those around a change of
 * the clocks, where an hour is missing. Only the last are walked fire by fire: to walk them all took 0.4 s for
 * a schedule that runs each hour, in which svc did nothing else (svc-115-05).
 *
 * For 5 and 6 fields. `now` is only for tests.
 */
export function validateScheduleFloor(cron: string, timezone: string, floorSeconds: number, now: Date = new Date()): { ok: boolean; minGapSeconds: number } {
  const tz = timezone || 'UTC';
  const { fields } = CronExpressionParser.parse(cron, { currentDate: now, tz });
  let minGap = FLOOR_CHECK_DAYS * DAY_SECONDS;
  /** Whether that is the end of it. */
  const isBelow = (gap: number): boolean => {
    minGap = Math.min(minGap, gap);
    return gap < floorSeconds;
  };
  const found = () => ({ ok: minGap >= floorSeconds, minGapSeconds: Math.floor(minGap) });

  let first = -1;
  let last = -1;
  for (const hour of fields.hour.values)
    for (const minute of fields.minute.values)
      for (const second of fields.second.values) {
        const time = (hour * 60 + minute) * 60 + second;
        if (last >= 0 && isBelow(time - last)) return found();
        if (first < 0) first = time;
        last = time;
      }

  const daily = CronExpression.fieldsToExpression(CronFieldCollection.from(fields, { second: [0], minute: [0], hour: [0] }), { currentDate: now, tz: 'UTC' });
  const firstDay = daily.next().getTime();
  const until = firstDay + FLOOR_CHECK_DAYS * 24 * HOUR_MS;
  for (let day = firstDay; day < until;) {
    const next = daily.next().getTime();
    if (isBelow((next - day) / 1000 - last + first)) return found();
    // No gap is smaller than that to the very next day.
    if (next - day === 24 * HOUR_MS) break;
    day = next;
  }

  // A schedule has no smaller gap.
  if (minGap === 1) return found();
  for (const change of clockChanges(tz, now.getTime(), until)) {
    const fires = CronExpressionParser.parse(cron, { currentDate: new Date(change - 1.5 * HOUR_MS), tz });
    // From the last fire before to the first behind.
    for (let before = fires.prev().getTime(); before <= change + 1.5 * HOUR_MS;) {
      const next = fires.next().getTime();
      if (isBelow((next - before) / 1000)) return found();
      before = next;
    }
  }
  return found();
}
