import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { Throttle } from '@nestjs/throttler';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiParam, ApiQuery, ApiServiceUnavailableResponse, ApiTags } from '@nestjs/swagger';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { LinkedinOauthService } from '../services/linkedinOauth.service.js';
import { BaseOauthController } from './baseOauth.controller.js';
import { OauthStartDTO } from './oauthStart.dto.js';
import { Public } from '../../auth/decorators/public.decorator.js';

// 5 starts / minute / IP. Bounds abuse where a script repeatedly initiates
// OAuth flows. /callback is NOT throttled — LinkedIn chooses when to redirect back
// so throttling there would lock out the legitimate flow.
const LINKEDIN_OAUTH_START_THROTTLE = { default: { ttl: 60_000, limit: 5 } } as const;

@ApiTags('Connectors — LinkedIn OAuth')
@Controller()
export class LinkedinOauthController extends BaseOauthController {
  constructor(private readonly linkedinOauth: LinkedinOauthService) {
    super();
  }

  /**
   * Returns whether the deployment has LinkedIn OAuth env configured. Polled by
   * the web modal to decide whether to show the "Connect with LinkedIn" button.
   * Org-scoped only so the existing auth guard set applies — the response is
   * deployment-wide identical for every org.
   */
  @Get('organizations/:orgId/connectors/linkedin/oauth/status')
  @UseGuards(AccessTokenGuard, PermissionsRESTGuard)
  @ApiBearerAuth()
  @RequirePermissions(PermissionENUM.CONNECTOR_MANAGE)
  @ApiOperation({
    summary: 'LinkedIn OAuth deployment-config probe',
    description: 'Returns { configured } so the web UI can hide the Connect-with-LinkedIn button on deployments without LINKEDIN_OAUTH_CLIENT_ID/SECRET. Same value for every org in the deployment.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ schema: { properties: { configured: { type: 'boolean' } }, required: ['configured'] } })
  status(@Param('orgId', ParseUUIDPipe) _orgId: string): { configured: boolean } {
    return this.statusResponse(this.linkedinOauth.isConfigured());
  }

  /**
   * Mints a state token + returns the LinkedIn authorize URL. The web opens that
   * URL in a popup. Throttled per-IP because each call mints fresh cryptographic
   * state.
   */
  @Post('organizations/:orgId/connectors/linkedin/oauth/start')
  @UseGuards(AccessTokenGuard, PermissionsRESTGuard)
  @ApiBearerAuth()
  @RequirePermissions(PermissionENUM.CONNECTOR_MANAGE)
  @Throttle(LINKEDIN_OAUTH_START_THROTTLE)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Start the LinkedIn OAuth handshake',
    description: 'Returns { authorizeUrl } pointing at linkedin.com/oauth/v2/authorization, carrying an HMAC-signed state token bound to (orgId, userId, 10-min window). Default scopes: openid profile email w_member_social.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ schema: { properties: { authorizeUrl: { type: 'string', format: 'uri' } }, required: ['authorizeUrl'] } })
  @ApiServiceUnavailableResponse({ description: 'Deployment has not configured LINKEDIN_OAUTH_CLIENT_ID/SECRET.' })
  async start(@Param('orgId', ParseUUIDPipe) orgId: string, @CurrentUser() user: RequestUser, @Body() body?: OauthStartDTO): Promise<{ authorizeUrl: string }> {
    return { authorizeUrl: this.linkedinOauth.buildAuthorizeUrl(orgId, user.sub, await this.connectionToRenew(orgId, 'linkedin', body)) };
  }

  /**
   * The LinkedIn-side redirect target for LinkedIn OAuth. NOT auth-guarded — the
   * state HMAC carries the (orgId, userId) binding and proves the flow
   * originated in our /start route. Returns an HTML page that postMessages
   * the result back to the opener window then closes itself.
   *
   * On success: postMessages { type: 'linkedin-oauth', ok: true, instanceId }.
   * On failure: postMessages { type: 'linkedin-oauth', ok: false, message }.
   */
  @Get('connectors/linkedin/oauth/callback')
  @Public() // OAuth provider redirect target — no JWT; auth is the signed state param.
  @ApiOperation({
    summary: 'LinkedIn OAuth redirect target — completes the handshake',
    description: 'NOT directly called by clients. LinkedIn redirects the user here after they approve. Verifies the state HMAC, exchanges the code (HTTP Basic client auth), fetches personId from /v2/userinfo, creates the SecretRef + ConnectorInstance.',
  })
  @ApiQuery({ name: 'code', type: String, required: true })
  @ApiQuery({ name: 'state', type: String, required: true })
  async callback(@Query('code') code: string | undefined, @Query('state') state: string | undefined, @Res() res: Response): Promise<void> {
    await this.renderOauthCallback(res, 'linkedin-oauth', 'LinkedIn', code, state, (code, state) => this.linkedinOauth.completeCallback(code, state));
  }
}
