import { Controller, Get, Header, Param, ParseUUIDPipe, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiForbiddenResponse, ApiOkResponse, ApiOperation, ApiParam, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { type OrgFlowDriftSummaryDTO, PermissionENUM } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { FlowDriftSummaryService } from '../services/flow-drift-summary.service.js';

@ApiTags('Component Drift')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth cookie.' })
@ApiForbiddenResponse({ description: 'Caller lacks FLOW_READ on this org.' })
// Deliberately NOT under /flows/:flowId — its own org-scoped route so it can
// never be shadowed by the flows controller's @Get(':flowId') param route.
@Controller('organizations/:orgId/flow-drift-summary')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class FlowDriftSummaryController {
  constructor(private readonly service: FlowDriftSummaryService) {}

  @ApiOperation({
    summary: 'Per-flow component-drift summary for an org',
    description: 'Returns one row per flow that has component-version drift on its draft and/or published version. Up-to-date flows are omitted. Requires FLOW_READ.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ description: 'OrgFlowDriftSummaryDTO: { items } — one row per drifted flow.' })
  @Get()
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @Header('Cache-Control', 'private, max-age=0')
  summarize(@Param('orgId', ParseUUIDPipe) orgId: string): Promise<OrgFlowDriftSummaryDTO> {
    return this.service.summarizeOrg(orgId);
  }
}
