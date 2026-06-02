import nock, { Scope } from 'nock';

const BASE = process.env.TOKEN_SVC_BASE_URL ?? 'http://token-svc.test';
const ADMIN_KEY = process.env.TOKEN_SVC_ADMIN_KEY ?? 'admin-test-key';

export function tokenSvcAdminNock(): Scope {
  return nock(BASE).matchHeader('x-admin-key', ADMIN_KEY);
}

export function tokenSvcOrgNock(orgKey: string): Scope {
  return nock(BASE).matchHeader('authorization', `Bearer ${orgKey}`);
}

/** Convenience: silence net-connect for the test process; call in beforeAll. */
export function disableUpstreamNet(): void {
  nock.disableNetConnect();
  nock.enableNetConnect((host) => host.includes('127.0.0.1') || host.includes('localhost'));
}

/**
 * Persistent catch-all for the two fire-and-forget metering endpoints. Any
 * suite that boots `AppModule` runs three background paths that POST here on
 * their own schedule, outside a test body's awaited control:
 *   - `RunEventsConsumerService` read loop (a cross-suite-leaked stream entry),
 *   - `UsageRetryReconciler.onApplicationBootstrap` (a leaked DB orphan row,
 *     re-enqueued with a 5s delay), and
 *   - `UsageRetryProcessor` (a leaked `usage-retry` BullMQ job).
 * Under `disableUpstreamNet()` such a stray POST becomes an async
 * `NetConnectNotAllowedError` on the keepAlive socket — an UNHANDLED rejection
 * that crashes whichever suite is running (timing-dependent: green locally,
 * flaky in CI). Returning 200 keeps the awaited `recordUsage*Admin` promise
 * resolved so nothing throws. `.persist()` so one install absorbs repeats.
 *
 * Install ONLY in suites that boot AppModule but never assert `/v1/admin/usage`
 * (e.g. budget.e2e). A GLOBAL install is unsafe: run-cost* legitimately assert
 * against this exact path and a persistent interceptor would shadow theirs.
 * Re-arm in `beforeEach` if the suite's `afterEach` calls `nock.cleanAll()`.
 */
export function tokenSvcMeteringCatchAll(): void {
  nock(BASE).persist().post('/v1/admin/usage').reply(200, { id: 'e2e-stray-usage', replayed: false, costCents: '0', costUsd: '$0.00' });
  nock(BASE).persist().post('/v1/admin/connector-usage').reply(200, { id: 'e2e-stray-connector-usage', replayed: false, skipped: true });
}
