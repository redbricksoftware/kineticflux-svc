import { Body, Controller, Get, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiConflictResponse, ApiForbiddenResponse, ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiParam, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { AdminCommunityTemplateRowDTO, PermissionENUM, TemplateReportRowDTO } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { AdminCommunityTemplateDetailDTO, ApproveCommunityTemplateDTO, RejectReviewedCommunityTemplateDTO } from '../dto/communityTemplateReview.dto.js';
import { CommunityTemplateReviewService } from '../services/communityTemplateReview.service.js';
import { ServesTemplates } from '../../flows/services/flowSecretsForReaders.js';

/**
 * PLATFORM_ADMIN community-template review queue (community-templates Task 9,
 * spec §9) — the ONLY surface allowed to expose `scanVerdict`/
 * `pendingScanVerdict` and publisher identity. Mirrors
 * `ConsentNoticeAdminController`'s shape: class-level auth + permission
 * guards, no `:orgId` on the route. Deliberately carries NO
 * `@RequiresConsent` — that decorator requires an `:orgId` path param and
 * throws when used on a route without one (see consent.decorators.ts); this
 * controller lives under `/admin/*`, which never has one.
 */
@ApiTags('Admin — Community Template Review')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth cookie.' })
@ApiForbiddenResponse({ description: 'Caller lacks PLATFORM_ADMIN.' })
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
@RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
@ServesTemplates()
@Controller('admin/templates/review')
export class CommunityTemplateAdminController {
  constructor(private readonly review: CommunityTemplateReviewService) {}

  @Get()
  @ApiOperation({
    summary: 'List the community-template review queue',
    description: 'Rows needing attention: PENDING_REVIEW, SUSPENDED, or a LIVE row with a staged update flagged PENDING_REVIEW. Carries scanVerdict + publisher identity (admin-only).',
  })
  @ApiOkResponse({ type: [AdminCommunityTemplateRowDTO] })
  async list(): Promise<AdminCommunityTemplateRowDTO[]> {
    return this.review.listQueue();
  }

  @Get(':templateId')
  @ApiOperation({
    summary: 'One community template with its live and its staged graph',
    description: 'What a moderator needs to see before approving: the current graph next to the staged one, and the contentVersion to send with the approval or rejection. Secret fields are blanked, as in the catalog.',
  })
  @ApiParam({ name: 'templateId', type: String, format: 'uuid' })
  @ApiOkResponse({ type: AdminCommunityTemplateDetailDTO })
  @ApiNotFoundResponse({ description: 'No community template with this id.' })
  async getDetail(@Param('templateId', ParseUUIDPipe) templateId: string): Promise<AdminCommunityTemplateDetailDTO> {
    return this.review.getDetail(templateId);
  }

  @Post(':templateId/approve')
  @ApiOperation({
    summary: 'Approve a community template',
    description: 'Initial mode: PENDING_REVIEW -> LIVE. Pending-update mode: promotes the staged graph onto the live one and clears the pending columns.',
  })
  @ApiParam({ name: 'templateId', type: String, format: 'uuid' })
  @ApiBody({ type: ApproveCommunityTemplateDTO, required: false })
  @ApiOkResponse({ type: AdminCommunityTemplateRowDTO })
  @ApiConflictResponse({ description: 'TEMPLATE_CONTENT_CHANGED: the content is not the one the moderator looked at. Or the template is not in a state that can be approved.' })
  async approve(@Param('templateId', ParseUUIDPipe) templateId: string, @CurrentUser() user: RequestUser, @Body() body?: ApproveCommunityTemplateDTO): Promise<AdminCommunityTemplateRowDTO> {
    return this.review.approve(templateId, user.sub, body?.contentVersion);
  }

  @Post(':templateId/reject')
  @ApiOperation({
    summary: 'Reject a community template',
    description: 'Initial mode: PENDING_REVIEW -> REJECTED. Pending-update mode: discards the staged update; the row stays LIVE with its existing graph.',
  })
  @ApiParam({ name: 'templateId', type: String, format: 'uuid' })
  @ApiBody({ type: RejectReviewedCommunityTemplateDTO })
  @ApiOkResponse({ type: AdminCommunityTemplateRowDTO })
  @ApiConflictResponse({ description: 'TEMPLATE_CONTENT_CHANGED, as for approve. Or the template is not in a state that can be rejected.' })
  async reject(@Param('templateId', ParseUUIDPipe) templateId: string, @Body() body: RejectReviewedCommunityTemplateDTO, @CurrentUser() user: RequestUser): Promise<AdminCommunityTemplateRowDTO> {
    return this.review.reject(templateId, user.sub, body.reason, body.contentVersion);
  }

  @Post(':templateId/suspend')
  @ApiOperation({ summary: 'Suspend a LIVE community template' })
  @ApiParam({ name: 'templateId', type: String, format: 'uuid' })
  @ApiOkResponse({ type: AdminCommunityTemplateRowDTO })
  async suspend(@Param('templateId', ParseUUIDPipe) templateId: string, @CurrentUser() user: RequestUser): Promise<AdminCommunityTemplateRowDTO> {
    return this.review.suspend(templateId, user.sub);
  }

  @Post(':templateId/reinstate')
  @ApiOperation({ summary: 'Reinstate a SUSPENDED community template' })
  @ApiParam({ name: 'templateId', type: String, format: 'uuid' })
  @ApiOkResponse({ type: AdminCommunityTemplateRowDTO })
  async reinstate(@Param('templateId', ParseUUIDPipe) templateId: string, @CurrentUser() user: RequestUser): Promise<AdminCommunityTemplateRowDTO> {
    return this.review.reinstate(templateId, user.sub);
  }

  @Get(':templateId/reports')
  @ApiOperation({ summary: 'List reports filed against a community template' })
  @ApiParam({ name: 'templateId', type: String, format: 'uuid' })
  @ApiOkResponse({ type: [TemplateReportRowDTO] })
  async listReports(@Param('templateId', ParseUUIDPipe) templateId: string): Promise<TemplateReportRowDTO[]> {
    return this.review.listReports(templateId);
  }

  @Post('reports/:reportId/resolve')
  @ApiOperation({
    summary: 'Resolve a report',
    description: 'Marks the report RESOLVED and recomputes the parent template reportCount from the remaining OPEN reports.',
  })
  @ApiParam({ name: 'reportId', type: String, format: 'uuid' })
  @ApiOkResponse({ type: TemplateReportRowDTO })
  async resolveReport(@Param('reportId', ParseUUIDPipe) reportId: string, @CurrentUser() user: RequestUser): Promise<TemplateReportRowDTO> {
    return this.review.resolveReport(reportId, user.sub);
  }
}
