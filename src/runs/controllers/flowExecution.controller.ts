import { Body, Controller, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiGatewayTimeoutResponse,
  ApiNotFoundResponse,
  ApiOperation,
  ApiParam,
  ApiProperty,
  ApiPropertyOptional,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';
import { FlowRun, PermissionENUM, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import type { VertexRunResponse } from '../services/vertexRun.service.js';
import { CurrentUser } from '../../auth/decorators/user.decorator.js';
import type { RequestUser } from '../../auth/decorators/user.decorator.js';
import { RequireAllPermissions, RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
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

class VertexRunErrorDTO {
  @ApiProperty({ description: 'Engine error type', example: 'ComponentExecutionError', type: String, nullable: true })
  type!: string | null;

  @ApiProperty({ description: 'Error message', example: 'Request failed with status 401', type: String, nullable: true })
  message!: string | null;
}

class VertexRunResultDTO {
  @ApiProperty({ description: 'Vertex id that was executed', example: 'http-request-1', type: String })
  vertexId!: string;

  @ApiProperty({ description: 'Run row backing this execution; use it with the run-inspector endpoints', example: '6f2c7e1a-7b1d-4e1d-9f2e-2a8b1c4d6e10', type: String, format: 'uuid' })
  flowRunId!: string;

  @ApiProperty({ enum: RunStatusENUM, enumName: 'RunStatusENUM', description: 'Terminal status the vertex run reached', example: RunStatusENUM.SUCCEEDED })
  status!: RunStatusENUM;

  @ApiProperty({ description: 'Output produced by the component; null unless status is SUCCEEDED', example: {}, type: 'object', additionalProperties: true, nullable: true })
  output!: unknown;

  @ApiPropertyOptional({ description: 'Failure detail; null when status is SUCCEEDED', type: VertexRunErrorDTO, nullable: true })
  error!: VertexRunErrorDTO | null;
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
  @ApiBadRequestResponse({ description: 'Validation failure on the request body, or inputs that name a step that is not a trigger (RUN_INPUT_NOT_A_TRIGGER).' })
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

  // SECURITY (svc-094-01, ruling D13): the inputs replace the saved settings of a
  // draft step while its stored connection stays, so this is editing as well.
  @RequireAllPermissions([PermissionENUM.FLOW_EXECUTE, PermissionENUM.FLOW_EDIT])
  @Post('vertices/:vertexId/runs')
  // SECURITY (SVC-SEC-050/SVC-BUG-268): same per-org token bucket as runFlow
  // (weight=1 per call). Originally added because this route executed a
  // component inline in the svc API process; the execution moved to the worker
  // (decision D1) but the cap matters just as much now — each call creates a
  // real FlowRun and consumes real queue capacity.
  @UseGuards(OrgRunRateLimitGuard)
  @ApiOperation({
    summary: 'Run a single vertex synchronously (test execution)',
    description:
      'Executes one component vertex with the provided inputs and returns its output synchronously. Used by the editor to test a node in isolation. Execution is delegated to the runner worker (svc is not an execution host): a SINGLE_VERTEX FlowRun is enqueued against the draft graph — exactly that vertex, no upstream, seeded from the supplied inputs — and this request blocks until it reaches a terminal state. A component failure comes back as DATA (status=FAILED plus an error body), not as an HTTP error status. Requires both FLOW_EXECUTE and FLOW_EDIT.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid', description: 'Flow id the vertex belongs to' })
  @ApiParam({ name: 'vertexId', type: String, description: 'Vertex id within the flow graph' })
  @ApiCreatedResponse({ type: VertexRunResultDTO, description: 'The vertex reached a terminal state; the body carries its output or its failure detail.' })
  @ApiBadRequestResponse({ description: 'Validation failure on the inputs, or the vertex is not a component node.' })
  @ApiNotFoundResponse({ description: 'Flow or flow version not found in this organization.' })
  @ApiUnprocessableEntityResponse({ description: 'Artifact validation failed for the vertex (ARTIFACT_VALIDATION_FAILED).' })
  @ApiTooManyRequestsResponse({ description: 'Per-org enqueue rate limit exceeded (ORG_RUN_RATE_LIMIT_EXCEEDED).' })
  @ApiGatewayTimeoutResponse({ description: 'Still running at the synchronous wait deadline (VERTEX_RUN_TIMEOUT). The run is NOT cancelled — the body carries flowRunId to poll.' })
  async runVertex(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('flowId', ParseUUIDPipe) flowId: string, @Param('vertexId') vertexId: string, @Body() body: RunVertexRequestDTO, @CurrentUser() user: RequestUser): Promise<VertexRunResponse> {
    return this.vertex.runVertex(orgId, flowId, vertexId, body.inputs, user?.sub);
  }
}
