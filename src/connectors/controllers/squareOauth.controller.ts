import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { Throttle } from '@nestjs/throttler';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiParam, ApiQuery, ApiServiceUnavailableResponse, ApiTags } from '@nestjs/swagger';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { SquareOauthService } from '../services/squareOauth.service.js';
import { BaseOauthController } from './baseOauth.controller.js';
import { OauthStartDTO } from './oauthStart.dto.js';
import { Public } from '../../auth/decorators/public.decorator.js';

// 5 starts / minute / IP. Bounds abuse where a script repeatedly initiates
// OAuth flows. /callback is NOT throttled — Square chooses when to redirect back
// so throttling there would lock out the legitimate flow.
const SQUARE_OAUTH_START_THROTTLE = { default: { ttl: 60_000, limit: 5 } } as const;

@ApiTags('Connectors — Square OAuth')
@Controller()
export class SquareOauthController extends BaseOauthController {
  constructor(private readonly squareOauth: SquareOauthService) {
    super();
  }

  /**
   * Returns whether the deployment has Square OAuth env configured. Polled by
   * the web modal to decide whether to show the "Connect with Square" button.
   */
  @Get('organizations/:orgId/connectors/square/oauth/status')
  @UseGuards(AccessTokenGuard, PermissionsRESTGuard)
  @ApiBearerAuth()
  @RequirePermissions(PermissionENUM.CONNECTOR_MANAGE)
  @ApiOperation({
    summary: 'Square OAuth deployment-config probe',
    description: 'Returns { configured } so the web UI can hide the Connect-with-Square button on deployments without SQUARE_CLIENT_ID/SECRET.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({
    schema: {
      properties: { configured: { type: 'boolean' } },
      required: ['configured'],
    },
  })
  status(@Param('orgId', ParseUUIDPipe) _orgId: string): { configured: boolean } {
    return this.statusResponse(this.squareOauth.isConfigured());
  }

  /**
   * Mints a state token + returns the Square authorize URL. The web opens that
   * URL in a popup. Throttled per-IP because each call mints fresh cryptographic
   * state.
   */
  @Post('organizations/:orgId/connectors/square/oauth/start')
  @UseGuards(AccessTokenGuard, PermissionsRESTGuard)
  @ApiBearerAuth()
  @RequirePermissions(PermissionENUM.CONNECTOR_MANAGE)
  @Throttle(SQUARE_OAUTH_START_THROTTLE)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Start the Square OAuth handshake',
    description: 'Returns { authorizeUrl } pointing at the Square /oauth2/authorize endpoint for the deployment’s environment, carrying an HMAC-signed state token bound to (orgId, userId, 10-min window).',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({
    schema: {
      properties: { authorizeUrl: { type: 'string', format: 'uri' } },
      required: ['authorizeUrl'],
    },
  })
  @ApiServiceUnavailableResponse({
    description: 'Deployment has not configured SQUARE_CLIENT_ID/SECRET.',
  })
  async start(@Param('orgId', ParseUUIDPipe) orgId: string, @CurrentUser() user: RequestUser, @Body() body?: OauthStartDTO): Promise<{ authorizeUrl: string }> {
    return { authorizeUrl: this.squareOauth.buildAuthorizeUrl(orgId, user.sub, await this.connectionToRenew(orgId, 'square', body)) };
  }

  /**
   * The Square-side redirect target. NOT auth-guarded — the state HMAC carries
   * the (orgId, userId) binding and proves the flow originated in our /start
   * route. Returns an HTML page that postMessages the result back to the opener
   * window then closes itself.
   *
   * On success: postMessages { type: 'square-oauth', ok: true, instanceId }.
   * On failure: postMessages { type: 'square-oauth', ok: false, message }.
   */
  @Get('connectors/square/oauth/callback')
  @Public() // OAuth provider redirect target — no JWT; auth is the signed state param.
  @ApiOperation({
    summary: 'Square OAuth redirect target — completes the handshake',
    description: 'NOT directly called by clients. Square redirects the user here after they approve. Verifies the state HMAC, exchanges the code, reads GET /v2/locations for a primary location, creates the SecretRef + ConnectorInstance.',
  })
  @ApiQuery({ name: 'code', type: String, required: true })
  @ApiQuery({ name: 'state', type: String, required: true })
  async callback(@Query('code') code: string | undefined, @Query('state') state: string | undefined, @Res() res: Response): Promise<void> {
    await this.renderOauthCallback(res, 'square-oauth', 'Square', code, state, (code, state) => this.squareOauth.completeCallback(code, state));
  }
}
