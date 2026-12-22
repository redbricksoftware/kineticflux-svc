import { Controller, Get, Res } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { ApiOkResponse, ApiOperation, ApiServiceUnavailableResponse, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { AppService } from './app.service.js';
import { Public } from './auth/decorators/public.decorator.js';
import { ReadinessService, type ReadinessReport } from './platform/health/services/readiness.service.js';

@ApiTags('Health')
@Controller()
// Unauthenticated liveness probes — exempt from the global auth pipeline.
@Public()
// RES-SVC-4: exempt from the global ThrottlerGuard, whose storage is Redis-backed.
// `@Public()` skips the AUTH guard only; the throttler runs before it on every
// route, so without this the liveness probe would depend on Redis being up —
// turning a Redis blip into a fleet-wide restart storm.
@SkipThrottle()
export class AppController {
  constructor(
    private readonly appService: AppService,
    private readonly readiness: ReadinessService,
  ) {}

  @Get()
  @ApiOperation({
    summary: 'Health probe',
    description: 'Public — no auth. Returns a static greeting string. Used as a basic liveness check.',
  })
  @ApiOkResponse({ description: 'Service is reachable.', type: String })
  getHello(): string {
    return this.appService.getHello();
  }

  @Get('health')
  @ApiOperation({
    summary: 'Liveness probe',
    description:
      'Public — no auth, no dependencies. Returns {"status":"ok"} whenever the process can answer HTTP. Wire this to the orchestrator LIVENESS check: it must never fail because a dependency is down, or a Redis/Postgres blip becomes a restart storm. Readiness lives at GET /health/ready.',
  })
  @ApiOkResponse({ description: 'Process is answering HTTP.', schema: { example: { status: 'ok' } } })
  health(): { status: 'ok' } {
    return { status: 'ok' };
  }

  @Get('health/ready')
  @ApiOperation({
    summary: 'Readiness probe',
    description:
      'Public — no auth. Reports whether this pod can serve traffic: it has booted and reaches Postgres. 200 when ready, 503 when not, with the last-known state of every dependency in both cases. An outage that only disables features (Redis, Vault, token-svc) is listed in `degraded` and does not make the pod unready. Wire this to the orchestrator READINESS check so a pod that is up but unable to serve is taken out of rotation without being restarted.',
  })
  @ApiOkResponse({ description: 'Pod is ready to serve traffic. `degraded` lists what is down without keeping it from serving, such as the run reaper.' })
  @ApiServiceUnavailableResponse({ description: 'Pod is alive but not ready; `reasons` says why.' })
  async ready(@Res({ passthrough: true }) res: Response): Promise<ReadinessReport> {
    const report = await this.readiness.check();
    res.status(report.status === 'ready' ? 200 : 503);
    return report;
  }
}
