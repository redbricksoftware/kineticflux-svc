import { Body, Controller, Param, ParseUUIDPipe, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { ApiTags } from '@nestjs/swagger';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { MondayOauthService } from '../services/mondayOauth.service.js';
import { BaseOauthController } from './baseOauth.controller.js';
import { OauthCallbackEndpoint, OauthStartEndpoint, OauthStatusEndpoint } from './oauthDecorators.js';
import { OauthStartDTO } from './oauthStart.dto.js';

// 5 starts / minute / IP. Bounds abuse where a script repeatedly initiates
// OAuth flows. /callback is NOT throttled — monday chooses when to redirect back
// so throttling there would lock out the legitimate flow.
const MONDAY_OAUTH_START_THROTTLE = { default: { ttl: 60_000, limit: 5 } } as const;

@ApiTags('Connectors — Monday.com OAuth')
@Controller()
export class MondayOauthController extends BaseOauthController {
  constructor(private readonly mondayOauth: MondayOauthService) {
    super();
  }

  /**
   * Returns whether the deployment has monday OAuth configured. Polled by the
   * web modal to decide whether to show the "Connect with monday.com" button.
   */
  @OauthStatusEndpoint('monday', {
    summary: 'Monday.com OAuth deployment-config probe',
    description: 'Returns { configured } so the web UI can hide the Connect-with-monday.com button on deployments with no monday OAuth app registered.',
  })
  status(@Param('orgId', ParseUUIDPipe) _orgId: string): { configured: boolean } {
    return this.statusResponse(this.mondayOauth.isConfigured());
  }

  /**
   * Mints a state token + returns the monday authorize URL. The web opens that
   * URL in a popup. Throttled per-IP because each call mints fresh cryptographic
   * state.
   */
  @OauthStartEndpoint('monday', {
    summary: 'Start the monday.com OAuth handshake',
    description: 'Returns { authorizeUrl } pointing at https://auth.monday.com/oauth2/authorize, carrying an HMAC-signed state token bound to (orgId, userId, 10-min window).',
    unavailableDescription: 'Deployment has not registered a monday OAuth app.',
    throttle: MONDAY_OAUTH_START_THROTTLE,
  })
  async start(@Param('orgId', ParseUUIDPipe) orgId: string, @CurrentUser() user: RequestUser, @Body() body?: OauthStartDTO): Promise<{ authorizeUrl: string }> {
    return { authorizeUrl: this.mondayOauth.buildAuthorizeUrl(orgId, user.sub, await this.connectionToRenew(orgId, 'monday', body)) };
  }

  /**
   * The monday-side redirect target. NOT auth-guarded — the state HMAC carries
   * the (orgId, userId) binding and proves the flow originated in our /start
   * route. Returns an HTML page that postMessages the result back to the opener
   * window then closes itself.
   *
   * On success: postMessages { type: 'monday-oauth', ok: true, instanceId }.
   * On failure: postMessages { type: 'monday-oauth', ok: false, message }.
   */
  @OauthCallbackEndpoint('monday', {
    summary: 'Monday.com OAuth redirect target — completes the handshake',
    description: 'NOT directly called by clients. monday redirects the user here after they approve. Verifies the state HMAC, exchanges the code, reads the `me` query for the account id, creates the SecretRef + ConnectorInstance.',
  })
  async callback(@Query('code') code: string | undefined, @Query('state') state: string | undefined, @Res() res: Response): Promise<void> {
    await this.renderOauthCallback(res, 'monday-oauth', 'Monday.com', code, state, (code, state) => this.mondayOauth.completeCallback(code, state));
  }
}
