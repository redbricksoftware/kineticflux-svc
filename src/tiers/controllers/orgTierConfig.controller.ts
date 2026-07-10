import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiForbiddenResponse, ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiParam, ApiBody, ApiTags, ApiUnauthorizedResponse, ApiBadRequestResponse } from '@nestjs/swagger';
import { PermissionENUM, TierOrgConfigViewDTO } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { UpdateTierOrgConfigDTO } from '../dto/updateTierOrgConfig.dto.js';
import { TierOrgConfigService } from '../services/tier-org-config.service.js';
import { ProviderAllowlistService } from '../services/provider-allowlist.service.js';

@ApiTags('Tiers — Org Policy')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth cookie.' })
@ApiForbiddenResponse({ description: 'Authenticated but lacks PROVIDER_ALLOWLIST_MANAGE in this org.' })
@ApiNotFoundResponse({ description: 'Organization not found or not visible.' })
@Controller('organizations/:orgId')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class OrgTierConfigController {
  constructor(
    private readonly tierOrgConfig: TierOrgConfigService,
    private readonly providerAllowlist: ProviderAllowlistService,
  ) {}

  @ApiOperation({
    summary: "Get the org's tier-routing policy.",
    description: 'Returns the provider allowlist (empty = all providers eligible) and model-disclosure flag. Requires PROVIDER_ALLOWLIST_MANAGE in the route org.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Organization id.' })
  @ApiOkResponse({ type: TierOrgConfigViewDTO, description: "Org's tier policy." })
  @Get('tier-policy')
  @RequirePermissions(PermissionENUM.PROVIDER_ALLOWLIST_MANAGE)
  async get(@Param('orgId', ParseUUIDPipe) orgId: string): Promise<TierOrgConfigViewDTO> {
    return this.tierOrgConfig.getForOrg(orgId);
  }

  @ApiOperation({
    summary: "Update the org's tier-routing policy.",
    description: [
      'Patches the provider allowlist and/or model-disclosure flag for this org.',
      'A providerAllowlist change is rejected when it would leave any PUBLISHED tier with fewer than 2 serviceable providers (no failover).',
      'Requires PROVIDER_ALLOWLIST_MANAGE in the route org.',
    ].join(' '),
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Organization id.' })
  @ApiBody({ type: UpdateTierOrgConfigDTO })
  @ApiOkResponse({ type: TierOrgConfigViewDTO, description: "Updated org's tier policy." })
  @ApiBadRequestResponse({ description: 'Validation failure or the change would starve a published tier of failover coverage.' })
  @Patch('tier-policy')
  @RequirePermissions(PermissionENUM.PROVIDER_ALLOWLIST_MANAGE)
  async patch(@Param('orgId', ParseUUIDPipe) orgId: string, @CurrentUser() user: RequestUser, @Body() body: UpdateTierOrgConfigDTO): Promise<TierOrgConfigViewDTO> {
    if (body.providerAllowlist !== undefined) {
      await this.providerAllowlist.assertChangeKeepsCoverage(body.providerAllowlist);
    }
    return this.tierOrgConfig.update(orgId, body, user.sub);
  }
}
