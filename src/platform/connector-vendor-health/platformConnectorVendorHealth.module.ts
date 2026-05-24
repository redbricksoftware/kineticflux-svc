import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Flow, FlowRun, FlowRunVertexResult, Organization, RoleMembership } from '@kineticflux/shared-dto';
import { AuthModule } from '../../auth/auth.module';
import { PlatformAdminGuard } from '../guards/platformAdmin.guard';
import { PlatformConnectorVendorHealthController } from './controllers/platformConnectorVendorHealth.controller';
import { ConnectorVendorHealthSnapshotService } from './services/connectorVendorHealthSnapshot.service';
import { VendorBreakdownProbe } from './probes/vendorBreakdown.probe';
import { RecentVendorFailuresProbe } from './probes/recentVendorFailures.probe';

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
