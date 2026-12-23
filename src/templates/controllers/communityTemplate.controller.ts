import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiCreatedResponse, ApiForbiddenResponse, ApiNoContentResponse, ApiOkResponse, ApiOperation, ApiParam, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { CommunityTemplateDetailDTO, CommunityTemplateListResponseDTO, ConsentFeatureKeyENUM, MyCommunityTemplateRowDTO, PermissionENUM, PublishCommunityTemplateDTO, ReportTemplateDTO } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { NoPermissionCheck, RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { RequiresConsent } from '../../consent/decorators/consent.decorators.js';
import { CommunityTemplateService } from '../services/communityTemplate.service.js';
import { TemplateRatingService } from '../services/templateRating.service.js';
import { TemplateReportService } from '../services/templateReport.service.js';
import { toTemplateRowDTO } from '../mappers/template.mapper.js';
import { buildTemplateCaller, type AuthedRequest } from './buildTemplateCaller.js';
import { SavedTemplateRowDTO } from '../dto/savedTemplate.dto.js';
import { ListCommunityTemplatesQueryDTO } from '../dto/listCommunityTemplates.dto.js';
import { ServesTemplates } from '../../flows/services/flowSecretsForReaders.js';

/**
 * Publisher-facing community-template routes (community-templates Task 6):
 * publish, publish-update, archive (unpublish), and the publisher's own
 * "my community templates" list. The cross-org catalog list/detail (Task 7)
 * and rating/report (Task 8) land on this SAME controller.
 *
 * Route declaration order matters — Nest/Express matches literal segments
 * before param segments only when a literal route is declared FIRST; a
 * `:templateId` route declared before a literal one would swallow it as a
 * param value. Order here: `mine` (literal), `list` (`GET ''`, no extra
 * segment — never ambiguous with `:templateId`), the `:templateId/...`
 * action routes (`publish-update`, `archive`, `rating`, `report`), then the
 * bare `GET :templateId` detail route LAST.
 */
@ApiTags('Community Templates')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth cookie.' })
@ApiForbiddenResponse({ description: 'Caller lacks the required permission for this org.' })
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
@ServesTemplates()
@Controller('organizations/:orgId/templates/community')
export class CommunityTemplateController {
  constructor(
    private readonly community: CommunityTemplateService,
    private readonly rating: TemplateRatingService,
    private readonly report: TemplateReportService,
  ) {}

  @ApiOperation({
    summary: 'Publish a flow as a new community template',
    description: 'Blanks the source flow graph, inserts a SCANNING community template row, and kicks off the automated scan pipeline. Requires TEMPLATE_CREATE_ORG plus a fresh COMMUNITY_TEMPLATES consent acknowledgement.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Publishing organization id.' })
  @ApiBody({ type: PublishCommunityTemplateDTO })
  @ApiOkResponse({ type: SavedTemplateRowDTO, description: 'Community template published (SCANNING).' })
  @RequirePermissions(PermissionENUM.TEMPLATE_CREATE_ORG)
  @RequiresConsent(ConsentFeatureKeyENUM.COMMUNITY_TEMPLATES)
  @Post()
  async publish(@Param('orgId', ParseUUIDPipe) orgId: string, @Body() dto: PublishCommunityTemplateDTO, @CurrentUser() user: RequestUser, @Req() req: AuthedRequest): Promise<SavedTemplateRowDTO> {
    const saved = await this.community.publish(orgId, user.sub, dto, buildTemplateCaller(req).mayEditFlowsOf(orgId));
    return { ...toTemplateRowDTO(saved), blankedFields: saved.blankedFields };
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
    summary: 'Browse the cross-org community template catalog',
    description:
      'Paginated feed of LIVE + ACTIVE community templates from every org — attribution-safe (never carries organizationId/publishedByUserId/scanVerdict/sourceFlowId). Reachable by any org member: gated by org membership + a fresh COMMUNITY_TEMPLATES consent acknowledgement, not by a single permission.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ type: CommunityTemplateListResponseDTO })
  @NoPermissionCheck()
  @RequiresConsent(ConsentFeatureKeyENUM.COMMUNITY_TEMPLATES)
  @Get()
  async list(@Param('orgId', ParseUUIDPipe) orgId: string, @Req() req: AuthedRequest, @Query() query: ListCommunityTemplatesQueryDTO): Promise<CommunityTemplateListResponseDTO> {
    return this.community.listCommunity(orgId, buildTemplateCaller(req), query.limit, query.cursor);
  }

  @ApiOperation({
    summary: 'Publish an update to an existing community template',
    description: 'LIVE row: stages the new graph as pending (re-scanned; old graph stays live/visible until it clears). REJECTED row: republishes the primary graph in place and re-scans. Any other state 409s.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiParam({ name: 'templateId', type: String, format: 'uuid' })
  @ApiBody({ type: PublishCommunityTemplateDTO })
  @ApiOkResponse({ type: SavedTemplateRowDTO })
  @RequirePermissions(PermissionENUM.TEMPLATE_CREATE_ORG)
  @RequiresConsent(ConsentFeatureKeyENUM.COMMUNITY_TEMPLATES)
  @Post(':templateId/publish-update')
  async publishUpdate(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Param('templateId', ParseUUIDPipe) templateId: string,
    @Body() dto: PublishCommunityTemplateDTO,
    @CurrentUser() user: RequestUser,
    @Req() req: AuthedRequest,
  ): Promise<SavedTemplateRowDTO> {
    const saved = await this.community.publishUpdate(orgId, user.sub, templateId, dto, buildTemplateCaller(req).mayEditFlowsOf(orgId));
    return { ...toTemplateRowDTO(saved), blankedFields: saved.blankedFields };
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

  @ApiOperation({
    summary: 'Thumbs-up a community template (idempotent)',
    description: 'Row existence = 👍; a repeat call is a silent no-op. Reachable by any org member of :orgId (gated by service-level membership assertion, not a single permission) against a LIVE community template.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiParam({ name: 'templateId', type: String, format: 'uuid' })
  @ApiNoContentResponse({ description: 'Rated (idempotent).' })
  @NoPermissionCheck()
  @RequiresConsent(ConsentFeatureKeyENUM.COMMUNITY_TEMPLATES)
  @HttpCode(204)
  @Put(':templateId/rating')
  async rate(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('templateId', ParseUUIDPipe) templateId: string, @Req() req: AuthedRequest): Promise<void> {
    await this.rating.rate(orgId, buildTemplateCaller(req), templateId);
  }

  @ApiOperation({
    summary: 'Retract a thumbs-up (idempotent)',
    description: "Deletes the caller's own rating row, if any. Always allowed for the caller's own rating regardless of the template's current review status.",
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiParam({ name: 'templateId', type: String, format: 'uuid' })
  @ApiNoContentResponse({ description: 'Rating retracted (idempotent).' })
  @NoPermissionCheck()
  @RequiresConsent(ConsentFeatureKeyENUM.COMMUNITY_TEMPLATES)
  @HttpCode(204)
  @Delete(':templateId/rating')
  async unrate(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('templateId', ParseUUIDPipe) templateId: string, @Req() req: AuthedRequest): Promise<void> {
    await this.rating.unrate(orgId, buildTemplateCaller(req), templateId);
  }

  @ApiOperation({
    summary: 'File a report against a community template',
    description: 'Appends an OPEN report. A caller may have at most one OPEN report per template (409 on a duplicate). When OPEN reports from 3 DISTINCT organizations accumulate on a LIVE template, it auto-suspends (spec §6).',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiParam({ name: 'templateId', type: String, format: 'uuid' })
  @ApiBody({ type: ReportTemplateDTO })
  @ApiCreatedResponse({ description: 'Report filed.' })
  @NoPermissionCheck()
  @RequiresConsent(ConsentFeatureKeyENUM.COMMUNITY_TEMPLATES)
  @HttpCode(201)
  @Post(':templateId/report')
  async reportTemplate(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('templateId', ParseUUIDPipe) templateId: string, @Body() dto: ReportTemplateDTO, @Req() req: AuthedRequest): Promise<void> {
    await this.report.report(orgId, buildTemplateCaller(req), templateId, dto);
  }

  /**
   * IMPORTANT: declared LAST — see class doc. A bare `:templateId` param
   * route declared before any literal segment (`mine`, `:templateId/publish-
   * update`, `:templateId/archive`, `:templateId/rating`, `:templateId/report`)
   * would swallow those literal segments as param values.
   */
  @ApiOperation({
    summary: 'Get a single community template (catalog detail)',
    description: 'LIVE community row only — PENDING_REVIEW/SUSPENDED/REJECTED/missing all 404, for every caller (the publisher reads in-flight state via GET .../mine, not this route). Attribution-safe, same guarantees as the list route.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiParam({ name: 'templateId', type: String, format: 'uuid' })
  @ApiOkResponse({ type: CommunityTemplateDetailDTO })
  @NoPermissionCheck()
  @RequiresConsent(ConsentFeatureKeyENUM.COMMUNITY_TEMPLATES)
  @Get(':templateId')
  async detail(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('templateId', ParseUUIDPipe) templateId: string, @Req() req: AuthedRequest): Promise<CommunityTemplateDetailDTO> {
    return this.community.getDetail(orgId, buildTemplateCaller(req), templateId);
  }
}
