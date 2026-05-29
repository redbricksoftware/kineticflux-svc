import { Controller, Get, Header, Param, ParseUUIDPipe, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiForbiddenResponse, ApiOkResponse, ApiOperation, ApiParam, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { LatestVertexOutputDTO, PermissionENUM } from '@kineticflux/shared-dto';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RunInspectorService } from '../services/runInspector.service.js';

/**
 * GET /organizations/:orgId/flows/:flowId/vertices/:vertexId/latest-output
 *
 * Returns the most recent FlowRun output for a vertex within a flow. The
 * Data Mapper modal calls this when its `source` input is wired to an
 * upstream vertex so it can populate the Source pane without forcing the
 * user to paste sample JSON.
 *
 * Spec: meta/docs/superpowers/specs/2026-05-16-data-mapper-upstream-source-design.md
 */
@ApiTags('Flows')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth cookie.' })
@ApiForbiddenResponse({ description: 'Caller lacks FLOW_READ permission for this organization.' })
@Controller('organizations/:orgId/flows/:flowId')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class FlowLatestVertexOutputController {
  constructor(private readonly inspector: RunInspectorService) {}

  @Get('vertices/:vertexId/latest-output')
  @ApiOperation({
    summary: 'Get the most recent FlowRun output for a vertex within a flow',
    description:
      'Looks up the latest FlowRun (newest first by createdAt) whose result.outputs ' +
      "contains the requested vertexId, and returns that vertex's output object along " +
      'with the flowRunId and finishedAt. Returns a null envelope when no run has yet ' +
      'produced output for this vertex. Requires FLOW_READ.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid' })
  @ApiParam({ name: 'vertexId', type: String, description: 'Author-assigned vertexId in the flow graph' })
  @ApiOkResponse({ type: LatestVertexOutputDTO })
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @Header('Cache-Control', 'private, max-age=10')

  getLatestVertexOutput(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('flowId', ParseUUIDPipe) flowId: string, @Param('vertexId') vertexId: string): Promise<LatestVertexOutputDTO> {
    return this.inspector.getLatestVertexOutput(orgId, flowId, vertexId);
  }
}
