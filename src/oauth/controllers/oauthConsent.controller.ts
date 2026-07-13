import { Controller, Get, Param, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiParam, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { NoPermissionCheck } from '../../auth/decorators/permissions.decorator.js';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { OAuthAuthorizationService, type ConsentRequestView } from '../services/oauthAuthorization.service.js';

/**
 * The user-JWT-driven backend for the web OAuth 2.1 consent page (Task 14,
 * spec C §6). Every route requires a logged-in kineticflux user (the global
 * AccessTokenGuard) but carries no PermissionENUM — eligibility to consent is
 * evaluated per-org, per-ticket by OAuthAuthorizationService itself (active
 * membership + FLOW_EXECUTE), not by the coarse RBAC gate — hence
 * `@NoPermissionCheck()` on every handler.
 *
 * The `:ticket` route param is the RAW opaque pending-authorization handle
 * (never the sha256 stored server-side); the service hashes it internally.
 */
@ApiTags('OAuth 2.1 — Consent')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth cookie/token.' })
@Controller('oauth/consent-requests')
export class OAuthConsentController {
  constructor(private readonly authorization: OAuthAuthorizationService) {}

  @Get(':ticket')
  @NoPermissionCheck() // any authenticated user may VIEW a consent request — eligibility is in the view's `eligible` field, checked again on approve
  @Throttle({ default: { ttl: 60_000, limit: 30 } })
  @ApiOperation({ summary: 'Load a pending OAuth 2.1 consent request', description: 'Miss / expired / already-consumed ticket -> 404 (propagated from OAuthAuthorizationService).' })
  @ApiParam({ name: 'ticket', type: String, description: 'Raw pending-authorization ticket handed to the consent page.' })
  @ApiOkResponse({ description: 'The consent-page projection: client/org/server display names, requested scopes, eligibility, and auto-approvability.' })
  async getConsentRequest(@Param('ticket') ticket: string, @CurrentUser() user: RequestUser): Promise<ConsentRequestView> {
    return this.authorization.getConsentRequest(ticket, user);
  }

  @Post(':ticket/approve')
  @NoPermissionCheck() // OAuthAuthorizationService.approve re-checks eligibility itself (ineligible -> 403)
  @ApiOperation({ summary: 'Approve a pending OAuth 2.1 consent request', description: 'Ineligible -> 403; already-handled/expired -> 409/404 (propagated from the service).' })
  @ApiParam({ name: 'ticket', type: String, description: 'Raw pending-authorization ticket.' })
  @ApiOkResponse({ description: 'The client redirect URI to send the browser to, carrying the minted authorization code (+ echoed state).' })
  async approve(@Param('ticket') ticket: string, @CurrentUser() user: RequestUser): Promise<{ redirectTo: string }> {
    return this.authorization.approve(ticket, user);
  }

  @Post(':ticket/deny')
  @NoPermissionCheck() // denial requires no eligibility check — anyone holding the ticket may decline it
  @ApiOperation({ summary: 'Deny a pending OAuth 2.1 consent request', description: 'Unknown/already-handled/expired -> 404 (propagated from the service).' })
  @ApiParam({ name: 'ticket', type: String, description: 'Raw pending-authorization ticket.' })
  @ApiOkResponse({ description: 'The client redirect URI to send the browser to, carrying `error=access_denied` (+ echoed state).' })
  async deny(@Param('ticket') ticket: string, @CurrentUser() user: RequestUser): Promise<{ redirectTo: string }> {
    return this.authorization.deny(ticket, user);
  }
}
