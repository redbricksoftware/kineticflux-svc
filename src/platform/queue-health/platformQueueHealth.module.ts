// svc/src/platform/queue-health/platformQueueHealth.module.ts
import { hostname } from 'os';
import { Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { TypeOrmModule, getRepositoryToken } from '@nestjs/typeorm';
import { BullModule, getQueueToken } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import type Redis from 'ioredis';
import type { Repository } from 'typeorm';
import { Flow, FlowRun, Organization, RoleMembership } from '@kineticflux/shared-dto';
import { AuthModule } from '../../auth/auth.module';
import { KFEventEmitterV2 } from '../../shared/events/ibEventEmitterV2.service';
import { PlatformAdminGuard } from '../guards/platformAdmin.guard';
import { healthRedisProvider, HEALTH_REDIS_TOKEN } from '../health/healthRedis.provider';
import { PlatformQueueHealthController } from './controllers/platformQueueHealth.controller';
import { PlatformQueueHealthEventsController } from './controllers/platformQueueHealthEvents.controller';
import { QueueMetricsController } from './queueMetrics.controller';
import { QueueMetricsService } from './queueMetrics.service';
import { QueueDepthProbe } from './probes/queueDepth.probe';
import { LiveWorkersProbe } from './probes/liveWorkers.probe';
import { WedgedWorkersProbe } from './probes/wedgedWorkers.probe';
import { RecentFailuresProbe } from './probes/recentFailures.probe';
import { QueueHealthSnapshotService, QUEUE_MAP_TOKEN } from './services/queueHealthSnapshot.service';
import { QueueHealthStateService } from './services/queueHealthState.service';
import { QueueHealthSseBroadcasterService } from './services/queueHealthSseBroadcaster.service';
import { QueueHealthPollerService } from './services/queueHealthPoller.service';
import { QueueMetricsExporterService } from './queueMetricsExporter.service';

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
    ScheduleModule.forRoot(),
    TypeOrmModule.forFeature(ENTITIES),
    TypeOrmModule.forFeature(ENTITIES, 'read'),
    BullModule.registerQueue({ name: 'runs-default' }, { name: 'runs-high' }, { name: 'runs-low' }, { name: 'usage-retry' }),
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
      useFactory: (redis: Redis, runs: Repository<FlowRun>) =>
        new LiveWorkersProbe(redis, runs, envInt('QUEUE_HEALTH_WEDGE_THRESHOLD_SECONDS', 120)),
      inject: [HEALTH_REDIS_TOKEN, getRepositoryToken(FlowRun, 'read')],
    },
    WedgedWorkersProbe,
    RecentFailuresProbe,
    {
      provide: QUEUE_MAP_TOKEN,
      useFactory: (q1: Queue, q2: Queue, q3: Queue): Record<string, Queue> => ({ 'runs-default': q1, 'runs-high': q2, 'runs-low': q3 }),
      inject: [getQueueToken('runs-default'), getQueueToken('runs-high'), getQueueToken('runs-low')],
    },
    QueueHealthSnapshotService,
    QueueHealthPollerService,
    QueueMetricsService,
    QueueMetricsExporterService,
    { provide: 'QUEUE_HEALTH_POLLER_POD_ID', useValue: `${hostname()}-${process.pid}-${Date.now()}` },
  ],
})
export class PlatformQueueHealthModule {}
