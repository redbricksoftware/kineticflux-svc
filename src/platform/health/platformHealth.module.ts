// svc/src/platform/health/platformHealth.module.ts
import { hostname } from 'os';
import { Module } from '@nestjs/common';
import Redis from 'ioredis';
import { ScheduleModule } from '@nestjs/schedule';
import { TypeOrmModule } from '@nestjs/typeorm';
import { PlatformHealthTransition } from '@kineticflux/shared-dto/dist/platform/platformHealthTransition.entity';
import { RoleMembership } from '@kineticflux/shared-dto';
import { AuthModule } from '../../auth/auth.module';
import { PlatformAdminGuard } from '../guards/platformAdmin.guard';
import { KFEventEmitterV2 } from '../../shared/events/ibEventEmitterV2.service';
import { healthRedisProvider } from './healthRedis.provider';
import { PlatformHealthController } from './controllers/platformHealth.controller';
import { HealthPollerService } from './services/healthPoller.service';
import { HealthRetentionPruneCron } from './services/healthRetentionPrune.cron';
import { HealthSseBroadcasterService } from './services/healthSseBroadcaster.service';
import { HealthStateService } from './services/healthState.service';
import { HealthTransitionWriterService } from './services/healthTransitionWriter.service';
import { PlatformHealthReadService } from './services/platformHealthRead.service';
import { HealthProbeRegistry } from './probes/healthProbeRegistry';
import { EvalSvcProbe } from './probes/evalSvc.probe';
import { PostgresPrimaryProbe } from './probes/postgresPrimary.probe';
import { PostgresReplicaProbe } from './probes/postgresReplica.probe';
import { REDIS_SVC_PROBE_TOKEN, RedisSvcProbe } from './probes/redisSvc.probe';
import { RedisHealthProbe } from './probes/redisHealth.probe';
import { RunnerPoolProbe } from './probes/runnerPool.probe';
import { SvcProbe } from './probes/svc.probe';
import { TokenSvcDbProbe } from './probes/tokenSvcDb.probe';
import { TokenSvcProbe } from './probes/tokenSvc.probe';
import { VaultProbe } from './probes/vault.probe';

const ENTITIES = [PlatformHealthTransition, RoleMembership];

@Module({
  imports: [
    AuthModule,
    ScheduleModule.forRoot(),
    TypeOrmModule.forFeature(ENTITIES),
    TypeOrmModule.forFeature(ENTITIES, 'read'),
  ],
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
    SvcProbe, RunnerPoolProbe, TokenSvcProbe, EvalSvcProbe, VaultProbe,
    PostgresPrimaryProbe, PostgresReplicaProbe, RedisSvcProbe, RedisHealthProbe, TokenSvcDbProbe,
    {
      provide: REDIS_SVC_PROBE_TOKEN,
      useFactory: () => new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379', { maxRetriesPerRequest: null, lazyConnect: false }),
    },
    {
      provide: HealthProbeRegistry,
      useFactory: (
        svc: SvcProbe, runner: RunnerPoolProbe, token: TokenSvcProbe, evalSvc: EvalSvcProbe, vault: VaultProbe,
        pgP: PostgresPrimaryProbe, pgR: PostgresReplicaProbe, rSvc: RedisSvcProbe, rH: RedisHealthProbe, tDb: TokenSvcDbProbe,
      ) => new HealthProbeRegistry([svc, runner, token, evalSvc, vault, pgP, pgR, rSvc, rH, tDb]),
      inject: [SvcProbe, RunnerPoolProbe, TokenSvcProbe, EvalSvcProbe, VaultProbe, PostgresPrimaryProbe, PostgresReplicaProbe, RedisSvcProbe, RedisHealthProbe, TokenSvcDbProbe],
    },
    HealthPollerService,
    { provide: 'HEALTH_POLLER_POD_ID', useValue: `${hostname()}-${process.pid}-${Date.now()}` },
  ],
})
export class PlatformHealthModule {}
