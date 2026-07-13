import { Provider } from '@nestjs/common';
import { Redis } from 'ioredis';

/**
 * Program D (virtual MCP servers) — subscribe-mode Redis for the
 * {@link RunTerminalWaiter} hybrid sync bridge.
 *
 * A Redis connection in subscribe mode CANNOT issue any other command, so the
 * subscriber can never share the app's default/BullMQ connections (same reason
 * the run-events pipeline keeps PUBLISH and SUBSCRIBE on separate clients —
 * see `runEvents.module.ts`). Rather than injecting one long-lived shared
 * subscribe connection and multiplexing per-channel listeners across every
 * concurrent `tools/call`, we hand the waiter a FACTORY and let it construct a
 * dedicated, short-lived connection per wait, `quit()`-ing it in a `finally`.
 *
 * Why per-wait dedicated connection (not a shared subscriber):
 *  - Full isolation: two `tools/call`s waiting on the SAME run can't clobber
 *    each other's subscription (a shared connection's `unsubscribe(channel)`
 *    for one wait would tear the channel out from under the other — the DB
 *    poll would still save correctness, but the early-wake hint would silently
 *    break). Dedicated connections make that class of bug structurally
 *    impossible.
 *  - No shared mutable listener state and no EventEmitter max-listeners creep
 *    under concurrency.
 *  - Bounded cost: MCP `tools/call` concurrency is throttled at 60/min/actor,
 *    so the extra connect/quit per wait is negligible.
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
export const MCP_SUBSCRIBE_REDIS_FACTORY = 'MCP_SUBSCRIBE_REDIS_FACTORY';

/** Creates a fresh subscribe-mode Redis connection for a single wait. */
export type McpSubscribeRedisFactory = () => Redis;

export const mcpSubscribeRedisProvider: Provider = {
  provide: MCP_SUBSCRIBE_REDIS_FACTORY,
  useFactory: (): McpSubscribeRedisFactory => {
    return () =>
      new Redis(process.env.STREAM_REDIS_URL ?? process.env.REDIS_URL ?? 'redis://localhost:6379', {
        maxRetriesPerRequest: null,
        lazyConnect: false,
      });
  },
};
