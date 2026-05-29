import { Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { Throttle } from '@nestjs/throttler';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiParam, ApiQuery, ApiServiceUnavailableResponse, ApiTags } from '@nestjs/swagger';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { PinterestOauthService } from '../services/pinterestOauth.service.js';
import { resolveOauthTargetOrigin } from './oauthTargetOrigin.js';
import { Public } from '../../auth/decorators/public.decorator.js';

// 5 starts / minute / IP. Bounds abuse where a script repeatedly initiates
// OAuth flows. /callback is NOT throttled — Pinterest chooses when to redirect back
// so throttling there would lock out the legitimate flow.
const PINTEREST_OAUTH_START_THROTTLE = { default: { ttl: 60_000, limit: 5 } } as const;

@ApiTags('Connectors — Pinterest OAuth')
@Controller()
export class PinterestOauthController {
  constructor(private readonly pinterestOauth: PinterestOauthService) {}

  /**
   * Returns whether the deployment has Pinterest OAuth env configured. Polled by
   * the web modal to decide whether to show the "Connect with Pinterest" button.
   */
  @Get('organizations/:orgId/connectors/pinterest/oauth/status')
  @UseGuards(AccessTokenGuard, PermissionsRESTGuard)
  @ApiBearerAuth()
  @RequirePermissions(PermissionENUM.CONNECTOR_MANAGE)
  @ApiOperation({
    summary: 'Pinterest OAuth deployment-config probe',
    description: 'Returns { configured } so the web UI can hide the Connect-with-Pinterest button on deployments without PINTEREST_OAUTH_CLIENT_ID/SECRET.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ schema: { properties: { configured: { type: 'boolean' } }, required: ['configured'] } })
  status(@Param('orgId', ParseUUIDPipe) _orgId: string): { configured: boolean } {
    return { configured: this.pinterestOauth.isConfigured() };
  }

  /**
   * Mints a state token + returns the Pinterest authorize URL. The web opens that
   * URL in a popup. Throttled per-IP because each call mints fresh cryptographic
   * state.
   */
  @Post('organizations/:orgId/connectors/pinterest/oauth/start')
  @UseGuards(AccessTokenGuard, PermissionsRESTGuard)
  @ApiBearerAuth()
  @RequirePermissions(PermissionENUM.CONNECTOR_MANAGE)
  @Throttle(PINTEREST_OAUTH_START_THROTTLE)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Start the Pinterest OAuth handshake',
    description: 'Returns { authorizeUrl } pointing at pinterest.com/oauth/, carrying an HMAC-signed state token. Default scopes: user_accounts:read,boards:read,boards:write,pins:read,pins:write (comma-delimited per Pinterest spec).',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ schema: { properties: { authorizeUrl: { type: 'string', format: 'uri' } }, required: ['authorizeUrl'] } })
  @ApiServiceUnavailableResponse({ description: 'Deployment has not configured PINTEREST_OAUTH_CLIENT_ID/SECRET.' })
  start(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @CurrentUser() user: RequestUser,
  ): { authorizeUrl: string } {
    return { authorizeUrl: this.pinterestOauth.buildAuthorizeUrl(orgId, user.sub) };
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
    description: 'NOT directly called by clients. Pinterest redirects the user here after they approve. Verifies the state HMAC (timing-safe), claims the Redis nonce (single-use), exchanges the code (HTTP Basic + continuous_refresh=true), fetches username from /v5/user_account, creates the SecretRef + ConnectorInstance.',
  })
  @ApiQuery({ name: 'code', type: String, required: true })
  @ApiQuery({ name: 'state', type: String, required: true })
  async callback(
    @Query('code') code: string | undefined,
    @Query('state') state: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    try {
      if (!code || !state) {
        res
          .status(HttpStatus.BAD_REQUEST)
          .type('text/html')
          .send(buildCloseHtml({ ok: false, message: 'Missing code or state.' }));
        return;
      }
      const { connectorInstanceId } = await this.pinterestOauth.completeCallback(code, state);
      res
        .status(HttpStatus.OK)
        .type('text/html')
        .send(buildCloseHtml({ ok: true, instanceId: connectorInstanceId }));
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'OAuth failed.';
      res
        .status(HttpStatus.OK)
        .type('text/html')
        .send(buildCloseHtml({ ok: false, message }));
    }
  }
}

/**
 * Renders the "the popup is closing itself" page. postMessage target is
 * `WEB_ORIGIN` in production and `http://localhost:5173` in dev — never `'*'`,
 * since that would broadcast the OAuth result payload (including connectorInstanceId)
 * to any window in the browser.
 */
function buildCloseHtml(result: { ok: true; instanceId: string } | { ok: false; message: string }): string {
  const targetOrigin = resolveOauthTargetOrigin();
  const payload = JSON.stringify({ type: 'pinterest-oauth', ...result }).replace(/<\//g, '<\\/');
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>Pinterest connected</title></head>
<body>
  <p>Pinterest connected. This window should close automatically. <a href="javascript:window.close()">Close manually</a> if it doesn't.</p>
  <script>
    (function () {
      try {
        if (window.opener) {
          window.opener.postMessage(${payload}, ${JSON.stringify(targetOrigin)});
        }
      } catch (e) {
        // postMessage can throw if the opener has navigated away. Swallow —
        // the manual-close link is the fallback.
      }
      setTimeout(function () { window.close(); }, 100);
    })();
  </script>
</body>
</html>`;
}
