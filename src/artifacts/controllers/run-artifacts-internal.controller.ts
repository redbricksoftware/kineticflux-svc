import {
  Body,
  Controller,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import {
  ApiOperation,
  ApiParam,
  ApiTags,
  ApiUnauthorizedResponse,
  ApiCreatedResponse,
  ApiBearerAuth,
} from '@nestjs/swagger';
import { CreateRunArtifactDTO } from '@kineticflux/shared-dto/dist/run-artifact/dto/create-run-artifact.dto';
import { RunArtifact } from '@kineticflux/shared-dto/dist/run-artifact/run-artifact.entity';
import { IsArray, ValidateNested, ArrayMinSize } from 'class-validator';
import { Type } from 'class-transformer';
import { ApiProperty } from '@nestjs/swagger';
import { InternalRunnerGuard } from '../guards/internal-runner.guard';
import { RunArtifactService } from '../services/run-artifact.service';

class BatchCreateArtifactsBody {
  @ApiProperty({
    description: 'Artifact records to create (one per file written by the run).',
    type: [CreateRunArtifactDTO],
  })
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => CreateRunArtifactDTO)
  records: CreateRunArtifactDTO[];
}

class BatchCreateArtifactsResponse {
  @ApiProperty({
    description: 'Created RunArtifact rows with real runArtifactId values.',
    type: [RunArtifact],
  })
  artifacts: RunArtifact[];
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
@Controller('internal/runs/:flowRunId/artifacts')
export class RunArtifactsInternalController {
  constructor(private readonly artifactService: RunArtifactService) {}

  @Post()
  @HttpCode(201)
  @ApiOperation({
    summary: 'Batch-create artifact rows (runner only)',
    description:
      'Called by the runner after artifact bytes are written to the destination. ' +
      'Returns the real runArtifactId values for each record so the runner can ' +
      'substitute placeholder UUIDs in vertex outputs.',
  })
  @ApiParam({ name: 'flowRunId', type: String, format: 'uuid', description: 'Flow run id' })
  @ApiCreatedResponse({ type: BatchCreateArtifactsResponse, description: 'Created artifact rows.' })
  async batchCreate(
    @Param('flowRunId', ParseUUIDPipe) flowRunId: string,
    @Body() body: BatchCreateArtifactsBody,
  ): Promise<BatchCreateArtifactsResponse> {
    // orgId comes from the first record (all records in a batch are from the same run)
    const orgId = body.records[0]?.flowRunId
      ? body.records[0].flowRunId === flowRunId
        ? this.extractOrgId(body.records)
        : body.records[0].flowRunId
      : flowRunId;

    const artifacts = await this.artifactService.createBatch(
      orgId,
      flowRunId,
      body.records,
    );
    return { artifacts };
  }

  /**
   * Extract orgId from the records. In practice the runner includes organizationId
   * in the body via a separate field. For Phase 1 the runner sets flowRunId on
   * each record and orgId is resolved server-side via the flow run FK.
   *
   * Since this is a Phase 1 path, we use a sentinel approach: the runner includes
   * organizationId as a property on the record body. We fall back to the first
   * record's flowRunId if that's not available.
   */
  private extractOrgId(records: CreateRunArtifactDTO[]): string {
    const first = records[0] as CreateRunArtifactDTO & { organizationId?: string };
    return first?.organizationId ?? first.flowRunId;
  }
}
