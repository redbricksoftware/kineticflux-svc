/**
 * Parse a positive-integer env var, falling back to `fallback` on missing /
 * non-numeric / sub-`min` values. Shared by the schedule poller (candidate /
 * overlap / poll-interval limits) and the platform run-settings hard floor.
 */
export function posIntEnv(raw: string | undefined, fallback: number, min = 1): number {
  const n = Number(raw);
  return Number.isFinite(n) && n >= min ? Math.floor(n) : fallback;
}
