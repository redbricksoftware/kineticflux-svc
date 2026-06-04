import { Controller, Get, Param, ParseUUIDPipe, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiForbiddenResponse, ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiParam, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RunErrorDTO } from '../dto/runError.dto.js';
import { RunVertexInputDTO } from '../dto/runVertexInput.dto.js';
import { RunVertexOutputDTO } from '../dto/runVertexOutput.dto.js';
import { RunInspectorService } from '../services/runInspector.service.js';

@ApiTags('Runs')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth cookie.' })
@ApiForbiddenResponse({ description: 'Caller lacks FLOW_READ permission for this organization.' })
@Controller('organizations/:orgId/runs/:flowRunId')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class RunInspectorController {
  constructor(private readonly inspector: RunInspectorService) {}

  @Get('vertices/:vertexId/output')
  @ApiOperation({
    summary: 'Get the output produced by a vertex within a finished run',
    description: 'Returns the component output stored on FlowRuns.result.outputs[vertexId]. Returns null if the vertex never produced output (e.g., upstream failure or run still in flight). Requires FLOW_READ.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'flowRunId', type: String, format: 'uuid', description: 'Flow-run id' })
  @ApiParam({ name: 'vertexId', type: String, description: 'Vertex id within the flow graph' })
  @ApiOkResponse({ type: RunVertexOutputDTO, description: 'The vertex output (or null when not yet available).' })
  @ApiNotFoundResponse({ description: 'Run not found in this organization.' })
  @RequirePermissions(PermissionENUM.FLOW_READ)
  // vertexId intentionally omits ParseUUIDPipe: vertex ids are free-form
  // xyflow node ids (arbitrary strings), not UUIDs. Validation is done inside
  // RunInspectorService against the stored flowSnapshot.
  getVertexOutput(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('flowRunId', ParseUUIDPipe) flowRunId: string, @Param('vertexId') vertexId: string): Promise<RunVertexOutputDTO> {
    return this.inspector.getVertexOutput(orgId, flowRunId, vertexId);
  }

  @Get('vertices/:vertexId/input')
  @ApiOperation({
    summary: 'Get the input a vertex received within a finished run',
    description:
      'Reassembles the input the vertex received from FlowRuns.flowSnapshot (static node.data) merged with FlowRuns.result.outputs[upstreamVertexId] indexed by edge.sourceHandle. Returns { input: null } when the vertex is not in the snapshot. Requires FLOW_READ.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'flowRunId', type: String, format: 'uuid', description: 'Flow-run id' })
  @ApiParam({ name: 'vertexId', type: String, description: 'Vertex id within the flow graph' })
  @ApiOkResponse({ type: RunVertexInputDTO, description: 'The reconstructed vertex input (or null when the vertex is not in the snapshot).' })
  @ApiNotFoundResponse({ description: 'Run not found in this organization.' })
  @RequirePermissions(PermissionENUM.FLOW_READ)
  // vertexId intentionally omits ParseUUIDPipe: free-form xyflow node id (see above).
  getVertexInput(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('flowRunId', ParseUUIDPipe) flowRunId: string, @Param('vertexId') vertexId: string): Promise<RunVertexInputDTO> {
    return this.inspector.getVertexInput(orgId, flowRunId, vertexId);
  }

  @Get('error')
  @ApiOperation({
    summary: 'Get the terminal error for a finished run',
    description: 'Returns the terminal error JSON from FlowRuns.error. Returns { error: null } if the run has not failed. Requires FLOW_READ.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'flowRunId', type: String, format: 'uuid', description: 'Flow-run id' })
  @ApiOkResponse({ type: RunErrorDTO, description: 'The terminal error JSON (or null if not failed).' })
  @ApiNotFoundResponse({ description: 'Run not found in this organization.' })
  @RequirePermissions(PermissionENUM.FLOW_READ)
  getError(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('flowRunId', ParseUUIDPipe) flowRunId: string): Promise<RunErrorDTO> {
    return this.inspector.getError(orgId, flowRunId);
  }
}
