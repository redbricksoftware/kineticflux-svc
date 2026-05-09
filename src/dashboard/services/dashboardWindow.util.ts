import { TimeRangeENUM } from '@kineticflux/shared-dto';

/**
 * Resolved time-window for a dashboard query — derived from `TimeRangeENUM`.
 *
 * `bucketSeconds` is what we pass to Postgres `date_bin('<interval>', ...)`
 * and is also returned to the client via `DashboardThroughputDTO.bucketSizeSeconds`.
 */
export interface DashboardWindow {
  windowStart: Date;
  windowEnd: Date;
  /** Equal-length window immediately preceding `windowStart`. */
  prevWindowStart: Date;
  prevWindowEnd: Date;
  bucketSeconds: number;
  /** Postgres interval literal matching `bucketSeconds` (e.g. "5 minutes"). */
  bucketInterval: string;
}

const ONE_MINUTE_MS = 60 * 1000;
const ONE_HOUR_MS = 60 * ONE_MINUTE_MS;
const ONE_DAY_MS = 24 * ONE_HOUR_MS;

/**
 * Map of `TimeRangeENUM` to its (windowMs, bucketSeconds, bucketInterval).
 * `bucketSeconds` is chosen so each window produces a sensible number of
 * buckets for the throughput chart (12 to ~288 ticks).
 */
const RANGE_DEFS: Record<TimeRangeENUM, { windowMs: number; bucketSeconds: number; bucketInterval: string }> = {
  [TimeRangeENUM.LAST_1H]: { windowMs: ONE_HOUR_MS, bucketSeconds: 5 * 60, bucketInterval: '5 minutes' },
  [TimeRangeENUM.LAST_24H]: { windowMs: 24 * ONE_HOUR_MS, bucketSeconds: 60 * 60, bucketInterval: '1 hour' },
  [TimeRangeENUM.LAST_7D]: { windowMs: 7 * ONE_DAY_MS, bucketSeconds: 6 * 60 * 60, bucketInterval: '6 hours' },
  [TimeRangeENUM.LAST_30D]: { windowMs: 30 * ONE_DAY_MS, bucketSeconds: 24 * 60 * 60, bucketInterval: '1 day' },
};

/**
 * Resolve `TimeRangeENUM` to the (current, previous) windows + bucket sizing.
 * `now` is injectable for deterministic tests; defaults to `new Date()`.
 */
export function resolveDashboardWindow(range: TimeRangeENUM, now: Date = new Date()): DashboardWindow {
  const def = RANGE_DEFS[range];
  if (!def) {
    // Defensive — class-validator should reject invalid enums upstream, but a
    // missing entry would silently return NaN windows otherwise.
    throw new Error(`Unknown TimeRangeENUM: ${range}`);
  }
  const windowEnd = now;
  const windowStart = new Date(windowEnd.getTime() - def.windowMs);
  const prevWindowEnd = windowStart;
  const prevWindowStart = new Date(prevWindowEnd.getTime() - def.windowMs);
  return {
    windowStart,
    windowEnd,
    prevWindowStart,
    prevWindowEnd,
    bucketSeconds: def.bucketSeconds,
    bucketInterval: def.bucketInterval,
  };
}
