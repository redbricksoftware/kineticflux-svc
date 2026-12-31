// svc/src/platform/queue-health/queueMetrics.controller.ts
import { Controller, Get, Header, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { PermissionENUM } from '@kineticflux/shared-dto/enums/index';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { PlatformAdminGuard } from '../guards/platformAdmin.guard.js';
import { MetricsScrapeGuard } from '../guards/metricsScrape.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { Public } from '../../auth/decorators/public.decorator.js';
import { QueueMetricsService, QueueMetric } from './queueMetrics.service.js';
import { QueueMetricsExporterService } from './queueMetricsExporter.service.js';

export interface QueueMetricsResponse {
  queues: QueueMetric[];
}

// NOTE (SSE-scaling ADR §5, M1): the two routes below have DELIBERATELY
// DIFFERENT auth. There is no controller-level @UseGuards/@RequirePermissions
// — each handler declares its own stack:
//   - GET /admin/queue-metrics            → user JWT + PLATFORM_ADMIN (unchanged).
//   - GET /admin/queue-metrics/prometheus → @Public() + MetricsScrapeGuard
//     only, so a Prometheus scraper (no user JWT) can reach it. Do NOT hoist
//     guards back to the class level — that would either re-require
//     PLATFORM_ADMIN on the scrape route (defeating M1) or drop it from the
//     JSON route.
@ApiTags('Platform Queue Metrics')
@Controller('admin/queue-metrics')
export class QueueMetricsController {
  constructor(
    private readonly queueMetrics: QueueMetricsService,
    private readonly exporter: QueueMetricsExporterService,
  ) {}

  @Get()
  @ApiBearerAuth()
  @UseGuards(AccessTokenGuard, PermissionsRESTGuard, PlatformAdminGuard)
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Current counts per queue (waiting/active/delayed/failed): the runs of each priority tier, and the jobs of usage-retry. Used for dashboarding and KEDA autoscaling.' })
  @ApiOkResponse({ description: 'Counts for the tiers and for usage-retry.' })
  async getMetrics(): Promise<QueueMetricsResponse> {
    return { queues: await this.queueMetrics.getMetrics() };
  }

  @Get('/prometheus')
  @Public()
  @UseGuards(MetricsScrapeGuard)
  @ApiUnauthorizedResponse({ description: 'Invalid or missing METRICS_SCRAPE_TOKEN bearer.' })
  @Header('Content-Type', 'text/plain; version=0.0.4')
  @ApiOperation({
    summary: 'Prometheus exposition format queue depth gauges. Scrape target for kf_queue_waiting/active/delayed/failed.',
    description: 'Guarded by a dedicated METRICS_SCRAPE_TOKEN bearer (MetricsScrapeGuard), NOT the user-JWT/PLATFORM_ADMIN pipeline — this is the scrape target Prometheus/KEDA hit directly, so it must not require a 15-minute admin session token.',
  })
  @ApiOkResponse({ description: 'Prometheus text format metrics.' })
  async getPrometheusMetrics(): Promise<string> {
    return this.exporter.getMetricsText();
  }
}
