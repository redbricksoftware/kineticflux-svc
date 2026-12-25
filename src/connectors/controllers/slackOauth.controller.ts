import { Body, Controller, Param, ParseUUIDPipe, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { ApiTags } from '@nestjs/swagger';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { SlackOauthService } from '../services/slackOauth.service.js';
import { BaseOauthController } from './baseOauth.controller.js';
import { OauthCallbackEndpoint, OauthStartEndpoint, OauthStatusEndpoint } from './oauthDecorators.js';
import { OauthStartDTO } from './oauthStart.dto.js';

// 5 starts / minute / IP. Bounds abuse where a script repeatedly initiates
// OAuth flows. /callback is NOT throttled — Slack chooses when to redirect
// back so throttling there would lock out the legitimate flow.
const SLACK_OAUTH_START_THROTTLE = { default: { ttl: 60_000, limit: 5 } } as const;

@ApiTags('Connectors — Slack OAuth')
@Controller()
export class SlackOauthController extends BaseOauthController {
  constructor(private readonly slackOauth: SlackOauthService) {
    super();
  }

  /**
   * Returns whether the deployment has Slack OAuth env configured. Polled by
   * the web modal to decide whether to show the "Connect with Slack" button.
   * Org-scoped only so the existing auth guard set applies — the response is
   * deployment-wide identical for every org.
   */
  @OauthStatusEndpoint('slack', {
    summary: 'Slack OAuth deployment-config probe',
    description: 'Returns { configured } so the web UI can hide the Connect-with-Slack button on deployments without SLACK_CLIENT_ID/SECRET. Same value for every org in the deployment.',
  })
  status(@Param('orgId', ParseUUIDPipe) _orgId: string): { configured: boolean } {
    return this.statusResponse(this.slackOauth.isConfigured());
  }

  /**
   * Mints a state token + returns the Slack authorize URL. The web opens
   * that URL in a popup. Throttled per-IP because each call mints fresh
   * cryptographic state.
   */
  @OauthStartEndpoint('slack', {
    summary: 'Start the Slack OAuth handshake',
    description: 'Returns { authorizeUrl } pointing at slack.com/oauth/v2/authorize, carrying an HMAC-signed state token bound to (orgId, userId, 10-min window).',
    unavailableDescription: 'Deployment has not configured SLACK_CLIENT_ID/SECRET.',
    throttle: SLACK_OAUTH_START_THROTTLE,
  })
  async start(@Param('orgId', ParseUUIDPipe) orgId: string, @CurrentUser() user: RequestUser, @Body() body?: OauthStartDTO): Promise<{ authorizeUrl: string }> {
    return { authorizeUrl: this.slackOauth.buildAuthorizeUrl(orgId, user.sub, await this.connectionToRenew(orgId, 'slack', body)) };
  }

  /**
   * The Slack-side redirect target. NOT auth-guarded — the state HMAC carries
   * the (orgId, userId) binding and proves the flow originated in our /start
   * route. Returns an HTML page that postMessages the result back to the
   * opener window then closes itself.
   *
   * On success: postMessages { type: 'slack-oauth', ok: true, instanceId, workspaceName }.
   * On failure: postMessages { type: 'slack-oauth', ok: false, message }.
   */
  @OauthCallbackEndpoint('slack', {
    summary: 'Slack OAuth redirect target — completes the handshake',
    description: 'NOT directly called by clients. Slack redirects the user here after they approve. Verifies the state HMAC, exchanges the code, creates the SecretRef + ConnectorInstance.',
  })
  async callback(@Query('code') code: string | undefined, @Query('state') state: string | undefined, @Res() res: Response): Promise<void> {
    await this.renderOauthCallback(res, 'slack-oauth', 'Slack', code, state, (code, state) => this.slackOauth.completeCallback(code, state));
  }
}
