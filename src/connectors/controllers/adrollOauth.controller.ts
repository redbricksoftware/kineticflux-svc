import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { Throttle } from '@nestjs/throttler';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiServiceUnavailableResponse,
  ApiTags,
} from '@nestjs/swagger';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { AdrollOauthService } from '../services/adrollOauth.service.js';
import { resolveOauthTargetOrigin } from './oauthTargetOrigin.js';
import { Public } from '../../auth/decorators/public.decorator.js';

// 5 starts / minute / IP. Bounds abuse where a script repeatedly initiates
// OAuth flows. /callback is NOT throttled — AdRoll chooses when to redirect
// back so throttling there would lock out the legitimate flow.
const ADROLL_OAUTH_START_THROTTLE = { default: { ttl: 60_000, limit: 5 } } as const;

@ApiTags('Connectors — AdRoll OAuth')
@Controller()
export class AdrollOauthController {
  constructor(private readonly adrollOauth: AdrollOauthService) {}

  /**
   * Returns whether the deployment has AdRoll OAuth env configured. Polled by
   * the web modal to decide whether to show the "Connect with AdRoll" button.
   */
  @Get('organizations/:orgId/connectors/adroll/oauth/status')
  @UseGuards(AccessTokenGuard, PermissionsRESTGuard)
  @ApiBearerAuth()
  @RequirePermissions(PermissionENUM.CONNECTOR_MANAGE)
  @ApiOperation({
    summary: 'AdRoll OAuth deployment-config probe',
    description:
      'Returns { configured } so the web UI can hide the Connect-with-AdRoll button on deployments without ADROLL_CLIENT_ID/SECRET.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({
    schema: {
      properties: { configured: { type: 'boolean' } },
      required: ['configured'],
    },
  })
  status(@Param('orgId', ParseUUIDPipe) _orgId: string): { configured: boolean } {
    return { configured: this.adrollOauth.isConfigured() };
  }

  /**
   * Mints a state token + returns the AdRoll authorize URL. The web opens that
   * URL in a popup. Throttled per-IP because each call mints fresh cryptographic
   * state.
   */
  @Post('organizations/:orgId/connectors/adroll/oauth/start')
  @UseGuards(AccessTokenGuard, PermissionsRESTGuard)
  @ApiBearerAuth()
  @RequirePermissions(PermissionENUM.CONNECTOR_MANAGE)
  @Throttle(ADROLL_OAUTH_START_THROTTLE)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Start the AdRoll OAuth handshake',
    description:
      'Returns { authorizeUrl } pointing at services.adroll.com/auth/authorize, carrying an HMAC-signed state token bound to (orgId, userId, 10-min window).',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({
    schema: {
      properties: { authorizeUrl: { type: 'string', format: 'uri' } },
      required: ['authorizeUrl'],
    },
  })
  @ApiServiceUnavailableResponse({
    description: 'Deployment has not configured ADROLL_CLIENT_ID/SECRET.',
  })
  start(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @CurrentUser() user: RequestUser,
  ): { authorizeUrl: string } {
    return { authorizeUrl: this.adrollOauth.buildAuthorizeUrl(orgId, user.sub) };
  }

  /**
   * The AdRoll-side redirect target for AdRoll OAuth. NOT auth-guarded — the
   * state HMAC carries the (orgId, userId) binding and proves the flow
   * originated in our /start route. Returns an HTML page that postMessages
   * the result back to the opener window then closes itself.
   *
   * On success: postMessages { type: 'adroll-oauth', ok: true, instanceId }.
   * On failure: postMessages { type: 'adroll-oauth', ok: false, message }.
   */
  @Get('connectors/adroll/oauth/callback')
  @Public() // OAuth provider redirect target — no JWT; auth is the signed state param.
  @ApiOperation({
    summary: 'AdRoll OAuth redirect target — completes the handshake',
    description:
      'NOT directly called by clients. AdRoll redirects the user here after they approve. Verifies the state HMAC, exchanges the code, fetches the primary advertisable EID, creates the SecretRef + ConnectorInstance.',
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
      const { connectorInstanceId } = await this.adrollOauth.completeCallback(code, state);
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
 * `WEB_ORIGIN` in production and `http://localhost:5173` in dev — never `'*'`.
 * Includes a manual close link for browsers that block programmatic window.close().
 */
function buildCloseHtml(
  result: { ok: true; instanceId: string } | { ok: false; message: string },
): string {
  const targetOrigin = resolveOauthTargetOrigin();
  // JSON.stringify already escapes quotes and backslashes; strip </ to neutralize
  // </script> injection via message field.
  const payload = JSON.stringify({ type: 'adroll-oauth', ...result }).replace(/<\//g, '<\\/');
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>AdRoll connected</title></head>
<body>
  <p>AdRoll connected. This window should close automatically. <a href="javascript:window.close()">Close manually</a> if it doesn't.</p>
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
