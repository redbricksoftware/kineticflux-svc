import { Body, Controller, Param, ParseUUIDPipe, Post, UseGuards, Version } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { FlowRun, PermissionENUM } from '@kineticflux/shared-dto';
import { CurrentUser } from '../../auth/decorators/user.decorator';
import type { RequestUser } from '../../auth/decorators/user.decorator';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { PartialRunRequestDTO } from '../dto/partialRun.dto';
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
  // OR semantics: user must have FLOW_EXECUTE or FLOW_EDIT (canvas editor has both; FLOW_EXECUTE alone is sufficient).
  // True AND-gate requires a guard extension — tracked as a separate concern.
  @RequirePermissions([PermissionENUM.FLOW_EXECUTE, PermissionENUM.FLOW_EDIT])
  @Version('1')
  @Post('partial')
  async createPartialRun(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Param('flowId', ParseUUIDPipe) flowId: string,
    @Body() body: PartialRunRequestDTO,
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
