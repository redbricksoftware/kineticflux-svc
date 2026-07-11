import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiForbiddenResponse, ApiOkResponse, ApiOperation, ApiParam, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { TierPublicListDTO } from '@kineticflux/shared-dto/tiers/tierPublicView.dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { TierPublicViewService } from '../services/tier-public-view.service.js';

/**
 * Org-member-facing published-tiers read (Flux B Task 18a) — backs the
 * canvas tier picker. Platform-wide public config, not per-org filtered;
 * `:orgId` stays in the route purely for URL-shape consistency and
 * membership gating (PermissionsRESTGuard reads it off the path), same
 * posture as OrgTokenSvcController.creditRateCard.
 */
@ApiTags('Tiers — Org')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth cookie.' })
@ApiForbiddenResponse({ description: 'Authenticated but lacks FLOW_READ in this org.' })
@Controller('organizations/:orgId/tiers')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class TierPublicController {
  constructor(private readonly tierPublicView: TierPublicViewService) {}

  @Get('published')
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @ApiOperation({
    summary: 'Published tier capabilities, readable by any org member.',
    description: [
      'Every PUBLISHED tier-version, with a server-computed servableCapabilities existential',
      'aggregate across its candidates (a flag is true iff at least one candidate supports it;',
      'maxContextTokens is the max across candidates). Candidates and provider/model identity',
      'are never returned — disclosure-gated (opaque tier badges).',
    ].join(' '),
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Organization id.' })
  @ApiOkResponse({ type: TierPublicListDTO, description: 'Published tiers with computed capabilities.' })
  async listPublished(): Promise<TierPublicListDTO> {
    return this.tierPublicView.listPublished();
  }
}
