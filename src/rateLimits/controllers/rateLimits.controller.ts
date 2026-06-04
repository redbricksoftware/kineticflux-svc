import { Controller, Get, Param, ParseUUIDPipe, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiParam, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { PermissionENUM } from '@kineticflux/shared-dto';
import type { CurrentRateLimitDTO } from '@kineticflux/shared-dto/rateLimits/CurrentRateLimitDTO';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { RateLimitsService } from '../services/rateLimits.service.js';

@ApiTags('rate-limits')
@Controller('organizations/:orgId/rate-limits')
// Belt-and-suspenders: the global APP_GUARD chain already enforces authn+authz,
// but declaring the guards explicitly (matching MembershipController /
// OrganizationController) makes this org-scoped route's protection obvious on
// inspection and survives any change to the global registration. (svc-auth-rbac-6)
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class RateLimitsController {
  constructor(private readonly rateLimits: RateLimitsService) {}

  @Get()
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @ApiOperation({
    summary: 'Get current rate-limit utilization for all catalog entries in this org',
    description:
      'Returns the sliding-window call count and utilization percentage for every ' + 'ConnectorRateLimit catalog row applicable to this org (global defaults + ' + 'any org-specific overrides). Results are sorted by utilizationPct DESC NULLS LAST.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ description: 'Array of CurrentRateLimitDTO sorted by utilizationPct DESC NULLS LAST.' })
  async list(@Param('orgId', ParseUUIDPipe) orgId: string): Promise<CurrentRateLimitDTO[]> {
    return this.rateLimits.listForOrg(orgId);
  }
}
