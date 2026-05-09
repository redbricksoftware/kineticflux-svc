import { Body, Controller, HttpCode, Logger, Param, ParseUUIDPipe, Post, UseGuards, Version } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiConflictResponse,
  ApiCookieAuth,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiProperty,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { CreatePartialRunDTO, FlowRun, FlowRunKindENUM, PartialRunPreviewRequestDTO, PartialRunPreviewResponseDTO, PermissionENUM } from '@kineticflux/shared-dto';
import { CurrentUser } from '../../auth/decorators/user.decorator';
import type { RequestUser } from '../../auth/decorators/user.decorator';
import { RequireAllPermissions } from '../../auth/decorators/permissions.decorator';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { RunsEnqueueService } from '../services/runsEnqueue.service';

class PartialRunCreatedResponseDTO {
  @ApiProperty({ description: 'Id of the newly-enqueued partial run', example: '6f2c7e1a-7b1d-4e1d-9f2e-2a8b1c4d6e10', type: String, format: 'uuid' })
  flowRunId: string;

  @ApiProperty({ description: 'Run kind; always PARTIAL for this endpoint', example: FlowRunKindENUM.PARTIAL, type: String })
  kind: string;
}

@ApiTags('Runs')
@ApiCookieAuth('jwt')
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth cookie.' })
@ApiForbiddenResponse({ description: 'Caller lacks the required permission for this organization.' })
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
@Controller('organizations/:orgId/flows/:flowId/runs')
export class FlowPartialRunController {
  private readonly log = new Logger(FlowPartialRunController.name);

  constructor(private readonly enqueue: RunsEnqueueService) {}

  @ApiOperation({
    summary: 'Enqueue a partial run from a specific vertex',
    description: 'Enqueues a partial run that executes the target vertex and its transitive upstream dependencies. Use reuseStrategy=REUSE to honor cached outputs from prior runs. Emits run.enqueued. Requires both FLOW_EXECUTE and FLOW_EDIT.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid', description: 'Flow id' })
  @ApiCreatedResponse({ type: PartialRunCreatedResponseDTO, description: 'Partial run enqueued.' })
  @ApiBadRequestResponse({ description: 'Invalid targetVertexId or vertex is not a component node.' })
  @ApiNotFoundResponse({ description: 'Organization, flow, or vertex not found.' })
  @ApiConflictResponse({ description: 'Flow is disabled.' })
  @RequireAllPermissions([PermissionENUM.FLOW_EXECUTE, PermissionENUM.FLOW_EDIT])
  @Version('1')
  @Post('partial')
  async createPartialRun(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('flowId', ParseUUIDPipe) flowId: string, @Body() body: CreatePartialRunDTO, @CurrentUser() user: RequestUser): Promise<{ flowRunId: string; kind: string }> {
    this.log.log(
      `POST partial-run org=${orgId} flow=${flowId} target=${body.targetVertexId} reuse=${body.reuseStrategy ?? 'none'} user=${user?.sub ?? '-'}`,
    );
    const run: FlowRun = await this.enqueue.enqueuePartial({
      organizationId: orgId,
      flowId,
      targetVertexId: body.targetVertexId,
      reuseStrategy: body.reuseStrategy,
      actorUserId: user?.sub,
    });
    return { flowRunId: run.flowRunId, kind: run.kind };
  }

  @ApiOperation({
    summary: 'Preview which upstream vertices can be reused for a partial run',
    description: 'Computes the reuse plan for a partial run rooted at targetVertexId without enqueuing anything. Returns the partition of {reusable, mustReExecute} plus the contributing run\'s enqueuedAt. Requires both FLOW_EXECUTE and FLOW_EDIT.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid', description: 'Flow id' })
  @ApiOkResponse({ type: PartialRunPreviewResponseDTO, description: 'Reuse plan computed.' })
  @ApiBadRequestResponse({ description: 'targetVertexId is not a component node.' })
  @ApiNotFoundResponse({ description: 'Organization, flow, or vertex not found.' })
  @RequireAllPermissions([PermissionENUM.FLOW_EXECUTE, PermissionENUM.FLOW_EDIT])
  @HttpCode(200)
  @Version('1')
  @Post('partial/preview')
  async previewPartialRun(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('flowId', ParseUUIDPipe) flowId: string, @Body() body: PartialRunPreviewRequestDTO): Promise<PartialRunPreviewResponseDTO> {
    const r = await this.enqueue.previewReuse({
      organizationId: orgId,
      flowId,
      targetVertexId: body.targetVertexId,
    });
    return {
      reusable: r.reusable,
      mustReExecute: r.mustReExecute,
      lastRunAt: r.lastRunAt?.toISOString(),
    };
  }
}
