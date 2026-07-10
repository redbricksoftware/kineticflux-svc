import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiForbiddenResponse, ApiNoContentResponse, ApiOkResponse, ApiOperation, ApiParam, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { ConsentFeatureKeyENUM, MyCommunityTemplateRowDTO, PermissionENUM, PublishCommunityTemplateDTO, TemplateRowDTO } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { RequiresConsent } from '../../consent/decorators/consent.decorators.js';
import { CommunityTemplateService } from '../services/communityTemplate.service.js';
import { toTemplateRowDTO } from '../mappers/template.mapper.js';

/**
 * Publisher-facing community-template routes (community-templates Task 6):
 * publish, publish-update, archive (unpublish), and the publisher's own
 * "my community templates" list. Catalog list/detail (Task 7) and
 * report/rating (Task 8) routes land on this SAME controller later.
 *
 * `mine` MUST stay declared before any `:templateId` route — Nest matches
 * routes in declaration order, so `:templateId` would otherwise swallow the
 * literal `mine` segment.
 */
@ApiTags('Community Templates')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth cookie.' })
@ApiForbiddenResponse({ description: 'Caller lacks the required permission for this org.' })
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
@Controller('organizations/:orgId/templates/community')
export class CommunityTemplateController {
  constructor(private readonly community: CommunityTemplateService) {}

  @ApiOperation({
    summary: 'Publish a flow as a new community template',
    description: 'Blanks the source flow graph, inserts a SCANNING community template row, and kicks off the automated scan pipeline. Requires TEMPLATE_CREATE_ORG plus a fresh COMMUNITY_TEMPLATES consent acknowledgement.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Publishing organization id.' })
  @ApiBody({ type: PublishCommunityTemplateDTO })
  @ApiOkResponse({ type: TemplateRowDTO, description: 'Community template published (SCANNING).' })
  @RequirePermissions(PermissionENUM.TEMPLATE_CREATE_ORG)
  @RequiresConsent(ConsentFeatureKeyENUM.COMMUNITY_TEMPLATES)
  @Post()
  async publish(@Param('orgId', ParseUUIDPipe) orgId: string, @Body() dto: PublishCommunityTemplateDTO, @CurrentUser() user: RequestUser): Promise<TemplateRowDTO> {
    return toTemplateRowDTO(await this.community.publish(orgId, user.sub, dto));
  }

  /** IMPORTANT: declared before ':templateId' routes — see class doc. */
  @ApiOperation({
    summary: "List the caller's own community templates",
    description: 'Every scope=COMMUNITY row published by this org, across all review statuses — including reviewNote and pendingReviewStatus. Never carries scanVerdict (admin-only).',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ type: MyCommunityTemplateRowDTO, isArray: true })
  @RequirePermissions(PermissionENUM.TEMPLATE_CREATE_ORG)
  @Get('mine')
  async listMine(@Param('orgId', ParseUUIDPipe) orgId: string): Promise<MyCommunityTemplateRowDTO[]> {
    return this.community.listMine(orgId);
  }

  @ApiOperation({
    summary: 'Publish an update to an existing community template',
    description: 'LIVE row: stages the new graph as pending (re-scanned; old graph stays live/visible until it clears). REJECTED row: republishes the primary graph in place and re-scans. Any other state 409s.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiParam({ name: 'templateId', type: String, format: 'uuid' })
  @ApiBody({ type: PublishCommunityTemplateDTO })
  @ApiOkResponse({ type: TemplateRowDTO })
  @RequirePermissions(PermissionENUM.TEMPLATE_CREATE_ORG)
  @RequiresConsent(ConsentFeatureKeyENUM.COMMUNITY_TEMPLATES)
  @Post(':templateId/publish-update')
  async publishUpdate(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('templateId', ParseUUIDPipe) templateId: string, @Body() dto: PublishCommunityTemplateDTO, @CurrentUser() user: RequestUser): Promise<TemplateRowDTO> {
    return toTemplateRowDTO(await this.community.publishUpdate(orgId, user.sub, templateId, dto));
  }

  @ApiOperation({
    summary: 'Unpublish (archive) a community template',
    description: 'Publisher-initiated takedown of their own community template. Idempotent.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiParam({ name: 'templateId', type: String, format: 'uuid' })
  @ApiNoContentResponse({ description: 'Archived.' })
  @RequirePermissions(PermissionENUM.TEMPLATE_CREATE_ORG)
  @HttpCode(204)
  @Post(':templateId/archive')
  async archive(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('templateId', ParseUUIDPipe) templateId: string, @CurrentUser() user: RequestUser): Promise<void> {
    await this.community.archive(orgId, user.sub, templateId);
  }
}
