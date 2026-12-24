// svc/src/platform/queue-health/platformQueueHealth.module.ts
import { Module } from '@nestjs/common';
import { TypeOrmModule, getRepositoryToken } from '@nestjs/typeorm';
import { BullModule, getQueueToken } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import type { Repository } from 'typeorm';
import { Flow, FlowRun, Organization, RoleMembership, RUN_QUEUE_BY_TIER } from '@kineticflux/shared-dto';
import { AuthModule } from '../../auth/auth.module.js';
import { CostModule } from '../../cost/cost.module.js';
import { TokenSvcModule } from '../../token-svc/token-svc.module.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { bullmqQueueShutdownGuardProvider } from '../../shared/bullmqShutdownGuard.js';
import { PlatformAdminGuard } from '../guards/platformAdmin.guard.js';
import { healthRedisProvider, HEALTH_REDIS_TOKEN } from '../health/healthRedis.provider.js';
import { HealthStateService } from '../health/services/healthState.service.js';
import { PlatformQueueHealthController } from './controllers/platformQueueHealth.controller.js';
import { PlatformQueueHealthEventsController } from './controllers/platformQueueHealthEvents.controller.js';
import { QueueMetricsController } from './queueMetrics.controller.js';
import { QueueMetricsService } from './queueMetrics.service.js';
import { QueueDepthProbe } from './probes/queueDepth.probe.js';
import { LiveWorkersProbe } from './probes/liveWorkers.probe.js';
import { WedgedWorkersProbe } from './probes/wedgedWorkers.probe.js';
import { RecentFailuresProbe } from './probes/recentFailures.probe.js';
import { QueueHealthSnapshotService, QUEUE_MAP_TOKEN } from './services/queueHealthSnapshot.service.js';
import { RunEventsModule } from '../../runEvents/runEvents.module.js';
import { QueueHealthStateService } from './services/queueHealthState.service.js';
import { QueueHealthSseBroadcasterService } from './services/queueHealthSseBroadcaster.service.js';
import { QueueHealthPollerService } from './services/queueHealthPoller.service.js';
import { QueueMetricsExporterService } from './queueMetricsExporter.service.js';

const ENTITIES = [FlowRun, Flow, Organization, RoleMembership];

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

@Module({
  imports: [
    AuthModule,
    CostModule,
    RunEventsModule,
    TokenSvcModule,
    TypeOrmModule.forFeature(ENTITIES),
    TypeOrmModule.forFeature(ENTITIES, 'read'),
    BullModule.registerQueue({ name: RUN_QUEUE_BY_TIER.DEFAULT }, { name: RUN_QUEUE_BY_TIER.HIGH }, { name: RUN_QUEUE_BY_TIER.LOW }, { name: 'usage-retry' }),
  ],
  controllers: [PlatformQueueHealthController, PlatformQueueHealthEventsController, QueueMetricsController],
  providers: [
    PlatformAdminGuard,
    healthRedisProvider,
    KFEventEmitterV2,
    QueueHealthStateService,
    QueueHealthSseBroadcasterService,
    {
      provide: QueueDepthProbe,
      useFactory: () => new QueueDepthProbe(envInt('QUEUE_HEALTH_COMPLETED_SCAN_CEILING', 500)),
    },
    {
      provide: LiveWorkersProbe,
      useFactory: (redis: Redis, runs: Repository<FlowRun>) => new LiveWorkersProbe(redis, runs, envInt('QUEUE_HEALTH_WEDGE_THRESHOLD_SECONDS', 120)),
      inject: [HEALTH_REDIS_TOKEN, getRepositoryToken(FlowRun, 'read')],
    },
    WedgedWorkersProbe,
    RecentFailuresProbe,
    {
      provide: QUEUE_MAP_TOKEN,
      useFactory: (q1: Queue, q2: Queue, q3: Queue): Record<string, Queue> => ({ [RUN_QUEUE_BY_TIER.DEFAULT]: q1, [RUN_QUEUE_BY_TIER.HIGH]: q2, [RUN_QUEUE_BY_TIER.LOW]: q3 }),
      inject: [getQueueToken(RUN_QUEUE_BY_TIER.DEFAULT), getQueueToken(RUN_QUEUE_BY_TIER.HIGH), getQueueToken(RUN_QUEUE_BY_TIER.LOW)],
    },
    QueueHealthSnapshotService,
    QueueHealthPollerService,
    QueueMetricsService,
    HealthStateService,
    QueueMetricsExporterService,
    // SHUTDOWN-DRAIN-HANG: closes this module's own queue instances — see bullmqShutdownGuard.ts.
    bullmqQueueShutdownGuardProvider([RUN_QUEUE_BY_TIER.DEFAULT, RUN_QUEUE_BY_TIER.HIGH, RUN_QUEUE_BY_TIER.LOW, 'usage-retry']),
  ],
})
export class PlatformQueueHealthModule {}
