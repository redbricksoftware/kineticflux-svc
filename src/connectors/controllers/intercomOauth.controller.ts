import { Body, Controller, Param, ParseUUIDPipe, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { ApiTags } from '@nestjs/swagger';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { IntercomOauthService } from '../services/intercomOauth.service.js';
import { BaseOauthController } from './baseOauth.controller.js';
import { OauthCallbackEndpoint, OauthStartEndpoint, OauthStatusEndpoint } from './oauthDecorators.js';
import { OauthStartDTO } from './oauthStart.dto.js';

// 5 starts / minute / IP. Bounds abuse where a script repeatedly initiates
// OAuth flows. /callback is NOT throttled — Intercom chooses when to redirect
// back so throttling there would lock out the legitimate flow.
const INTERCOM_OAUTH_START_THROTTLE = { default: { ttl: 60_000, limit: 5 } } as const;

@ApiTags('Connectors — Intercom OAuth')
@Controller()
export class IntercomOauthController extends BaseOauthController {
  constructor(private readonly intercomOauth: IntercomOauthService) {
    super();
  }

  /**
   * Returns whether the deployment has Intercom OAuth env configured. Polled
   * by the web modal to decide whether to show the "Connect with Intercom"
   * button. Org-scoped only so the existing auth guard set applies — the
   * response is deployment-wide identical for every org.
   */
  @OauthStatusEndpoint('intercom', {
    summary: 'Intercom OAuth deployment-config probe',
    description: 'Returns { configured } so the web UI can hide the Connect-with-Intercom button on deployments without INTERCOM_OAUTH_CLIENT_ID/SECRET. Same value for every org in the deployment.',
  })
  status(@Param('orgId', ParseUUIDPipe) _orgId: string): { configured: boolean } {
    return this.statusResponse(this.intercomOauth.isConfigured());
  }

  /**
   * Mints a state token + returns the Intercom authorize URL. The web opens
   * that URL in a popup. Throttled per-IP because each call mints fresh
   * cryptographic state.
   *
   * Unlike Zendesk, no subdomain is needed in the body — Intercom uses a
   * single global auth endpoint.
   */
  @OauthStartEndpoint('intercom', {
    summary: 'Start the Intercom OAuth handshake',
    description: 'Returns { authorizeUrl } pointing at app.intercom.com/oauth, carrying an HMAC-signed state token bound to (orgId, userId, 10-min window). No subdomain needed — Intercom uses a single global auth endpoint.',
    unavailableDescription: 'Deployment has not configured INTERCOM_OAUTH_CLIENT_ID/SECRET.',
    throttle: INTERCOM_OAUTH_START_THROTTLE,
  })
  async start(@Param('orgId', ParseUUIDPipe) orgId: string, @CurrentUser() user: RequestUser, @Body() body?: OauthStartDTO): Promise<{ authorizeUrl: string }> {
    return { authorizeUrl: this.intercomOauth.buildAuthorizeUrl(orgId, user.sub, await this.connectionToRenew(orgId, 'intercom', body)) };
  }

  /**
   * The Intercom-side redirect target. NOT auth-guarded — the state HMAC
   * carries the (orgId, userId) binding and proves the flow originated in our
   * /start route. Returns an HTML page that postMessages the result back to
   * the opener window then closes itself.
   *
   * On success: postMessages { type: 'intercom-oauth', ok: true, instanceId }.
   * On failure: postMessages { type: 'intercom-oauth', ok: false, message }.
   */
  @OauthCallbackEndpoint('intercom', {
    summary: 'Intercom OAuth redirect target — completes the handshake',
    description: 'NOT directly called by clients. Intercom redirects the user here after they approve. Verifies the state HMAC, exchanges the code using Basic auth, creates the SecretRef + ConnectorInstance.',
  })
  async callback(@Query('code') code: string | undefined, @Query('state') state: string | undefined, @Res() res: Response): Promise<void> {
    await this.renderOauthCallback(res, 'intercom-oauth', 'Intercom', code, state, (code, state) => this.intercomOauth.completeCallback(code, state));
  }
}
