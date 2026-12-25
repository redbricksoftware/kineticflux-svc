import { Body, Controller, Param, ParseUUIDPipe, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { ApiTags } from '@nestjs/swagger';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { JiraOauthService } from '../services/jiraOauth.service.js';
import { BaseOauthController } from './baseOauth.controller.js';
import { OauthCallbackEndpoint, OauthStartEndpoint, OauthStatusEndpoint } from './oauthDecorators.js';
import { OauthStartDTO } from './oauthStart.dto.js';

// 5 starts / minute / IP. Bounds abuse where a script repeatedly initiates
// OAuth flows. /callback is NOT throttled — Atlassian chooses when to redirect
// back so throttling there would lock out the legitimate flow.
const JIRA_OAUTH_START_THROTTLE = { default: { ttl: 60_000, limit: 5 } } as const;

@ApiTags('Connectors — Jira OAuth')
@Controller()
export class JiraOauthController extends BaseOauthController {
  constructor(private readonly jiraOauth: JiraOauthService) {
    super();
  }

  /**
   * Returns whether the deployment has Jira OAuth env configured. Polled by
   * the web modal to decide whether to show the "Connect with Jira" button.
   * Org-scoped only so the existing auth guard set applies — the response is
   * deployment-wide identical for every org.
   */
  @OauthStatusEndpoint('jira', {
    summary: 'Jira OAuth deployment-config probe',
    description: 'Returns { configured } so the web UI can hide the Connect-with-Jira button on deployments without JIRA_OAUTH_CLIENT_ID/SECRET. Same value for every org in the deployment.',
  })
  status(@Param('orgId', ParseUUIDPipe) _orgId: string): { configured: boolean } {
    return this.statusResponse(this.jiraOauth.isConfigured());
  }

  /**
   * Mints a state token + returns the Jira (Atlassian) authorize URL. The web
   * opens that URL in a popup. Throttled per-IP because each call mints fresh
   * cryptographic state.
   *
   * Unlike Zendesk, no subdomain is needed — Jira uses a single global
   * Atlassian auth endpoint (auth.atlassian.com).
   */
  @OauthStartEndpoint('jira', {
    summary: 'Start the Jira OAuth handshake',
    description: 'Returns { authorizeUrl } pointing at auth.atlassian.com/authorize, carrying an HMAC-signed state token bound to (orgId, userId, 10-min window). No subdomain needed — Jira uses the global Atlassian auth endpoint.',
    unavailableDescription: 'Deployment has not configured JIRA_OAUTH_CLIENT_ID/SECRET.',
    throttle: JIRA_OAUTH_START_THROTTLE,
  })
  async start(@Param('orgId', ParseUUIDPipe) orgId: string, @CurrentUser() user: RequestUser, @Body() body?: OauthStartDTO): Promise<{ authorizeUrl: string }> {
    return { authorizeUrl: this.jiraOauth.buildAuthorizeUrl(orgId, user.sub, await this.connectionToRenew(orgId, 'jira', body)) };
  }

  /**
   * The Atlassian-side redirect target for Jira OAuth. NOT auth-guarded — the
   * state HMAC carries the (orgId, userId) binding and proves the flow originated
   * in our /start route. Returns an HTML page that postMessages the result back
   * to the opener window then closes itself.
   *
   * On success: postMessages { type: 'jira-oauth', ok: true, instanceId }.
   * On failure: postMessages { type: 'jira-oauth', ok: false, message }.
   */
  @OauthCallbackEndpoint('jira', {
    summary: 'Jira OAuth redirect target — completes the handshake',
    description: 'NOT directly called by clients. Atlassian redirects the user here after they approve. Verifies the state HMAC, exchanges the code, fetches cloudId from accessible-resources, creates the SecretRef + ConnectorInstance.',
  })
  async callback(@Query('code') code: string | undefined, @Query('state') state: string | undefined, @Res() res: Response): Promise<void> {
    await this.renderOauthCallback(res, 'jira-oauth', 'Jira', code, state, (code, state) => this.jiraOauth.completeCallback(code, state));
  }
}
