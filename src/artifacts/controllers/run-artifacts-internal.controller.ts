import { Body, Controller, HttpCode, NotFoundException, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { ApiOperation, ApiParam, ApiTags, ApiUnauthorizedResponse, ApiCreatedResponse, ApiBearerAuth } from '@nestjs/swagger';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { FlowRun } from '@kineticflux/shared-dto';
import { CreateRunArtifactDTO } from '@kineticflux/shared-dto/run-artifact/dto/create-run-artifact.dto';
import { RunArtifact } from '@kineticflux/shared-dto/run-artifact/run-artifact.entity';
import { IsArray, ValidateNested, ArrayMinSize, ArrayMaxSize } from 'class-validator';
import { Type } from 'class-transformer';
import { ApiProperty } from '@nestjs/swagger';

// Cap on a single batch-create request — mirrors the list cap so one runner retry
// cannot POST more rows than the list endpoint can return. Prevents DoS via a
// single over-sized batch flooding the run_artifacts table (svc-NEW-W4-artifact-create).
const MAX_BATCH_ARTIFACTS = 200;
import { findWithReplicaFallback } from '../../shared/db/findWithReplicaFallback.js';
import { assertConnectorsInGraph, connectorsOfArtifacts } from '../helpers/connectorsInGraph.js';
import { InternalRunnerGuard } from '../guards/internal-runner.guard.js';
import { RunArtifactService } from '../services/run-artifact.service.js';
import { Public } from '../../auth/decorators/public.decorator.js';

class BatchCreateArtifactsBody {
  @ApiProperty({
    description: 'Artifact records to create (one per file written by the run).',
    type: [CreateRunArtifactDTO],
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_BATCH_ARTIFACTS)
  @ValidateNested({ each: true })
  @Type(() => CreateRunArtifactDTO)
  records!: CreateRunArtifactDTO[];
}

class BatchCreateArtifactsResponse {
  @ApiProperty({
    description: 'Created RunArtifact rows with real runArtifactId values.',
    type: [RunArtifact],
  })
  artifacts!: RunArtifact[];
}

/**
 * Internal-only endpoint for runner → svc artifact metadata creation.
 *
 * Mounted at /internal/... (NOT under /organizations/:orgId/).
 * Auth: InternalRunnerGuard (bearer token from SVC_INTERNAL_TOKEN env var).
 *
 * This endpoint is NOT exposed on the public router — it bypasses
 * AccessTokenGuard and PermissionsRESTGuard entirely.
 *
 * See: meta/docs/superpowers/specs/2026-05-08-artifact-storage-design.md §6.1, §6.3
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
@Controller('internal/runs/:flowRunId/artifacts')
// Own auth (controller-scoped guard) or unauthenticated — exempt from the global auth pipeline.
@Public()
export class RunArtifactsInternalController {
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
  @HttpCode(201)
  @ApiOperation({
    summary: 'Batch-create artifact rows (runner only)',
    description: 'Called by the runner after artifact bytes are written to the destination. ' + 'Returns the real runArtifactId values for each record so the runner can ' + 'substitute placeholder UUIDs in vertex outputs.',
  })
  @ApiParam({ name: 'flowRunId', type: String, format: 'uuid', description: 'Flow run id' })
  @ApiCreatedResponse({ type: BatchCreateArtifactsResponse, description: 'Created artifact rows.' })
  async batchCreate(@Param('flowRunId', ParseUUIDPipe) flowRunId: string, @Body() body: BatchCreateArtifactsBody): Promise<BatchCreateArtifactsResponse> {
    // SECURITY (audit svc-H2): resolve orgId server-side from the FlowRun
    // FK rather than trusting any field in the request body. A compromised
    // runner / leaked SVC_INTERNAL_TOKEN must not be able to forge artifact
    // rows attributed to a different organization.
    const run = await findWithReplicaFallback('artifact_batch', this.flowRunReadRepo, this.flowRunPrimaryRepo, (repo) =>
      repo
        .createQueryBuilder('r')
        .comment('@cross-org: internal runner→svc endpoint resolves orgId from flowRunId; no org context available')
        .select(['r.flowRunId', 'r.organizationId', 'r.flowSnapshot'])
        .where('r.flowRunId = :flowRunId', { flowRunId })
        .getOne(),
    );
    if (!run) {
      throw new NotFoundException(`FlowRun ${flowRunId} not found`);
    }
    const orgId = run.organizationId;
    // As for an agent: only the connections that this run uses.
    assertConnectorsInGraph(run.flowSnapshot, connectorsOfArtifacts(body.records));

    const artifacts = await this.artifactService.createBatch(orgId, flowRunId, body.records);
    return { artifacts };
  }
}
