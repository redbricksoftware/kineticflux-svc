// svc/src/oauth/services/oauthToken.service.ts
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { JwtService } from '@nestjs/jwt';
import { MoreThan, Repository } from 'typeorm';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { InvalidGrantError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { OAuthRefreshToken } from '@kineticflux/shared-dto/oauth/oauthRefreshToken.entity';
import { canonicalServerUrl, getMcpOauthSigningSecret, getPublicBaseUrl } from '../oauth.config.js';
import { McpOAuthClaims, OAuthTokenInvalidError } from '../oauth.types.js';
import { OauthAuditService } from './oauthAudit.service.js';
import { OAUTH_EVENTS } from '../events/oauth.events.js';

const ACCESS_TOKEN_TTL_SECONDS = 3600; // 1h (spec C §6)
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30d (spec C §7)

/** Hex sha256 — the at-rest form of a refresh token (the raw is never persisted). */
function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

/**
 * OAuth 2.1 token service (spec C §6/§7).
 *
 * - **Access tokens** are stateless HS256 JWTs signed with the dedicated
 *   `MCP_OAUTH_SIGNING_SECRET` (NEVER the platform `JWT_ACCESS_SECRET`; the
 *   secret is passed explicitly on every sign AND verify so no ambient
 *   `JwtModule` secret can be substituted). No DB row, no revocation list —
 *   the 1h lifetime bounds exposure; resource-time checks (Task 11 guard)
 *   handle password-change / client-disable revocation.
 * - **Refresh tokens** are opaque random strings; only their sha256 is
 *   stored. Rotation is single-use via an atomic `DELETE … RETURNING` CAS, so
 *   a replay of an already-rotated token is detectable — and treated as a
 *   stolen-token signal that revokes the entire (client,user,server) chain.
 *
 * Audience/server/user-existence checks are intentionally NOT done here — the
 * resource-side guard (Task 11) owns them. `verifyAccessToken` validates only
 * signature, expiry, and issuer.
 */
@Injectable()
export class OAuthTokenService {
  constructor(
    private readonly jwt: JwtService,
    @InjectRepository(OAuthRefreshToken) private readonly refresh: Repository<OAuthRefreshToken>,
    private readonly audit: OauthAuditService,
  ) {}

  /**
   * Mints a §6 access token. `tokenVersion` is embedded ONLY for `user:`
   * subjects (client tokens must never carry one). Signed HS256 with the
   * dedicated MCP secret; `iat`/`exp` are added by the 1h `expiresIn`.
   */
  async mintAccessToken(p: {
    sub: McpOAuthClaims['sub'];
    clientId: string;
    organizationId: string;
    mcpServerId: string;
    slug: string;
    scope: string;
    tokenVersion?: number;
  }): Promise<{ accessToken: string; expiresIn: number }> {
    const isUser = p.sub.startsWith('user:');
    const claims: Omit<McpOAuthClaims, 'iat' | 'exp'> = {
      iss: getPublicBaseUrl(),
      aud: canonicalServerUrl(p.organizationId, p.slug),
      sub: p.sub,
      client_id: p.clientId,
      organizationId: p.organizationId,
      mcpServerId: p.mcpServerId,
      scope: p.scope,
      jti: randomUUID(),
      ...(isUser && p.tokenVersion !== undefined ? { tokenVersion: p.tokenVersion } : {}),
    };

    const accessToken = await this.jwt.signAsync(claims, {
      secret: getMcpOauthSigningSecret(),
      algorithm: 'HS256',
      expiresIn: ACCESS_TOKEN_TTL_SECONDS,
    });

    return { accessToken, expiresIn: ACCESS_TOKEN_TTL_SECONDS };
  }

  /**
   * Verifies signature + expiry (via `expiresIn`-derived `exp`) + issuer.
   * Throws `OAuthTokenInvalidError` (with a machine `reason`) on any failure.
   * Deliberately does NOT check audience / server / user — those belong to
   * the resource guard (Task 11).
   */
  async verifyAccessToken(token: string): Promise<McpOAuthClaims> {
    let claims: McpOAuthClaims;
    try {
      claims = await this.jwt.verifyAsync<McpOAuthClaims>(token, {
        secret: getMcpOauthSigningSecret(),
        algorithms: ['HS256'],
      });
    } catch (err) {
      const reason = err instanceof Error && err.name === 'TokenExpiredError' ? 'expired' : 'invalid_signature';
      throw new OAuthTokenInvalidError(reason);
    }
    if (claims.iss !== getPublicBaseUrl()) {
      throw new OAuthTokenInvalidError('issuer_mismatch');
    }
    return claims;
  }

  /**
   * Mints a refresh token: returns the RAW string to hand to the client and
   * persists only its sha256 (30d expiry). `rotatedFromSha256` links a
   * successor back to the token it replaced, forming the audit chain that
   * `rotateRefreshToken` uses for reuse detection.
   */
  async mintRefreshToken(p: {
    clientId: string;
    userId: string;
    organizationId: string;
    mcpServerId: string;
    scopes: string[];
    resource: string;
    rotatedFromSha256?: string;
  }): Promise<string> {
    const raw = randomBytes(32).toString('base64url');
    await this.refresh.save({
      tokenSha256: sha256Hex(raw),
      clientId: p.clientId,
      userId: p.userId,
      organizationId: p.organizationId,
      mcpServerId: p.mcpServerId,
      scopes: p.scopes,
      resource: p.resource,
      expiresAt: new Date(Date.now() + REFRESH_TOKEN_TTL_MS),
      rotatedFromSha256: p.rotatedFromSha256 ?? null,
    } as Partial<OAuthRefreshToken>);
    return raw;
  }

  /**
   * NON-consuming read of a live refresh row, scoped to the presenting client
   * (miss / expired / wrong-client → null). The token endpoint uses this to run
   * the user / consent / resource re-checks BEFORE the single-use
   * `rotateRefreshToken` consume — so a rejected refresh (revoked consent,
   * resource mismatch) or a transient error during those checks does NOT burn
   * the token. Without this pre-check the client's retry would present an
   * already-rotated token, trip reuse detection, and fire a FALSE
   * stolen-token alarm + chain revocation on a benign transient.
   *
   * Reads via the WRITER repo (not a replica) so a just-minted token is visible
   * without waiting for replication lag — same rationale as the confidential
   * client auth path.
   */
  async peekRefreshRow(raw: string, clientId: string): Promise<OAuthRefreshToken | null> {
    return this.refresh.findOne({ where: { tokenSha256: sha256Hex(raw), clientId, expiresAt: MoreThan(new Date()) } });
  }

  /**
   * Single-use CAS rotation with refresh-token-reuse detection (spec C §7).
   *
   * 1. Atomically consume the presented token: `DELETE … WHERE tokenSha256
   *    AND clientId AND expiresAt > now() RETURNING *`. A concurrent
   *    double-spend can win at most once — the loser sees zero rows.
   * 2. One row consumed → mint a successor linked via `rotatedFromSha256` and
   *    return `{ row: <the consumed row>, newRaw }` (the caller re-checks
   *    tokenVersion / consent liveness off the consumed row before issuing a
   *    new access token).
   * 3. Zero rows consumed → REUSE CHECK: if a successor exists whose
   *    `rotatedFromSha256` equals this token's sha, the presented token was
   *    already rotated once — a replay of a spent token. Treat it as a
   *    stolen-token signal: revoke the WHOLE chain for that
   *    (clientId,userId,mcpServerId) tuple, emit `oauth.refresh.reuse_detected`
   *    (IDs only — never token material), and throw `InvalidGrantError`.
   * 4. Zero rows and no successor → a plain miss (unknown/expired) →
   *    `InvalidGrantError`.
   */
  async rotateRefreshToken(raw: string, clientId: string): Promise<{ row: OAuthRefreshToken; newRaw: string }> {
    const sha = sha256Hex(raw);

    const consumed = await this.refresh
      .createQueryBuilder()
      .delete()
      .from(OAuthRefreshToken)
      .where('"tokenSha256" = :sha AND "clientId" = :clientId AND "expiresAt" > now()', { sha, clientId })
      .returning('*')
      .execute();

    const deletedRows = (consumed.raw as OAuthRefreshToken[] | undefined) ?? [];
    if (deletedRows.length === 1) {
      const row = deletedRows[0];
      const newRaw = await this.mintRefreshToken({
        clientId: row.clientId,
        userId: row.userId,
        organizationId: row.organizationId,
        mcpServerId: row.mcpServerId,
        scopes: row.scopes,
        resource: row.resource,
        rotatedFromSha256: sha,
      });
      return { row, newRaw };
    }

    const successor = await this.refresh.findOne({ where: { rotatedFromSha256: sha } });
    if (successor) {
      await this.refresh.delete({
        clientId: successor.clientId,
        userId: successor.userId,
        mcpServerId: successor.mcpServerId,
      });
      this.audit.record(OAUTH_EVENTS.REFRESH_REUSE_DETECTED, {
        clientId: successor.clientId,
        userId: successor.userId,
        mcpServerId: successor.mcpServerId,
        organizationId: successor.organizationId,
      });
      throw new InvalidGrantError('refresh token reuse detected');
    }

    throw new InvalidGrantError('invalid refresh token');
  }

  /**
   * RFC 7009 revocation of a refresh token: deletes the row keyed by the raw
   * token's sha256 AND the presenting client. Idempotent — a token that is
   * unknown, already rotated/revoked, or is actually an ACCESS token (which has
   * no stored row) matches zero rows and is a silent no-op, exactly as RFC 7009
   * requires. Access tokens are stateless, so their "revocation" is inherently
   * a no-op here; the 1h TTL bounds their lifetime.
   */
  async revokeRefreshToken(raw: string, clientId: string): Promise<void> {
    await this.refresh.delete({ tokenSha256: sha256Hex(raw), clientId });
  }
}
