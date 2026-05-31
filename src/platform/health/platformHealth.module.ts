// svc/src/platform/health/platformHealth.module.ts
import { hostname } from 'node:os';
import { Module } from '@nestjs/common';
import { Redis } from 'ioredis';
import { ScheduleModule } from '@nestjs/schedule';
import { TypeOrmModule } from '@nestjs/typeorm';
import { PlatformHealthTransition } from '@kineticflux/shared-dto/platform/platformHealthTransition.entity';
import { RoleMembership } from '@kineticflux/shared-dto';
import { AuthModule } from '../../auth/auth.module.js';
import { PlatformAdminGuard } from '../guards/platformAdmin.guard.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { healthRedisProvider } from './healthRedis.provider.js';
import { PlatformHealthController } from './controllers/platformHealth.controller.js';
import { HealthPollerService } from './services/healthPoller.service.js';
import { HealthRetentionPruneCron } from './services/healthRetentionPrune.cron.js';
import { HealthSseBroadcasterService } from './services/healthSseBroadcaster.service.js';
import { HealthStateService } from './services/healthState.service.js';
import { HealthTransitionWriterService } from './services/healthTransitionWriter.service.js';
import { PlatformHealthReadService } from './services/platformHealthRead.service.js';
import { HealthProbeRegistry } from './probes/healthProbeRegistry.js';
import { EvalSvcProbe } from './probes/evalSvc.probe.js';
import { PostgresPrimaryProbe } from './probes/postgresPrimary.probe.js';
import { PostgresReplicaProbe } from './probes/postgresReplica.probe.js';
import { REDIS_SVC_PROBE_TOKEN, RedisSvcProbe } from './probes/redisSvc.probe.js';
import { RedisHealthProbe } from './probes/redisHealth.probe.js';
import { RunnerPoolProbe } from './probes/runnerPool.probe.js';
import { SvcProbe } from './probes/svc.probe.js';
import { TokenSvcDbProbe } from './probes/tokenSvcDb.probe.js';
import { TokenSvcProbe } from './probes/tokenSvc.probe.js';
import { VaultProbe } from './probes/vault.probe.js';

const ENTITIES = [PlatformHealthTransition, RoleMembership];

@Module({
  imports: [AuthModule, ScheduleModule.forRoot(), TypeOrmModule.forFeature(ENTITIES), TypeOrmModule.forFeature(ENTITIES, 'read')],
  controllers: [PlatformHealthController],
  providers: [
    PlatformAdminGuard,
    healthRedisProvider,
    KFEventEmitterV2,
    HealthSseBroadcasterService,
    HealthStateService,
    HealthTransitionWriterService,
    PlatformHealthReadService,
    HealthRetentionPruneCron,
    // probes
    SvcProbe,
    RunnerPoolProbe,
    TokenSvcProbe,
    EvalSvcProbe,
    VaultProbe,
    PostgresPrimaryProbe,
    PostgresReplicaProbe,
    RedisSvcProbe,
    RedisHealthProbe,
    TokenSvcDbProbe,
    {
      provide: REDIS_SVC_PROBE_TOKEN,
      useFactory: () => new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379', { maxRetriesPerRequest: null, lazyConnect: false }),
    },
    {
      provide: HealthProbeRegistry,
      useFactory: (svc: SvcProbe, runner: RunnerPoolProbe, token: TokenSvcProbe, evalSvc: EvalSvcProbe, vault: VaultProbe, pgP: PostgresPrimaryProbe, pgR: PostgresReplicaProbe, rSvc: RedisSvcProbe, rH: RedisHealthProbe, tDb: TokenSvcDbProbe) =>
        new HealthProbeRegistry([svc, runner, token, evalSvc, vault, pgP, pgR, rSvc, rH, tDb]),
      inject: [SvcProbe, RunnerPoolProbe, TokenSvcProbe, EvalSvcProbe, VaultProbe, PostgresPrimaryProbe, PostgresReplicaProbe, RedisSvcProbe, RedisHealthProbe, TokenSvcDbProbe],
    },
    HealthPollerService,
    { provide: 'HEALTH_POLLER_POD_ID', useValue: `${hostname()}-${process.pid}-${Date.now()}` },
  ],
})
export class PlatformHealthModule {}
