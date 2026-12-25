import { Body, Controller, Param, ParseUUIDPipe, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { ApiTags } from '@nestjs/swagger';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { SquareOauthService } from '../services/squareOauth.service.js';
import { BaseOauthController } from './baseOauth.controller.js';
import { OauthCallbackEndpoint, OauthStartEndpoint, OauthStatusEndpoint } from './oauthDecorators.js';
import { OauthStartDTO } from './oauthStart.dto.js';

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
  @OauthStatusEndpoint('square', {
    summary: 'Square OAuth deployment-config probe',
    description: 'Returns { configured } so the web UI can hide the Connect-with-Square button on deployments without SQUARE_CLIENT_ID/SECRET.',
  })
  status(@Param('orgId', ParseUUIDPipe) _orgId: string): { configured: boolean } {
    return this.statusResponse(this.squareOauth.isConfigured());
  }

  /**
   * Mints a state token + returns the Square authorize URL. The web opens that
   * URL in a popup. Throttled per-IP because each call mints fresh cryptographic
   * state.
   */
  @OauthStartEndpoint('square', {
    summary: 'Start the Square OAuth handshake',
    description: 'Returns { authorizeUrl } pointing at the Square /oauth2/authorize endpoint for the deployment’s environment, carrying an HMAC-signed state token bound to (orgId, userId, 10-min window).',
    unavailableDescription: 'Deployment has not configured SQUARE_CLIENT_ID/SECRET.',
    throttle: SQUARE_OAUTH_START_THROTTLE,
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
  @OauthCallbackEndpoint('square', {
    summary: 'Square OAuth redirect target — completes the handshake',
    description: 'NOT directly called by clients. Square redirects the user here after they approve. Verifies the state HMAC, exchanges the code, reads GET /v2/locations for a primary location, creates the SecretRef + ConnectorInstance.',
  })
  async callback(@Query('code') code: string | undefined, @Query('state') state: string | undefined, @Res() res: Response): Promise<void> {
    await this.renderOauthCallback(res, 'square-oauth', 'Square', code, state, (code, state) => this.squareOauth.completeCallback(code, state));
  }
}
