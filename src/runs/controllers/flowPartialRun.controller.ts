import { Body, Controller, HttpCode, Logger, Param, ParseUUIDPipe, Post, UseGuards, Version } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { CreatePartialRunDTO, FlowRun, PartialRunPreviewRequestDTO, PartialRunPreviewResponseDTO, PermissionENUM } from '@kineticflux/shared-dto';
import { CurrentUser } from '../../auth/decorators/user.decorator';
import type { RequestUser } from '../../auth/decorators/user.decorator';
import { RequireAllPermissions } from '../../auth/decorators/permissions.decorator';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { RunsEnqueueService } from '../services/runsEnqueue.service';

@ApiTags('runs')
@ApiResponse({ status: 401, description: 'Not Authorized.' })
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
@Controller('organizations/:orgId/flows/:flowId/runs')
export class FlowPartialRunController {
  private readonly log = new Logger(FlowPartialRunController.name);

  constructor(private readonly enqueue: RunsEnqueueService) {}

  @ApiOperation({ summary: 'Enqueue a partial run from a specific vertex' })
  @ApiResponse({ status: 201, description: 'Partial run enqueued.' })
  @ApiResponse({ status: 400, description: 'Invalid targetVertexId or vertex is not a component node.' })
  @ApiResponse({ status: 404, description: 'Organization, flow, or vertex not found.' })
  @ApiResponse({ status: 409, description: 'Flow is disabled.' })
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

  @ApiOperation({ summary: 'Preview which upstream vertices can be reused for a partial run' })
  @ApiResponse({ status: 200, description: 'Reuse plan computed.' })
  @ApiResponse({ status: 400, description: 'targetVertexId is not a component node.' })
  @ApiResponse({ status: 404, description: 'Organization, flow, or vertex not found.' })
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
