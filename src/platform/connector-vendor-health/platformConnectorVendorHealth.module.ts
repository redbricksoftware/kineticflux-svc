import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Flow, FlowRun, FlowRunVertexResult, Organization, RoleMembership } from '@kineticflux/shared-dto';
import { AuthModule } from '../../auth/auth.module.js';
import { PlatformAdminGuard } from '../guards/platformAdmin.guard.js';
import { PlatformConnectorVendorHealthController } from './controllers/platformConnectorVendorHealth.controller.js';
import { ConnectorVendorHealthSnapshotService } from './services/connectorVendorHealthSnapshot.service.js';
import { VendorBreakdownProbe } from './probes/vendorBreakdown.probe.js';
import { RecentVendorFailuresProbe } from './probes/recentVendorFailures.probe.js';

const ENTITIES = [FlowRunVertexResult, FlowRun, Flow, Organization, RoleMembership];

@Module({
  imports: [
    AuthModule,
    TypeOrmModule.forFeature(ENTITIES),
    TypeOrmModule.forFeature(ENTITIES, 'read'),
  ],
  controllers: [PlatformConnectorVendorHealthController],
  providers: [
    PlatformAdminGuard,
    VendorBreakdownProbe,
    RecentVendorFailuresProbe,
    ConnectorVendorHealthSnapshotService,
  ],
})
export class PlatformConnectorVendorHealthModule {}
