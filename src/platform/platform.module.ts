import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Flow, FlowRun, FlowVersion, Organization, PlatformAuditLog, RoleMembership } from '@kineticflux/shared-dto';
import { AuthModule } from '../auth/auth.module';
import { ComponentDriftModule } from '../component-drift/component-drift.module';
import { PlatformAdminGuard } from './guards/platformAdmin.guard';
import { PlatformAuditLogController } from './controllers/platformAuditLog.controller';
import { PlatformDashboardController } from './controllers/platformDashboard.controller';
import { PlatformDriftController } from './controllers/platformDrift.controller';
import { PlatformFlowsController } from './controllers/platformFlows.controller';
import { PlatformRunsController } from './controllers/platformRuns.controller';
import { PlatformAuditLogService } from './services/platformAuditLog.service';
import { PlatformDashboardService } from './services/platformDashboard.service';
import { PlatformDriftService } from './services/platformDrift.service';
import { PlatformFlowsService } from './services/platformFlows.service';
import { PlatformRunsService } from './services/platformRuns.service';

const ENTITIES = [PlatformAuditLog, RoleMembership, Flow, FlowVersion, FlowRun, Organization];

@Module({
  imports: [
    AuthModule,
    ComponentDriftModule,
    TypeOrmModule.forFeature(ENTITIES),
    TypeOrmModule.forFeature(ENTITIES, 'read'),
  ],
  providers: [
    PlatformAdminGuard,
    PlatformAuditLogService,
    PlatformDashboardService,
    PlatformDriftService,
    PlatformFlowsService,
    PlatformRunsService,
  ],
  controllers: [
    PlatformAuditLogController,
    PlatformDashboardController,
    PlatformDriftController,
    PlatformFlowsController,
    PlatformRunsController,
  ],
  exports: [PlatformAuditLogService],
})
export class PlatformModule {}
