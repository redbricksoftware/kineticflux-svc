import { Body, Controller, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { ApiBadRequestResponse, ApiBearerAuth, ApiCreatedResponse, ApiForbiddenResponse, ApiNotFoundResponse, ApiOperation, ApiParam, ApiProperty, ApiTags, ApiTooManyRequestsResponse, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { FlowRun, PermissionENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import type { VertexRunResult } from '@kineticflux/runner';
import { CurrentUser } from '../../auth/decorators/user.decorator.js';
import type { RequestUser } from '../../auth/decorators/user.decorator.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { OrgRunRateLimitGuard } from '../guards/org-run-rate-limit.guard.js';
import { EnqueueRunRequestDTO } from '../dto/enqueueRun.dto.js';
import { RunVertexRequestDTO } from '../dto/runVertex.dto.js';
import { RunsEnqueueService } from '../services/runsEnqueue.service.js';
import { VertexRunService } from '../services/vertexRun.service.js';

class EnqueuedRunResponseDTO {
  @ApiProperty({ description: 'Id of the newly-enqueued flow run', example: '6f2c7e1a-7b1d-4e1d-9f2e-2a8b1c4d6e10', type: String, format: 'uuid' })
  flowRunId!: string;
}

class VertexRunResultDTO {
  @ApiProperty({ description: 'Vertex id that was executed', example: 'http-request-1', type: String })
  vertexId!: string;

  @ApiProperty({ description: 'Output produced by the component for this vertex', example: {}, type: 'object', additionalProperties: true })
  output!: unknown;
}

@ApiTags('Flows')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth cookie.' })
@ApiForbiddenResponse({ description: 'Caller lacks FLOW_EXECUTE permission for this organization.' })
@Controller('organizations/:orgId/flows/:flowId')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
@RequirePermissions(PermissionENUM.FLOW_EXECUTE)
export class FlowExecutionController {
  constructor(
    private readonly enqueue: RunsEnqueueService,
    private readonly vertex: VertexRunService,
  ) {}

  @Post('runs')
  // SECURITY (XC-dos-limits-F3): per-org Redis token-bucket guard runs before
  // any DB or queue work. Caps run enqueue depth at ORG_RUN_RATE_LIMIT_PER_MIN
  // (default 60/min) regardless of AI/non-AI content, closing the queue-flood
  // DoS vector for authenticated FLOW_EXECUTE holders.
  @UseGuards(OrgRunRateLimitGuard)
  @ApiOperation({
    summary: 'Enqueue a flow run',
    description: 'Snapshots the flow graph and enqueues a new run. Returns immediately with the new flowRunId; subscribe to GET /runs/:id/events for status. Emits run.enqueued. Requires FLOW_EXECUTE.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid', description: 'Flow id to execute' })
  @ApiCreatedResponse({ type: EnqueuedRunResponseDTO, description: 'The newly-enqueued flow run.' })
  @ApiBadRequestResponse({ description: 'Validation failure on the request body.' })
  @ApiNotFoundResponse({ description: 'Flow not found in this organization or no published version when mode=prod.' })
  @ApiTooManyRequestsResponse({ description: 'Per-org enqueue rate limit exceeded (ORG_RUN_RATE_LIMIT_EXCEEDED).' })
  async runFlow(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('flowId', ParseUUIDPipe) flowId: string, @Body() body: EnqueueRunRequestDTO, @CurrentUser() user: RequestUser): Promise<{ flowRunId: string }> {
    const run: FlowRun = await this.enqueue.enqueue({
      organizationId: orgId,
      flowId,
      actorUserId: user?.sub,
      triggeredBy: body.triggeredBy ?? RunTriggerENUM.API,
      triggerId: null,
      inputs: body.inputs,
      timeoutSeconds: body.timeoutSeconds,
      maxRetries: body.maxRetries,
      mode: body.mode,
    });
    return { flowRunId: run.flowRunId };
  }

  @Post('vertices/:vertexId/runs')
  // SECURITY (SVC-SEC-050/SVC-BUG-268): this synchronous route executes a
  // component inline in the svc API process (can drive outbound HTTP /
  // LLM calls) but, unlike runFlow on the same controller, previously carried
  // no per-org rate cap — only the class-level auth/permission guards. Same
  // guard + bucket as runFlow (weight=1 per call).
  @UseGuards(OrgRunRateLimitGuard)
  @ApiOperation({
    summary: 'Run a single vertex synchronously (test execution)',
    description: 'Executes one component vertex with the provided inputs and returns its output synchronously. Used by the editor to test a node in isolation. No FlowRun row is persisted. Requires FLOW_EXECUTE.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid', description: 'Flow id the vertex belongs to' })
  @ApiParam({ name: 'vertexId', type: String, description: 'Vertex id within the flow graph' })
  @ApiCreatedResponse({ type: VertexRunResultDTO, description: 'The output produced by the component.' })
  @ApiBadRequestResponse({ description: 'Validation failure on the inputs or vertex is not a component node.' })
  @ApiNotFoundResponse({ description: 'Flow or vertex not found in this organization.' })
  @ApiTooManyRequestsResponse({ description: 'Per-org enqueue rate limit exceeded (ORG_RUN_RATE_LIMIT_EXCEEDED).' })
  async runVertex(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('flowId', ParseUUIDPipe) flowId: string, @Param('vertexId') vertexId: string, @Body() body: RunVertexRequestDTO, @CurrentUser() user: RequestUser): Promise<VertexRunResult> {
    return this.vertex.runVertex(orgId, flowId, vertexId, body.inputs, user?.sub);
  }
}
