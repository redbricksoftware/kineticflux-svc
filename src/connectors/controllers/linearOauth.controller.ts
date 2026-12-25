import { Body, Controller, Param, ParseUUIDPipe, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { ApiTags } from '@nestjs/swagger';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { LinearOauthService } from '../services/linearOauth.service.js';
import { BaseOauthController } from './baseOauth.controller.js';
import { OauthCallbackEndpoint, OauthStartEndpoint, OauthStatusEndpoint } from './oauthDecorators.js';
import { OauthStartDTO } from './oauthStart.dto.js';

// 5 starts / minute / IP. Bounds abuse where a script repeatedly initiates
// OAuth flows. /callback is NOT throttled — Linear chooses when to redirect
// back so throttling there would lock out the legitimate flow.
const LINEAR_OAUTH_START_THROTTLE = { default: { ttl: 60_000, limit: 5 } } as const;

@ApiTags('Connectors — Linear OAuth')
@Controller()
export class LinearOauthController extends BaseOauthController {
  constructor(private readonly linearOauth: LinearOauthService) {
    super();
  }

  /**
   * Returns whether the deployment has Linear OAuth env configured. Polled by
   * the web modal to decide whether to show the "Connect with Linear" button.
   * Org-scoped only so the existing auth guard set applies — the response is
   * deployment-wide identical for every org.
   */
  @OauthStatusEndpoint('linear', {
    summary: 'Linear OAuth deployment-config probe',
    description: 'Returns { configured } so the web UI can hide the Connect-with-Linear button on deployments without LINEAR_OAUTH_CLIENT_ID/SECRET. Same value for every org in the deployment.',
  })
  status(@Param('orgId', ParseUUIDPipe) _orgId: string): { configured: boolean } {
    return this.statusResponse(this.linearOauth.isConfigured());
  }

  /**
   * Mints a state token + returns the Linear authorize URL. The web opens that
   * URL in a popup. Throttled per-IP because each call mints fresh cryptographic
   * state.
   *
   * No subdomain is needed in the body — Linear uses a single global auth endpoint.
   */
  @OauthStartEndpoint('linear', {
    summary: 'Start the Linear OAuth handshake',
    description: 'Returns { authorizeUrl } pointing at linear.app/oauth/authorize, carrying an HMAC-signed state token bound to (orgId, userId, 10-min window). No subdomain needed — Linear uses a single global auth endpoint.',
    unavailableDescription: 'Deployment has not configured LINEAR_OAUTH_CLIENT_ID/SECRET.',
    throttle: LINEAR_OAUTH_START_THROTTLE,
  })
  async start(@Param('orgId', ParseUUIDPipe) orgId: string, @CurrentUser() user: RequestUser, @Body() body?: OauthStartDTO): Promise<{ authorizeUrl: string }> {
    return { authorizeUrl: this.linearOauth.buildAuthorizeUrl(orgId, user.sub, await this.connectionToRenew(orgId, 'linear', body)) };
  }

  /**
   * The Linear-side redirect target. NOT auth-guarded — the state HMAC carries
   * the (orgId, userId) binding and proves the flow originated in our /start
   * route. Returns an HTML page that postMessages the result back to the opener
   * window then closes itself.
   *
   * On success: postMessages { type: 'linear-oauth', ok: true, instanceId }.
   * On failure: postMessages { type: 'linear-oauth', ok: false, message }.
   */
  @OauthCallbackEndpoint('linear', {
    summary: 'Linear OAuth redirect target — completes the handshake',
    description: 'NOT directly called by clients. Linear redirects the user here after they approve. Verifies the state HMAC, exchanges the code using client credentials in request body, creates the SecretRef + ConnectorInstance.',
  })
  async callback(@Query('code') code: string | undefined, @Query('state') state: string | undefined, @Res() res: Response): Promise<void> {
    await this.renderOauthCallback(res, 'linear-oauth', 'Linear', code, state, (code, state) => this.linearOauth.completeCallback(code, state));
  }
}
