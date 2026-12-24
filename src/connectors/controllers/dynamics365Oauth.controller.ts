import { BadRequestException, Body, Controller, Get, HttpCode, HttpStatus, Logger, Param, ParseUUIDPipe, Post, Query, Res, ServiceUnavailableException, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { Throttle } from '@nestjs/throttler';
import { ApiBearerAuth, ApiBody, ApiOkResponse, ApiOperation, ApiParam, ApiQuery, ApiServiceUnavailableResponse, ApiTags } from '@nestjs/swagger';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { assertPublicUrlAsync } from '@kineticflux/shared-dto/network';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { isDnsUnavailable } from '../../shared/network/dnsUnavailable.js';
import { CONNECTOR_DNS_UNAVAILABLE, DNS_UNAVAILABLE_MESSAGE } from '../services/credentialSsrfGuard.service.js';
import { Dynamics365OauthService } from '../services/dynamics365Oauth.service.js';
import { Dynamics365StartDTO } from './dynamics365OauthController.start.dto.js';
import { BaseOauthController } from './baseOauth.controller.js';
import { Public } from '../../auth/decorators/public.decorator.js';

const DYNAMICS365_OAUTH_START_THROTTLE = { default: { ttl: 60_000, limit: 5 } } as const;

@ApiTags('Connectors — Dynamics 365 OAuth')
@Controller()
export class Dynamics365OauthController extends BaseOauthController {
  private readonly logger = new Logger(Dynamics365OauthController.name);

  constructor(private readonly dynamics365Oauth: Dynamics365OauthService) {
    super();
  }

  @Get('organizations/:orgId/connectors/dynamics365/oauth/status')
  @UseGuards(AccessTokenGuard, PermissionsRESTGuard)
  @ApiBearerAuth()
  @RequirePermissions(PermissionENUM.CONNECTOR_MANAGE)
  @ApiOperation({ summary: 'Dynamics 365 OAuth deployment-config probe' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ schema: { properties: { configured: { type: 'boolean' } }, required: ['configured'] } })
  status(@Param('orgId', ParseUUIDPipe) _orgId: string): { configured: boolean } {
    return this.statusResponse(this.dynamics365Oauth.isConfigured());
  }

  @Post('organizations/:orgId/connectors/dynamics365/oauth/start')
  @UseGuards(AccessTokenGuard, PermissionsRESTGuard)
  @ApiBearerAuth()
  @RequirePermissions(PermissionENUM.CONNECTOR_MANAGE)
  @Throttle(DYNAMICS365_OAUTH_START_THROTTLE)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Start the Dynamics 365 OAuth handshake (requires dataverseUrl)' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiBody({ type: Dynamics365StartDTO })
  @ApiOkResponse({ schema: { properties: { authorizeUrl: { type: 'string', format: 'uri' } }, required: ['authorizeUrl'] } })
  @ApiServiceUnavailableResponse({ description: 'Deployment has not configured MICROSOFT_OAUTH_CLIENT_ID/SECRET, or DNS does not answer.' })
  async start(@Param('orgId', ParseUUIDPipe) orgId: string, @CurrentUser() user: RequestUser, @Body() body: Dynamics365StartDTO): Promise<{ authorizeUrl: string }> {
    // SSRF (W1): the user-supplied dataverseUrl is later used to derive the
    // OAuth scope/audience AND is persisted for the runner-side client. The
    // service's downstream check only matches the NAME of the host
    // (string-only) — a crafted host like `https://evil.crm.dynamics.com` that
    // DNS-resolves to a loopback / link-local / RFC-1918 / metadata address
    // would still pass it. Run the DNS-resolving `assertPublicUrlAsync` guard
    // FIRST so such a host is rejected before it can reach an internal target.
    try {
      await assertPublicUrlAsync(body.dataverseUrl, 'dataverseUrl');
    } catch (err) {
      // Bind err so ops have a server-side breadcrumb (transient DNS failure vs.
      // resolved-to-private-IP vs. malformed host) — the guard's rejection reason
      // is operationally useful but must NOT reach the client (svc-11-F2).
      this.logger.debug('Dynamics365 SSRF guard blocked dataverseUrl', {
        orgId,
        reason: err instanceof Error ? err.message : String(err),
      });
      // DNS gave no answer, which says nothing about the host (svc-1015-02).
      if (isDnsUnavailable(err)) throw new ServiceUnavailableException({ code: CONNECTOR_DNS_UNAVAILABLE, message: DNS_UNAVAILABLE_MESSAGE });
      throw new BadRequestException({
        code: 'DYNAMICS365_DATAVERSE_URL_BLOCKED',
        message: 'dataverseUrl must not resolve to a loopback / private / link-local / metadata address',
      });
    }
    return { authorizeUrl: this.dynamics365Oauth.buildAuthorizeUrl(orgId, user.sub, body.dataverseUrl, await this.connectionToRenew(orgId, 'dynamics365', body)) };
  }

  @Get('connectors/dynamics365/oauth/callback')
  @Public() // OAuth provider redirect target — no JWT; auth is the signed state param.
  @ApiOperation({ summary: 'Dynamics 365 OAuth redirect target — completes the handshake' })
  @ApiQuery({ name: 'code', type: String, required: true })
  @ApiQuery({ name: 'state', type: String, required: true })
  async callback(@Query('code') code: string | undefined, @Query('state') state: string | undefined, @Res() res: Response): Promise<void> {
    await this.renderOauthCallback(res, 'dynamics365-oauth', 'Dynamics 365', code, state, (code, state) => this.dynamics365Oauth.completeCallback(code, state));
  }
}
