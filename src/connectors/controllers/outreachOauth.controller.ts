import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { Throttle } from '@nestjs/throttler';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiParam, ApiQuery, ApiServiceUnavailableResponse, ApiTags } from '@nestjs/swagger';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { OutreachOauthService } from '../services/outreachOauth.service.js';
import { BaseOauthController } from './baseOauth.controller.js';
import { OauthStartDTO } from './oauthStart.dto.js';
import { Public } from '../../auth/decorators/public.decorator.js';

// 5 starts / minute / IP. Bounds abuse where a script repeatedly initiates
// OAuth flows. /callback is NOT throttled — Outreach chooses when to redirect
// back so throttling there would lock out the legitimate flow.
const OUTREACH_OAUTH_START_THROTTLE = { default: { ttl: 60_000, limit: 5 } } as const;

@ApiTags('Connectors — Outreach OAuth')
@Controller()
export class OutreachOauthController extends BaseOauthController {
  constructor(private readonly outreachOauth: OutreachOauthService) {
    super();
  }

  /**
   * Returns whether the deployment has Outreach OAuth env configured. Polled by
   * the web modal to decide whether to show the "Connect with Outreach" button.
   * Org-scoped only so the existing auth guard set applies — the response is
   * deployment-wide identical for every org.
   */
  @Get('organizations/:orgId/connectors/outreach/oauth/status')
  @UseGuards(AccessTokenGuard, PermissionsRESTGuard)
  @ApiBearerAuth()
  @RequirePermissions(PermissionENUM.CONNECTOR_MANAGE)
  @ApiOperation({
    summary: 'Outreach OAuth deployment-config probe',
    description: 'Returns { configured } so the web UI can hide the Connect-with-Outreach button on deployments without OUTREACH_OAUTH_CLIENT_ID/SECRET. Same value for every org in the deployment.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ schema: { properties: { configured: { type: 'boolean' } }, required: ['configured'] } })
  status(@Param('orgId', ParseUUIDPipe) _orgId: string): { configured: boolean } {
    return this.statusResponse(this.outreachOauth.isConfigured());
  }

  /**
   * Mints a state token + returns the Outreach authorize URL. The web opens that
   * URL in a popup. Throttled per-IP because each call mints fresh cryptographic
   * state.
   *
   * No subdomain is needed in the body — Outreach uses a single global auth endpoint.
   */
  @Post('organizations/:orgId/connectors/outreach/oauth/start')
  @UseGuards(AccessTokenGuard, PermissionsRESTGuard)
  @ApiBearerAuth()
  @RequirePermissions(PermissionENUM.CONNECTOR_MANAGE)
  @Throttle(OUTREACH_OAUTH_START_THROTTLE)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Start the Outreach OAuth handshake',
    description: 'Returns { authorizeUrl } pointing at api.outreach.io/oauth/authorize, carrying an HMAC-signed state token bound to (orgId, userId, 10-min window). No subdomain needed — Outreach uses a single global auth endpoint.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ schema: { properties: { authorizeUrl: { type: 'string', format: 'uri' } }, required: ['authorizeUrl'] } })
  @ApiServiceUnavailableResponse({ description: 'Deployment has not configured OUTREACH_OAUTH_CLIENT_ID/SECRET.' })
  async start(@Param('orgId', ParseUUIDPipe) orgId: string, @CurrentUser() user: RequestUser, @Body() body?: OauthStartDTO): Promise<{ authorizeUrl: string }> {
    return { authorizeUrl: this.outreachOauth.buildAuthorizeUrl(orgId, user.sub, await this.connectionToRenew(orgId, 'outreach', body)) };
  }

  /**
   * The Outreach-side redirect target. NOT auth-guarded — the state HMAC carries
   * the (orgId, userId) binding and proves the flow originated in our /start
   * route. Returns an HTML page that postMessages the result back to the opener
   * window then closes itself.
   *
   * On success: postMessages { type: 'outreach-oauth', ok: true, instanceId }.
   * On failure: postMessages { type: 'outreach-oauth', ok: false, message }.
   */
  @Get('connectors/outreach/oauth/callback')
  @Public() // OAuth provider redirect target — no JWT; auth is the signed state param.
  @ApiOperation({
    summary: 'Outreach OAuth redirect target — completes the handshake',
    description: 'NOT directly called by clients. Outreach redirects the user here after they approve. Verifies the state HMAC, exchanges the code using client credentials in request body, creates the SecretRef + ConnectorInstance.',
  })
  @ApiQuery({ name: 'code', type: String, required: true })
  @ApiQuery({ name: 'state', type: String, required: true })
  async callback(@Query('code') code: string | undefined, @Query('state') state: string | undefined, @Res() res: Response): Promise<void> {
    await this.renderOauthCallback(res, 'outreach-oauth', 'Outreach', code, state, (code, state) => this.outreachOauth.completeCallback(code, state));
  }
}
