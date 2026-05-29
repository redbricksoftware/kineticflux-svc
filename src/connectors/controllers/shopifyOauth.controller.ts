import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';
import { Throttle } from '@nestjs/throttler';
import { ApiBearerAuth, ApiBody, ApiOkResponse, ApiOperation, ApiParam, ApiQuery, ApiServiceUnavailableResponse, ApiTags } from '@nestjs/swagger';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { ShopifyOauthService } from '../services/shopifyOauth.service.js';
import { ShopifyOauthStartDTO } from './shopifyOauthController.start.dto.js';
import { resolveOauthTargetOrigin } from './oauthTargetOrigin.js';
import { Public } from '../../auth/decorators/public.decorator.js';

// 5 starts / minute / IP. Prevents abuse where a script repeatedly initiates
// OAuth flows and mints fresh cryptographic state. /callback is NOT throttled —
// Shopify chooses when to redirect back.
const SHOPIFY_OAUTH_START_THROTTLE = { default: { ttl: 60_000, limit: 5 } } as const;

@ApiTags('Connectors — Shopify OAuth')
@Controller()
export class ShopifyOauthController {
  constructor(private readonly shopifyOauth: ShopifyOauthService) {}

  /**
   * Returns whether the deployment has Shopify OAuth env configured. Polled by
   * the web modal to decide whether to show the "Connect with Shopify" button.
   */
  @Get('organizations/:orgId/connectors/shopify/oauth/status')
  @UseGuards(AccessTokenGuard, PermissionsRESTGuard)
  @ApiBearerAuth()
  @RequirePermissions(PermissionENUM.CONNECTOR_MANAGE)
  @ApiOperation({
    summary: 'Shopify OAuth deployment-config probe',
    description: 'Returns { configured } so the web UI can hide the Connect-with-Shopify button on deployments without SHOPIFY_OAUTH_CLIENT_ID/SECRET configured.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ schema: { properties: { configured: { type: 'boolean' } }, required: ['configured'] } })
  status(@Param('orgId', ParseUUIDPipe) _orgId: string): { configured: boolean } {
    return { configured: this.shopifyOauth.isConfigured() };
  }

  /**
   * Mints a state token + returns the per-shop Shopify authorize URL. The
   * web opens that URL in a popup. Throttled per-IP.
   *
   * Security review §8: requires `shop` in request body (not query string).
   */
  @Post('organizations/:orgId/connectors/shopify/oauth/start')
  @UseGuards(AccessTokenGuard, PermissionsRESTGuard)
  @ApiBearerAuth()
  @RequirePermissions(PermissionENUM.CONNECTOR_MANAGE)
  @Throttle(SHOPIFY_OAUTH_START_THROTTLE)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Start the Shopify OAuth handshake',
    description: 'Returns { authorizeUrl } pointing at {shop}/admin/oauth/authorize, carrying an HMAC-signed state token bound to (orgId, userId, shop, 10-min window). Requires shop in POST body (not query string).',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiBody({ type: ShopifyOauthStartDTO })
  @ApiOkResponse({ schema: { properties: { authorizeUrl: { type: 'string', format: 'uri' } }, required: ['authorizeUrl'] } })
  @ApiServiceUnavailableResponse({ description: 'Deployment has not configured SHOPIFY_OAUTH_CLIENT_ID/SECRET.' })
  start(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Body() body: ShopifyOauthStartDTO,
    @CurrentUser() user: RequestUser,
  ): { authorizeUrl: string } {
    return { authorizeUrl: this.shopifyOauth.buildAuthorizeUrl(orgId, user.sub, body.shop) };
  }

  /**
   * The Shopify-side redirect target. NOT auth-guarded — the state HMAC carries
   * the (orgId, userId, shop) binding, and the Shopify callback HMAC proves the
   * code came from Shopify. Returns an HTML page that postMessages the result
   * back to the opener window then closes itself.
   *
   * Security review §2: passes full query object to completeCallback for
   * dual-HMAC verification (our state HMAC + Shopify's proprietary HMAC).
   * Security review §4: shop is read from verified state, not from query.
   *
   * On success: postMessages { type: 'shopify-oauth', ok: true, instanceId, shop }.
   * On failure: postMessages { type: 'shopify-oauth', ok: false, message }.
   */
  @Get('connectors/shopify/oauth/callback')
  @Public() // OAuth provider redirect target — no JWT; auth is the signed state param.
  @ApiOperation({
    summary: 'Shopify OAuth redirect target — completes the handshake',
    description: 'NOT directly called by clients. Shopify redirects the user here after they approve. Verifies state HMAC + Shopify proprietary HMAC, exchanges the code, creates SecretRef + ConnectorInstance.',
  })
  @ApiQuery({ name: 'code', type: String, required: true })
  @ApiQuery({ name: 'state', type: String, required: true })
  @ApiQuery({ name: 'hmac', type: String, required: true })
  async callback(
    @Query('code') code: string | undefined,
    @Query('state') state: string | undefined,
    @Req() req: Request,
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
      // Pass the full query object so the service can perform Shopify's dual HMAC check.
      const query = req.query as Record<string, string | undefined>;
      const { connectorInstanceId, shop } = await this.shopifyOauth.completeCallback(code, state, query);
      res
        .status(HttpStatus.OK)
        .type('text/html')
        .send(buildCloseHtml({ ok: true, instanceId: connectorInstanceId, shop }));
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
 * Renders the "popup is closing itself" page. postMessage target is
 * `WEB_ORIGIN` in production and `http://localhost:5173` in dev — never `'*'`
 * to avoid broadcasting the OAuth result (including connectorInstanceId + shop)
 * to any window in the browser.
 */
function buildCloseHtml(result: { ok: true; instanceId: string; shop: string } | { ok: false; message: string }): string {
  const targetOrigin = resolveOauthTargetOrigin();
  const payload = JSON.stringify({ type: 'shopify-oauth', ...result }).replace(/<\//g, '<\\/');
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>Shopify connected</title></head>
<body>
  <p>Shopify connected. This window should close automatically. <a href="javascript:window.close()">Close manually</a> if it doesn't.</p>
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
