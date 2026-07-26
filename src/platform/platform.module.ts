import { MiddlewareConsumer, Module, NestModule, RequestMethod } from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { ScheduleModule } from '@nestjs/schedule';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Flow, FlowRun, FlowVersion, ImpersonationElevation, ImpersonationSession, Organization, PlatformAuditLog, PlatformEventLog, RoleMembership, Trigger, User } from '@kineticflux/shared-dto';
import { McpServer } from '@kineticflux/shared-dto/mcp-server/mcpServer.entity';
import { McpServerFlow } from '@kineticflux/shared-dto/mcp-server/mcpServerFlow.entity';
import { AuthModule } from '../auth/auth.module.js';
import { ComponentDriftModule } from '../component-drift/component-drift.module.js';
import { ComponentsModule } from '../components/components.module.js';
import { PlatformAdminGuard } from './guards/platformAdmin.guard.js';
import { PlatformImpersonationReadOnlyGuard } from './guards/platformImpersonationReadOnly.guard.js';
import { PlatformAuditLogController } from './controllers/platformAuditLog.controller.js';
import { PlatformDashboardController } from './controllers/platformDashboard.controller.js';
import { PlatformDeletedFlowsController } from './controllers/platformDeletedFlows.controller.js';
import { PlatformDriftController } from './controllers/platformDrift.controller.js';
import { PlatformFlowInterfaceHealthController } from './controllers/platformFlowInterfaceHealth.controller.js';
import { PlatformEventLogController } from './controllers/platformEventLog.controller.js';
import { PlatformFlowRestoreController } from './controllers/platformFlowRestore.controller.js';
import { PlatformOrgRunSettingsController } from './controllers/platformOrgRunSettings.controller.js';
import { PlatformFlowsController } from './controllers/platformFlows.controller.js';
import { PlatformImpersonationController } from './controllers/platformImpersonation.controller.js';
import { PlatformRunsController } from './controllers/platformRuns.controller.js';
import { PlatformRunDetailController } from './controllers/platformRunDetail.controller.js';
import { InternalPlatformEventController } from './controllers/internalPlatformEvent.controller.js';
import { PlatformLookupController } from './controllers/platformLookup.controller.js';
import { PlatformSearchController } from './controllers/platformSearch.controller.js';
import { ImpersonationContextMiddleware } from './middleware/impersonationContext.middleware.js';
import { AuditPlatformAccessInterceptor } from './interceptors/auditPlatformAccess.interceptor.js';
import { PlatformAuditLogService } from './services/platformAuditLog.service.js';
import { PlatformDashboardService } from './services/platformDashboard.service.js';
import { PlatformDriftService } from './services/platformDrift.service.js';
import { PlatformFlowInterfaceHealthService } from './services/platformFlowInterfaceHealth.service.js';
import { PlatformEventLogService } from './services/platformEventLog.service.js';
import { PlatformEventLogListener } from './services/platformEventLog.listener.js';
import { PlatformEventLogStream } from './services/platformEventLogStream.js';
import { PlatformEventLogPruneService } from './services/platformEventLogPrune.service.js';
import { PlatformFlowsService } from './services/platformFlows.service.js';
import { PlatformImpersonationService } from './services/platformImpersonation.service.js';
import { PlatformImpersonationSweeperService } from './services/platformImpersonationSweeper.service.js';
import { PlatformLookupService } from './services/platformLookup.service.js';
import { PlatformRunsService } from './services/platformRuns.service.js';
import { PlatformSearchService } from './services/platformSearch.service.js';
import { MutationAuditConsumer } from './eventControllers/mutation-audit.consumer.js';
import { PartitionMaintenanceService } from './services/partitionMaintenance.service.js';
import { PartitionArchivalService } from './services/partitionArchival.service.js';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service.js';

const ENTITIES = [PlatformAuditLog, PlatformEventLog, RoleMembership, Flow, FlowVersion, FlowRun, Organization, ImpersonationSession, ImpersonationElevation, User];

// Read-only additions for PlatformFlowInterfaceHealthService's impact columns
// (is a schedule pointed at this flow, would an MCP server expose it). Kept out
// of ENTITIES because nothing here ever writes them.
const READ_ONLY_ENTITIES = [...ENTITIES, Trigger, McpServer, McpServerFlow];

@Module({
  imports: [AuthModule, ComponentDriftModule, ComponentsModule, ScheduleModule.forRoot(), TypeOrmModule.forFeature(ENTITIES), TypeOrmModule.forFeature(READ_ONLY_ENTITIES, 'read')],
  providers: [
    PlatformAdminGuard,
    PlatformAuditLogService,
    PlatformDashboardService,
    PlatformDriftService,
    PlatformFlowInterfaceHealthService,
    PlatformEventLogService,
    PlatformEventLogListener,
    PlatformEventLogStream,
    PlatformEventLogPruneService,
    PlatformFlowsService,
    PlatformLookupService,
    PlatformRunsService,
    PlatformSearchService,
    PlatformImpersonationService,
    PlatformImpersonationSweeperService,
    MutationAuditConsumer,
    PartitionMaintenanceService,
    PartitionArchivalService,
    KFEventEmitterV2,
    // GLOBAL guard (svc-auth-rbac-13): runs on EVERY request with near-zero cost
    // for non-impersonated ones (it early-returns true when req.impersonation is
    // absent). Registered globally — not scoped to platform routes — so an
    // impersonated session cannot perform write mutations on ANY controller,
    // including org-level write endpoints. Scoping it to platform routes would
    // leave those org writes unprotected during impersonation.
    { provide: APP_GUARD, useClass: PlatformImpersonationReadOnlyGuard },
    { provide: APP_INTERCEPTOR, useClass: AuditPlatformAccessInterceptor },
  ],
  controllers: [
    PlatformAuditLogController,
    PlatformDashboardController,
    PlatformDeletedFlowsController,
    PlatformDriftController,
    PlatformFlowInterfaceHealthController,
    PlatformEventLogController,
    PlatformFlowRestoreController,
    PlatformFlowsController,
    PlatformOrgRunSettingsController,
    PlatformLookupController,
    PlatformRunsController, // literal /platform/runs/failed — must register BEFORE param route
    PlatformRunDetailController, // param /platform/runs/:flowRunId — registered after literal
    InternalPlatformEventController,
    PlatformSearchController,
    PlatformImpersonationController,
  ],
  exports: [PlatformAuditLogService, PlatformEventLogService, PlatformImpersonationService],
})
export class PlatformModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    // Apply impersonation context middleware to ALL routes (Express-level).
    // The middleware short-circuits when the request is unauthenticated or
    // the route is in its internal exempt set.
    consumer.apply(ImpersonationContextMiddleware).forRoutes({ path: '*', method: RequestMethod.ALL });
  }
}
