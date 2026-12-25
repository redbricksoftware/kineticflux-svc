import { Body, Controller, Param, ParseUUIDPipe, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { ApiTags } from '@nestjs/swagger';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { NotionOauthService } from '../services/notionOauth.service.js';
import { BaseOauthController } from './baseOauth.controller.js';
import { OauthCallbackEndpoint, OauthStartEndpoint, OauthStatusEndpoint } from './oauthDecorators.js';
import { OauthStartDTO } from './oauthStart.dto.js';

// 5 starts / minute / IP. Bounds abuse where a script repeatedly initiates
// OAuth flows. /callback is NOT throttled — Notion chooses when to redirect
// back so throttling there would lock out the legitimate flow.
const NOTION_OAUTH_START_THROTTLE = { default: { ttl: 60_000, limit: 5 } } as const;

@ApiTags('Connectors — Notion OAuth')
@Controller()
export class NotionOauthController extends BaseOauthController {
  constructor(private readonly notionOauth: NotionOauthService) {
    super();
  }

  /**
   * Returns whether the deployment has Notion OAuth env configured. Polled by
   * the web modal to decide whether to show the "Connect with Notion" button.
   * Org-scoped only so the existing auth guard set applies — the response is
   * deployment-wide identical for every org.
   */
  @OauthStatusEndpoint('notion', {
    summary: 'Notion OAuth deployment-config probe',
    description: 'Returns { configured } so the web UI can hide the Connect-with-Notion button on deployments without NOTION_OAUTH_CLIENT_ID/SECRET. Same value for every org in the deployment.',
  })
  status(@Param('orgId', ParseUUIDPipe) _orgId: string): { configured: boolean } {
    return this.statusResponse(this.notionOauth.isConfigured());
  }

  /**
   * Mints a state token + returns the Notion authorize URL. The web opens that
   * URL in a popup. Throttled per-IP because each call mints fresh cryptographic
   * state.
   *
   * Unlike Zendesk, no subdomain is needed in the body — Notion uses a single
   * global auth endpoint.
   */
  @OauthStartEndpoint('notion', {
    summary: 'Start the Notion OAuth handshake',
    description: 'Returns { authorizeUrl } pointing at api.notion.com/v1/oauth/authorize, carrying an HMAC-signed state token bound to (orgId, userId, 10-min window). No subdomain needed — Notion uses a single global auth endpoint.',
    unavailableDescription: 'Deployment has not configured NOTION_OAUTH_CLIENT_ID/SECRET.',
    throttle: NOTION_OAUTH_START_THROTTLE,
  })
  async start(@Param('orgId', ParseUUIDPipe) orgId: string, @CurrentUser() user: RequestUser, @Body() body?: OauthStartDTO): Promise<{ authorizeUrl: string }> {
    return { authorizeUrl: this.notionOauth.buildAuthorizeUrl(orgId, user.sub, await this.connectionToRenew(orgId, 'notion', body)) };
  }

  /**
   * The Notion-side redirect target. NOT auth-guarded — the state HMAC carries
   * the (orgId, userId) binding and proves the flow originated in our /start
   * route. Returns an HTML page that postMessages the result back to the opener
   * window then closes itself.
   *
   * On success: postMessages { type: 'notion-oauth', ok: true, instanceId }.
   * On failure: postMessages { type: 'notion-oauth', ok: false, message }.
   */
  @OauthCallbackEndpoint('notion', {
    summary: 'Notion OAuth redirect target — completes the handshake',
    description: 'NOT directly called by clients. Notion redirects the user here after they approve. Verifies the state HMAC, exchanges the code using Basic auth, creates the SecretRef + ConnectorInstance.',
  })
  async callback(@Query('code') code: string | undefined, @Query('state') state: string | undefined, @Res() res: Response): Promise<void> {
    await this.renderOauthCallback(res, 'notion-oauth', 'Notion', code, state, (code, state) => this.notionOauth.completeCallback(code, state));
  }
}
