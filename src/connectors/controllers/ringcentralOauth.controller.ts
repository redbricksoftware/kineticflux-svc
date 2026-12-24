import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { Throttle } from '@nestjs/throttler';
import { ApiBearerAuth, ApiBody, ApiOkResponse, ApiOperation, ApiParam, ApiQuery, ApiServiceUnavailableResponse, ApiTags } from '@nestjs/swagger';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { RingcentralOauthService } from '../services/ringcentralOauth.service.js';
import { RingcentralStartDto } from './ringcentralOauthController.start.dto.js';
import { BaseOauthController } from './baseOauth.controller.js';
import { Public } from '../../auth/decorators/public.decorator.js';

// 5 starts / minute / IP
const RC_OAUTH_START_THROTTLE = { default: { ttl: 60_000, limit: 5 } } as const;

@ApiTags('Connectors — RingCentral OAuth')
@Controller()
export class RingcentralOauthController extends BaseOauthController {
  constructor(private readonly ringcentralOauth: RingcentralOauthService) {
    super();
  }

  /**
   * Returns whether the deployment has RingCentral OAuth env configured. Polled
   * by the web modal to decide whether to show the "Connect with RingCentral"
   * button. Org-scoped only so the existing auth guard set applies — the
   * response is deployment-wide identical for every org.
   */
  @Get('organizations/:orgId/connectors/ringcentral/oauth/status')
  @UseGuards(AccessTokenGuard, PermissionsRESTGuard)
  @ApiBearerAuth()
  @RequirePermissions(PermissionENUM.CONNECTOR_MANAGE)
  @ApiOperation({
    summary: 'RingCentral OAuth deployment-config probe',
    description: 'Returns { configured } so the web UI can hide the Connect-with-RingCentral button on deployments without RINGCENTRAL_OAUTH_* configured.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ schema: { properties: { configured: { type: 'boolean' } }, required: ['configured'] } })
  status(@Param('orgId', ParseUUIDPipe) _orgId: string): { configured: boolean } {
    return this.statusResponse(this.ringcentralOauth.isConfigured());
  }

  /**
   * Mints a state token and returns the RingCentral authorize URL for the
   * requested environment (sandbox or production).
   */
  @Post('organizations/:orgId/connectors/ringcentral/oauth/start')
  @UseGuards(AccessTokenGuard, PermissionsRESTGuard)
  @ApiBearerAuth()
  @RequirePermissions(PermissionENUM.CONNECTOR_MANAGE)
  @Throttle(RC_OAUTH_START_THROTTLE)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Start the RingCentral OAuth handshake',
    description: 'Returns { authorizeUrl } for the selected environment (sandbox|production). ' + 'The environment is embedded in the HMAC-signed state token and carried through to /callback.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiBody({ type: RingcentralStartDto })
  @ApiOkResponse({
    schema: { properties: { authorizeUrl: { type: 'string', format: 'uri' } }, required: ['authorizeUrl'] },
  })
  @ApiServiceUnavailableResponse({ description: 'RINGCENTRAL_OAUTH_* env vars not configured.' })
  async start(@Param('orgId', ParseUUIDPipe) _orgId: string, @Body() dto: RingcentralStartDto, @CurrentUser() user: RequestUser): Promise<{ authorizeUrl: string }> {
    return {
      authorizeUrl: this.ringcentralOauth.buildAuthorizeUrl(_orgId, user.sub, dto.environment, await this.connectionToRenew(_orgId, 'ringcentral', dto)),
    };
  }

  /**
   * The RingCentral OAuth redirect target. NOT auth-guarded — the state HMAC
   * carries the (orgId, userId, environment) binding. Verifies state, exchanges
   * code, discovers accountId + extensionId, creates SecretRef + ConnectorInstance.
   *
   * On success: postMessages { type: 'ringcentral-oauth', ok: true, instanceId }.
   * On failure: postMessages { type: 'ringcentral-oauth', ok: false, message }.
   */
  @Get('connectors/ringcentral/oauth/callback')
  @Public() // OAuth provider redirect target — no JWT; auth is the signed state param.
  @ApiOperation({
    summary: 'RingCentral OAuth redirect target — completes the handshake',
    description:
      'NOT directly called by clients. RingCentral redirects the user here after they approve. ' +
      'Verifies the state HMAC + Redis nonce single-use, exchanges the code (HTTP Basic), ' +
      'fetches accountId + extensionId from /restapi/v1.0/account/~/extension/~, ' +
      'creates the SecretRef + ConnectorInstance.',
  })
  @ApiQuery({ name: 'code', type: String, required: true })
  @ApiQuery({ name: 'state', type: String, required: true })
  async callback(@Query('code') code: string | undefined, @Query('state') state: string | undefined, @Res() res: Response): Promise<void> {
    await this.renderOauthCallback(res, 'ringcentral-oauth', 'RingCentral', code, state, (code, state) => this.ringcentralOauth.completeCallback(code, state));
  }
}
