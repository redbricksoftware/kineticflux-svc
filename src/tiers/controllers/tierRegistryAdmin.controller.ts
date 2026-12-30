import { Body, Controller, Patch, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiForbiddenResponse, ApiOperation, ApiQuery, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { PermissionENUM } from '@kineticflux/shared-dto';
import type { ModelCapabilityDTO } from '@kineticflux/shared-dto/tiers/modelCapability.dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { CurrentUser } from '../../auth/decorators/user.decorator.js';
import type { RequestUser } from '../../auth/decorators/user.decorator.js';
import { auditActorFields, auditActorOf } from '../../auth/helpers/auditActor.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { TokenSvcClientService } from '../../token-svc/services/token-svc-client.service.js';

/**
 * The capabilities of a model in the catalog of the token service, which decide whether it may be behind
 * a tier. A published tier-version keeps those that it was checked with: publish another version to use
 * corrected ones. The tiers themselves are in svc (TierRoutingAdminController).
 */
@ApiTags('Token-svc — Admin — Tier Registry')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid JWT cookie.' })
@ApiForbiddenResponse({ description: 'Authenticated user lacks TIER_CONFIGURE.' })
@Controller('admin/token-svc')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class TierRegistryAdminController {
  constructor(
    private readonly client: TokenSvcClientService,
    private readonly events: KFEventEmitterV2,
  ) {}

  @Patch('catalog/models/capabilities')
  @RequirePermissions(PermissionENUM.TIER_CONFIGURE)
  @ApiOperation({ summary: "Update a model's declared capabilities (full-set — all 5 fields required, no partial patch)." })
  @ApiQuery({ name: 'provider', required: true })
  @ApiQuery({ name: 'modelSlug', required: true })
  async updateModelCapabilities(@Query('provider') provider: string, @Query('modelSlug') modelSlug: string, @Body() body: Record<string, unknown>, @CurrentUser() user: RequestUser): Promise<ModelCapabilityDTO> {
    // Thin passthrough: token-svc's UpdateModelCapabilitiesDto (BadRequestException on
    // missing provider/modelSlug query params, full-set required body) validates —
    // this proxy does not duplicate that validation.
    const row = await this.client.adminPatch<ModelCapabilityDTO>('/v1/admin/catalog/models/capabilities', body, { provider, modelSlug });
    this.events.emit('tier_registry.model_capabilities.updated', { provider, modelSlug, ...auditActorFields(auditActorOf(user)) });
    return row;
  }
}
