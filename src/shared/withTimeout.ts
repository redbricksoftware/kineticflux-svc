/**
 * Races a promise against a setTimeout-based deadline. On timeout, resolves with
 * `onTimeout()` instead of the original promise; the original promise's own
 * rejection still propagates (callers append `.catch(...)` for the reject branch).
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
