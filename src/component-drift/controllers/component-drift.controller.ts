import { Controller, Get, Header, Param, ParseUUIDPipe, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiForbiddenResponse, ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiParam, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { type FlowComponentDriftDTO, PermissionENUM } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { ComponentDriftService } from '../services/component-drift.service.js';

@ApiTags('Component Drift')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth cookie.' })
@ApiForbiddenResponse({ description: 'Caller lacks FLOW_READ on this org.' })
@Controller('organizations/:orgId/flows/:flowId/component-drift')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class ComponentDriftController {
  constructor(private readonly service: ComponentDriftService) {}

  @ApiOperation({
    summary: 'Per-vertex drift report for a flow',
    description: 'Walks the published-or-draft FlowVersion graph and reports every component vertex whose stamped manifest version is older than the live registry version. Requires FLOW_READ.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid' })
  @ApiOkResponse({ description: 'FlowComponentDriftDTO; drift array is empty when fully up-to-date.' })
  @ApiNotFoundResponse({ description: 'Flow not found in this org.' })
  @Get()
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @Header('Cache-Control', 'private, max-age=0')

  computeDrift(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('flowId', ParseUUIDPipe) flowId: string): Promise<FlowComponentDriftDTO> {
    return this.service.computeDrift(orgId, flowId);
  }
}
