import { Controller, Get, Param, ParseUUIDPipe, UseGuards } from '@nestjs/common';
import {
  ApiCookieAuth,
  ApiForbiddenResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { CurrentRateLimitDTO } from '@kineticflux/shared-dto/dist/rateLimits/CurrentRateLimitDTO';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { RateLimitsService } from '../services/rateLimits.service';

/**
 * Read-only rate-limit endpoint for the integration dashboard.
 *
 * Phase 1: GET /organizations/:orgId/rate-limits only.
 * No CRUD — the catalog is managed via seed migrations.
 *
 * Permission: FLOW_READ — same strata as the dashboard's run-aggregate reads.
 * Rationale: rate-limit consumption data is no more sensitive than run counts.
 * Using FLOW_READ also makes the endpoint useful from a future Connector
 * settings page without requiring a separate DASHBOARD_VIEW permission.
 *
 * Spec: meta/docs/superpowers/specs/2026-05-08-rate-limit-instrumentation-design.md §7
 */
@ApiTags('rate-limits')
@ApiCookieAuth('jwt')
@ApiUnauthorizedResponse({ description: 'Missing or invalid JWT cookie.' })
@ApiForbiddenResponse({ description: 'Authenticated user lacks FLOW_READ for this organization.' })
@Controller('organizations/:orgId/rate-limits')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class RateLimitsController {
  constructor(private readonly rateLimitsService: RateLimitsService) {}

  @Get()
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @ApiOperation({
    summary: 'List current rate-limit consumption for an organization',
    description: `Returns one \`CurrentRateLimitDTO\` per catalog row visible to the org (global defaults + any per-org overrides). Results are ordered by \`utilizationPct DESC NULLS LAST\` so the most-pressured vendor appears first. Redis unavailability is non-fatal — affected rows show \`utilizationPct: null\`. Requires FLOW_READ on :orgId.`,
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id.' })
  @ApiOkResponse({
    type: [CurrentRateLimitDTO],
    description: 'Rate-limit consumption per (vendor, limitName), ordered by utilization descending.',
  })
  async listForOrg(@Param('orgId', ParseUUIDPipe) orgId: string): Promise<CurrentRateLimitDTO[]> {
    return this.rateLimitsService.listForOrg(orgId);
  }
}
