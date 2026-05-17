import { Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Flow, FlowRun, FlowVersion, Organization, PlatformAuditLog, PlatformEventLog, RoleMembership } from '@kineticflux/shared-dto';
import { AuthModule } from '../auth/auth.module';
import { ComponentDriftModule } from '../component-drift/component-drift.module';
import { PlatformAdminGuard } from './guards/platformAdmin.guard';
import { PlatformAuditLogController } from './controllers/platformAuditLog.controller';
import { PlatformDashboardController } from './controllers/platformDashboard.controller';
import { PlatformDriftController } from './controllers/platformDrift.controller';
import { PlatformEventLogController } from './controllers/platformEventLog.controller';
import { PlatformFlowsController } from './controllers/platformFlows.controller';
import { PlatformRunsController } from './controllers/platformRuns.controller';
import { InternalPlatformEventController } from './controllers/internalPlatformEvent.controller';
import { PlatformSearchController } from './controllers/platformSearch.controller';
import { PlatformAuditLogService } from './services/platformAuditLog.service';
import { PlatformDashboardService } from './services/platformDashboard.service';
import { PlatformDriftService } from './services/platformDrift.service';
import { PlatformEventLogService } from './services/platformEventLog.service';
import { PlatformEventLogListener } from './services/platformEventLog.listener';
import { PlatformEventLogStream } from './services/platformEventLogStream';
import { PlatformEventLogPruneService } from './services/platformEventLogPrune.service';
import { PlatformFlowsService } from './services/platformFlows.service';
import { PlatformRunsService } from './services/platformRuns.service';
import { PlatformSearchService } from './services/platformSearch.service';

const ENTITIES = [PlatformAuditLog, PlatformEventLog, RoleMembership, Flow, FlowVersion, FlowRun, Organization];

@Module({
  imports: [
    AuthModule,
    ComponentDriftModule,
    ScheduleModule.forRoot(),
    TypeOrmModule.forFeature(ENTITIES),
    TypeOrmModule.forFeature(ENTITIES, 'read'),
  ],
  providers: [
    PlatformAdminGuard,
    PlatformAuditLogService,
    PlatformDashboardService,
    PlatformDriftService,
    PlatformEventLogService,
    PlatformEventLogListener,
    PlatformEventLogStream,
    PlatformEventLogPruneService,
    PlatformFlowsService,
    PlatformRunsService,
    PlatformSearchService,
  ],
  controllers: [
    PlatformAuditLogController,
    PlatformDashboardController,
    PlatformDriftController,
    PlatformEventLogController,
    PlatformFlowsController,
    PlatformRunsController,
    InternalPlatformEventController,
    PlatformSearchController,
  ],
  exports: [PlatformAuditLogService, PlatformEventLogService],
})
export class PlatformModule {}
