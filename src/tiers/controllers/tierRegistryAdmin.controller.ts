import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiForbiddenResponse, ApiOkResponse, ApiOperation, ApiParam, ApiQuery, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { TierRoutingViewDTO } from '@kineticflux/shared-dto/tiers/tierRouting.dto';
import type { ModelCapabilityDTO } from '@kineticflux/shared-dto/tiers/modelCapability.dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { CurrentUser } from '../../auth/decorators/user.decorator.js';
import type { RequestUser } from '../../auth/decorators/user.decorator.js';
import { auditActorFields, auditActorOf } from '../../auth/helpers/auditActor.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { ObjectBodyPipe } from '../../token-svc/objectBody.pipe.js';
import { TokenSvcClientService } from '../../token-svc/services/token-svc-client.service.js';

/** What token-svc answers about a tier-version, as far as the audit log names it. */
type TierVersion = { id?: string; tierKey?: string; version?: string } | undefined;

const named = (row: TierVersion, id = row?.id) => ({ id, tierKey: row?.tierKey, version: row?.version });

/**
 * PLATFORM_ADMIN proxy onto token-svc's tier-routing authoring surface
 * (AdminTierController) + the catalog capability-update route
 * (AdminCatalogController.updateModelCapabilities). Backs the Phase-5
 * tier-authoring screen and is the sole consumer of TIER_CONFIGURE/TIER_VIEW.
 *
 * Follows the per-route proxy convention on AdminTokenSvcController exactly —
 * same base path, same guard stack, same "thin passthrough body, token-svc
 * owns validation" posture used by that controller's newer (Task 17b) routes.
 */
@ApiTags('Token-svc — Admin — Tier Registry')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid JWT cookie.' })
@ApiForbiddenResponse({ description: 'Authenticated user lacks TIER_VIEW/TIER_CONFIGURE.' })
@Controller('admin/token-svc')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class TierRegistryAdminController {
  constructor(
    private readonly client: TokenSvcClientService,
    private readonly events: KFEventEmitterV2,
  ) {}

  @Get('tier-routing/published')
  @RequirePermissions(PermissionENUM.TIER_VIEW)
  @ApiOperation({ summary: 'Every PUBLISHED tier-version across all tier keys.' })
  @ApiOkResponse({ description: 'token-svc {items,nextCursor} list envelope, passed through unchanged.' })
  async listPublished(): Promise<{ items: TierRoutingViewDTO[]; nextCursor: string | null }> {
    return this.client.adminGet<{ items: TierRoutingViewDTO[]; nextCursor: string | null }>('/v1/admin/tier-routing/published');
  }

  @Get('tier-routing/drafts')
  @RequirePermissions(PermissionENUM.TIER_VIEW)
  @ApiOperation({ summary: 'Every DRAFT tier-version with its id, newest first.' })
  @ApiOkResponse({ description: 'token-svc {items,nextCursor} list envelope, passed through unchanged.' })
  async listDrafts(): Promise<unknown> {
    return this.client.adminGet('/v1/admin/tier-routing/drafts');
  }

  @Get('tier-routing/:id/margin-readout')
  @RequirePermissions(PermissionENUM.TIER_VIEW)
  @ApiOperation({ summary: 'Per-candidate capability verdict + margin/admissibility readout for a tier-version (works pre- and post-publish).' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  async marginReadout(@Param('id', ParseUUIDPipe) id: string): Promise<unknown> {
    return this.client.adminGet(`/v1/admin/tier-routing/${id}/margin-readout`);
  }

  @Post('tier-routing')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(PermissionENUM.TIER_CONFIGURE)
  @ApiOperation({ summary: 'Create a DRAFT tier-version (routing half).' })
  async createDraft(@Body(ObjectBodyPipe) body: Record<string, unknown>, @CurrentUser() user: RequestUser): Promise<unknown> {
    // Thin passthrough: token-svc's CreateTierRoutingDTO validates the body shape
    // (tierKey/version/candidates/capabilityFloor/slaProfile) — this proxy does
    // not duplicate that validation (same posture as credit/tier-rates above).
    const row = await this.client.adminPost<TierVersion>('/v1/admin/tier-routing', body);
    this.events.emit('tier_registry.draft_created', { ...named(row), ...auditActorFields(auditActorOf(user)) });
    return row;
  }

  @Patch('tier-routing/:id')
  @RequirePermissions(PermissionENUM.TIER_CONFIGURE)
  @ApiOperation({
    summary:
      'Edit a DRAFT tier-version (candidates, capabilityFloor, slaProfile): each field that is given replaces the whole field. 409 once it is published, and 409 TIER_DRAFT_CHANGED with the draft as it is now in `current` when it is no longer at `expectedRevision`.',
  })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  async updateDraft(@Param('id', ParseUUIDPipe) id: string, @Body(ObjectBodyPipe) body: Record<string, unknown>, @CurrentUser() user: RequestUser): Promise<unknown> {
    const row = await this.client.adminPatch<TierVersion>(`/v1/admin/tier-routing/${id}`, body);
    this.events.emit('tier_registry.draft_updated', { ...named(row, id), fields: Object.keys(body).filter((name) => name !== 'expectedRevision'), ...auditActorFields(auditActorOf(user)) });
    return row;
  }

  @Delete('tier-routing/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(PermissionENUM.TIER_CONFIGURE)
  @ApiOperation({ summary: 'Delete a DRAFT tier-version, so that its version can be used again. 409 once it is published.' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  async deleteDraft(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: RequestUser): Promise<void> {
    const row = await this.client.adminDelete<TierVersion>(`/v1/admin/tier-routing/${id}`);
    this.events.emit('tier_registry.draft_deleted', { ...named(row, id), ...auditActorFields(auditActorOf(user)) });
  }

  @Post('tier-routing/:id/publish')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(PermissionENUM.TIER_CONFIGURE)
  @ApiOperation({
    summary:
      'Publish a DRAFT tier-version — validates every candidate against the capability floor + the cost ceiling (immutable thereafter). With `expectedRevision` only the draft that was read: 409 TIER_DRAFT_CHANGED otherwise, with it as it is now in `current`.',
  })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  async publish(@Param('id', ParseUUIDPipe) id: string, @Body() body: Record<string, unknown>, @CurrentUser() user: RequestUser): Promise<unknown> {
    const row = await this.client.adminPost<TierVersion>(`/v1/admin/tier-routing/${id}/publish`, body);
    this.events.emit('tier_registry.published', { ...named(row, id), ...auditActorFields(auditActorOf(user)) });
    return row;
  }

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
