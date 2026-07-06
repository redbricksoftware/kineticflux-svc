import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiNoContentResponse, ApiOkResponse, ApiOperation, ApiParam, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { AcknowledgeConsentDTO, PendingConsentNoticeDTO } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { NoPermissionCheck } from '../../auth/decorators/permissions.decorator.js';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { SkipConsent } from '../decorators/consent.decorators.js';
import { ConsentEvaluationService } from '../services/consentEvaluation.service.js';

@ApiTags('Consent')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth cookie.' })
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
@SkipConsent() // the consent endpoints must never be consent-gated themselves — a blocked caller could never reach the route that clears the block
@Controller('organizations/:orgId/consent')
export class ConsentController {
  constructor(private readonly evaluation: ConsentEvaluationService) {}

  @Get('pending')
  @NoPermissionCheck() // every authenticated org member needs this regardless of their role's granted permissions
  @ApiOperation({ summary: 'List pending consent notices', description: 'Notices targeting the caller that are unsatisfied, plus all targeted EVERY_TIME notices.' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ type: [PendingConsentNoticeDTO] })
  async pending(@Param('orgId', ParseUUIDPipe) orgId: string, @CurrentUser() user: RequestUser): Promise<PendingConsentNoticeDTO[]> {
    return this.evaluation.computePending(orgId, user.sub);
  }

  @Post(':noticeId/acknowledge')
  @HttpCode(204)
  @NoPermissionCheck() // every authenticated org member needs this regardless of their role's granted permissions
  @ApiOperation({
    summary: 'Acknowledge a consent notice',
    description:
      'Signs the current version of the notice for the caller (or, for ORG-mode notices, on behalf of the whole org). ' +
      // SECURITY: this route forwards orgId + user.sub as given — it does not itself verify org membership.
      // ConsentEvaluationService.acknowledge enforces that: a null caller role (no active RoleMembership in this org) 403s,
      // so a user from a different org hitting a foreign :orgId is rejected by the service, not the controller.
      'Requires an active RoleMembership in this org; a caller with no role in the target org is rejected.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiParam({ name: 'noticeId', type: String, format: 'uuid' })
  @ApiBody({ type: AcknowledgeConsentDTO })
  @ApiNoContentResponse({ description: 'Acknowledged (or already acknowledged — idempotent).' })
  async acknowledge(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('noticeId', ParseUUIDPipe) noticeId: string, @CurrentUser() user: RequestUser, @Body() dto: AcknowledgeConsentDTO): Promise<void> {
    await this.evaluation.acknowledge(orgId, user.sub, noticeId, dto);
  }
}
