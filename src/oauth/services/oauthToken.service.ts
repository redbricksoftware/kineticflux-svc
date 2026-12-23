// svc/src/oauth/services/oauthToken.service.ts
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { JwtService } from '@nestjs/jwt';
import { IsNull, MoreThan, Repository } from 'typeorm';
import type { EntityManager } from 'typeorm';
import { randomBytes, randomUUID } from 'node:crypto';
import { InvalidGrantError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { OAuthRefreshToken } from '@kineticflux/shared-dto/oauth/oauthRefreshToken.entity';
import { canonicalServerUrl, getMcpOauthSigningSecret, getPublicBaseUrl } from '../oauth.config.js';
import { sha256Hex } from '../oauth.crypto.js';
import { McpOAuthClaims, OAuthTokenInvalidError } from '../oauth.types.js';
import { OauthAuditService } from './oauthAudit.service.js';
import { OAUTH_EVENTS } from '../events/oauth.events.js';

const ACCESS_TOKEN_TTL_SECONDS = 3600; // 1h (spec C §6)
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30d (spec C §7)

/**
 * How long after a token is consumed a replay of it can still be treated as a
 * concurrent double-submit rather than a stolen-token replay (SVC-SEC-135).
 *
 * Sized to cover an in-flight HTTP round-trip that lost a row-lock race —
 * seconds, not minutes. It is only ever the OUTER bound: the successor-still-live
 * check in `isBenignConcurrentReplay` is what actually separates the two cases, so
 * widening this alone cannot let a multi-generation replay through.
 */
const REFRESH_REPLAY_GRACE_MS = 10_000;

/**
 * OAuth 2.1 token service (spec C §6/§7).
 *
 * - **Access tokens** are stateless HS256 JWTs signed with the dedicated
 *   `MCP_OAUTH_SIGNING_SECRET` (NEVER the platform `JWT_ACCESS_SECRET`; the
 *   secret is passed explicitly on every sign AND verify so no ambient
 *   `JwtModule` secret can be substituted). No DB row, no revocation list —
 *   the 1h lifetime bounds exposure; resource-time checks (Task 11 guard)
 *   handle password-change / client-disable / consent revocation.
 * - **Refresh tokens** are opaque random strings; only their sha256 is
 *   stored. Rotation is single-use via an atomic SOFT-consume CAS (`UPDATE …
 *   SET consumedAt = now() WHERE consumedAt IS NULL … RETURNING`), and the
 *   consumed row is RETAINED as a tombstone until its natural expiry. A replay
 *   of an already-rotated token is therefore detectable at ANY generation (not
 *   just the last one) — and treated as a stolen-token signal that revokes the
 *   entire (client,user,server) chain (SVC-SEC-112).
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
   * Mints a §6 access token. `tokenVersion` and `consentGrantId` are embedded
   * ONLY for `user:` subjects (client tokens must never carry them). Signed HS256 with the
   * dedicated MCP secret; `iat`/`exp` are added by the 1h `expiresIn`.
   */
  async mintAccessToken(p: { sub: McpOAuthClaims['sub']; clientId: string; organizationId: string; mcpServerId: string; slug: string; scope: string; tokenVersion?: number; consentGrantId?: string }): Promise<{ accessToken: string; expiresIn: number }> {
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
      ...(isUser && p.consentGrantId !== undefined ? { consentGrantId: p.consentGrantId } : {}),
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
   *
   * `manager` lets a caller persist the row on an EntityManager other than the
   * default repo — `rotateRefreshToken` passes its transactional manager so the
   * consume(UPDATE)+mint(INSERT) commit or roll back together (a crash between
   * them must NOT leave a successor-less tombstone; see there).
   */
  async mintRefreshToken(p: { clientId: string; userId: string; organizationId: string; mcpServerId: string; scopes: string[]; resource: string; rotatedFromSha256?: string }, manager?: EntityManager): Promise<string> {
    const raw = randomBytes(32).toString('base64url');
    const repo = manager ? manager.getRepository(OAuthRefreshToken) : this.refresh;
    await repo.save({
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
    return this.refresh.findOne({ where: { tokenSha256: sha256Hex(raw), clientId, consumedAt: IsNull(), expiresAt: MoreThan(new Date()) } });
  }

  /**
   * Single-use SOFT-consume CAS rotation with multi-generation
   * refresh-token-reuse detection (spec C §7, SVC-SEC-112).
   *
   * 1. Atomically consume the presented token AND mint its successor in ONE
   *    transaction: `UPDATE … SET consumedAt = now() WHERE tokenSha256 AND
   *    clientId AND consumedAt IS NULL AND expiresAt > now() RETURNING *`, then
   *    the successor `INSERT`. The `consumedAt IS NULL` predicate is the
   *    single-use guard — a concurrent double-spend row-locks (inside the txn)
   *    and re-evaluates it, so at most one caller wins; the loser matches zero
   *    rows. Wrapping consume+mint together means a crash/error between them
   *    ROLLS BACK the consume, so we never leave a successor-less tombstone that
   *    a client's innocent retry would misread as reuse (false family revocation
   *    + false audit). The consumed row is NOT deleted: it is retained as a
   *    tombstone (its `expiresAt` unchanged, so the daily GC still prunes it at 30d).
   * 2. One row consumed → the successor is minted via `rotatedFromSha256` and we
   *    return `{ row: <the consumed row>, newRaw }` (the caller re-checks
   *    tokenVersion / consent liveness off the consumed row before issuing a
   *    new access token).
   * 3. Zero rows consumed → REUSE CHECK (outside the txn — nothing was
   *    consumed): look the row up by its (uniquely indexed) `tokenSha256`,
   *    ignoring `consumedAt`/`expiresAt` so a tombstone still matches. If it
   *    exists AND is already consumed (`consumedAt != null`) the presented token
   *    was rotated at SOME earlier generation — a replay of a spent token,
   *    detectable no matter how many rotations ago it happened. Treat it as a
   *    stolen-token signal: revoke the WHOLE chain for that
   *    (clientId,userId,mcpServerId) tuple (tombstones included), emit
   *    `oauth.refresh.reuse_detected` (IDs only — never token material), and
   *    throw `InvalidGrantError`.
   * 4. Zero rows and no consumed tombstone → a plain miss (unknown, or a
   *    still-live token that had naturally expired) → `InvalidGrantError`.
   */
  async rotateRefreshToken(raw: string, clientId: string): Promise<{ row: OAuthRefreshToken; newRaw: string }> {
    const sha = sha256Hex(raw);

    // Consume + mint atomically: if the successor mint fails after the consume
    // UPDATE, the whole transaction rolls back (no successor-less tombstone).
    const rotated = await this.refresh.manager.transaction(async (manager): Promise<{ row: OAuthRefreshToken; newRaw: string } | null> => {
      const consumed = await manager
        .createQueryBuilder()
        .update(OAuthRefreshToken)
        .set({ consumedAt: () => 'now()' })
        .where('"tokenSha256" = :sha AND "clientId" = :clientId AND "consumedAt" IS NULL AND "expiresAt" > now()', { sha, clientId })
        .returning('*')
        .execute();

      const consumedRows = (consumed.raw as OAuthRefreshToken[] | undefined) ?? [];
      if (consumedRows.length !== 1) return null; // no row consumed → reuse-detect OUTSIDE the txn

      const row = consumedRows[0];
      const newRaw = await this.mintRefreshToken(
        {
          clientId: row.clientId,
          userId: row.userId,
          organizationId: row.organizationId,
          mcpServerId: row.mcpServerId,
          scopes: row.scopes,
          resource: row.resource,
          rotatedFromSha256: sha,
        },
        manager,
      );
      return { row, newRaw };
    });

    if (rotated) return rotated;

    const existing = await this.refresh.findOne({ where: { tokenSha256: sha, clientId } });
    if (existing && existing.consumedAt !== null) {
      // SVC-SEC-135: distinguish a BENIGN concurrent double-submit from a genuine
      // replay before revoking anything. Two in-flight requests presenting the same
      // still-valid token is ordinary client behaviour (parallel calls on an expired
      // access token); the loser blocks on the row lock, re-evaluates
      // `consumedAt IS NULL`, matches zero rows and lands right here. Pre-SVC-SEC-112
      // that was a harmless single-token invalid_grant; SVC-SEC-112 escalated it to
      // wiping the entire grant plus a false stolen-token alarm.
      if (await this.isBenignConcurrentReplay(existing, sha, clientId)) {
        this.audit.record(OAUTH_EVENTS.REFRESH_REPLAY_GRACE, {
          clientId: existing.clientId,
          userId: existing.userId,
          mcpServerId: existing.mcpServerId,
          organizationId: existing.organizationId,
        });
        // Still a failed grant — this request loses the race and gets nothing. The
        // client already holds the successor from the WINNING request's response, so
        // it makes progress regardless. We cannot hand out the successor here even
        // if we wanted to: only its sha256 is persisted, never the raw token.
        throw new InvalidGrantError('refresh token already rotated by a concurrent request');
      }

      await this.deleteFamily(this.refresh, existing);
      this.recordReuse(existing);
      throw new InvalidGrantError('refresh token reuse detected');
    }

    throw new InvalidGrantError('invalid refresh token');
  }

  /**
   * True when a replay of an already-consumed token is a benign concurrent
   * double-submit rather than a stolen-token replay (SVC-SEC-135).
   *
   * BOTH conditions must hold:
   *
   *  1. The token was consumed within `REFRESH_REPLAY_GRACE_MS`. A replay of
   *     something spent minutes ago is not an in-flight race.
   *  2. The successor minted from it is STILL THE LIVE HEAD — unconsumed and
   *     unexpired. This is the sharp discriminator, and the reason time alone is
   *     not enough. In a double-submit the winner's successor has just been minted
   *     and nobody has used it yet. In a genuine multi-generation replay
   *     (T1 -> T2 -> T3, attacker replays T1) T1's successor T2 was itself already
   *     rotated away — so however fast the chain moved, condition 2 fails and the
   *     full SVC-SEC-112 revocation runs.
   *
   * The residual this accepts is narrow and deliberate: an attacker who steals a
   * refresh token AND replays it within the grace window AND before the legitimate
   * client uses the successor gets an `invalid_grant` with no family revocation and
   * no alarm. They obtain NO token either way — the response is a failure in both
   * branches — so the cost is a missed detection signal in a several-second window,
   * paid to stop shredding real users' grants on ordinary parallel requests.
   */
  private async isBenignConcurrentReplay(consumed: OAuthRefreshToken, sha: string, clientId: string, refresh = this.refresh): Promise<boolean> {
    if (consumed.consumedAt === null) return false;
    if (Date.now() - consumed.consumedAt.getTime() > REFRESH_REPLAY_GRACE_MS) return false;

    const successor = await refresh.findOne({ where: { rotatedFromSha256: sha, clientId } });
    return successor != null && successor.consumedAt === null && successor.expiresAt.getTime() > Date.now();
  }

  /**
   * RFC 7009 revocation of a refresh token: ends the whole family of rotated
   * tokens it belongs to, or whoever rotated a stolen one would keep the live
   * successor (svc-072-01). A token that is unknown, is another client's, or is
   * actually an ACCESS token (which has no stored row) is a silent no-op, exactly
   * as RFC 7009 requires. Access tokens are stateless, so their "revocation" is
   * inherently a no-op here; the 1h TTL bounds their lifetime.
   */
  async revokeRefreshToken(raw: string, clientId: string): Promise<void> {
    const sha = sha256Hex(raw);
    const replayed = await this.refresh.manager.transaction(async (em) => {
      // The lock waits for a rotation in progress, so that the delete sees its new token.
      const row = await em.findOne(OAuthRefreshToken, { where: { tokenSha256: sha, clientId }, lock: { mode: 'pessimistic_write' } });
      if (!row) return null;
      const reused = row.consumedAt !== null && !(await this.isBenignConcurrentReplay(row, sha, clientId, em.getRepository(OAuthRefreshToken)));
      await this.deleteFamily(em.getRepository(OAuthRefreshToken), row);
      return reused ? row : null;
    });
    if (replayed) this.recordReuse(replayed);
  }

  /**
   * A delete waits for the rotation of a token of the family, but does not see the new
   * token that it adds. The next one does. Once a delete finds none, no rotation can be
   * left, because each holds the row of a token that this delete would have found. (svc-961-01)
   */
  private async deleteFamily(refresh: Repository<OAuthRefreshToken>, { clientId, userId, mcpServerId }: OAuthRefreshToken): Promise<void> {
    while ((await refresh.delete({ clientId, userId, mcpServerId })).affected);
  }

  /** Takes back this one token, which was issued a moment ago and never sent. */
  async discardRefreshToken(raw: string, clientId: string): Promise<void> {
    await this.refresh.delete({ tokenSha256: sha256Hex(raw), clientId });
  }

  private recordReuse({ clientId, userId, mcpServerId, organizationId }: OAuthRefreshToken): void {
    this.audit.record(OAUTH_EVENTS.REFRESH_REUSE_DETECTED, { clientId, userId, mcpServerId, organizationId });
  }
}
