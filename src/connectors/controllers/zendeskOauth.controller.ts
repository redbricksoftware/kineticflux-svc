import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { Throttle } from '@nestjs/throttler';
import { ApiBearerAuth, ApiBody, ApiOkResponse, ApiOperation, ApiParam, ApiQuery, ApiServiceUnavailableResponse, ApiTags } from '@nestjs/swagger';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { ZendeskOauthService } from '../services/zendeskOauth.service.js';
import { ZendeskOauthStartDTO } from './zendeskOauthController.start.dto.js';
import { BaseOauthController } from './baseOauth.controller.js';
import { Public } from '../../auth/decorators/public.decorator.js';

// 5 starts / minute / IP. Bounds abuse where a script repeatedly initiates
// OAuth flows. /callback is NOT throttled — Zendesk chooses when to redirect
// back so throttling there would lock out the legitimate flow.
const ZENDESK_OAUTH_START_THROTTLE = { default: { ttl: 60_000, limit: 5 } } as const;

@ApiTags('Connectors — Zendesk OAuth')
@Controller()
export class ZendeskOauthController extends BaseOauthController {
  constructor(private readonly zendeskOauth: ZendeskOauthService) {
    super();
  }

  /**
   * Returns whether the deployment has Zendesk OAuth env configured. Polled by
   * the web modal to decide whether to show the "Connect with Zendesk" button.
   * Org-scoped only so the existing auth guard set applies — the response is
   * deployment-wide identical for every org.
   */
  @Get('organizations/:orgId/connectors/zendesk/oauth/status')
  @UseGuards(AccessTokenGuard, PermissionsRESTGuard)
  @ApiBearerAuth()
  @RequirePermissions(PermissionENUM.CONNECTOR_MANAGE)
  @ApiOperation({
    summary: 'Zendesk OAuth deployment-config probe',
    description: 'Returns { configured } so the web UI can hide the Connect-with-Zendesk button on deployments without ZENDESK_OAUTH_CLIENT_ID/SECRET. Same value for every org in the deployment.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ schema: { properties: { configured: { type: 'boolean' } }, required: ['configured'] } })
  status(@Param('orgId', ParseUUIDPipe) _orgId: string): { configured: boolean } {
    return this.statusResponse(this.zendeskOauth.isConfigured());
  }

  /**
   * Mints a state token + returns the Zendesk per-tenant authorize URL. The
   * web opens that URL in a popup. Throttled per-IP because each call mints
   * fresh cryptographic state.
   */
  @Post('organizations/:orgId/connectors/zendesk/oauth/start')
  @UseGuards(AccessTokenGuard, PermissionsRESTGuard)
  @ApiBearerAuth()
  @RequirePermissions(PermissionENUM.CONNECTOR_MANAGE)
  @Throttle(ZENDESK_OAUTH_START_THROTTLE)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Start the Zendesk OAuth handshake',
    description: 'Returns { authorizeUrl } pointing at {subdomain}.zendesk.com/oauth/authorizations/new, carrying an HMAC-signed state token bound to (orgId, userId, subdomain, 10-min window).',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiBody({ type: ZendeskOauthStartDTO })
  @ApiOkResponse({ schema: { properties: { authorizeUrl: { type: 'string', format: 'uri' } }, required: ['authorizeUrl'] } })
  @ApiServiceUnavailableResponse({ description: 'Deployment has not configured ZENDESK_OAUTH_CLIENT_ID/SECRET.' })
  async start(@Param('orgId', ParseUUIDPipe) orgId: string, @Body() body: ZendeskOauthStartDTO, @CurrentUser() user: RequestUser): Promise<{ authorizeUrl: string }> {
    return { authorizeUrl: this.zendeskOauth.buildAuthorizeUrl(orgId, user.sub, body.subdomain, await this.connectionToRenew(orgId, 'zendesk', body)) };
  }

  /**
   * The Zendesk-side redirect target. NOT auth-guarded — the state HMAC carries
   * the (orgId, userId, subdomain) binding and proves the flow originated in our
   * /start route. Returns an HTML page that postMessages the result back to the
   * opener window then closes itself.
   *
   * On success: postMessages { type: 'zendesk-oauth', ok: true, instanceId, subdomain }.
   * On failure: postMessages { type: 'zendesk-oauth', ok: false, message }.
   */
  @Get('connectors/zendesk/oauth/callback')
  @Public() // OAuth provider redirect target — no JWT; auth is the signed state param.
  @ApiOperation({
    summary: 'Zendesk OAuth redirect target — completes the handshake',
    description: 'NOT directly called by clients. Zendesk redirects the user here after they approve. Verifies the state HMAC, exchanges the code, creates the SecretRef + ConnectorInstance.',
  })
  @ApiQuery({ name: 'code', type: String, required: true })
  @ApiQuery({ name: 'state', type: String, required: true })
  async callback(@Query('code') code: string | undefined, @Query('state') state: string | undefined, @Res() res: Response): Promise<void> {
    await this.renderOauthCallback(res, 'zendesk-oauth', 'Zendesk', code, state, (code, state) => this.zendeskOauth.completeCallback(code, state));
  }
}
