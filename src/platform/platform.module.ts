import { MiddlewareConsumer, Module, NestModule, RequestMethod } from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { ScheduleModule } from '@nestjs/schedule';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Flow, FlowRun, FlowVersion, ImpersonationElevation, ImpersonationSession, Organization, PlatformAuditLog, PlatformEventLog, RoleMembership, User } from '@kineticflux/shared-dto';
import { AuthModule } from '../auth/auth.module';
import { ComponentDriftModule } from '../component-drift/component-drift.module';
import { PlatformAdminGuard } from './guards/platformAdmin.guard';
import { PlatformImpersonationReadOnlyGuard } from './guards/platformImpersonationReadOnly.guard';
import { PlatformAuditLogController } from './controllers/platformAuditLog.controller';
import { PlatformDashboardController } from './controllers/platformDashboard.controller';
import { PlatformDeletedFlowsController } from './controllers/platformDeletedFlows.controller';
import { PlatformDriftController } from './controllers/platformDrift.controller';
import { PlatformEventLogController } from './controllers/platformEventLog.controller';
import { PlatformFlowRestoreController } from './controllers/platformFlowRestore.controller';
import { PlatformFlowsController } from './controllers/platformFlows.controller';
import { PlatformImpersonationController } from './controllers/platformImpersonation.controller';
import { PlatformRunsController } from './controllers/platformRuns.controller';
import { InternalPlatformEventController } from './controllers/internalPlatformEvent.controller';
import { PlatformLookupController } from './controllers/platformLookup.controller';
import { PlatformSearchController } from './controllers/platformSearch.controller';
import { ImpersonationContextMiddleware } from './middleware/impersonationContext.middleware';
import { AuditPlatformAccessInterceptor } from './interceptors/auditPlatformAccess.interceptor';
import { PlatformAuditLogService } from './services/platformAuditLog.service';
import { PlatformDashboardService } from './services/platformDashboard.service';
import { PlatformDriftService } from './services/platformDrift.service';
import { PlatformEventLogService } from './services/platformEventLog.service';
import { PlatformEventLogListener } from './services/platformEventLog.listener';
import { PlatformEventLogStream } from './services/platformEventLogStream';
import { PlatformEventLogPruneService } from './services/platformEventLogPrune.service';
import { PlatformFlowsService } from './services/platformFlows.service';
import { PlatformImpersonationService } from './services/platformImpersonation.service';
import { PlatformImpersonationSweeperService } from './services/platformImpersonationSweeper.service';
import { PlatformLookupService } from './services/platformLookup.service';
import { PlatformRunsService } from './services/platformRuns.service';
import { PlatformSearchService } from './services/platformSearch.service';
import { MutationAuditConsumer } from './eventControllers/mutation-audit.consumer';
import { PartitionMaintenanceService } from './services/partitionMaintenance.service';
import { PartitionArchivalService } from './services/partitionArchival.service';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service';

const ENTITIES = [PlatformAuditLog, PlatformEventLog, RoleMembership, Flow, FlowVersion, FlowRun, Organization, ImpersonationSession, ImpersonationElevation, User];

@Module({
  imports: [AuthModule, ComponentDriftModule, ScheduleModule.forRoot(), TypeOrmModule.forFeature(ENTITIES), TypeOrmModule.forFeature(ENTITIES, 'read')],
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
    PlatformLookupService,
    PlatformRunsService,
    PlatformSearchService,
    PlatformImpersonationService,
    PlatformImpersonationSweeperService,
    MutationAuditConsumer,
    PartitionMaintenanceService,
    PartitionArchivalService,
    KFEventEmitterV2,
    { provide: APP_GUARD, useClass: PlatformImpersonationReadOnlyGuard },
    { provide: APP_INTERCEPTOR, useClass: AuditPlatformAccessInterceptor },
  ],
  controllers: [
    PlatformAuditLogController,
    PlatformDashboardController,
    PlatformDeletedFlowsController,
    PlatformDriftController,
    PlatformEventLogController,
    PlatformFlowRestoreController,
    PlatformFlowsController,
    PlatformLookupController,
    PlatformRunsController,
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
