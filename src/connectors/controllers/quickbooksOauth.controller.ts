import { Body, Controller, HttpStatus, Param, ParseUUIDPipe, Query, Res } from '@nestjs/common';
import { buildOauthCloseHtml } from './oauthTargetOrigin.js';
import { getCspNonce } from '../../httpHardening.js';
import type { Response } from 'express';
import { ApiQuery, ApiTags } from '@nestjs/swagger';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { QuickbooksOauthService } from '../services/quickbooksOauth.service.js';
import { BaseOauthController } from './baseOauth.controller.js';
import { OauthCallbackEndpoint, OauthStartEndpoint, OauthStatusEndpoint } from './oauthDecorators.js';
import { OauthStartDTO } from './oauthStart.dto.js';

// 5 starts / minute / IP. Bounds abuse where a script repeatedly initiates
// OAuth flows. /callback is NOT throttled — Intuit chooses when to redirect
// back so throttling there would lock out the legitimate flow.
const QB_OAUTH_START_THROTTLE = { default: { ttl: 60_000, limit: 5 } } as const;

@ApiTags('Connectors — QuickBooks OAuth')
@Controller()
export class QuickbooksOauthController extends BaseOauthController {
  constructor(private readonly quickbooksOauth: QuickbooksOauthService) {
    super();
  }

  /**
   * Returns whether the deployment has QuickBooks OAuth env configured. Polled by
   * the web modal to decide whether to show the "Connect with QuickBooks" button.
   * Org-scoped only so the existing auth guard set applies — the response is
   * deployment-wide identical for every org.
   */
  @OauthStatusEndpoint('quickbooks', {
    summary: 'QuickBooks OAuth deployment-config probe',
    description: 'Returns { configured } so the web UI can hide the Connect-with-QuickBooks button on deployments without QUICKBOOKS_OAUTH_CLIENT_ID/SECRET.',
  })
  status(@Param('orgId', ParseUUIDPipe) _orgId: string): { configured: boolean } {
    return this.statusResponse(this.quickbooksOauth.isConfigured());
  }

  /**
   * Mints a state token + returns the QuickBooks (Intuit) authorize URL. The web
   * opens that URL in a popup. Throttled per-IP because each call mints fresh
   * cryptographic state.
   */
  @OauthStartEndpoint('quickbooks', {
    summary: 'Start the QuickBooks OAuth handshake',
    description: 'Returns { authorizeUrl } pointing at appcenter.intuit.com/connect/oauth2, carrying an HMAC-signed state token bound to (orgId, userId, 10-min window).',
    unavailableDescription: 'Deployment has not configured QUICKBOOKS_OAUTH_CLIENT_ID/SECRET.',
    throttle: QB_OAUTH_START_THROTTLE,
  })
  async start(@Param('orgId', ParseUUIDPipe) orgId: string, @CurrentUser() user: RequestUser, @Body() body?: OauthStartDTO): Promise<{ authorizeUrl: string }> {
    return { authorizeUrl: this.quickbooksOauth.buildAuthorizeUrl(orgId, user.sub, await this.connectionToRenew(orgId, 'quickbooks', body)) };
  }

  /**
   * The Intuit-side redirect target for QuickBooks OAuth. NOT auth-guarded — the
   * state HMAC carries the (orgId, userId) binding and proves the flow originated
   * in our /start route. Returns an HTML page that postMessages the result back
   * to the opener window then closes itself.
   *
   * Intuit passes `code`, `state`, AND `realmId` as query params. The realmId is
   * the Intuit company ID — validated (/^[0-9]{6,20}$/) before being stored.
   *
   * On success: postMessages { type: 'quickbooks-oauth', ok: true, instanceId }.
   * On failure: postMessages { type: 'quickbooks-oauth', ok: false, message }.
   */
  @OauthCallbackEndpoint('quickbooks', {
    summary: 'QuickBooks OAuth redirect target — completes the handshake',
    description: 'NOT directly called by clients. Intuit redirects the user here after they approve. Verifies the state HMAC, exchanges the code (HTTP Basic auth), validates realmId, creates the SecretRef + ConnectorInstance.',
  })
  @ApiQuery({ name: 'realmId', type: String, required: true, description: 'Intuit company ID returned by Intuit alongside code+state' })
  async callback(@Query('code') code: string | undefined, @Query('state') state: string | undefined, @Query('realmId') realmId: string | undefined, @Res() res: Response): Promise<void> {
    // Intuit-specific pre-flight: realmId is required (and is NOT covered by the
    // shared code/state guard). Preserve the exact 400 + "Missing realmId."
    // close-page behavior when it's absent but code/state are present.
    if (code && state && !realmId) {
      res
        .status(HttpStatus.BAD_REQUEST)
        .type('text/html')
        .send(buildOauthCloseHtml('quickbooks-oauth', { ok: false, message: 'Missing realmId.' }, undefined, 'QuickBooks', getCspNonce(res)));
      return;
    }
    // The `?? ''` fallback is unreachable: the closure only runs when both
    // code/state (base guard) AND realmId (pre-flight above) are present. It
    // exists only to satisfy the type without a non-null assertion.
    await this.renderOauthCallback(res, 'quickbooks-oauth', 'QuickBooks', code, state, (c, s) => this.quickbooksOauth.completeCallback(c, s, realmId ?? ''));
  }
}
