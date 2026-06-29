import { Controller, Get, Header, Param, ParseUUIDPipe, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiForbiddenResponse, ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiParam, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { type FlowComponentDriftReportDTO, PermissionENUM } from '@kineticflux/shared-dto';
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
    description: 'Walks both the draft and published FlowVersion graphs and reports every component vertex whose stamped manifest version is older than the live registry version. Returns { draft, published } per-version drift. Requires FLOW_READ.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid' })
  @ApiOkResponse({ description: 'FlowComponentDriftReportDTO: { draft, published } per-version drift.' })
  @ApiNotFoundResponse({ description: 'Flow not found in this org.' })
  @Get()
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @Header('Cache-Control', 'private, max-age=0')
  computeDrift(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('flowId', ParseUUIDPipe) flowId: string): Promise<FlowComponentDriftReportDTO> {
    return this.service.computeReport(orgId, flowId);
  }
}
