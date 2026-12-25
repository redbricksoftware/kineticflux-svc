import { Body, Controller, Get, Param, ParseUUIDPipe, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { PinterestOauthService } from '../services/pinterestOauth.service.js';
import { BaseOauthController } from './baseOauth.controller.js';
import { OauthStartEndpoint, OauthStatusEndpoint } from './oauthDecorators.js';
import { OauthStartDTO } from './oauthStart.dto.js';
import { Public } from '../../auth/decorators/public.decorator.js';

// 5 starts / minute / IP. Bounds abuse where a script repeatedly initiates
// OAuth flows. /callback is NOT throttled — Pinterest chooses when to redirect back
// so throttling there would lock out the legitimate flow.
const PINTEREST_OAUTH_START_THROTTLE = { default: { ttl: 60_000, limit: 5 } } as const;

@ApiTags('Connectors — Pinterest OAuth')
@Controller()
export class PinterestOauthController extends BaseOauthController {
  constructor(private readonly pinterestOauth: PinterestOauthService) {
    super();
  }

  /**
   * Returns whether the deployment has Pinterest OAuth env configured. Polled by
   * the web modal to decide whether to show the "Connect with Pinterest" button.
   */
  @OauthStatusEndpoint('pinterest', {
    summary: 'Pinterest OAuth deployment-config probe',
    description: 'Returns { configured } so the web UI can hide the Connect-with-Pinterest button on deployments without PINTEREST_OAUTH_CLIENT_ID/SECRET.',
  })
  status(@Param('orgId', ParseUUIDPipe) _orgId: string): { configured: boolean } {
    return this.statusResponse(this.pinterestOauth.isConfigured());
  }

  /**
   * Mints a state token + returns the Pinterest authorize URL. The web opens that
   * URL in a popup. Throttled per-IP because each call mints fresh cryptographic
   * state.
   */
  @OauthStartEndpoint('pinterest', {
    summary: 'Start the Pinterest OAuth handshake',
    description: 'Returns { authorizeUrl } pointing at pinterest.com/oauth/, carrying an HMAC-signed state token. Default scopes: user_accounts:read,boards:read,boards:write,pins:read,pins:write (comma-delimited per Pinterest spec).',
    unavailableDescription: 'Deployment has not configured PINTEREST_OAUTH_CLIENT_ID/SECRET.',
    throttle: PINTEREST_OAUTH_START_THROTTLE,
  })
  async start(@Param('orgId', ParseUUIDPipe) orgId: string, @CurrentUser() user: RequestUser, @Body() body?: OauthStartDTO): Promise<{ authorizeUrl: string }> {
    return { authorizeUrl: this.pinterestOauth.buildAuthorizeUrl(orgId, user.sub, await this.connectionToRenew(orgId, 'pinterest', body)) };
  }

  /**
   * The Pinterest-side redirect target for Pinterest OAuth. NOT auth-guarded — the
   * state HMAC carries the (orgId, userId) binding and proves the flow
   * originated in our /start route. Returns an HTML page that postMessages
   * the result back to the opener window then closes itself.
   *
   * On success: postMessages { type: 'pinterest-oauth', ok: true, instanceId }.
   * On failure: postMessages { type: 'pinterest-oauth', ok: false, message }.
   */
  @Get('connectors/pinterest/oauth/callback')
  @Public() // OAuth provider redirect target — no JWT; auth is the signed state param.
  @ApiOperation({
    summary: 'Pinterest OAuth redirect target — completes the handshake',
    description:
      'NOT directly called by clients. Pinterest redirects the user here after they approve. Verifies the state HMAC (timing-safe), claims the Redis nonce (single-use), exchanges the code (HTTP Basic + continuous_refresh=true), fetches username from /v5/user_account, creates the SecretRef + ConnectorInstance.',
  })
  @ApiQuery({ name: 'code', type: String, required: true })
  @ApiQuery({ name: 'state', type: String, required: true })
  async callback(@Query('code') code: string | undefined, @Query('state') state: string | undefined, @Res() res: Response): Promise<void> {
    await this.renderOauthCallback(res, 'pinterest-oauth', 'Pinterest', code, state, (code, state) => this.pinterestOauth.completeCallback(code, state));
  }
}
