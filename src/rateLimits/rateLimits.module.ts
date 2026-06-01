import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Redis } from 'ioredis';
import { ConnectorRateLimit } from '@kineticflux/shared-dto/rateLimits/ConnectorRateLimit.entity';
import { AuthModule } from '../auth/auth.module.js';
import { RATE_LIMITS_REDIS_CLIENT } from './rateLimits.constants.js';
import { RateLimitsController } from './controllers/rateLimits.controller.js';
import { RateLimitsService } from './services/rateLimits.service.js';

@Module({
  imports: [
    AuthModule,
    TypeOrmModule.forFeature([ConnectorRateLimit], 'read'),
  ],
  controllers: [RateLimitsController],
  providers: [
    RateLimitsService,
    {
      provide: RATE_LIMITS_REDIS_CLIENT,
      useFactory: () =>
        new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379', {
          maxRetriesPerRequest: null,
          lazyConnect: false,
        }),
    },
  ],
})
export class RateLimitsModule {}
