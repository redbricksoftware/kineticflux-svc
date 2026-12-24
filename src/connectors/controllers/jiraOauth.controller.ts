import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { Throttle } from '@nestjs/throttler';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiParam, ApiQuery, ApiServiceUnavailableResponse, ApiTags } from '@nestjs/swagger';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { JiraOauthService } from '../services/jiraOauth.service.js';
import { BaseOauthController } from './baseOauth.controller.js';
import { OauthStartDTO } from './oauthStart.dto.js';
import { Public } from '../../auth/decorators/public.decorator.js';

// 5 starts / minute / IP. Bounds abuse where a script repeatedly initiates
// OAuth flows. /callback is NOT throttled — Atlassian chooses when to redirect
// back so throttling there would lock out the legitimate flow.
const JIRA_OAUTH_START_THROTTLE = { default: { ttl: 60_000, limit: 5 } } as const;

@ApiTags('Connectors — Jira OAuth')
@Controller()
export class JiraOauthController extends BaseOauthController {
  constructor(private readonly jiraOauth: JiraOauthService) {
    super();
  }

  /**
   * Returns whether the deployment has Jira OAuth env configured. Polled by
   * the web modal to decide whether to show the "Connect with Jira" button.
   * Org-scoped only so the existing auth guard set applies — the response is
   * deployment-wide identical for every org.
   */
  @Get('organizations/:orgId/connectors/jira/oauth/status')
  @UseGuards(AccessTokenGuard, PermissionsRESTGuard)
  @ApiBearerAuth()
  @RequirePermissions(PermissionENUM.CONNECTOR_MANAGE)
  @ApiOperation({
    summary: 'Jira OAuth deployment-config probe',
    description: 'Returns { configured } so the web UI can hide the Connect-with-Jira button on deployments without JIRA_OAUTH_CLIENT_ID/SECRET. Same value for every org in the deployment.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ schema: { properties: { configured: { type: 'boolean' } }, required: ['configured'] } })
  status(@Param('orgId', ParseUUIDPipe) _orgId: string): { configured: boolean } {
    return this.statusResponse(this.jiraOauth.isConfigured());
  }

  /**
   * Mints a state token + returns the Jira (Atlassian) authorize URL. The web
   * opens that URL in a popup. Throttled per-IP because each call mints fresh
   * cryptographic state.
   *
   * Unlike Zendesk, no subdomain is needed — Jira uses a single global
   * Atlassian auth endpoint (auth.atlassian.com).
   */
  @Post('organizations/:orgId/connectors/jira/oauth/start')
  @UseGuards(AccessTokenGuard, PermissionsRESTGuard)
  @ApiBearerAuth()
  @RequirePermissions(PermissionENUM.CONNECTOR_MANAGE)
  @Throttle(JIRA_OAUTH_START_THROTTLE)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Start the Jira OAuth handshake',
    description: 'Returns { authorizeUrl } pointing at auth.atlassian.com/authorize, carrying an HMAC-signed state token bound to (orgId, userId, 10-min window). No subdomain needed — Jira uses the global Atlassian auth endpoint.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ schema: { properties: { authorizeUrl: { type: 'string', format: 'uri' } }, required: ['authorizeUrl'] } })
  @ApiServiceUnavailableResponse({ description: 'Deployment has not configured JIRA_OAUTH_CLIENT_ID/SECRET.' })
  async start(@Param('orgId', ParseUUIDPipe) orgId: string, @CurrentUser() user: RequestUser, @Body() body?: OauthStartDTO): Promise<{ authorizeUrl: string }> {
    return { authorizeUrl: this.jiraOauth.buildAuthorizeUrl(orgId, user.sub, await this.connectionToRenew(orgId, 'jira', body)) };
  }

  /**
   * The Atlassian-side redirect target for Jira OAuth. NOT auth-guarded — the
   * state HMAC carries the (orgId, userId) binding and proves the flow originated
   * in our /start route. Returns an HTML page that postMessages the result back
   * to the opener window then closes itself.
   *
   * On success: postMessages { type: 'jira-oauth', ok: true, instanceId }.
   * On failure: postMessages { type: 'jira-oauth', ok: false, message }.
   */
  @Get('connectors/jira/oauth/callback')
  @Public() // OAuth provider redirect target — no JWT; auth is the signed state param.
  @ApiOperation({
    summary: 'Jira OAuth redirect target — completes the handshake',
    description: 'NOT directly called by clients. Atlassian redirects the user here after they approve. Verifies the state HMAC, exchanges the code, fetches cloudId from accessible-resources, creates the SecretRef + ConnectorInstance.',
  })
  @ApiQuery({ name: 'code', type: String, required: true })
  @ApiQuery({ name: 'state', type: String, required: true })
  async callback(@Query('code') code: string | undefined, @Query('state') state: string | undefined, @Res() res: Response): Promise<void> {
    await this.renderOauthCallback(res, 'jira-oauth', 'Jira', code, state, (code, state) => this.jiraOauth.completeCallback(code, state));
  }
}
