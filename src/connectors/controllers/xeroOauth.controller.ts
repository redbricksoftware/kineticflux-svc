import { Body, Controller, Param, ParseUUIDPipe, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { ApiTags } from '@nestjs/swagger';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { XeroOauthService } from '../services/xeroOauth.service.js';
import { BaseOauthController } from './baseOauth.controller.js';
import { OauthCallbackEndpoint, OauthStartEndpoint, OauthStatusEndpoint } from './oauthDecorators.js';
import { OauthStartDTO } from './oauthStart.dto.js';

// 5 starts / minute / IP. Bounds abuse where a script repeatedly initiates
// OAuth flows. /callback is NOT throttled — Xero chooses when to redirect back
// so throttling there would lock out the legitimate flow.
const XERO_OAUTH_START_THROTTLE = { default: { ttl: 60_000, limit: 5 } } as const;

@ApiTags('Connectors — Xero OAuth')
@Controller()
export class XeroOauthController extends BaseOauthController {
  constructor(private readonly xeroOauth: XeroOauthService) {
    super();
  }

  /**
   * Returns whether the deployment has Xero OAuth env configured. Polled by
   * the web modal to decide whether to show the "Connect with Xero" button.
   * Org-scoped only so the existing auth guard set applies — the response is
   * deployment-wide identical for every org.
   */
  @OauthStatusEndpoint('xero', {
    summary: 'Xero OAuth deployment-config probe',
    description: 'Returns { configured } so the web UI can hide the Connect-with-Xero button on deployments without XERO_OAUTH_CLIENT_ID/SECRET. Same value for every org in the deployment.',
  })
  status(@Param('orgId', ParseUUIDPipe) _orgId: string): { configured: boolean } {
    return this.statusResponse(this.xeroOauth.isConfigured());
  }

  /**
   * Mints a state token + returns the Xero authorize URL. The web opens that
   * URL in a popup. Throttled per-IP because each call mints fresh cryptographic
   * state.
   *
   * Unlike Zendesk, no subdomain is needed — Xero uses a single global auth
   * endpoint (login.xero.com).
   */
  @OauthStartEndpoint('xero', {
    summary: 'Start the Xero OAuth handshake',
    description: 'Returns { authorizeUrl } pointing at login.xero.com/identity/connect/authorize, carrying an HMAC-signed state token bound to (orgId, userId, 10-min window). No subdomain needed — Xero uses a single global auth endpoint.',
    unavailableDescription: 'Deployment has not configured XERO_OAUTH_CLIENT_ID/SECRET.',
    throttle: XERO_OAUTH_START_THROTTLE,
  })
  async start(@Param('orgId', ParseUUIDPipe) orgId: string, @CurrentUser() user: RequestUser, @Body() body?: OauthStartDTO): Promise<{ authorizeUrl: string }> {
    return { authorizeUrl: this.xeroOauth.buildAuthorizeUrl(orgId, user.sub, await this.connectionToRenew(orgId, 'xero', body)) };
  }

  /**
   * The Xero-side redirect target for Xero OAuth. NOT auth-guarded — the
   * state HMAC carries the (orgId, userId) binding and proves the flow
   * originated in our /start route. Returns an HTML page that postMessages
   * the result back to the opener window then closes itself.
   *
   * On success: postMessages { type: 'xero-oauth', ok: true, instanceId }.
   * On failure: postMessages { type: 'xero-oauth', ok: false, message }.
   */
  @OauthCallbackEndpoint('xero', {
    summary: 'Xero OAuth redirect target — completes the handshake',
    description: 'NOT directly called by clients. Xero redirects the user here after they approve. Verifies the state HMAC, exchanges the code (HTTP Basic client auth), fetches tenantId from /connections, creates the SecretRef + ConnectorInstance.',
  })
  async callback(@Query('code') code: string | undefined, @Query('state') state: string | undefined, @Res() res: Response): Promise<void> {
    await this.renderOauthCallback(res, 'xero-oauth', 'Xero', code, state, (code, state) => this.xeroOauth.completeCallback(code, state));
  }
}
