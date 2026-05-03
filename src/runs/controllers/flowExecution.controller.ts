import {
  Body,
  Controller,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import {
  FlowRun,
  PermissionENUM,
  RunTriggerENUM,
} from '@integrationbuilder/shared-dto';
import type { VertexRunResult } from '@integrationbuilder/runner';
import { CurrentUser } from '../../auth/decorators/user.decorator';
import type { RequestUser } from '../../auth/decorators/user.decorator';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { EnqueueRunRequestDTO } from '../dto/enqueueRun.dto';
import { RunVertexRequestDTO } from '../dto/runVertex.dto';
import { RunsEnqueueService } from '../services/runsEnqueue.service';
import { VertexRunService } from '../services/vertexRun.service';

@ApiTags('flows')
@Controller('organizations/:orgId/flows/:flowId')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
@RequirePermissions(PermissionENUM.FLOW_EXECUTE)
export class FlowExecutionController {
  constructor(
    private readonly enqueue: RunsEnqueueService,
    private readonly vertex: VertexRunService,
  ) {}

  @Post('runs')
  async runFlow(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Param('flowId', ParseUUIDPipe) flowId: string,
    @Body() body: EnqueueRunRequestDTO,
    @CurrentUser() user: RequestUser,
  ): Promise<{ flowRunId: string }> {
    const run: FlowRun = await this.enqueue.enqueue({
      organizationId: orgId,
      flowId,
      actorUserId: user?.sub,
      triggeredBy: body.triggeredBy ?? RunTriggerENUM.API,
      inputs: body.inputs,
      timeoutSeconds: body.timeoutSeconds,
      maxRetries: body.maxRetries,
    });
    return { flowRunId: run.flowRunId };
  }

  @Post('vertices/:vertexId/runs')
  async runVertex(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Param('flowId', ParseUUIDPipe) flowId: string,
    @Param('vertexId') vertexId: string,
    @Body() body: RunVertexRequestDTO,
    @CurrentUser() user: RequestUser,
  ): Promise<VertexRunResult> {
    return this.vertex.runVertex(
      orgId,
      flowId,
      vertexId,
      body.inputs,
      user?.sub,
    );
  }
}
