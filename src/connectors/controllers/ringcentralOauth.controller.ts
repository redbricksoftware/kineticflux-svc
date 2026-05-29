import {
  Body,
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
import { IsEnum, IsOptional, IsString } from 'class-validator';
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
import { RingcentralOauthService, type RingcentralEnvironment } from '../services/ringcentralOauth.service.js';
import { resolveOauthTargetOrigin } from './oauthTargetOrigin.js';
import { Public } from '../../auth/decorators/public.decorator.js';

class RingcentralStartDto {
  @IsEnum(['sandbox', 'production'])
  environment: RingcentralEnvironment;

  @IsOptional()
  @IsString()
  connectorInstanceId?: string;
}

// 5 starts / minute / IP
const RC_OAUTH_START_THROTTLE = { default: { ttl: 60_000, limit: 5 } } as const;

@ApiTags('Connectors — RingCentral OAuth')
@Controller()
export class RingcentralOauthController {
  constructor(private readonly ringcentralOauth: RingcentralOauthService) {}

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
    description:
      'Returns { authorizeUrl } for the selected environment (sandbox|production). ' +
      'The environment is embedded in the HMAC-signed state token and carried through to /callback.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({
    schema: { properties: { authorizeUrl: { type: 'string', format: 'uri' } }, required: ['authorizeUrl'] },
  })
  @ApiServiceUnavailableResponse({ description: 'RINGCENTRAL_OAUTH_* env vars not configured.' })
  start(
    @Param('orgId', ParseUUIDPipe) _orgId: string,
    @Body() dto: RingcentralStartDto,
    @CurrentUser() user: RequestUser,
  ): { authorizeUrl: string } {
    return {
      authorizeUrl: this.ringcentralOauth.buildAuthorizeUrl(
        _orgId,
        user.sub,
        dto.environment,
        dto.connectorInstanceId,
      ),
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
      const { connectorInstanceId } = await this.ringcentralOauth.handleCallback(code, state);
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

function buildCloseHtml(
  result: { ok: true; instanceId: string } | { ok: false; message: string },
): string {
  const targetOrigin = resolveOauthTargetOrigin();
  const payload = JSON.stringify({ type: 'ringcentral-oauth', ...result }).replace(/<\//g, '<\\/');
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>RingCentral connected</title></head>
<body>
  <p>RingCentral connected. This window should close automatically. <a href="javascript:window.close()">Close manually</a> if it doesn't.</p>
  <script>
    (function () {
      try {
        if (window.opener) {
          window.opener.postMessage(${payload}, ${JSON.stringify(targetOrigin)});
        }
      } catch (e) {
        // postMessage can throw if the opener has navigated away.
      }
      setTimeout(function () { window.close(); }, 100);
    })();
  </script>
</body>
</html>`;
}
