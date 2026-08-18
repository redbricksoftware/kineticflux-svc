import { Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { TypeOrmModule } from '@nestjs/typeorm';
import { defaultRedisUrl, makeRedisClient } from '../shared/redisClientFactory.js';
import { FlowRun, FlowRunVertexResult, RoleMembership } from '@kineticflux/shared-dto';
import { AuthModule } from '../auth/auth.module.js';
import { TokenSvcModule } from '../token-svc/token-svc.module.js';
import { PlatformSettingsModule } from '../platform-settings/platform-settings.module.js';
import { PlatformAdminGuard } from '../platform/guards/platformAdmin.guard.js';
import { FlowRunVertexResultsController } from './controllers/flowRunVertexResults.controller.js';
import { PlatformDroppedUsageController } from './controllers/platformDroppedUsage.controller.js';
import { VertexPayloadsInternalController } from './controllers/vertexPayloads-internal.controller.js';
import { DroppedLlmUsageRecord } from './entities/droppedLlmUsageRecord.entity.js';
import { DroppedLlmUsageService } from './services/droppedLlmUsage.service.js';
import { FlowRunVertexResultService } from './services/flowRunVertexResult.service.js';
import { FlowRunVertexResultPruneSchedule, VERTEX_RESULT_PRUNE_REDIS_TOKEN, VERTEX_RESULT_RETENTION_DAYS_TOKEN, clampRetentionDays } from './services/flowRunVertexResultPrune.schedule.js';
import { UsageEventRetrySchedule } from './services/usage-event-retry.schedule.js';
import { VertexPayloadPurgeSchedule, VERTEX_PAYLOAD_PURGE_REDIS_TOKEN } from './services/vertexPayloadPurge.schedule.js';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service.js';

// RoleMembership is needed here (both forFeature arms) because
// PlatformAdminGuard injects its 'read' repository — the same wiring as
// platformCostUsageRollup.module.ts.
const ENTITIES = [FlowRunVertexResult, FlowRun, DroppedLlmUsageRecord, RoleMembership];

@Module({
  imports: [AuthModule, TokenSvcModule, PlatformSettingsModule, ScheduleModule.forRoot(), TypeOrmModule.forFeature(ENTITIES), TypeOrmModule.forFeature(ENTITIES, 'read')],
  controllers: [FlowRunVertexResultsController, VertexPayloadsInternalController, PlatformDroppedUsageController],
  providers: [
    KFEventEmitterV2,
    PlatformAdminGuard,
    DroppedLlmUsageService,
    FlowRunVertexResultService,
    FlowRunVertexResultPruneSchedule,
    UsageEventRetrySchedule,
    VertexPayloadPurgeSchedule,
    {
      provide: VERTEX_RESULT_RETENTION_DAYS_TOKEN,
      useFactory: () => clampRetentionDays(process.env.VERTEX_RESULT_RETENTION_DAYS),
    },
    {
      // Dedicated Redis client for the prune cron's SETNX lock — the
      // RunEvents redis client is kept independent to avoid lifecycle
      // coupling.
      provide: VERTEX_RESULT_PRUNE_REDIS_TOKEN,
      useFactory: () => makeRedisClient('VERTEX_RESULT_PRUNE_REDIS', defaultRedisUrl(), { maxRetriesPerRequest: null }),
    },
    {
      // Dedicated Redis client for the payload purge cron's SETNX lock —
      // kept independent of the prune client to avoid lifecycle coupling
      // between the two cron schedules.
      provide: VERTEX_PAYLOAD_PURGE_REDIS_TOKEN,
      useFactory: () => makeRedisClient('VERTEX_PAYLOAD_PURGE_REDIS', defaultRedisUrl(), { maxRetriesPerRequest: null }),
    },
  ],
  exports: [FlowRunVertexResultService, DroppedLlmUsageService],
})
export class FlowRunVertexResultsModule {}
