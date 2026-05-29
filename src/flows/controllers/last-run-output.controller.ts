import { Controller, Get, Param, ParseUUIDPipe, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiForbiddenResponse, ApiOkResponse, ApiOperation, ApiParam, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { LastRunVertexOutputDTO, PermissionENUM } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { LastRunOutputService } from '../services/last-run-output.service.js';

@ApiTags('Flows')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth cookie.' })
@ApiForbiddenResponse({ description: 'Caller lacks the required permission for this organization.' })
@Controller('organizations/:orgId/flows')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class LastRunOutputController {
  constructor(private readonly lastRunOutputService: LastRunOutputService) {}

  @Get(':flowId/vertices/:vertexId/last-run-output')
  @ApiOperation({
    summary: 'Get last-run output for a vertex',
    description:
      'Returns the output map from the most recent SUCCEEDED run that produced output for the requested vertex. Used by the field-selector picker to seed its source pane. Returns null fields when no run has produced output for this vertex. Requires FLOW_EDIT.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid', description: 'Flow id' })
  @ApiParam({ name: 'vertexId', type: String, description: 'Vertex id within the flow graph' })
  @ApiOkResponse({ type: LastRunVertexOutputDTO, description: 'Last-run output for the vertex.' })
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  async getLastRunOutput(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Param('flowId', ParseUUIDPipe) flowId: string,
    @Param('vertexId') vertexId: string,
    @CurrentUser() _user: RequestUser,
  ): Promise<LastRunVertexOutputDTO> {
    return this.lastRunOutputService.getLastRunOutput(orgId, flowId, vertexId);
  }
}
