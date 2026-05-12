import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Flow, FlowRun, FlowRunVertexResult } from '@kineticflux/shared-dto';
import { AlertsModule } from '../alerts/alerts.module';
import { AuthModule } from '../auth/auth.module';
import { DashboardController } from './controllers/dashboard.controller';
import { DashboardAlertsService } from './services/dashboardAlerts.service';
import { DashboardConnectorHealthService } from './services/dashboardConnectorHealth.service';
import { DashboardConnectorStatusService } from './services/dashboardConnectorStatus.service';
import { DashboardHeatmapService } from './services/dashboardHeatmap.service';
import { DashboardKpisService } from './services/dashboardKpis.service';
import { DashboardThroughputService } from './services/dashboardThroughput.service';
import { DashboardTopFlowsService } from './services/dashboardTopFlows.service';

const ENTITIES = [Flow, FlowRun, FlowRunVertexResult];

/**
 * Dashboard read module — pure aggregations, no writes, no event emission.
 *
 * Reuses `AlertsQueryService` from `AlertsModule` for the recent-alerts widget
 * (Alert P1 already shipped — see spec §11 Q1). All query repos are bound to
 * the read replica per project rule.
 */
@Module({
  imports: [AuthModule, AlertsModule, TypeOrmModule.forFeature(ENTITIES), TypeOrmModule.forFeature(ENTITIES, 'read')],
  controllers: [DashboardController],
  providers: [DashboardKpisService, DashboardThroughputService, DashboardConnectorHealthService, DashboardConnectorStatusService, DashboardAlertsService, DashboardTopFlowsService, DashboardHeatmapService],
})
export class DashboardModule {}
