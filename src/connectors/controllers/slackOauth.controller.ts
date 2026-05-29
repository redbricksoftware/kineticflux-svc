import { Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { Throttle } from '@nestjs/throttler';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiParam, ApiQuery, ApiServiceUnavailableResponse, ApiTags } from '@nestjs/swagger';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { SlackOauthService } from '../services/slackOauth.service.js';
import { resolveOauthTargetOrigin } from './oauthTargetOrigin.js';
import { Public } from '../../auth/decorators/public.decorator.js';

// 5 starts / minute / IP. Bounds abuse where a script repeatedly initiates
// OAuth flows. /callback is NOT throttled — Slack chooses when to redirect
// back so throttling there would lock out the legitimate flow.
const SLACK_OAUTH_START_THROTTLE = { default: { ttl: 60_000, limit: 5 } } as const;

@ApiTags('Connectors — Slack OAuth')
@Controller()
export class SlackOauthController {
  constructor(private readonly slackOauth: SlackOauthService) {}

  /**
   * Returns whether the deployment has Slack OAuth env configured. Polled by
   * the web modal to decide whether to show the "Connect with Slack" button.
   * Org-scoped only so the existing auth guard set applies — the response is
   * deployment-wide identical for every org.
   */
  @Get('organizations/:orgId/connectors/slack/oauth/status')
  @UseGuards(AccessTokenGuard, PermissionsRESTGuard)
  @ApiBearerAuth()
  @RequirePermissions(PermissionENUM.CONNECTOR_MANAGE)
  @ApiOperation({
    summary: 'Slack OAuth deployment-config probe',
    description: 'Returns { configured } so the web UI can hide the Connect-with-Slack button on deployments without SLACK_CLIENT_ID/SECRET. Same value for every org in the deployment.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ schema: { properties: { configured: { type: 'boolean' } }, required: ['configured'] } })
  status(@Param('orgId', ParseUUIDPipe) _orgId: string): { configured: boolean } {
    return { configured: this.slackOauth.isConfigured() };
  }

  /**
   * Mints a state token + returns the Slack authorize URL. The web opens
   * that URL in a popup. Throttled per-IP because each call mints fresh
   * cryptographic state.
   */
  @Post('organizations/:orgId/connectors/slack/oauth/start')
  @UseGuards(AccessTokenGuard, PermissionsRESTGuard)
  @ApiBearerAuth()
  @RequirePermissions(PermissionENUM.CONNECTOR_MANAGE)
  @Throttle(SLACK_OAUTH_START_THROTTLE)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Start the Slack OAuth handshake',
    description: 'Returns { authorizeUrl } pointing at slack.com/oauth/v2/authorize, carrying an HMAC-signed state token bound to (orgId, userId, 10-min window).',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ schema: { properties: { authorizeUrl: { type: 'string', format: 'uri' } }, required: ['authorizeUrl'] } })
  @ApiServiceUnavailableResponse({ description: 'Deployment has not configured SLACK_CLIENT_ID/SECRET.' })
  start(@Param('orgId', ParseUUIDPipe) orgId: string, @CurrentUser() user: RequestUser): { authorizeUrl: string } {
    return { authorizeUrl: this.slackOauth.buildAuthorizeUrl(orgId, user.sub) };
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
  @Get('connectors/slack/oauth/callback')
  @Public() // OAuth provider redirect target — no JWT; auth is the signed state param.
  @ApiOperation({
    summary: 'Slack OAuth redirect target — completes the handshake',
    description: 'NOT directly called by clients. Slack redirects the user here after they approve. Verifies the state HMAC, exchanges the code, creates the SecretRef + ConnectorInstance.',
  })
  @ApiQuery({ name: 'code', type: String, required: true })
  @ApiQuery({ name: 'state', type: String, required: true })
  async callback(@Query('code') code: string | undefined, @Query('state') state: string | undefined, @Res() res: Response): Promise<void> {
    try {
      if (!code || !state) {
        res
          .status(HttpStatus.BAD_REQUEST)
          .type('text/html')
          .send(buildCloseHtml({ ok: false, message: 'Missing code or state.' }));
        return;
      }
      const { connectorInstanceId, workspaceName } = await this.slackOauth.completeCallback(code, state);
      res
        .status(HttpStatus.OK)
        .type('text/html')
        .send(buildCloseHtml({ ok: true, instanceId: connectorInstanceId, workspaceName }));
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
 * `WEB_ORIGIN` in production (boot-asserted set + well-formed) and
 * `http://localhost:5173` in dev — never `'*'`, since that would broadcast
 * the OAuth result payload (including connectorInstanceId + workspaceName)
 * to any window in the browser. Includes a manual close link for the rare
 * browser that blocks programmatic window.close().
 */
function buildCloseHtml(result: { ok: true; instanceId: string; workspaceName: string } | { ok: false; message: string }): string {
  const targetOrigin = resolveOauthTargetOrigin();
  // JSON-stringify the payload; embedded in a string literal in the inline
  // script. JSON.stringify already escapes quotes and backslashes; we also
  // strip the </ sequence to neutralize a </script> injection vector via
  // workspaceName or message.
  const payload = JSON.stringify({ type: 'slack-oauth', ...result }).replace(/<\//g, '<\\/');
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>Slack connected</title></head>
<body>
  <p>Slack connected. This window should close automatically. <a href="javascript:window.close()">Close manually</a> if it doesn't.</p>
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
