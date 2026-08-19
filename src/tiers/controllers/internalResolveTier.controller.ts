import { Body, Controller, NotFoundException, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { ApiBearerAuth, ApiOperation, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { FlowRun } from '@kineticflux/shared-dto';
import type { ResolveTierResponseDTO } from '@kineticflux/shared-dto/tiers/resolveTier.dto';
import { ResolveTierRequestDTO } from '@kineticflux/shared-dto/tiers/resolveTier.dto';
import { findWithReplicaFallback } from '../../shared/db/findWithReplicaFallback.js';
import { InternalRunnerGuard } from '../../artifacts/guards/internal-runner.guard.js';
import { Public } from '../../auth/decorators/public.decorator.js';
import { TierResolutionService } from '../services/tier-resolution.service.js';

/**
 * Internal-only endpoint for runner → svc KF-tier resolution.
 *
 * Mounted at /internal/... (NOT under /organizations/:orgId/), mirroring
 * InternalBudgetController and InternalResolveSecretsController exactly.
 * Auth: InternalRunnerGuard (SVC_INTERNAL_TOKEN bearer + v2 HMAC).
 *
 * The response carries JIT platform LLM credentials (ResolvedCandidateDTO.credential)
 * — there is no request/response body-logging interceptor in this service (the
 * global ClassSerializerInterceptor only shapes @Exclude()'d fields, and
 * InternalRunnerGuard's own logger only records method/url/ip), so nothing here
 * needs its own redaction layer; the same posture already covers resolve-secrets.
 */
@ApiTags('tier-internal')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Invalid or missing SVC_INTERNAL_TOKEN bearer.' })
@UseGuards(InternalRunnerGuard)
// RES-SVC-12: internal-plane calls are exempt from the global browser-sized
// throttle. The shared secret + v2 HMAC + nonce-replay check IS the abuse
// control here, and the ThrottlerGuard's limit is sized for browsers — so a
// recovery storm of runner retries (exactly when svc most needs to accept
// them) could be 429'd by a budget that was never meant to apply to them.
@SkipThrottle()
@Controller('internal/runs')
@Public()
export class InternalResolveTierController {
  constructor(
    @InjectRepository(FlowRun, 'read') private readonly flowRunRead: Repository<FlowRun>,
    // RES-SVC-12r: consulted only when the replica misses — the runner writes
    // the run and calls here immediately, and a lag-induced 404 is permanent.
    @InjectRepository(FlowRun) private readonly flowRunPrimary: Repository<FlowRun>,
    private readonly resolution: TierResolutionService,
  ) {}

  @Post(':flowRunId/resolve-tier')
  @ApiOperation({ summary: 'Resolve a KF tier to ordered candidates + JIT KF credentials (runner worker only).' })
  async resolveTier(@Param('flowRunId', ParseUUIDPipe) flowRunId: string, @Body() dto: ResolveTierRequestDTO): Promise<ResolveTierResponseDTO> {
    const run = await findWithReplicaFallback('resolve_tier', this.flowRunRead, this.flowRunPrimary, (repo) =>
      repo.findOne({
        where: { flowRunId },
        comment: '@cross-org: bootstrap lookup of org from runId (resolve-tier)',
      }),
    );
    if (!run) throw new NotFoundException('flow run not found');
    // Defense in depth: KF tiers are cloud-only — a run pinned to an on-prem agent
    // must never resolve KF credentials, even if the enqueue-time guardrail in
    // RunsEnqueueService (graphHasKfTierLlmVertex) somehow missed it.
    if (run.executionTargetAgentId) throw new NotFoundException('KF tiers are not available for on-prem execution');
    return this.resolution.resolveTier({
      tierKey: dto.tierKey,
      versionPin: dto.versionPin,
      orgId: run.organizationId,
      needs: {
        tools: dto.needsTools,
        vision: dto.needsVision,
        structuredOutput: dto.needsStructuredOutput,
        estimatedPromptTokens: dto.estimatedPromptTokens,
      },
    });
  }
}
