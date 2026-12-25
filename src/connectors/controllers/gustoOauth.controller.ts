import { Body, Controller, Param, ParseUUIDPipe, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { ApiTags } from '@nestjs/swagger';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { GustoOauthService } from '../services/gustoOauth.service.js';
import { BaseOauthController } from './baseOauth.controller.js';
import { OauthCallbackEndpoint, OauthStartEndpoint, OauthStatusEndpoint } from './oauthDecorators.js';
import { OauthStartDTO } from './oauthStart.dto.js';

// 5 starts / minute / IP. Bounds abuse where a script repeatedly initiates
// OAuth flows. /callback is NOT throttled — Gusto chooses when to redirect back
// so throttling there would lock out the legitimate flow.
const GUSTO_OAUTH_START_THROTTLE = { default: { ttl: 60_000, limit: 5 } } as const;

@ApiTags('Connectors — Gusto OAuth')
@Controller()
export class GustoOauthController extends BaseOauthController {
  constructor(private readonly gustoOauth: GustoOauthService) {
    super();
  }

  /**
   * Returns whether the deployment has Gusto OAuth env configured. Polled by
   * the web modal to decide whether to show the "Connect with Gusto" button.
   */
  @OauthStatusEndpoint('gusto', {
    summary: 'Gusto OAuth deployment-config probe',
    description: 'Returns { configured } so the web UI can hide the Connect-with-Gusto button on deployments without GUSTO_CLIENT_ID/SECRET.',
  })
  status(@Param('orgId', ParseUUIDPipe) _orgId: string): { configured: boolean } {
    return this.statusResponse(this.gustoOauth.isConfigured());
  }

  /**
   * Mints a state token + returns the Gusto authorize URL. The web opens that
   * URL in a popup. Throttled per-IP because each call mints fresh cryptographic
   * state.
   */
  @OauthStartEndpoint('gusto', {
    summary: 'Start the Gusto OAuth handshake',
    description: 'Returns { authorizeUrl } pointing at the Gusto /oauth/authorize endpoint for the deployment’s environment, carrying an HMAC-signed state token bound to (orgId, userId, 10-min window).',
    unavailableDescription: 'Deployment has not configured GUSTO_CLIENT_ID/SECRET.',
    throttle: GUSTO_OAUTH_START_THROTTLE,
  })
  async start(@Param('orgId', ParseUUIDPipe) orgId: string, @CurrentUser() user: RequestUser, @Body() body?: OauthStartDTO): Promise<{ authorizeUrl: string }> {
    return { authorizeUrl: this.gustoOauth.buildAuthorizeUrl(orgId, user.sub, await this.connectionToRenew(orgId, 'gusto', body)) };
  }

  /**
   * The Gusto-side redirect target. NOT auth-guarded — the state HMAC carries
   * the (orgId, userId) binding and proves the flow originated in our /start
   * route. Returns an HTML page that postMessages the result back to the opener
   * window then closes itself.
   *
   * On success: postMessages { type: 'gusto-oauth', ok: true, instanceId }.
   * On failure: postMessages { type: 'gusto-oauth', ok: false, message }.
   */
  @OauthCallbackEndpoint('gusto', {
    summary: 'Gusto OAuth redirect target — completes the handshake',
    description: 'NOT directly called by clients. Gusto redirects the user here after they approve. Verifies the state HMAC, exchanges the code, reads GET /v1/token_info for the company UUID, creates the SecretRef + ConnectorInstance.',
  })
  async callback(@Query('code') code: string | undefined, @Query('state') state: string | undefined, @Res() res: Response): Promise<void> {
    await this.renderOauthCallback(res, 'gusto-oauth', 'Gusto', code, state, (code, state) => this.gustoOauth.completeCallback(code, state));
  }
}
