import { Body, Controller, HttpCode, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { ApiExcludeController } from '@nestjs/swagger';
import { CreateVertexPayloadDTO } from '@kineticflux/shared-dto';
import { InternalRunnerGuard } from '../../artifacts/guards/internal-runner.guard.js';
import { FlowRunVertexResultService } from '../services/flowRunVertexResult.service.js';
import { Public } from '../../auth/decorators/public.decorator.js';

/**
 * POST /internal/runs/:flowRunId/vertex-payloads
 *
 * Runner-only endpoint. Called after each vertex completes to persist the
 * resolved inputPayload and outputPayload columns on the vertex-result row.
 *
 * Auth: SVC_INTERNAL_TOKEN bearer (InternalRunnerGuard). Same guard pattern
 * as the artifact upload endpoint at /internal/artifacts.
 *
 * organizationId is never accepted from the request — it is derived
 * server-side from the FlowRun FK so a compromised runner cannot escalate to
 * a different org's data.
 */
@ApiExcludeController()
@UseGuards(InternalRunnerGuard)
// RES-SVC-12: internal-plane calls are exempt from the global browser-sized
// throttle. The shared secret + v2 HMAC + nonce-replay check IS the abuse
// control here, and the ThrottlerGuard's limit is sized for browsers — so a
// recovery storm of runner retries (exactly when svc most needs to accept
// them) could be 429'd by a budget that was never meant to apply to them.
@SkipThrottle()
@Controller('internal/runs/:flowRunId/vertex-payloads')
// Own auth (controller-scoped guard) or unauthenticated — exempt from the global auth pipeline.
@Public()
export class VertexPayloadsInternalController {
  constructor(private readonly svc: FlowRunVertexResultService) {}

  @Post()
  @HttpCode(204)
  async create(@Param('flowRunId', ParseUUIDPipe) flowRunId: string, @Body() dto: CreateVertexPayloadDTO): Promise<void> {
    await this.svc.upsertPayload(flowRunId, dto);
  }
}
