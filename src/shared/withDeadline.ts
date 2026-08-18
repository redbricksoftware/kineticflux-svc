/**
 * The error a `withDeadline` bound raises when the wrapped promise does not
 * settle in time. Distinguishable from the wrapped call's own errors so callers
 * can classify "the dependency is not answering" separately from "the
 * dependency answered with a failure".
 */
export class DeadlineExceededError extends Error {
  constructor(
    readonly operation: string,
    readonly timeoutMs: number,
  ) {
    super(`${operation} did not complete within ${timeoutMs}ms`);
    this.name = 'DeadlineExceededError';
  }
}

/**
 * Races a promise against a deadline and REJECTS when the deadline wins.
 *
 * The sibling `withTimeout` resolves with a fallback value instead, which suits
 * a caller that has something sensible to return. Use this one where the
 * failure must travel: a hung dependency has to become a throw before an
 * existing catch — and the recovery it drives — can engage at all.
 *
 * A rejection arriving AFTER the deadline (the usual shape when a Redis client
 * finally gives up) is discarded rather than leaked: `Promise.race` attaches
 * its own reject handler to `p` up front and that handler stays attached once
 * the race has settled, so the late rejection counts as handled and never
 * reaches `installProcessGuards`' `unhandledRejection` → `process.exit(1)`.
 * See the same note on `withTimeout`, where RES-SVC-2 verified it against a
 * live probe. No extra `.catch()` mop-up is needed, and adding one would only
 * suggest the opposite is true.
 *
 * NOTE (pre-aborted-signal hazard): setTimeout-based and carries no
 * `AbortSignal`, so the "`Promise.race` ignores an already-aborted signal"
 * hazard does not arise. A caller that later threads a signal through here MUST
 * check `signal.aborted` synchronously before constructing the race.
 */
export async function withDeadline<T>(p: Promise<T>, timeoutMs: number, operation: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DeadlineExceededError(operation, timeoutMs)), timeoutMs);
  });
  try {
    return await Promise.race([p, deadline]);
  } finally {
    clearTimeout(timer);
  }
}
