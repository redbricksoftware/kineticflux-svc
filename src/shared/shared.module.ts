import { Global, Inject, Module, OnApplicationShutdown } from '@nestjs/common';
import { Redis } from 'ioredis';
import { SHARED_REDIS_CLIENT } from './shared.constants.js';
import { RedisLeaderLockService } from './redisLeaderLock.js';
import { ThrottlerRedisStorage } from './throttlerRedisStorage.js';
import { FANOUT_PUBLISH_REDIS_CLIENT, FANOUT_SUBSCRIBE_REDIS_CLIENT, fanoutRedisUrl } from './eventing/fanout.constants.js';
import { RedisFanoutBus } from './eventing/redisFanoutBus.service.js';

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
 *
 * `@Global` so any feature module can inject these without re-importing.
 */

/**
 * Both fan-out clients resolve the SAME url (see `fanoutRedisUrl`) — a
 * publisher and subscriber on different instances would fail silently.
 * `RedisFanoutBus.onApplicationShutdown` closes them.
 */
function makeFanoutClient(label: string): Redis {
  const client = new Redis(fanoutRedisUrl(), { maxRetriesPerRequest: null, lazyConnect: false });
  client.on('error', (err: Error) => {
    // eslint-disable-next-line no-console -- no NestJS logger injected at useFactory time (same as SHARED_REDIS_CLIENT above).
    console.warn(`[SharedModule] ${label} error`, err.message);
  });
  return client;
}

/** svc-33-F3: close the shared ioredis client on graceful shutdown. */
class SharedRedisShutdown implements OnApplicationShutdown {
  constructor(@Inject(SHARED_REDIS_CLIENT) private readonly redis: Redis) {}
  async onApplicationShutdown(): Promise<void> {
    try {
      await this.redis.quit();
    } catch {
      /* ignore — process is exiting */
    }
  }
}

@Global()
@Module({
  providers: [
    {
      provide: SHARED_REDIS_CLIENT,
      useFactory: (): Redis => {
        const client = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379', {
          maxRetriesPerRequest: null,
          lazyConnect: false,
        });
        // svc-33-F3: log errors so they never surface as unhandled EventEmitter 'error' events.
        client.on('error', (err: Error) => {
          // eslint-disable-next-line no-console -- no NestJS logger injected at useFactory time (same as RateLimitsModule's identical pattern).
          console.warn('[SharedModule] SHARED_REDIS_CLIENT error', err.message);
        });
        return client;
      },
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
    SharedRedisShutdown,
  ],
  exports: [SHARED_REDIS_CLIENT, RedisFanoutBus, RedisLeaderLockService, ThrottlerRedisStorage],
})
export class SharedModule {}
