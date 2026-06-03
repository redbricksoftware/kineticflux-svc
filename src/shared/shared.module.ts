import { Global, Module } from '@nestjs/common';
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
@Global()
@Module({
  providers: [
    {
      provide: SHARED_REDIS_CLIENT,
      useFactory: () =>
        new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379', {
          maxRetriesPerRequest: null,
          lazyConnect: false,
        }),
    },
    RedisLeaderLockService,
    ThrottlerRedisStorage,
  ],
  exports: [SHARED_REDIS_CLIENT, RedisLeaderLockService, ThrottlerRedisStorage],
})
export class SharedModule {}
