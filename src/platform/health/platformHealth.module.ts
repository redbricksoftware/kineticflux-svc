// svc/src/platform/health/platformHealth.module.ts
import { Inject, Module, OnApplicationShutdown } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { makeRedisClient } from '../../shared/redisClientFactory.js';
import { forceDisconnectClient } from '../../shared/redisShutdownGuard.js';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ConfigService } from '@nestjs/config';
import { PlatformHealthTransition } from '@kineticflux/shared-dto/platform/platformHealthTransition.entity';
import { RoleMembership } from '@kineticflux/shared-dto';
import { AuthModule } from '../../auth/auth.module.js';
import { PlatformAdminGuard } from '../guards/platformAdmin.guard.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { healthRedisProvider, HEALTH_REDIS_TOKEN } from './healthRedis.provider.js';
import { PlatformHealthController } from './controllers/platformHealth.controller.js';
import { HealthPollerService } from './services/healthPoller.service.js';
import { HealthRetentionPruneCron } from './services/healthRetentionPrune.cron.js';
import { HealthSseBroadcasterService } from './services/healthSseBroadcaster.service.js';
import { HealthStateService } from './services/healthState.service.js';
import { HealthTransitionWriterService } from './services/healthTransitionWriter.service.js';
import { PlatformHealthReadService } from './services/platformHealthRead.service.js';
import { ReadinessService } from './services/readiness.service.js';
import { HealthProbeRegistry } from './probes/healthProbeRegistry.js';
import { ConnectionPoolProbe } from './probes/connectionPool.probe.js';
import { EvalSvcProbe } from './probes/evalSvc.probe.js';
import { PartitionArchivalProbe, PartitionsOverdueProbe } from './probes/partitionArchival.probe.js';
import { PostgresPrimaryProbe } from './probes/postgresPrimary.probe.js';
import { PostgresReplicaProbe } from './probes/postgresReplica.probe.js';
import { REDIS_SVC_PROBE_TOKEN, RedisSvcProbe } from './probes/redisSvc.probe.js';
import { RedisHealthProbe } from './probes/redisHealth.probe.js';
import { RunnerPoolProbe } from './probes/runnerPool.probe.js';
import { ReaperProbe } from './probes/reaper.probe.js';
import { SvcProbe } from './probes/svc.probe.js';
import { TokenSvcDbProbe } from './probes/tokenSvcDb.probe.js';
import { TokenSvcProbe } from './probes/tokenSvc.probe.js';
import { BuiltinSecretStore } from '../../secretRefs/builtin/builtinSecretStore.js';
import { SecretRefsModule } from '../../secretRefs/secretRefs.module.js';
import { SecretStore } from '../../secretRefs/services/secretStore.js';
import type { HealthProbe } from './probes/healthProbe.interface.js';
import { BuiltinSecretStoreProbe } from './probes/builtinSecretStore.probe.js';
import { VaultProbe } from './probes/vault.probe.js';
import { isEvalSvcEnabled, isTokenSvcEnabled } from '../../shared/config/optionalServices.js';

/** Of the store in use; the other one has no row on the page. */
const SECRET_STORE_PROBE = 'SECRET_STORE_PROBE';

const ENTITIES = [PlatformHealthTransition, RoleMembership];

@Module({
  imports: [AuthModule, SecretRefsModule, TypeOrmModule.forFeature(ENTITIES), TypeOrmModule.forFeature(ENTITIES, 'read')],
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
    ConnectionPoolProbe,
    SvcProbe,
    RunnerPoolProbe,
    ReaperProbe,
    TokenSvcProbe,
    EvalSvcProbe,
    {
      provide: SECRET_STORE_PROBE,
      inject: [SecretStore],
      useFactory: (store: SecretStore): HealthProbe => (store instanceof BuiltinSecretStore ? new BuiltinSecretStoreProbe(store) : new VaultProbe()),
    },
    PostgresPrimaryProbe,
    PostgresReplicaProbe,
    RedisSvcProbe,
    RedisHealthProbe,
    TokenSvcDbProbe,
    PartitionArchivalProbe,
    PartitionsOverdueProbe,
    {
      // svc-probe Redis client — uses ConfigService to fail at boot if REDIS_URL
      // is absent, rather than silently connecting to localhost:6379.
      // commandTimeout: PROBE-EXCLUSIVE client (redisSvc.probe ping only), so
      // bounding offline-queued commands here can't affect the request path.
      // See healthRedis.provider for the ioredis-source rationale (SVC-BUG-228).
      provide: REDIS_SVC_PROBE_TOKEN,
      useFactory: (config: ConfigService) => makeRedisClient('REDIS_SVC_PROBE', config.getOrThrow<string>('REDIS_URL'), { maxRetriesPerRequest: null, lazyConnect: false, commandTimeout: 3_000 }),
      inject: [ConfigService],
    },
    {
      provide: HealthProbeRegistry,
      useFactory: (
        pool: ConnectionPoolProbe,
        svc: SvcProbe,
        runner: RunnerPoolProbe,
        reaper: ReaperProbe,
        token: TokenSvcProbe,
        evalSvc: EvalSvcProbe,
        secretStore: HealthProbe,
        pgP: PostgresPrimaryProbe,
        pgR: PostgresReplicaProbe,
        rSvc: RedisSvcProbe,
        rH: RedisHealthProbe,
        tDb: TokenSvcDbProbe,
        archival: PartitionArchivalProbe,
        overdue: PartitionsOverdueProbe,
      ) => {
        const tokenSvc = isTokenSvcEnabled() ? [token, tDb] : [];
        return new HealthProbeRegistry([pool, svc, runner, reaper, ...tokenSvc, ...(isEvalSvcEnabled() ? [evalSvc] : []), secretStore, pgP, pgR, rSvc, rH, archival, overdue]);
      },
      inject: [
        ConnectionPoolProbe,
        SvcProbe,
        RunnerPoolProbe,
        ReaperProbe,
        TokenSvcProbe,
        EvalSvcProbe,
        SECRET_STORE_PROBE,
        PostgresPrimaryProbe,
        PostgresReplicaProbe,
        RedisSvcProbe,
        RedisHealthProbe,
        TokenSvcDbProbe,
        PartitionArchivalProbe,
        PartitionsOverdueProbe,
      ],
    },
    HealthPollerService,
    ReadinessService,
  ],
  // AppController's readiness probe is the only consumer outside this module.
  exports: [ReadinessService],
})
export class PlatformHealthModule implements OnApplicationShutdown {
  constructor(
    @Inject(REDIS_SVC_PROBE_TOKEN) private readonly redisSvcProbe: Redis,
    @Inject(HEALTH_REDIS_TOKEN) private readonly redisHealth: Redis,
  ) {}

  // SHUTDOWN-DRAIN-HANG: forced, synchronous disconnect on both clients — see
  // redisShutdownGuard.ts for why a graceful quit() is not safe here, even on
  // top of the commandTimeout (3s) both clients also carry. (W15)
  onApplicationShutdown(): void {
    forceDisconnectClient(this.redisSvcProbe, 'REDIS_SVC_PROBE');
    forceDisconnectClient(this.redisHealth, 'HEALTH_REDIS');
  }
}
