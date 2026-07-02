import { Inject, Module, OnApplicationShutdown } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Redis } from 'ioredis';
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
      useFactory: (): Redis => {
        const client = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379', {
          maxRetriesPerRequest: null,
          lazyConnect: false,
        });
        // svc-30-F4: log Redis errors so they never surface as unhandled EventEmitter 'error'.
        client.on('error', (err: Error) => {
          // Use console as the module has no NestJS logger injected at factory time.
          // eslint-disable-next-line no-console -- see comment above: no logger injected at useFactory time.
          console.warn('[RateLimitsModule] Redis client error', err.message);
        });
        return client;
      },
    },
    RateLimitsRedisShutdown,
  ],
})
export class RateLimitsModule {}
