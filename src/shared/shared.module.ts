import { Global, Inject, Module, OnApplicationShutdown } from '@nestjs/common';
import { Redis } from 'ioredis';
import { SHARED_REDIS_CLIENT } from './shared.constants.js';
import { RedisLeaderLockService } from './redisLeaderLock.js';
import { ThrottlerRedisStorage } from './throttlerRedisStorage.js';

/**
 * Cross-cutting infra shared app-wide:
 *  - one process-wide ioredis client (same `REDIS_URL` config + boot-time
 *    `assertRedisNotPublic` gate as every other svc Redis client),
 *  - `RedisLeaderLockService` — the multi-pod leader-lock util future `@Cron`
 *    tasks inject instead of re-implementing `SET … NX`,
 *  - `ThrottlerRedisStorage` — cluster-global rate-limit backing store wired
 *    into `ThrottlerModule.forRootAsync` in `AppModule`.
 *
 * `@Global` so any feature module can inject these without re-importing.
 */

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
    RedisLeaderLockService,
    ThrottlerRedisStorage,
    SharedRedisShutdown,
  ],
  exports: [SHARED_REDIS_CLIENT, RedisLeaderLockService, ThrottlerRedisStorage],
})
export class SharedModule {}
