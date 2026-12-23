/**
 * The time of this process that a check takes: the best of up to five, because other work on the
 * machine slows it down too. A check that is not linear is over the limit each time.
 */
export function cpuSeconds(check: () => unknown, limit: number): number {
  let best = Infinity;
  for (let i = 0; i < 5 && best >= limit; i++) {
    const start = process.cpuUsage();
    check();
    best = Math.min(best, process.cpuUsage(start).user / 1e6);
  }
  return best;
}
