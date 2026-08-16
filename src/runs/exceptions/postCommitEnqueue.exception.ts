/**
 * Thrown by {@link RunsEnqueueService.enqueue} when the FlowRun row is DURABLY
 * COMMITTED but the POST-commit queue hand-off (`enqueueRun` → `queue.add` /
 * `pg_notify`) fails — a Redis blip or restart race AFTER the transaction has
 * already committed the run row.
 *
 * It carries `flowRunId` so a caller holding a dedup / idempotency claim can tell
 * this apart from a PRE-commit failure (validation, budget gate, the transaction
 * itself). The distinction is load-bearing for the Slack webhook ingress
 * (slack-1):
 *
 *  - PRE-commit failure → the run was NEVER created → RELEASE the claim so the
 *    vendor's retry can re-claim and create it.
 *  - POST-commit failure (this error) → the run EXISTS and the boot-time
 *    reconciler (`RunsReconcilerService.reconcileStaleQueuedRuns`) is the
 *    guaranteed backstop that re-enqueues it → do NOT release the claim; CONFIRM
 *    it. Releasing here would let a delivery RETRY create a SECOND run for the
 *    same event while the reconciler independently re-runs the first — the exact
 *    double-execution / double-LLM-spend the claim machinery exists to prevent.
 *
 * Deliberately NOT an `HttpException`: left unhandled it maps to a 500 via Nest's
 * default exception filter, exactly as the raw post-commit error did before this
 * type existed — so callers that do NOT special-case it (the interactive
 * editor / Assist / MCP-dispatch paths) keep surfacing a retryable 5xx unchanged.
 */
export class PostCommitEnqueueError extends Error {
  constructor(
    readonly flowRunId: string,
    cause: Error,
  ) {
    super(`Run ${flowRunId} committed but post-commit enqueue failed: ${cause.message}`, { cause });
    this.name = 'PostCommitEnqueueError';
  }
}
