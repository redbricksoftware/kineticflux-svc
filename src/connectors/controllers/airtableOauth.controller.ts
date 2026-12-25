import { Body, Controller, Param, ParseUUIDPipe, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { ApiTags } from '@nestjs/swagger';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { AirtableOauthService } from '../services/airtableOauth.service.js';
import { BaseOauthController } from './baseOauth.controller.js';
import { OauthCallbackEndpoint, OauthStartEndpoint, OauthStatusEndpoint } from './oauthDecorators.js';
import { OauthStartDTO } from './oauthStart.dto.js';

// 5 starts / minute / IP — same rate as Zendesk/Slack OAuth start endpoints.
const AIRTABLE_OAUTH_START_THROTTLE = { default: { ttl: 60_000, limit: 5 } } as const;

@ApiTags('Connectors — Airtable OAuth')
@Controller()
export class AirtableOauthController extends BaseOauthController {
  constructor(private readonly airtableOauth: AirtableOauthService) {
    super();
  }

  /**
   * Returns whether the deployment has Airtable OAuth env configured. Polled
   * by the web modal to decide whether to show the "Connect with Airtable"
   * button. Org-scoped only so the existing auth guard set applies — the
   * response is deployment-wide identical for every org.
   */
  @OauthStatusEndpoint('airtable', {
    summary: 'Airtable OAuth deployment-config probe',
    description: 'Returns { configured } so the web UI can hide the Connect-with-Airtable button on deployments without AIRTABLE_OAUTH_CLIENT_ID/SECRET.',
  })
  status(@Param('orgId', ParseUUIDPipe) _orgId: string): { configured: boolean } {
    return this.statusResponse(this.airtableOauth.isConfigured());
  }

  /**
   * Mints a state token + PKCE pair and returns the Airtable authorize URL.
   * The web opens that URL in a popup. Throttled per-IP.
   *
   * Unlike Zendesk (which requires a subdomain), Airtable has a single global
   * authorize endpoint — no per-tenant URL needed.
   */
  @OauthStartEndpoint('airtable', {
    summary: 'Start the Airtable OAuth2 + PKCE handshake',
    description: 'Returns { authorizeUrl } pointing at airtable.com/oauth2/v1/authorize, carrying an HMAC-signed state token and PKCE challenge.',
    unavailableDescription: 'Deployment has not configured AIRTABLE_OAUTH_CLIENT_ID/SECRET.',
    throttle: AIRTABLE_OAUTH_START_THROTTLE,
  })
  async start(@Param('orgId', ParseUUIDPipe) orgId: string, @CurrentUser() user: RequestUser, @Body() body?: OauthStartDTO): Promise<{ authorizeUrl: string }> {
    // buildAuthorizeUrl is async (it awaits the PKCE verifier Redis write — sec C2).
    return { authorizeUrl: await this.airtableOauth.buildAuthorizeUrl(orgId, user.sub, await this.connectionToRenew(orgId, 'airtable', body)) };
  }

  /**
   * The Airtable-side redirect target. NOT auth-guarded — the state HMAC
   * carries the (orgId, userId) binding and proves the flow originated in our
   * /start route. PKCE verifier is retrieved from Redis using the nonce in the
   * state payload.
   *
   * On success: postMessages { type: 'airtable-oauth', ok: true, instanceId }.
   * On failure: postMessages { type: 'airtable-oauth', ok: false, message }.
   */
  @OauthCallbackEndpoint('airtable', {
    summary: 'Airtable OAuth2 redirect target — completes the handshake',
    description: 'NOT directly called by clients. Airtable redirects the user here after they approve. Verifies the state HMAC, retrieves the PKCE verifier, exchanges the code, creates the SecretRef + ConnectorInstance.',
  })
  async callback(@Query('code') code: string | undefined, @Query('state') state: string | undefined, @Res() res: Response): Promise<void> {
    await this.renderOauthCallback(res, 'airtable-oauth', 'Airtable', code, state, (code, state) => this.airtableOauth.completeCallback(code, state));
  }
}
