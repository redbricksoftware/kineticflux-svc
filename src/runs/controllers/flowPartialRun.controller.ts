import { Body, Controller, Param, ParseUUIDPipe, Post, UseGuards, Version } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { CreatePartialRunDTO, FlowRun, PermissionENUM } from '@kineticflux/shared-dto';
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
  constructor(private readonly enqueue: RunsEnqueueService) {}

  @ApiOperation({ summary: 'Enqueue a partial run from a specific vertex' })
  @ApiResponse({ status: 201, description: 'Partial run enqueued.' })
  @ApiResponse({ status: 400, description: 'Invalid targetVertexId or vertex is not a component node.' })
  @ApiResponse({ status: 404, description: 'Organization, flow, or vertex not found.' })
  @ApiResponse({ status: 409, description: 'Flow is disabled.' })
  @RequireAllPermissions([PermissionENUM.FLOW_EXECUTE, PermissionENUM.FLOW_EDIT])
  @Version('1')
  @Post('partial')
  async createPartialRun(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Param('flowId', ParseUUIDPipe) flowId: string,
    @Body() body: CreatePartialRunDTO,
    @CurrentUser() user: RequestUser,
  ): Promise<{ flowRunId: string; kind: string }> {
    const run: FlowRun = await this.enqueue.enqueuePartial({
      organizationId: orgId,
      flowId,
      targetVertexId: body.targetVertexId,
      actorUserId: user?.sub,
    });
    return { flowRunId: run.flowRunId, kind: run.kind };
  }
}
