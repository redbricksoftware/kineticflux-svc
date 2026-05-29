import { Controller, Get, Header, Param, ParseUUIDPipe, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiForbiddenResponse, ApiOkResponse, ApiOperation, ApiParam, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { ConnectorHealthDTO, ConnectorStatusRowDTO, DashboardAlertDTO, DashboardKpisDTO, DashboardThroughputDTO, PermissionENUM, SuccessHeatmapDTO, TimeRangeENUM, TopFlowsRowDTO } from '@kineticflux/shared-dto';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { DashboardRangeQueryDTO, TopFlowsQueryDTO } from '../dto/dashboardQuery.dto.js';
import { DashboardAlertsService } from '../services/dashboardAlerts.service.js';
import { DashboardConnectorHealthService } from '../services/dashboardConnectorHealth.service.js';
import { DashboardConnectorStatusService } from '../services/dashboardConnectorStatus.service.js';
import { DashboardHeatmapService } from '../services/dashboardHeatmap.service.js';
import { DashboardKpisService } from '../services/dashboardKpis.service.js';
import { DashboardThroughputService } from '../services/dashboardThroughput.service.js';
import { DashboardTopFlowsService } from '../services/dashboardTopFlows.service.js';

const CACHE_HEADER = 'private, max-age=15';

@ApiTags('Dashboard')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth cookie.' })
@ApiForbiddenResponse({ description: 'Caller lacks DASHBOARD_VIEW for this organization.' })
@Controller('organizations/:orgId/dashboard')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class DashboardController {
  constructor(
    private readonly kpis: DashboardKpisService,
    private readonly throughput: DashboardThroughputService,
    private readonly health: DashboardConnectorHealthService,
    private readonly status: DashboardConnectorStatusService,
    private readonly alerts: DashboardAlertsService,
    private readonly topFlows: DashboardTopFlowsService,
    private readonly heatmap: DashboardHeatmapService,
  ) {}

  @Get('kpis')
  @RequirePermissions(PermissionENUM.DASHBOARD_VIEW)
  @Header('Cache-Control', CACHE_HEADER)
  @ApiOperation({ summary: 'KPI strip', description: 'Active connectors, events/min, error rate, avg latency, SLA compliance — current vs previous equal-length window.' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ type: DashboardKpisDTO })
  getKpis(@Param('orgId', ParseUUIDPipe) orgId: string, @Query() q: DashboardRangeQueryDTO): Promise<DashboardKpisDTO> {
    return this.kpis.get(orgId, q.range ?? TimeRangeENUM.LAST_24H);
  }

  @Get('throughput')
  @RequirePermissions(PermissionENUM.DASHBOARD_VIEW)
  @Header('Cache-Control', CACHE_HEADER)
  @ApiOperation({ summary: 'Throughput buckets', description: 'Time-bucketed success / error counts for the area-chart widget.' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ type: DashboardThroughputDTO })
  getThroughput(@Param('orgId', ParseUUIDPipe) orgId: string, @Query() q: DashboardRangeQueryDTO): Promise<DashboardThroughputDTO> {
    return this.throughput.get(orgId, q.range ?? TimeRangeENUM.LAST_24H);
  }

  @Get('connector-health')
  @RequirePermissions(PermissionENUM.DASHBOARD_VIEW)
  @Header('Cache-Control', CACHE_HEADER)
  @ApiOperation({ summary: 'Connector health donut counts', description: 'HEALTHY / DEGRADED / ERROR / PAUSED counts derived from per-vertex results.' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ type: ConnectorHealthDTO })
  getConnectorHealth(@Param('orgId', ParseUUIDPipe) orgId: string, @Query() q: DashboardRangeQueryDTO): Promise<ConnectorHealthDTO> {
    return this.health.get(orgId, q.range ?? TimeRangeENUM.LAST_24H);
  }

  @Get('connector-status')
  @RequirePermissions(PermissionENUM.DASHBOARD_VIEW)
  @Header('Cache-Control', CACHE_HEADER)
  @ApiOperation({ summary: 'Per-vendor status table', description: 'Per-vendor error rate, p50 latency and total run counts. Sorted by error rate desc.' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ type: [ConnectorStatusRowDTO] })
  getConnectorStatus(@Param('orgId', ParseUUIDPipe) orgId: string, @Query() q: DashboardRangeQueryDTO): Promise<ConnectorStatusRowDTO[]> {
    return this.status.get(orgId, q.range ?? TimeRangeENUM.LAST_24H);
  }

  @Get('alerts')
  @RequirePermissions(PermissionENUM.DASHBOARD_VIEW)
  @Header('Cache-Control', CACHE_HEADER)
  @ApiOperation({ summary: 'Recent alerts', description: 'Up to 10 most-recent alerts in the last hour. Sourced from the Alert entity. Range param ignored (fixed last-1h per spec).' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ type: [DashboardAlertDTO] })
  getAlerts(@Param('orgId', ParseUUIDPipe) orgId: string): Promise<DashboardAlertDTO[]> {
    return this.alerts.get(orgId);
  }

  @Get('top-flows')
  @RequirePermissions(PermissionENUM.DASHBOARD_VIEW)
  @Header('Cache-Control', CACHE_HEADER)
  @ApiOperation({ summary: 'Top flows', description: 'Highest-volume flows + their success rate over the window. Capped by `limit` (default 10, max 50).' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ type: [TopFlowsRowDTO] })
  getTopFlows(@Param('orgId', ParseUUIDPipe) orgId: string, @Query() q: TopFlowsQueryDTO): Promise<TopFlowsRowDTO[]> {
    return this.topFlows.get(orgId, q.range ?? TimeRangeENUM.LAST_24H, q.limit ?? 10);
  }

  @Get('heatmap')
  @RequirePermissions(PermissionENUM.DASHBOARD_VIEW)
  @Header('Cache-Control', CACHE_HEADER)
  @ApiOperation({ summary: 'Execution success heatmap', description: 'Per-flow × day success rate over a fixed last-30-days window. The widget greys the global range selector.' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ type: SuccessHeatmapDTO })
  getHeatmap(@Param('orgId', ParseUUIDPipe) orgId: string): Promise<SuccessHeatmapDTO> {
    return this.heatmap.get(orgId);
  }
}
