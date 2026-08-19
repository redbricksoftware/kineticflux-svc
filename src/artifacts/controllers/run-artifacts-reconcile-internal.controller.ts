import { Body, Controller, HttpCode, NotFoundException, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { ApiOperation, ApiParam, ApiTags, ApiUnauthorizedResponse, ApiOkResponse, ApiBearerAuth } from '@nestjs/swagger';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { FlowRun } from '@kineticflux/shared-dto';
import { ReconcileArtifactsDTO } from '@kineticflux/shared-dto/run-artifact/dto/reconcile-artifacts.dto';
import { ApiProperty } from '@nestjs/swagger';
import { findWithReplicaFallback } from '../../shared/db/findWithReplicaFallback.js';
import { InternalRunnerGuard } from '../guards/internal-runner.guard.js';
import { RunArtifactService } from '../services/run-artifact.service.js';
import { Public } from '../../auth/decorators/public.decorator.js';

class ReconcileArtifactsResponse {
  @ApiProperty({
    description: 'True when the persisted FlowRun.result was changed by the substitution; false on an idempotent no-op.',
    example: true,
    type: Boolean,
  })
  changed!: boolean;
}

/**
 * Internal-only endpoint for runner → svc reconciliation of placeholder artifact
 * UUIDs left in a terminal FlowRun.result (61-F1).
 *
 * Mounted at /internal/... (NOT under /organizations/:orgId/).
 * Auth: InternalRunnerGuard (Bearer SVC_INTERNAL_TOKEN + v2 HMAC).
 *
 * The runner's artifact-retry-worker calls this after it drains a fallback-queue
 * batch that the live POST-hook could not deliver before the run terminated. By
 * then FlowRun.result was already persisted WITH the engine's placeholder UUIDs;
 * this endpoint swaps each placeholder for the real runArtifactId so API
 * consumers never see dangling placeholders.
 *
 * SECURITY (audit svc-H2): organizationId is resolved SERVER-SIDE from the
 * FlowRun FK — never trusted from the request body. A compromised runner /
 * leaked SVC_INTERNAL_TOKEN must not be able to reconcile a run in another org.
 *
 * Idempotent: substituting a result that no longer contains a given placeholder
 * (replay, or a run whose result never carried placeholders) is a no-op.
 */
@ApiTags('artifacts-internal')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Invalid or missing SVC_INTERNAL_TOKEN bearer.' })
@UseGuards(InternalRunnerGuard)
// RES-SVC-12: internal-plane calls are exempt from the global browser-sized
// throttle. The shared secret + v2 HMAC + nonce-replay check IS the abuse
// control here, and the ThrottlerGuard's limit is sized for browsers — so a
// recovery storm of runner retries (exactly when svc most needs to accept
// them) could be 429'd by a budget that was never meant to apply to them.
@SkipThrottle()
@Controller('internal/runs/:flowRunId/reconcile-artifacts')
// Own auth (controller-scoped guard) — exempt from the global auth pipeline.
@Public()
export class RunArtifactsReconcileInternalController {
  constructor(
    private readonly artifactService: RunArtifactService,
    @InjectRepository(FlowRun, 'read')
    private readonly flowRunReadRepo: Repository<FlowRun>,
    // RES-SVC-12r: the primary, consulted ONLY when the replica misses. The
    // runner writes the FlowRun and calls here immediately, so replica lag turned
    // a live run into a permanent-looking 404 and the runner abandoned the batch.
    @InjectRepository(FlowRun)
    private readonly flowRunPrimaryRepo: Repository<FlowRun>,
  ) {}

  @Post()
  @HttpCode(200)
  @ApiOperation({
    summary: 'Reconcile placeholder artifact UUIDs in FlowRun.result (runner only)',
    description: 'Called by the runner artifact-retry-worker after a successful fallback-queue drain re-POST. ' + 'Swaps placeholder UUIDs persisted in FlowRun.result for the real runArtifactIds returned by the re-POST.',
  })
  @ApiParam({ name: 'flowRunId', type: String, format: 'uuid', description: 'Flow run id' })
  @ApiOkResponse({ type: ReconcileArtifactsResponse, description: 'Reconcile applied (or idempotent no-op).' })
  async reconcile(@Param('flowRunId', ParseUUIDPipe) flowRunId: string, @Body() body: ReconcileArtifactsDTO): Promise<ReconcileArtifactsResponse> {
    // SECURITY (audit svc-H2): resolve orgId server-side from the FlowRun FK
    // rather than trusting any field in the request body.
    const run = await findWithReplicaFallback('artifact_reconcile', this.flowRunReadRepo, this.flowRunPrimaryRepo, (repo) =>
      repo.createQueryBuilder('r').comment('@cross-org: internal runner→svc endpoint resolves orgId from flowRunId; no org context available').select(['r.flowRunId', 'r.organizationId']).where('r.flowRunId = :flowRunId', { flowRunId }).getOne(),
    );
    if (!run) {
      throw new NotFoundException(`FlowRun ${flowRunId} not found`);
    }

    return this.artifactService.reconcileResult(run.organizationId, flowRunId, body.substitutions);
  }
}
