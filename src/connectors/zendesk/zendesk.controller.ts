import {
  BadRequestException,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  ParseUUIDPipe,
  Query,
  Res,
  UseGuards,
  Version,
} from '@nestjs/common';
import type { Response } from 'express';
import type Redis from 'ioredis';
import {
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { randomUUID } from 'node:crypto';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { SecretKindENUM } from '@kineticflux/shared-dto/dist/shared/enums/secretKind.enum';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator';
import { ZendeskInstallationsService } from './zendesk-installations.service';
import { ZENDESK_OAUTH_CLIENT_ID, ZENDESK_OAUTH_CLIENT_SECRET } from './zendesk-installations.service';
import { SecretRefService } from '../../secretRefs/services/secretRef.service';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service';
import {
  signState,
  verifyState,
  buildAuthorizeUrl,
  exchangeCodeForToken,
} from './zendesk-oauth-helpers';

export const OAUTH_STATE_HMAC_SECRET = 'OAUTH_STATE_HMAC_SECRET';
export const SVC_PUBLIC_URL = 'SVC_PUBLIC_URL';

// Nonce TTL matches the state max age — once the state expires the Redis slot
// can be reclaimed; a replayed state would also fail HMAC expiry anyway.
const NONCE_TTL_SEC = 600;

/** Validates a Zendesk subdomain: lowercase alphanumeric + hyphens, 2–63 chars, no leading/trailing hyphen. */
const SUBDOMAIN_REGEX = /^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$/;

const ZENDESK_OAUTH_SCOPES = 'read write';
const STATE_MAX_AGE_SEC = 600; // 10 minutes

@ApiTags('Connectors — Zendesk OAuth')
@ApiResponse({ status: 401, description: 'Not Authorized.' })
@Controller()
export class ZendeskController {
  constructor(
    private readonly installations: ZendeskInstallationsService,
    private readonly secretRefs: SecretRefService,
    @Inject(ZENDESK_OAUTH_CLIENT_ID) private readonly clientId: string,
    @Inject(ZENDESK_OAUTH_CLIENT_SECRET) private readonly clientSecret: string,
    @Inject(OAUTH_STATE_HMAC_SECRET) private readonly hmacSecret: string,
    @Inject(SVC_PUBLIC_URL) private readonly svcPublicUrl: string,
    @Inject(IB_REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  /**
   * Initiates the Zendesk OAuth flow. Mints a signed state token bound to
   * (orgId, subdomain, returnTo) and redirects the browser to the Zendesk
   * authorize URL. The `orgId` in the path is the authoritative org context —
   * never trust the query string for scoping.
   */
  @Get('organizations/:orgId/connectors/zendesk/install')
  @Version('1')
  @UseGuards(AccessTokenGuard, PermissionsRESTGuard)
  @RequirePermissions(PermissionENUM.CONNECTOR_MANAGE)
  @ApiOperation({
    summary: 'Start Zendesk OAuth install',
    description:
      'Mints an HMAC-signed state token and redirects to the Zendesk authorize URL. Subdomain validated against /^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$/.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiQuery({ name: 'subdomain', type: String, required: true })
  @ApiQuery({ name: 'returnTo', type: String, required: false })
  @ApiResponse({ status: 302, description: 'Redirect to Zendesk authorize URL.' })
  @ApiResponse({ status: 400, description: 'Invalid subdomain.' })
  async install(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Query('subdomain') subdomain: string,
    @Query('returnTo') returnTo: string = '/',
    @CurrentUser() _user: RequestUser,
    @Res() res: Response,
  ): Promise<void> {
    if (!subdomain || !SUBDOMAIN_REGEX.test(subdomain)) {
      throw new BadRequestException(
        `Invalid subdomain "${subdomain}". Must match /^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$/.`,
      );
    }

    // SF-1: reject absolute URLs and protocol-relative paths (//evil.com).
    // Only accept paths that start with "/" followed by a non-"/" character,
    // or exactly "/" alone. Everything else collapses to the safe default "/".
    const safeReturnTo =
      typeof returnTo === 'string' && /^\/(?!\/)/.test(returnTo) ? returnTo : '/';

    const state = signState(
      {
        organizationId: orgId,
        subdomain,
        returnTo: safeReturnTo,
        nonce: randomUUID(),
        iat: Math.floor(Date.now() / 1000),
      },
      this.hmacSecret,
    );

    const redirectUri = `${this.svcPublicUrl}/connectors/zendesk/callback`;
    const authorizeUrl = buildAuthorizeUrl({
      subdomain,
      clientId: this.clientId,
      redirectUri,
      scopes: ZENDESK_OAUTH_SCOPES,
      state,
    });

    res.redirect(authorizeUrl);
  }

  /**
   * Zendesk OAuth callback. NOT auth-guarded — security comes from the HMAC-
   * signed state token. Extracts org context from the verified state claims,
   * exchanges the code for tokens, persists both tokens as SecretRefs, creates
   * the ZendeskInstallation row, then redirects to claims.returnTo.
   *
   * The `fetchImpl` parameter exists only for testing — production callers
   * never pass it (it defaults to globalThis.fetch via exchangeCodeForToken).
   */
  @Get('connectors/zendesk/callback')
  @Version('1')
  @ApiOperation({
    summary: 'Zendesk OAuth callback — completes the handshake',
    description:
      'NOT directly called by clients. Zendesk redirects here after user approves. Verifies HMAC state, exchanges code, persists installation.',
  })
  @ApiQuery({ name: 'code', type: String, required: true })
  @ApiQuery({ name: 'state', type: String, required: true })
  @ApiResponse({ status: 302, description: 'Redirect to returnTo on success.' })
  @ApiResponse({ status: 400, description: 'Invalid or expired state.' })
  async callback(
    @Query('code') code: string | undefined,
    @Query('state') state: string | undefined,
    // fetchImpl injected in tests; ignored by NestJS param resolution in production
    fetchImpl: ((url: string, init?: RequestInit) => Promise<{ ok: boolean; status?: number; json(): Promise<unknown> }>) | undefined,
    @Res() res: Response,
  ): Promise<void> {
    if (!code || !state) {
      res.status(HttpStatus.BAD_REQUEST).json({ message: 'Missing code or state.' });
      return;
    }

    let claims;
    try {
      claims = verifyState(state, this.hmacSecret, {
        maxAgeSec: STATE_MAX_AGE_SEC,
        now: Math.floor(Date.now() / 1000),
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Invalid state.';
      res.status(HttpStatus.BAD_REQUEST).json({ message });
      return;
    }

    // SF-3: Atomically claim the nonce (SET NX). If the key already exists the
    // state token has already been redeemed — reject to prevent replay attacks.
    const claimed = await this.redis.set(
      `zendesk:oauth:state-nonce:${claims.nonce}`,
      '1',
      'EX',
      NONCE_TTL_SEC,
      'NX',
    );
    if (claimed !== 'OK') {
      res.status(HttpStatus.BAD_REQUEST).json({ message: 'state already consumed' });
      return;
    }

    const redirectUri = `${this.svcPublicUrl}/connectors/zendesk/callback`;

    let tokenResponse;
    try {
      tokenResponse = await exchangeCodeForToken({
        subdomain: claims.subdomain,
        clientId: this.clientId,
        clientSecret: this.clientSecret,
        redirectUri,
        code,
        fetchImpl,
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Token exchange failed.';
      res.status(HttpStatus.BAD_GATEWAY).json({ message });
      return;
    }

    // Persist tokens as SecretRefs scoped to the org from the verified state.
    const [accessRef, refreshRef] = await Promise.all([
      this.secretRefs.create(
        claims.organizationId,
        {
          name: `Zendesk access token — ${claims.subdomain}`,
          kind: SecretKindENUM.OAUTH_TOKEN,
          value: tokenResponse.access_token,
        },
        'oauth-callback',
      ),
      this.secretRefs.create(
        claims.organizationId,
        {
          name: `Zendesk refresh token — ${claims.subdomain}`,
          kind: SecretKindENUM.OAUTH_TOKEN,
          value: tokenResponse.refresh_token ?? '',
        },
        'oauth-callback',
      ),
    ]);

    await this.installations.create({
      organizationId: claims.organizationId,
      subdomain: claims.subdomain,
      accessTokenRefId: accessRef.secretRefId,
      refreshTokenRefId: refreshRef.secretRefId,
      scopes: tokenResponse.scope ?? ZENDESK_OAUTH_SCOPES,
      obtainedAt: new Date(),
    });

    res.redirect(claims.returnTo);
  }

  /**
   * Lists Zendesk installations for an org. Returns `{ items, nextCursor }`
   * envelope — never a bare array (spec requirement for cursor-paginated lists).
   */
  @Get('organizations/:orgId/connectors/zendesk/installations')
  @Version('1')
  @UseGuards(AccessTokenGuard, PermissionsRESTGuard)
  @RequirePermissions(PermissionENUM.CONNECTOR_MANAGE)
  @ApiOperation({ summary: 'List Zendesk installations for an org' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiQuery({ name: 'cursor', type: String, required: false })
  @ApiQuery({ name: 'limit', type: Number, required: false })
  @ApiOkResponse({
    schema: {
      properties: {
        items: { type: 'array' },
        nextCursor: { type: 'string', nullable: true },
      },
      required: ['items', 'nextCursor'],
    },
  })
  async listInstallations(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: number,
  ) {
    return this.installations.findAllByOrg(orgId, { cursor, limit });
  }

  /**
   * Deletes a Zendesk installation. Scoped to the org from the URL path — the
   * service will 404 if the installation belongs to a different org.
   */
  @Delete('organizations/:orgId/connectors/zendesk/installations/:id')
  @Version('1')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(AccessTokenGuard, PermissionsRESTGuard)
  @RequirePermissions(PermissionENUM.CONNECTOR_MANAGE)
  @ApiOperation({ summary: 'Delete a Zendesk installation' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiResponse({ status: 204, description: 'Deleted.' })
  @ApiResponse({ status: 404, description: 'Installation not found in this org.' })
  async deleteInstallation(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: RequestUser,
  ): Promise<void> {
    await this.installations.deleteScoped(id, orgId, user.sub);
  }
}
