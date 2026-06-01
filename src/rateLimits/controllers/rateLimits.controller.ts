import { Controller, Get, Param, ParseUUIDPipe } from '@nestjs/common';
import { ApiOperation, ApiParam, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { PermissionENUM } from '@kineticflux/shared-dto';
import type { CurrentRateLimitDTO } from '@kineticflux/shared-dto/rateLimits/CurrentRateLimitDTO';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { RateLimitsService } from '../services/rateLimits.service.js';

@ApiTags('rate-limits')
@Controller('organizations/:orgId/rate-limits')
export class RateLimitsController {
  constructor(private readonly rateLimits: RateLimitsService) {}

  @Get()
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @ApiOperation({
    summary: 'Get current rate-limit utilization for all catalog entries in this org',
    description:
      'Returns the sliding-window call count and utilization percentage for every ' +
      'ConnectorRateLimit catalog row applicable to this org (global defaults + ' +
      'any org-specific overrides). Results are sorted by utilizationPct DESC NULLS LAST.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ description: 'Array of CurrentRateLimitDTO sorted by utilizationPct DESC NULLS LAST.' })
  async list(@Param('orgId', ParseUUIDPipe) orgId: string): Promise<CurrentRateLimitDTO[]> {
    return this.rateLimits.listForOrg(orgId);
  }
}
