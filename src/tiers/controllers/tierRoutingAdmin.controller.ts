import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Patch, Post, UseGuards } from '@nestjs/common';
import { ApiBadRequestResponse, ApiBearerAuth, ApiConflictResponse, ApiCreatedResponse, ApiForbiddenResponse, ApiNoContentResponse, ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiParam, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { auditActorFields, auditActorOf } from '../../auth/helpers/auditActor.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { ObjectBodyPipe } from '../../token-svc/objectBody.pipe.js';
import { CreateTierRoutingDTO, PublishedTierRoutingDTO, PublishTierRoutingDTO, TierCheckDTO, TierRoutingDTO, TierRoutingListDTO, UpdateTierRoutingDTO } from '../dto/tierRouting.dto.js';
import { TierRoutingService } from '../services/tier-routing.service.js';

const named = ({ id, tierKey, version }: { id: string; tierKey: string; version: string }) => ({ id, tierKey, version });

/** Platform staff put the models behind the capability tiers here. The tiers belong to the installation. */
@ApiTags('Tiers — Admin')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid JWT cookie.' })
@ApiForbiddenResponse({ description: 'Authenticated user lacks TIER_VIEW/TIER_CONFIGURE.' })
@Controller('admin/tier-routing')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class TierRoutingAdminController {
  constructor(
    private readonly tiers: TierRoutingService,
    private readonly events: KFEventEmitterV2,
  ) {}

  @Get('published')
  @RequirePermissions(PermissionENUM.TIER_VIEW)
  @ApiOperation({ summary: 'Every published tier-version of every tier, the latest first. The first one of a tier is what a step without a pinned version runs on.' })
  @ApiOkResponse({ type: TierRoutingListDTO })
  async listPublished(): Promise<TierRoutingListDTO> {
    return { items: await this.tiers.listPublished(), nextCursor: null };
  }

  @Get('drafts')
  @RequirePermissions(PermissionENUM.TIER_VIEW)
  @ApiOperation({ summary: 'Every draft of a tier-version, newest first.' })
  @ApiOkResponse({ type: TierRoutingListDTO })
  async listDrafts(): Promise<TierRoutingListDTO> {
    return { items: await this.tiers.listDrafts(), nextCursor: null };
  }

  @Get(':id/check')
  @RequirePermissions(PermissionENUM.TIER_VIEW)
  @ApiOperation({ summary: 'What keeps a tier-version from being published, and what to know about it. Works for a published one too: a key can be missing later.' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiOkResponse({ type: TierCheckDTO })
  @ApiNotFoundResponse({ description: 'No such tier-version.' })
  check(@Param('id', ParseUUIDPipe) id: string): Promise<TierCheckDTO> {
    return this.tiers.check(id);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(PermissionENUM.TIER_CONFIGURE)
  @ApiOperation({ summary: 'Create a draft of a tier-version.' })
  @ApiCreatedResponse({ type: TierRoutingDTO })
  @ApiConflictResponse({ description: 'TIER_VERSION_EXISTS' })
  async createDraft(@Body(ObjectBodyPipe) body: CreateTierRoutingDTO, @CurrentUser() user: RequestUser): Promise<TierRoutingDTO> {
    const row = await this.tiers.createDraft(body);
    this.events.emit('tier_registry.draft_created', { ...named(row), ...auditActorFields(auditActorOf(user)) });
    return row;
  }

  @Patch(':id')
  @RequirePermissions(PermissionENUM.TIER_CONFIGURE)
  @ApiOperation({ summary: 'Edit a draft (candidates, capabilityFloor, slaProfile): each field that is given replaces the whole field.' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiOkResponse({ type: TierRoutingDTO })
  @ApiConflictResponse({ description: 'TIER_NOT_A_DRAFT once it is published. TIER_DRAFT_CHANGED, with the draft as it is now in `current`, when it is no longer at `expectedRevision`.' })
  async updateDraft(@Param('id', ParseUUIDPipe) id: string, @Body(ObjectBodyPipe) body: UpdateTierRoutingDTO, @CurrentUser() user: RequestUser): Promise<TierRoutingDTO> {
    const row = await this.tiers.updateDraft(id, body);
    const fields = Object.entries(body).flatMap(([name, value]) => (name === 'expectedRevision' || value === undefined ? [] : [name]));
    this.events.emit('tier_registry.draft_updated', { ...named(row), fields, ...auditActorFields(auditActorOf(user)) });
    return row;
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(PermissionENUM.TIER_CONFIGURE)
  @ApiOperation({ summary: 'Delete a draft, so that its version can be used again.' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiNoContentResponse()
  @ApiConflictResponse({ description: 'TIER_NOT_A_DRAFT once it is published.' })
  async deleteDraft(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: RequestUser): Promise<void> {
    const row = await this.tiers.deleteDraft(id);
    this.events.emit('tier_registry.draft_deleted', { ...named(row), ...auditActorFields(auditActorOf(user)) });
  }

  @Post(':id/publish')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(PermissionENUM.TIER_CONFIGURE)
  @ApiOperation({ summary: 'Publish a draft. It cannot be changed afterwards, and steps without a pinned version run on it from now on.' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiCreatedResponse({ type: PublishedTierRoutingDTO, description: '`warnings` has TIER_NO_FALLBACK when all models are of one vendor.' })
  @ApiBadRequestResponse({ description: 'TIER_NOT_PUBLISHABLE, with `problems`: a model is unknown, retired or below the floor, or this installation has no key for its vendor.' })
  @ApiConflictResponse({ description: 'TIER_NOT_A_DRAFT, or TIER_DRAFT_CHANGED with the draft as it is now in `current`.' })
  async publish(@Param('id', ParseUUIDPipe) id: string, @Body(ObjectBodyPipe) { expectedRevision }: PublishTierRoutingDTO, @CurrentUser() user: RequestUser): Promise<PublishedTierRoutingDTO> {
    const { row, warnings } = await this.tiers.publish(id, user.sub, expectedRevision);
    this.events.emit('tier_registry.published', { ...named(row), ...auditActorFields(auditActorOf(user)) });
    return { ...row, warnings };
  }
}
