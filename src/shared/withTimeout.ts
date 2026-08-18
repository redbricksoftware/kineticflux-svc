/**
 * Races a promise against a setTimeout-based deadline. On timeout, resolves with
 * `onTimeout()` instead of the original promise.
 *
 * Rejection timing (load-bearing, and NOT symmetric — RES-SVC-2 verified it
 * against a live `unhandledRejection` probe after assuming the opposite):
 *  - BEFORE the deadline, `p`'s rejection propagates out of this function, so
 *    callers that want a reject branch append `.catch(...)`.
 *  - AFTER the deadline has already resolved the race, `p`'s rejection is
 *    silently DISCARDED, not leaked. `Promise.race` attaches its own reject
 *    handler to `p.finally(...)` up front and that handler stays attached once
 *    the race settles, so the late rejection is considered handled and never
 *    reaches `process.on('unhandledRejection')`. This is what makes the helper
 *    safe for a caller that intends to SURVIVE the deadline and keep running —
 *    without it, `installProcessGuards` (src/process-guards.ts) would turn the
 *    late failure into `process.exit(1)` seconds after a wait we had decided to
 *    tolerate. `withTimeout.spec.ts` pins this with a validated probe; do not
 *    "simplify" the race away without re-running it.
 *
 * Extracted verbatim from `healthPoller.service.ts` (WS-H / SVC-BUG-228) so both
 * pollers, the queue-health snapshot service, and the platform-health read
 * service share one bound instead of re-implementing it per call site.
 *
 * NOTE (pre-aborted-signal hazard): this helper is setTimeout-based and carries
 * NO `AbortSignal`, so the "`Promise.race` ignores an already-aborted signal"
 * hazard does not arise here. If a caller ever swaps in `AbortSignal.timeout()`,
 * threads `request.signal`, or shares one `AbortController` across a tick, it
 * MUST check `if (signal.aborted) return onTimeout()` synchronously BEFORE
 * constructing the race — a pre-aborted signal is silently ignored by
 * `Promise.race`.
 */
export async function withTimeout<T>(p: Promise<T>, ms: number, onTimeout: () => T): Promise<T> {
  let timer: NodeJS.Timeout;
  const t = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(onTimeout()), ms);
  });
  try {
    return await Promise.race([p.finally(() => clearTimeout(timer!)), t]);
  } finally {
    clearTimeout(timer!);
  }
}
