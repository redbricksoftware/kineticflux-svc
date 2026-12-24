import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { Throttle } from '@nestjs/throttler';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiParam, ApiQuery, ApiServiceUnavailableResponse, ApiTags } from '@nestjs/swagger';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { GoogleOauthService } from '../services/googleOauth.service.js';
import { buildOauthCloseHtml } from './oauthTargetOrigin.js';
import { Public } from '../../auth/decorators/public.decorator.js';
import { BaseOauthController } from './baseOauth.controller.js';
import { OauthStartDTO } from './oauthStart.dto.js';
import { getCspNonce } from '../../httpHardening.js';

// Same throttle posture as Slack: 5 starts / minute / IP. /callback is
// NOT throttled — Google chooses when to redirect back so throttling there
// would lock out the legitimate flow.
const GOOGLE_OAUTH_START_THROTTLE = { default: { ttl: 60_000, limit: 5 } } as const;

// Allowlist of OAuth2 error codes Google may return on the callback. Anything
// outside this set is collapsed to 'unknown_error' so a crafted ?error string
// can't be reflected into the popup close page (R-10.5).
const GOOGLE_OAUTH_ERROR_CODES: ReadonlySet<string> = new Set(['access_denied', 'invalid_request', 'unauthorized_client', 'unsupported_response_type', 'invalid_scope', 'server_error', 'temporarily_unavailable', 'admin_policy_enforced', 'org_internal']);

@ApiTags('Connectors — Google OAuth')
@Controller()
// svc-11-F1: extend BaseOauthController so every future hardening of the shared
// renderOauthCallback path (escaping, header tweaks, error contract) automatically
// applies to the Google connector — the most widely-used SSO provider.
export class GoogleOauthController extends BaseOauthController {
  constructor(private readonly googleOauth: GoogleOauthService) {
    super();
  }

  /**
   * Deployment-config probe. Polled by the web modal to decide whether to
   * show the "Sign in with Google" button (vs. the BYO JSON-paste fallback).
   * Org-scoped only so the existing auth guard set applies; the response is
   * deployment-wide identical for every org.
   */
  @Get('organizations/:orgId/connectors/google/oauth/status')
  @UseGuards(AccessTokenGuard, PermissionsRESTGuard)
  @ApiBearerAuth()
  @RequirePermissions(PermissionENUM.CONNECTOR_MANAGE)
  @ApiOperation({
    summary: 'Google OAuth deployment-config probe',
    description: 'Returns { configured } so the web UI can hide the Sign-in-with-Google button on deployments without GOOGLE_CLIENT_ID/SECRET. Same value for every org in the deployment.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ schema: { properties: { configured: { type: 'boolean' } }, required: ['configured'] } })
  status(@Param('orgId', ParseUUIDPipe) _orgId: string): { configured: boolean } {
    return { configured: this.googleOauth.isConfigured() };
  }

  /**
   * Mints state + returns the Google authorize URL. Web opens it in a popup.
   * Throttled per-IP because each call mints fresh cryptographic state.
   */
  @Post('organizations/:orgId/connectors/google/oauth/start')
  @UseGuards(AccessTokenGuard, PermissionsRESTGuard)
  @ApiBearerAuth()
  @RequirePermissions(PermissionENUM.CONNECTOR_MANAGE)
  @Throttle(GOOGLE_OAUTH_START_THROTTLE)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Start the Google OAuth handshake',
    description:
      "Returns { authorizeUrl } pointing at accounts.google.com/o/oauth2/v2/auth, carrying an HMAC-signed state token bound to (orgId, userId, 10-min window). Scope superset is computed from every shipped Google component's static requiredScopes.",
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ schema: { properties: { authorizeUrl: { type: 'string', format: 'uri' } }, required: ['authorizeUrl'] } })
  @ApiServiceUnavailableResponse({ description: 'Deployment has not configured GOOGLE_CLIENT_ID/SECRET.' })
  async start(@Param('orgId', ParseUUIDPipe) orgId: string, @CurrentUser() user: RequestUser, @Body() body?: OauthStartDTO): Promise<{ authorizeUrl: string }> {
    return { authorizeUrl: this.googleOauth.buildAuthorizeUrl(orgId, user.sub, await this.connectionToRenew(orgId, 'google', body)) };
  }

  /**
   * The Google-side redirect target. NOT auth-guarded — the state HMAC
   * carries the (orgId, userId) binding and proves the flow originated in
   * our /start route. Returns an HTML page that postMessages the result
   * back to the opener window then closes itself.
   *
   * On success: postMessages { type: 'google-oauth', ok: true, instanceId, accountEmail }.
   * On failure: postMessages { type: 'google-oauth', ok: false, message }.
   */
  @Get('connectors/google/oauth/callback')
  @Public() // OAuth provider redirect target — no JWT; auth is the signed state param.
  @ApiOperation({
    summary: 'Google OAuth redirect target — completes the handshake',
    description: 'NOT directly called by clients. Google redirects the user here after they approve. Verifies the state HMAC, exchanges the code, persists SecretRef + ConnectorInstance.',
  })
  @ApiQuery({ name: 'code', type: String, required: false })
  @ApiQuery({ name: 'state', type: String, required: true })
  @ApiQuery({ name: 'error', type: String, required: false })
  async callback(@Query('code') code: string | undefined, @Query('state') state: string | undefined, @Query('error') errorParam: string | undefined, @Res() res: Response): Promise<void> {
    // The user may click "Deny" at the consent screen — Google redirects with
    // ?error=access_denied (no code). Handle this BEFORE delegating to the
    // shared renderOauthCallback helper.
    //
    // R-10.5: never reflect an arbitrary `?error` string back into the close
    // page. Map only the OAuth2 spec error codes Google actually sends to a
    // fixed message; anything else collapses to 'unknown_error' so a crafted
    // URL can't plant arbitrary text in the popup.
    if (errorParam) {
      const message = errorParam === 'access_denied' ? 'Permission denied at Google consent screen.' : GOOGLE_OAUTH_ERROR_CODES.has(errorParam) ? `Google OAuth error: ${errorParam}` : 'unknown_error';
      res
        .status(HttpStatus.OK)
        .type('text/html')
        .send(buildOauthCloseHtml('google-oauth', { ok: false, message }, undefined, 'Google', getCspNonce(res)));
      return;
    }
    // Delegate to the shared helper for the normal path — missing-code/state
    // guard, success/failure render, sanitizeOauthError translation — all
    // handled in one audited place (svc-11-F1).
    return this.renderOauthCallback(res, 'google-oauth', 'Google', code, state, async (c, s) => {
      const { connectorInstanceId, accountEmail } = await this.googleOauth.completeCallback(c, s);
      return { connectorInstanceId, accountEmail };
    });
  }
}
