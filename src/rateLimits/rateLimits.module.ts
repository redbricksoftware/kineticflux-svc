import { Inject, Module, OnApplicationShutdown } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import type { Redis } from 'ioredis';
import { defaultRedisUrl, makeRedisClient } from '../shared/redisClientFactory.js';
import { ConnectorRateLimit } from '@kineticflux/shared-dto/rateLimits/ConnectorRateLimit.entity';
import { AuthModule } from '../auth/auth.module.js';
import { RATE_LIMITS_REDIS_CLIENT } from './rateLimits.constants.js';
import { RateLimitsController } from './controllers/rateLimits.controller.js';
import { RateLimitsService } from './services/rateLimits.service.js';

/** svc-30-F4: ensure the module-owned ioredis connection is closed on shutdown. */
class RateLimitsRedisShutdown implements OnApplicationShutdown {
  constructor(@Inject(RATE_LIMITS_REDIS_CLIENT) private readonly redis: Redis) {}
  async onApplicationShutdown(): Promise<void> {
    try {
      await this.redis.quit();
    } catch {
      /* ignore — process is exiting */
    }
  }
}

@Module({
  imports: [AuthModule, TypeOrmModule.forFeature([ConnectorRateLimit], 'read')],
  controllers: [RateLimitsController],
  providers: [
    RateLimitsService,
    {
      provide: RATE_LIMITS_REDIS_CLIENT,
      // svc-30-F4: the 'error' listener (so a Redis error is never an unhandled
      // EventEmitter event) now comes from the shared factory, sampled.
      useFactory: (): Redis =>
        makeRedisClient('RATE_LIMITS_REDIS_CLIENT', defaultRedisUrl(), {
          maxRetriesPerRequest: null,
          lazyConnect: false,
        }),
    },
    RateLimitsRedisShutdown,
  ],
})
export class RateLimitsModule {}
