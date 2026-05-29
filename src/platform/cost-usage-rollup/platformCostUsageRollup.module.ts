// svc/src/platform/cost-usage-rollup/platformCostUsageRollup.module.ts
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { FlowRunVertexResult, Organization, RoleMembership } from '@kineticflux/shared-dto';
import { AuthModule } from '../../auth/auth.module.js';
import { TokenSvcModule } from '../../token-svc/token-svc.module.js';
import { PlatformAdminGuard } from '../guards/platformAdmin.guard.js';
import { PlatformCostUsageRollupController } from './controllers/platformCostUsageRollup.controller.js';
import { CostUsageSnapshotService } from './services/costUsageSnapshot.service.js';
import { TokenSvcSpendProbe } from './probes/tokenSvcSpend.probe.js';
import { RunnerComputeProbe } from './probes/runnerCompute.probe.js';

const ENTITIES = [FlowRunVertexResult, Organization, RoleMembership];

@Module({
  imports: [
    AuthModule,
    TokenSvcModule,
    TypeOrmModule.forFeature(ENTITIES),
    TypeOrmModule.forFeature(ENTITIES, 'read'),
  ],
  controllers: [PlatformCostUsageRollupController],
  providers: [
    PlatformAdminGuard,
    TokenSvcSpendProbe,
    RunnerComputeProbe,
    CostUsageSnapshotService,
  ],
})
export class PlatformCostUsageRollupModule {}
