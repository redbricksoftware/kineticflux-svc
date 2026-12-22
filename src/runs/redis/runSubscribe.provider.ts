import { Provider } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { makeRedisClient, streamRedisUrl, WITHOUT_COMMAND_TIMEOUT } from '../../shared/redisClientFactory.js';

/**
 * Subscribe-mode Redis for the {@link RunTerminalWaiter} hybrid sync bridge —
 * the shared primitive behind every synchronous svc route that blocks on an
 * asynchronously-executed run. Two callers today: the virtual-MCP-server
 * `tools/call` dispatcher (program D) and the editor's single-vertex test-run
 * endpoint (`VertexRunService`).
 *
 * A Redis connection in subscribe mode CANNOT issue any other command, so the
 * subscriber can never share the app's default/BullMQ connections (same reason
 * the run-events pipeline keeps PUBLISH and SUBSCRIBE on separate clients —
 * see `runEvents.module.ts`). Rather than injecting one long-lived shared
 * subscribe connection and multiplexing per-channel listeners across every
 * concurrent wait, we hand the waiter a FACTORY and let it construct a
 * dedicated, short-lived connection per wait, tearing it down in a `finally`.
 *
 * Why per-wait dedicated connection (not a shared subscriber):
 *  - Full isolation: two waits on the SAME run can't clobber each other's
 *    subscription (a shared connection's `unsubscribe(channel)` for one wait
 *    would tear the channel out from under the other — the DB poll would still
 *    save correctness, but the early-wake hint would silently break).
 *    Dedicated connections make that class of bug structurally impossible.
 *  - No shared mutable listener state and no EventEmitter max-listeners creep
 *    under concurrency.
 *  - Bounded cost: both callers are rate-limited (MCP `tools/call` at
 *    60/min/actor, vertex runs behind the per-org run-enqueue token bucket), so
 *    the extra connect/teardown per wait is negligible.
 *
 * Construction MIRRORS the run-events PUBLISH client (`PUBLISH_REDIS_CLIENT` in
 * `runEvents.module.ts`) EXACTLY, because our subscriber must land on the same
 * Redis instance the `StreamToPubSubBridge` publishes `kf:run:<runId>` to. That
 * client resolves `STREAM_REDIS_URL ?? REDIS_URL ?? 'redis://localhost:6379'`
 * (dedicated run-events Redis when configured, else the single shared Redis).
 * If we used `REDIS_URL` alone, a deployment with a dedicated `STREAM_REDIS_URL`
 * would place publisher and subscriber on different instances and the wake hint
 * would never arrive (correctness would still hold via the DB poll, but every
 * wait would eat the full poll latency). `maxRetriesPerRequest: null` +
 * `lazyConnect: false` also match that client.
 */
export const RUN_SUBSCRIBE_REDIS_FACTORY = 'RUN_SUBSCRIBE_REDIS_FACTORY';

/** Creates a fresh subscribe-mode Redis connection for a single wait. */
export type RunSubscribeRedisFactory = () => Redis;

export const runSubscribeRedisProvider: Provider = {
  provide: RUN_SUBSCRIBE_REDIS_FACTORY,
  useFactory: (): RunSubscribeRedisFactory => {
    return () =>
      makeRedisClient('RUN_SUBSCRIBE_REDIS', streamRedisUrl(), {
        ...WITHOUT_COMMAND_TIMEOUT,
        maxRetriesPerRequest: null,
        lazyConnect: false,
      });
  },
};
