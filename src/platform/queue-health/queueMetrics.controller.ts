// svc/src/platform/queue-health/queueMetrics.controller.ts
import { Controller, Get, Header, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { PermissionENUM } from '@kineticflux/shared-dto/enums/index';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { PlatformAdminGuard } from '../guards/platformAdmin.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { QueueMetricsService, QueueMetric } from './queueMetrics.service.js';
import { QueueMetricsExporterService } from './queueMetricsExporter.service.js';

export interface QueueMetricsResponse {
  queues: QueueMetric[];
}

@ApiTags('Platform Queue Metrics')
@ApiBearerAuth()
@Controller('admin/queue-metrics')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard, PlatformAdminGuard)
@RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
export class QueueMetricsController {
  constructor(
    private readonly queueMetrics: QueueMetricsService,
    private readonly exporter: QueueMetricsExporterService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'Current job counts per queue (waiting/active/delayed/failed). Used for dashboarding and KEDA autoscaling.' })
  @ApiOkResponse({ description: 'Job counts for all registered queues.' })
  async getMetrics(): Promise<QueueMetricsResponse> {
    return { queues: await this.queueMetrics.getMetrics() };
  }

  @Get('/prometheus')
  @Header('Content-Type', 'text/plain; version=0.0.4')
  @ApiOperation({ summary: 'Prometheus exposition format queue depth gauges. Scrape target for kf_queue_waiting/active/delayed/failed.' })
  @ApiOkResponse({ description: 'Prometheus text format metrics.' })
  async getPrometheusMetrics(): Promise<string> {
    return this.exporter.getMetricsText();
  }
}
