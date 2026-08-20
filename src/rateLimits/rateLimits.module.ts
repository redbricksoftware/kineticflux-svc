import { Inject, Module, OnApplicationShutdown } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import type { Redis } from 'ioredis';
import { defaultRedisUrl, makeRedisClient } from '../shared/redisClientFactory.js';
import { SHARED_REDIS_COMMAND_TIMEOUT_MS } from '../shared/shared.constants.js';
import { forceDisconnectClient } from '../shared/redisShutdownGuard.js';
import { ConnectorRateLimit } from '@kineticflux/shared-dto/rateLimits/ConnectorRateLimit.entity';
import { AuthModule } from '../auth/auth.module.js';
import { RATE_LIMITS_REDIS_CLIENT } from './rateLimits.constants.js';
import { RateLimitsController } from './controllers/rateLimits.controller.js';
import { RateLimitsService } from './services/rateLimits.service.js';

/**
 * svc-30-F4: ensure the module-owned ioredis connection is closed on shutdown.
 *
 * SHUTDOWN-DRAIN-HANG: forced, synchronous disconnect — see
 * redisShutdownGuard.ts for why a graceful quit() is not safe here, even on
 * top of the commandTimeout the client also carries (see the factory below).
 */
class RateLimitsRedisShutdown implements OnApplicationShutdown {
  constructor(@Inject(RATE_LIMITS_REDIS_CLIENT) private readonly redis: Redis) {}
  onApplicationShutdown(): void {
    forceDisconnectClient(this.redis, 'RATE_LIMITS_REDIS_CLIENT');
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
      //
      // SHUTDOWN-DRAIN-HANG: this is a COMMAND client (ZADD/ZCARD/pipeline in
      // RateLimitsService, never a blocking or subscribe call) and per
      // redisClientFactory.ts's own rule it was missing the `commandTimeout`
      // that rule requires — without it, every call on this client (not just
      // the shutdown quit()) would hang rather than reject during an outage.
      useFactory: (): Redis =>
        makeRedisClient('RATE_LIMITS_REDIS_CLIENT', defaultRedisUrl(), {
          maxRetriesPerRequest: null,
          lazyConnect: false,
          commandTimeout: SHARED_REDIS_COMMAND_TIMEOUT_MS,
        }),
    },
    RateLimitsRedisShutdown,
  ],
})
export class RateLimitsModule {}
