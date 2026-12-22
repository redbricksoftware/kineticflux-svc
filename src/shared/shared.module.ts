import { type BeforeApplicationShutdown, Global, Inject, Module, type OnApplicationShutdown } from '@nestjs/common';
import { Redis } from 'ioredis';
import { SHARED_REDIS_CLIENT, SHARED_REDIS_COMMAND_TIMEOUT_MS } from './shared.constants.js';
import { RedisLeaderLockService } from './redisLeaderLock.js';
import { ThrottlerRedisStorage } from './throttlerRedisStorage.js';
import { FANOUT_PUBLISH_REDIS_CLIENT, FANOUT_SUBSCRIBE_REDIS_CLIENT, fanoutRedisUrl } from './eventing/fanout.constants.js';
import { RedisFanoutBus } from './eventing/redisFanoutBus.service.js';
import { SseSlotAccountingService } from './sse/sseSlotAccounting.service.js';
import { defaultRedisUrl, makeRedisClient } from './redisClientFactory.js';
import { forceDisconnectClient, isRedisReady } from './redisShutdownGuard.js';
import { ShutdownCoordinator } from './shutdownCoordinator.js';
import { HttpDrainGuard } from './httpDrainGuard.js';

/**
 * Cross-cutting infra shared app-wide:
 *  - one process-wide ioredis client (same `REDIS_URL` config + boot-time
 *    `assertRedisNotPublic` gate as every other svc Redis client),
 *  - `RedisLeaderLockService` — the multi-pod leader-lock util future `@Cron`
 *    tasks inject instead of re-implementing `SET … NX`,
 *  - `ThrottlerRedisStorage` — cluster-global rate-limit backing store wired
 *    into `ThrottlerModule.forRootAsync` in `AppModule`,
 *  - `RedisFanoutBus` + its two dedicated connections — the cross-replica
 *    primitive EVERY new live-push surface is expected to use instead of
 *    calling a process-local `Subject`/`Map` directly (ADR 2026-08-02 §3/§7).
 *    A local sink alone silently drops ~(N−1)/N of frames at N replicas.
 *  - `SseSlotAccountingService` — the cluster-global counterpart for the same
 *    surfaces' CONNECTION CAPS (ADR §2.3 / B3). A per-pod counter makes the
 *    effective cap N × the configured value; every new capped SSE surface is
 *    expected to use this instead of a local `Map<scope, number>`.
 *
 * `@Global` so any feature module can inject these without re-importing.
 */

/**
 * Both fan-out clients resolve the SAME url (see `fanoutRedisUrl`) — a
 * publisher and subscriber on different instances would fail silently.
 * `RedisFanoutBus.onApplicationShutdown` closes them.
 */
function makeFanoutClient(label: string): Redis {
  // NO commandTimeout: the subscribe-side client sits in subscribe mode, where a
  // deadline would cut a call that is behaving correctly.
  return makeRedisClient(label, fanoutRedisUrl(), { maxRetriesPerRequest: null, lazyConnect: false });
}

/**
 * Builds `SHARED_REDIS_CLIENT`. Exported so its configuration can be asserted
 * directly (`shared.module.spec.ts`) rather than through the whole module.
 *
 * `commandTimeout` is what makes a command REJECT instead of parking in the
 * offline queue forever while Redis is unreachable — see
 * `SHARED_REDIS_COMMAND_TIMEOUT_MS`. Every consumer of this client issues only
 * non-blocking commands (SET NX / GET / EVAL / MULTI / ZADD / ZRANGEBYSCORE /
 * ZREM), so the deadline can never cut a legitimately long-running call.
 */
export function createSharedRedisClient(): Redis {
  // svc-33-F3: the 'error' listener comes from the shared factory, so a Redis
  // error never surfaces as an unhandled EventEmitter 'error' event.
  return makeRedisClient('SHARED_REDIS_CLIENT', defaultRedisUrl(), {
    maxRetriesPerRequest: null,
    lazyConnect: false,
    commandTimeout: SHARED_REDIS_COMMAND_TIMEOUT_MS,
  });
}

/**
 * svc-33-F3: close the shared ioredis client on graceful shutdown.
 *
 * SHUTDOWN-DRAIN-HANG: forced disconnect — see `redisShutdownGuard.ts` for why
 * not `quit()`. During an outage it happens a phase EARLY: later hooks still
 * issue commands on this client (the pollers release their leader locks), and
 * each would otherwise wait out `commandTimeout`, one module after another.
 */
class SharedRedisShutdown implements BeforeApplicationShutdown, OnApplicationShutdown {
  constructor(@Inject(SHARED_REDIS_CLIENT) private readonly redis: Redis) {}
  beforeApplicationShutdown(): void {
    if (!isRedisReady(this.redis)) forceDisconnectClient(this.redis, 'SHARED_REDIS_CLIENT');
  }
  onApplicationShutdown(): void {
    forceDisconnectClient(this.redis, 'SHARED_REDIS_CLIENT');
  }
}

@Global()
@Module({
  providers: [
    {
      provide: SHARED_REDIS_CLIENT,
      useFactory: createSharedRedisClient,
    },
    {
      provide: FANOUT_PUBLISH_REDIS_CLIENT,
      useFactory: (): Redis => makeFanoutClient('FANOUT_PUBLISH_REDIS_CLIENT'),
    },
    {
      // Subscribe-mode client: cannot issue any other command, so it can never
      // be SHARED_REDIS_CLIENT. One per pod, multiplexed by RedisFanoutBus.
      provide: FANOUT_SUBSCRIBE_REDIS_CLIENT,
      useFactory: (): Redis => makeFanoutClient('FANOUT_SUBSCRIBE_REDIS_CLIENT'),
    },
    RedisFanoutBus,
    RedisLeaderLockService,
    ThrottlerRedisStorage,
    // Rides SHARED_REDIS_CLIENT rather than opening a connection of its own:
    // its commands are short ZSET writes on the same command-mode client that
    // already backs the throttler and the leader lock.
    SseSlotAccountingService,
    SharedRedisShutdown,
    // SHUTDOWN-DRAIN-HANG: one shared deadline for every queue, worker and
    // stream consumer in the app — see shutdownCoordinator.ts.
    ShutdownCoordinator,
    HttpDrainGuard,
  ],
  exports: [SHARED_REDIS_CLIENT, RedisFanoutBus, RedisLeaderLockService, ThrottlerRedisStorage, SseSlotAccountingService, ShutdownCoordinator],
})
export class SharedModule {}
