// Cross-suite isolation for the shared e2e run-events Redis stream.
//
// All e2e suites run in a single jest worker (jest-e2e.json `maxWorkers: 1`) and
// share one Redis namespace. Any suite that boots `AppModule` starts a
// `RunEventsConsumerService` whose XREADGROUP loop drains
// `RUN_EVENTS_STREAM_KEY`. Producer suites (run-cost*, agentRuntime*) `xadd`
// vertex-built events carrying LLM usage; the consumer forwards those to
// token-svc `POST /v1/admin/usage`.
//
// If a usage entry is still on the stream when the NEXT file boots, that file's
// consumer processes it and posts to token-svc. A suite that does not mock that
// path (e.g. budget.e2e) then trips nock's `disableNetConnect()` ->
// `NetConnectNotAllowedError`. Because the token-svc client uses a keepAlive
// http.Agent, that error can surface asynchronously on the pooled socket,
// outside `resolveUsage()`'s awaited try/catch, as an UNHANDLED rejection that
// crashes whichever suite is running ("Test suite failed to run"). It is
// timing-dependent, so it passes locally and flakes in CI.
//
// A global `/v1/admin/usage` nock suppressor is NOT a safe fix: run-cost and
// run-cost-fallback legitimately assert against that exact path, and a
// persistent interceptor would shadow theirs.
//
// Fix: wipe the run-events stream + DLQ before EVERY e2e file boots its app, so
// no consumer can ever inherit a prior suite's usage entries. This generalizes
// the per-suite pre-clean that run-cost.e2e already performs (see its beforeAll)
// to all 53 suites, centrally. Registered as a root-level `beforeAll` via
// jest-e2e.json `setupFilesAfterEnv`, so it runs before each file's
// describe-level `beforeAll` (which is where apps are booted).
//
// Reads keys from env — populated by setup-env.ts, which runs in the earlier
// `setupFiles` phase.
import { Redis } from 'ioredis';
import { deleteTestRunEvents } from './helpers/testRedis.js';

beforeAll(async () => {
  // Bounded connection: give up fast instead of retrying forever if Redis is
  // unreachable (the suite will then fail for its own reasons). An 'error'
  // listener is mandatory — an unhandled ioredis 'error' event throws.
  const redis = new Redis(process.env.REDIS_URL!, {
    lazyConnect: true,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    retryStrategy: () => null,
  });
  redis.on('error', () => {
    /* best-effort cleanup — swallow connection noise */
  });
  try {
    const connected = await redis.connect().then(
      () => true,
      () => false,
    );
    // The usage-retry queue goes with the streams: the retry jobs of run-cost-fallback are
    // delayed and outlive its suite, and the UsageRetryProcessor of a later suite, which is
    // always on, would POST them to a nock-disabled token-svc.
    if (connected) await deleteTestRunEvents(redis, process.env);
  } finally {
    redis.disconnect();
  }
});
