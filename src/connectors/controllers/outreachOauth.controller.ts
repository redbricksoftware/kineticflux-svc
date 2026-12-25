import { Body, Controller, Param, ParseUUIDPipe, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { ApiTags } from '@nestjs/swagger';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { OutreachOauthService } from '../services/outreachOauth.service.js';
import { BaseOauthController } from './baseOauth.controller.js';
import { OauthCallbackEndpoint, OauthStartEndpoint, OauthStatusEndpoint } from './oauthDecorators.js';
import { OauthStartDTO } from './oauthStart.dto.js';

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
  @OauthStatusEndpoint('outreach', {
    summary: 'Outreach OAuth deployment-config probe',
    description: 'Returns { configured } so the web UI can hide the Connect-with-Outreach button on deployments without OUTREACH_OAUTH_CLIENT_ID/SECRET. Same value for every org in the deployment.',
  })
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
  @OauthStartEndpoint('outreach', {
    summary: 'Start the Outreach OAuth handshake',
    description: 'Returns { authorizeUrl } pointing at api.outreach.io/oauth/authorize, carrying an HMAC-signed state token bound to (orgId, userId, 10-min window). No subdomain needed — Outreach uses a single global auth endpoint.',
    unavailableDescription: 'Deployment has not configured OUTREACH_OAUTH_CLIENT_ID/SECRET.',
    throttle: OUTREACH_OAUTH_START_THROTTLE,
  })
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
  @OauthCallbackEndpoint('outreach', {
    summary: 'Outreach OAuth redirect target — completes the handshake',
    description: 'NOT directly called by clients. Outreach redirects the user here after they approve. Verifies the state HMAC, exchanges the code using client credentials in request body, creates the SecretRef + ConnectorInstance.',
  })
  async callback(@Query('code') code: string | undefined, @Query('state') state: string | undefined, @Res() res: Response): Promise<void> {
    await this.renderOauthCallback(res, 'outreach-oauth', 'Outreach', code, state, (code, state) => this.outreachOauth.completeCallback(code, state));
  }
}
