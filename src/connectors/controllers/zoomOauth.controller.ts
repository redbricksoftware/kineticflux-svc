import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { Throttle } from '@nestjs/throttler';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiParam, ApiQuery, ApiServiceUnavailableResponse, ApiTags } from '@nestjs/swagger';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { ZoomOauthService } from '../services/zoomOauth.service.js';
import { BaseOauthController } from './baseOauth.controller.js';
import { OauthStartDTO } from './oauthStart.dto.js';
import { Public } from '../../auth/decorators/public.decorator.js';

// 5 starts / minute / IP. Bounds abuse where a script repeatedly initiates
// OAuth flows. /callback is NOT throttled — Zoom chooses when to redirect back
// so throttling there would lock out the legitimate flow.
const ZOOM_OAUTH_START_THROTTLE = { default: { ttl: 60_000, limit: 5 } } as const;

@ApiTags('Connectors — Zoom OAuth')
@Controller()
export class ZoomOauthController extends BaseOauthController {
  constructor(private readonly zoomOauth: ZoomOauthService) {
    super();
  }

  /**
   * Returns whether the deployment has Zoom OAuth env configured. Polled by
   * the web modal to decide whether to show the "Connect with Zoom" button.
   * Org-scoped only so the existing auth guard set applies — the response is
   * deployment-wide identical for every org.
   */
  @Get('organizations/:orgId/connectors/zoom/oauth/status')
  @UseGuards(AccessTokenGuard, PermissionsRESTGuard)
  @ApiBearerAuth()
  @RequirePermissions(PermissionENUM.CONNECTOR_MANAGE)
  @ApiOperation({
    summary: 'Zoom OAuth deployment-config probe',
    description: 'Returns { configured } so the web UI can hide the Connect-with-Zoom button on deployments without ZOOM_OAUTH_CLIENT_ID/SECRET. Same value for every org in the deployment.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ schema: { properties: { configured: { type: 'boolean' } }, required: ['configured'] } })
  status(@Param('orgId', ParseUUIDPipe) _orgId: string): { configured: boolean } {
    return this.statusResponse(this.zoomOauth.isConfigured());
  }

  /**
   * Mints a state token + returns the Zoom authorize URL. The web opens that
   * URL in a popup. Throttled per-IP because each call mints fresh cryptographic
   * state.
   *
   * Zoom uses a single global auth endpoint (zoom.us/oauth/authorize) — no subdomain needed.
   */
  @Post('organizations/:orgId/connectors/zoom/oauth/start')
  @UseGuards(AccessTokenGuard, PermissionsRESTGuard)
  @ApiBearerAuth()
  @RequirePermissions(PermissionENUM.CONNECTOR_MANAGE)
  @Throttle(ZOOM_OAUTH_START_THROTTLE)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Start the Zoom OAuth handshake',
    description: 'Returns { authorizeUrl } pointing at zoom.us/oauth/authorize, carrying an HMAC-signed state token bound to (orgId, userId, 10-min window).',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ schema: { properties: { authorizeUrl: { type: 'string', format: 'uri' } }, required: ['authorizeUrl'] } })
  @ApiServiceUnavailableResponse({ description: 'Deployment has not configured ZOOM_OAUTH_CLIENT_ID/SECRET.' })
  async start(@Param('orgId', ParseUUIDPipe) orgId: string, @CurrentUser() user: RequestUser, @Body() body?: OauthStartDTO): Promise<{ authorizeUrl: string }> {
    return { authorizeUrl: this.zoomOauth.buildAuthorizeUrl(orgId, user.sub, await this.connectionToRenew(orgId, 'zoom', body)) };
  }

  /**
   * The Zoom-side redirect target for Zoom OAuth. NOT auth-guarded — the
   * state HMAC carries the (orgId, userId) binding and proves the flow
   * originated in our /start route. Returns an HTML page that postMessages
   * the result back to the opener window then closes itself.
   *
   * On success: postMessages { type: 'zoom-oauth', ok: true, instanceId }.
   * On failure: postMessages { type: 'zoom-oauth', ok: false, message }.
   */
  @Get('connectors/zoom/oauth/callback')
  @Public() // OAuth provider redirect target — no JWT; auth is the signed state param.
  @ApiOperation({
    summary: 'Zoom OAuth redirect target — completes the handshake',
    description:
      'NOT directly called by clients. Zoom redirects the user here after they approve. Verifies the state HMAC, exchanges the code (HTTP Basic client auth), fetches userId + accountId from /v2/users/me, creates the SecretRef + ConnectorInstance.',
  })
  @ApiQuery({ name: 'code', type: String, required: true })
  @ApiQuery({ name: 'state', type: String, required: true })
  async callback(@Query('code') code: string | undefined, @Query('state') state: string | undefined, @Res() res: Response): Promise<void> {
    await this.renderOauthCallback(res, 'zoom-oauth', 'Zoom', code, state, (code, state) => this.zoomOauth.completeCallback(code, state));
  }
}
