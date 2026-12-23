/**
 * RES-SVC-10: the bounds every AWS SDK v3 client in svc opens sockets with.
 *
 * WHY THIS EXISTS AS ONE MODULE. `s3-artifact-store.service.ts` and
 * `payloadOffload.service.ts` were hardened for SVC-PERF-003 by hand-copying an
 * inline `requestHandler` literal; three later clients (the connector
 * `HeadBucket` validation probe, the signed-URL client cache, and the SES
 * mailer) were added afterwards WITHOUT it and inherited smithy's defaults —
 * which impose **no request timeout at all**, so a stalled socket hangs the
 * awaiting caller until OS TCP teardown. A copied literal is exactly the kind of
 * invariant that drifts; naming it once removes the drift.
 *
 * Passing a plain options object as `requestHandler` is accepted by the SDK's
 * `requestHandler` union and constructs the default `NodeHttpHandler` with these
 * bounds internally, so nothing has to import `@smithy/node-http-handler`.
 *
 * MAX ATTEMPTS is the other half, and the reason the timeouts alone were not
 * enough to state a worst case: the SDK's default retry mode already retries up
 * to 3 times with backoff, so a "15s request timeout" was really ~45s plus
 * backoff. Declaring it explicitly makes the worst case computable and pins it
 * against a future SDK default change.
 */

/** Per-attempt TCP connect budget. */
export const AWS_CONNECTION_TIMEOUT_MS = 3_000;

/**
 * Per-attempt budget from the request to the head of the answer. Smithy only logs a
 * warning when it passes, unless `throwOnRequestTimeout` is set: without that a server
 * that takes a request and says nothing holds its caller for ever. (svc-1013-01)
 */
export const AWS_REQUEST_TIMEOUT_MS = 15_000;

/**
 * Total attempts (NOT retries — 1 means "no retry"). At the default 3, the
 * worst case for one call is 3 × (3s + 15s) plus the SDK's backoff ≈ 55s.
 */
export const AWS_MAX_ATTEMPTS = 3;

/**
 * Spread into an AWS SDK client config. Callers that need a different attempt
 * count (an interactive validation probe, say) spread this first and override
 * `maxAttempts` after it.
 */
export const AWS_CLIENT_BOUNDS = {
  requestHandler: { connectionTimeout: AWS_CONNECTION_TIMEOUT_MS, requestTimeout: AWS_REQUEST_TIMEOUT_MS, throwOnRequestTimeout: true },
  maxAttempts: AWS_MAX_ATTEMPTS,
} as const;

/**
 * For one upload, as the second argument of `send`: a limit for all its attempts together,
 * 30 s and one more for each MB, and half of it for each. Large ones may take longer than
 * AWS_REQUEST_TIMEOUT_MS, which would end them.
 */
export function uploadBounds(bytes: number, atMostMs = Number.POSITIVE_INFINITY): { abortSignal: AbortSignal; requestTimeout: number } {
  const ms = Math.ceil(Math.min(30_000 + bytes / 1_000, atMostMs));
  return { abortSignal: AbortSignal.timeout(ms), requestTimeout: Math.ceil(ms / 2) };
}
