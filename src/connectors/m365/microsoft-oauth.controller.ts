import { Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { Throttle } from '@nestjs/throttler';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiParam, ApiQuery, ApiServiceUnavailableResponse, ApiTags } from '@nestjs/swagger';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { MicrosoftOauthService } from '../services/microsoftOauth.service.js';
import { resolveOauthTargetOrigin } from '../controllers/oauthTargetOrigin.js';
import { Public } from '../../auth/decorators/public.decorator.js';

// 5 starts / minute / IP. Bounds abuse where a script repeatedly initiates OAuth flows.
const MICROSOFT_OAUTH_START_THROTTLE = { default: { ttl: 60_000, limit: 5 } } as const;

@ApiTags('Connectors — Microsoft 365 OAuth')
@Controller()
export class MicrosoftOauthController {
  constructor(private readonly microsoftOauth: MicrosoftOauthService) {}

  /**
   * Returns whether the deployment has Microsoft OAuth env configured.
   */
  @Get('organizations/:orgId/connectors/m365/oauth/status')
  @UseGuards(AccessTokenGuard, PermissionsRESTGuard)
  @ApiBearerAuth()
  @RequirePermissions(PermissionENUM.CONNECTOR_MANAGE)
  @ApiOperation({ summary: 'Microsoft 365 OAuth deployment-config probe' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ schema: { properties: { configured: { type: 'boolean' } }, required: ['configured'] } })
  status(@Param('orgId', ParseUUIDPipe) _orgId: string): { configured: boolean } {
    return { configured: this.microsoftOauth.isConfigured() };
  }

  /**
   * Mints a state token and returns the Microsoft authorize URL.
   */
  @Post('organizations/:orgId/connectors/m365/oauth/start')
  @UseGuards(AccessTokenGuard, PermissionsRESTGuard)
  @ApiBearerAuth()
  @RequirePermissions(PermissionENUM.CONNECTOR_MANAGE)
  @Throttle(MICROSOFT_OAUTH_START_THROTTLE)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Start the Microsoft 365 OAuth handshake' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ schema: { properties: { authorizeUrl: { type: 'string', format: 'uri' } }, required: ['authorizeUrl'] } })
  @ApiServiceUnavailableResponse({ description: 'Deployment has not configured MICROSOFT_OAUTH_CLIENT_ID/SECRET.' })
  start(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @CurrentUser() user: RequestUser,
  ): { authorizeUrl: string } {
    return { authorizeUrl: this.microsoftOauth.buildAuthorizeUrl(orgId, user.sub) };
  }

  /**
   * The Microsoft-side redirect target. NOT auth-guarded — the state HMAC
   * carries the (orgId, userId) binding and proves the flow originated in our
   * /start route. Returns HTML that postMessages the result back to the opener.
   */
  @Get('connectors/m365/oauth/callback')
  @Public() // OAuth provider redirect target — no JWT; auth is the signed state param.
  @ApiOperation({ summary: 'Microsoft 365 OAuth redirect target — completes the handshake' })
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
      const { connectorInstanceId } = await this.microsoftOauth.completeCallback(code, state);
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

function buildCloseHtml(result: { ok: true; instanceId: string } | { ok: false; message: string }): string {
  const targetOrigin = resolveOauthTargetOrigin();
  const payload = JSON.stringify({ type: 'm365-oauth', ...result }).replace(/<\//g, '<\\/');
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>Microsoft 365 connected</title></head>
<body>
  <p>Microsoft 365 connected. This window should close automatically. <a href="javascript:window.close()">Close manually</a> if it doesn't.</p>
  <script>
    (function () {
      try {
        if (window.opener) {
          window.opener.postMessage(${payload}, ${JSON.stringify(targetOrigin)});
        }
      } catch (e) {
        // postMessage can throw if the opener has navigated away. Swallow.
      }
      setTimeout(function () { window.close(); }, 100);
    })();
  </script>
</body>
</html>`;
}
