import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Redis } from 'ioredis';
import { ConnectorRateLimit } from '@kineticflux/shared-dto/dist/rateLimits/ConnectorRateLimit.entity';
import { AuthModule } from '../auth/auth.module';
import { RateLimitsController } from './controllers/rateLimits.controller';
import { RateLimitsService } from './services/rateLimits.service';
import { SvcRedisRateLimiter, SVC_REDIS_CLIENT } from './services/svcRedisRateLimiter';

/**
 * Feature module for rate-limit instrumentation (Phase 1 — read/catalog only).
 *
 * Entity registration:
 *  - `TypeOrmModule.forFeature([ConnectorRateLimit])` registers the entity for
 *    the default (write) connection — required even though v1 makes no writes,
 *    to satisfy the project rule: "Register entities in BOTH app.module.ts AND
 *    the feature module's forFeature(...)".
 *  - `TypeOrmModule.forFeature([ConnectorRateLimit], 'read')` registers it for
 *    the read-replica connection used by `RateLimitsService`.
 *
 * Redis:
 *  - Same pattern as `RunEventsModule` — a dedicated ioredis client is
 *    constructed per module and injected via the `SVC_REDIS_CLIENT` token.
 *    `maxRetriesPerRequest: null` is required for BullMQ-shared connections.
 *
 * Spec: meta/docs/superpowers/specs/2026-05-08-rate-limit-instrumentation-design.md §11
 */
@Module({
  imports: [
    AuthModule,
    TypeOrmModule.forFeature([ConnectorRateLimit]),
    TypeOrmModule.forFeature([ConnectorRateLimit], 'read'),
  ],
  controllers: [RateLimitsController],
  providers: [
    RateLimitsService,
    SvcRedisRateLimiter,
    {
      provide: SVC_REDIS_CLIENT,
      useFactory: () =>
        new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379', {
          maxRetriesPerRequest: null,
        }),
    },
  ],
  exports: [RateLimitsService],
})
export class RateLimitsModule {}
