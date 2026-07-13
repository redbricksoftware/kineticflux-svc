// svc/src/oauth/services/oauthToken.service.spec.ts
import { Test } from '@nestjs/testing';
import { JwtModule } from '@nestjs/jwt';
import { getRepositoryToken } from '@nestjs/typeorm';
import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { OAuthRefreshToken } from '@kineticflux/shared-dto/oauth/oauthRefreshToken.entity';
import { InvalidGrantError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { getMcpOauthSigningSecret, getPublicBaseUrl, canonicalServerUrl } from '../oauth.config.js';
import { OAuthTokenService } from './oauthToken.service.js';
import { OauthAuditService } from './oauthAudit.service.js';
import { OAuthTokenInvalidError, type McpOAuthClaims } from '../oauth.types.js';

/**
 * Map-backed fake for the refresh-token repository. Unlike a naive
 * findOne+delete stub, this models the ATOMIC "DELETE … WHERE tokenSha256 …
 * RETURNING *" contract that reuse detection depends on: the first rotation
 * of a raw token consumes (removes) the row and returns it; a SECOND rotation
 * of the same raw sees zero rows. Keyed by `tokenSha256` (its unique consume
 * key); the tuple / rotatedFromSha256 lookups iterate the store.
 */
function makeRefreshRepoMock(store: Map<string, OAuthRefreshToken>) {
  return {
    save: jest.fn((row: Partial<OAuthRefreshToken>) => {
      const saved = {
        ...row,
        refreshTokenId: row.refreshTokenId ?? randomUUID(),
        createdAt: row.createdAt ?? new Date(),
        rotatedFromSha256: row.rotatedFromSha256 ?? null,
      } as OAuthRefreshToken;
      store.set(saved.tokenSha256, saved);
      return Promise.resolve(saved);
    }),
    // Models both the reuse-detection lookup (`{ rotatedFromSha256 }`) and the
    // non-consuming peek (`{ tokenSha256, clientId, expiresAt: MoreThan(now) }`).
    // For the peek, honors clientId AND the MoreThan(now) FindOperator so
    // wrong-client / expired rows resolve to null.
    findOne: jest.fn(({ where }: { where: Partial<OAuthRefreshToken> & { expiresAt?: unknown } }) => {
      for (const row of store.values()) {
        if (where.rotatedFromSha256 !== undefined && row.rotatedFromSha256 === where.rotatedFromSha256) return Promise.resolve(row);
        if (where.tokenSha256 !== undefined) {
          if (row.tokenSha256 !== where.tokenSha256) continue;
          if (where.clientId !== undefined && row.clientId !== where.clientId) continue;
          if (where.expiresAt !== undefined) {
            // TypeORM MoreThan(date) → a FindOperator exposing `.value`; the row's
            // expiry must be strictly after that bound.
            const bound = (where.expiresAt as { value?: Date }).value ?? where.expiresAt;
            if (!(row.expiresAt.getTime() > new Date(bound).getTime())) continue;
          }
          return Promise.resolve(row);
        }
      }
      return Promise.resolve(null);
    }),
    // Chain-revocation delete by (clientId,userId,mcpServerId) tuple.
    delete: jest.fn((criteria: { clientId: string; userId: string; mcpServerId: string }) => {
      let affected = 0;
      for (const [key, row] of [...store.entries()]) {
        if (row.clientId === criteria.clientId && row.userId === criteria.userId && row.mcpServerId === criteria.mcpServerId) {
          store.delete(key);
          affected++;
        }
      }
      return Promise.resolve({ affected, raw: [] });
    }),
    // Models `.createQueryBuilder().delete().from().where(sql,{sha,clientId}).returning('*').execute()`.
    // Atomic single-use consume: removes the matching unexpired row and returns it in `.raw`.
    createQueryBuilder: jest.fn(() => {
      let params: { sha?: string; clientId?: string } = {};
      const qb = {
        delete: () => qb,
        from: () => qb,
        where: (_sql: string, p: { sha: string; clientId: string }) => {
          params = p;
          return qb;
        },
        returning: () => qb,
        execute: () => {
          const matches: OAuthRefreshToken[] = [];
          for (const [key, row] of [...store.entries()]) {
            if (row.tokenSha256 === params.sha && row.clientId === params.clientId && row.expiresAt.getTime() > Date.now()) {
              matches.push(row);
              store.delete(key);
            }
          }
          return Promise.resolve({ raw: matches, affected: matches.length });
        },
      };
      return qb;
    }),
  };
}

describe('OAuthTokenService', () => {
  let service: OAuthTokenService;
  let store: Map<string, OAuthRefreshToken>;
  let audit: { record: jest.Mock<void, [string, Record<string, unknown>]> };

  const secret = getMcpOauthSigningSecret();
  const iss = getPublicBaseUrl();

  const ORG = 'org-1';
  const SLUG = 'my-server';
  const SERVER_ID = 'mcp-server-1';
  const CLIENT_ID = 'client_abcdef';
  const USER_ID = 'user-42';
  const RESOURCE = canonicalServerUrl(ORG, SLUG);

  beforeEach(async () => {
    store = new Map();
    audit = { record: jest.fn<void, [string, Record<string, unknown>]>() };
    const repo = makeRefreshRepoMock(store);

    const moduleRef = await Test.createTestingModule({
      imports: [JwtModule.register({})],
      providers: [OAuthTokenService, { provide: getRepositoryToken(OAuthRefreshToken), useValue: repo }, { provide: OauthAuditService, useValue: audit }],
    }).compile();
    service = moduleRef.get(OAuthTokenService);
  });

  describe('mintAccessToken', () => {
    it('mints an HS256 JWT with the spec §6 claim shape (user sub carries tokenVersion)', async () => {
      const { accessToken, expiresIn } = await service.mintAccessToken({
        sub: `user:${USER_ID}`,
        clientId: CLIENT_ID,
        organizationId: ORG,
        mcpServerId: SERVER_ID,
        slug: SLUG,
        scope: 'mcp',
        tokenVersion: 7,
      });

      expect(expiresIn).toBe(3600);

      const decoded = jwt.decode(accessToken, { complete: true }) as unknown as { header: { alg: string }; payload: McpOAuthClaims };
      expect(decoded.header.alg).toBe('HS256');

      const p = decoded.payload;
      expect(p.iss).toBe(iss);
      expect(p.aud).toBe(canonicalServerUrl(ORG, SLUG));
      expect(p.sub).toBe(`user:${USER_ID}`);
      expect(p.client_id).toBe(CLIENT_ID);
      expect(p.organizationId).toBe(ORG);
      expect(p.mcpServerId).toBe(SERVER_ID);
      expect(p.scope).toBe('mcp');
      expect(p.tokenVersion).toBe(7);
      expect(p.jti).toMatch(/^[0-9a-f-]{36}$/);
      expect(p.iat).toEqual(expect.any(Number));
      expect(p.exp).toBe(p.iat + 3600);
    });

    it('omits tokenVersion for a client-subject token', async () => {
      const { accessToken } = await service.mintAccessToken({
        sub: `client:${CLIENT_ID}`,
        clientId: CLIENT_ID,
        organizationId: ORG,
        mcpServerId: SERVER_ID,
        slug: SLUG,
        scope: 'mcp',
        // even if a caller mistakenly passes tokenVersion, a client token must never carry it
        tokenVersion: 9,
      });

      const p = jwt.decode(accessToken) as unknown as McpOAuthClaims;
      expect(p.sub).toBe(`client:${CLIENT_ID}`);
      expect(p).not.toHaveProperty('tokenVersion');
    });

    it('signs with the dedicated MCP signing secret, NOT the default — a fresh JwtService with no secret cannot verify it', async () => {
      const { accessToken } = await service.mintAccessToken({
        sub: `client:${CLIENT_ID}`,
        clientId: CLIENT_ID,
        organizationId: ORG,
        mcpServerId: SERVER_ID,
        slug: SLUG,
        scope: 'mcp',
      });
      // Signed with getMcpOauthSigningSecret(); verifying with a different secret fails.
      expect(() => jwt.verify(accessToken, 'some-other-secret')).toThrow();
      expect(() => jwt.verify(accessToken, secret)).not.toThrow();
    });
  });

  describe('verifyAccessToken', () => {
    it('round-trips a freshly minted token back to its claims', async () => {
      const { accessToken } = await service.mintAccessToken({
        sub: `user:${USER_ID}`,
        clientId: CLIENT_ID,
        organizationId: ORG,
        mcpServerId: SERVER_ID,
        slug: SLUG,
        scope: 'mcp',
        tokenVersion: 3,
      });

      const claims = await service.verifyAccessToken(accessToken);
      expect(claims.sub).toBe(`user:${USER_ID}`);
      expect(claims.iss).toBe(iss);
      expect(claims.tokenVersion).toBe(3);
    });

    it('rejects a token signed with the wrong secret', async () => {
      const forged = jwt.sign({ iss, aud: RESOURCE, sub: `user:${USER_ID}`, scope: 'mcp' }, 'wrong-secret', { algorithm: 'HS256', expiresIn: 3600 });
      await expect(service.verifyAccessToken(forged)).rejects.toBeInstanceOf(OAuthTokenInvalidError);
      await expect(service.verifyAccessToken(forged)).rejects.toMatchObject({ reason: 'invalid_signature' });
    });

    it('rejects an expired token', async () => {
      const expired = jwt.sign({ iss, aud: RESOURCE, sub: `user:${USER_ID}`, scope: 'mcp' }, secret, { algorithm: 'HS256', expiresIn: -1 });
      await expect(service.verifyAccessToken(expired)).rejects.toMatchObject({ reason: 'expired' });
    });

    it('rejects a token whose iss is not our public base url (even if correctly signed)', async () => {
      const wrongIss = jwt.sign({ iss: 'https://evil.example', aud: RESOURCE, sub: `user:${USER_ID}`, scope: 'mcp' }, secret, { algorithm: 'HS256', expiresIn: 3600 });
      await expect(service.verifyAccessToken(wrongIss)).rejects.toMatchObject({ reason: 'issuer_mismatch' });
    });
  });

  describe('mintRefreshToken', () => {
    it('returns a raw base64url token and stores only its sha256 hex, with a ~30d expiry', async () => {
      const raw = await service.mintRefreshToken({
        clientId: CLIENT_ID,
        userId: USER_ID,
        organizationId: ORG,
        mcpServerId: SERVER_ID,
        scopes: ['mcp'],
        resource: RESOURCE,
      });

      expect(raw).toMatch(/^[A-Za-z0-9_-]+$/);
      // The raw token itself is NEVER a stored key.
      expect(store.has(raw)).toBe(false);
      expect(store.size).toBe(1);
      const row = [...store.values()][0];
      expect(row.tokenSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(row.tokenSha256).not.toContain(raw);
      expect(row.rotatedFromSha256).toBeNull();
      const daysOut = (row.expiresAt.getTime() - Date.now()) / (24 * 60 * 60 * 1000);
      expect(daysOut).toBeGreaterThan(29);
      expect(daysOut).toBeLessThanOrEqual(30);
    });
  });

  describe('peekRefreshRow', () => {
    const mint = () =>
      service.mintRefreshToken({
        clientId: CLIENT_ID,
        userId: USER_ID,
        organizationId: ORG,
        mcpServerId: SERVER_ID,
        scopes: ['mcp'],
        resource: RESOURCE,
      });

    it('returns the live row for the presenting client WITHOUT consuming it', async () => {
      const raw = await mint();

      const row = await service.peekRefreshRow(raw, CLIENT_ID);
      expect(row).not.toBeNull();
      expect(row?.clientId).toBe(CLIENT_ID);
      expect(row?.userId).toBe(USER_ID);
      // Non-consuming: the row is still there and still rotatable afterwards.
      expect(store.size).toBe(1);
      await expect(service.rotateRefreshToken(raw, CLIENT_ID)).resolves.toHaveProperty('newRaw');
    });

    it('returns null for an expired row', async () => {
      const raw = await mint();
      [...store.values()][0].expiresAt = new Date(Date.now() - 1000);

      expect(await service.peekRefreshRow(raw, CLIENT_ID)).toBeNull();
    });

    it('returns null when the token belongs to a different client', async () => {
      const raw = await mint();

      expect(await service.peekRefreshRow(raw, 'client_other')).toBeNull();
    });

    it('returns null for an unknown token', async () => {
      expect(await service.peekRefreshRow('never-issued', CLIENT_ID)).toBeNull();
    });
  });

  describe('rotateRefreshToken', () => {
    const mint = () =>
      service.mintRefreshToken({
        clientId: CLIENT_ID,
        userId: USER_ID,
        organizationId: ORG,
        mcpServerId: SERVER_ID,
        scopes: ['mcp'],
        resource: RESOURCE,
      });

    it('happy path: consumes the old raw (now dead) and mints a working successor', async () => {
      const raw1 = await mint();

      const { row, newRaw } = await service.rotateRefreshToken(raw1, CLIENT_ID);
      expect(row.clientId).toBe(CLIENT_ID);
      expect(row.userId).toBe(USER_ID);
      expect(newRaw).not.toBe(raw1);

      // The successor is rotatable; the original raw is now dead.
      const second = await service.rotateRefreshToken(newRaw, CLIENT_ID);
      expect(second.newRaw).not.toBe(newRaw);
    });

    it('double-rotate of the SAME raw → InvalidGrantError, revokes the whole chain, and records oauth.refresh.reuse_detected', async () => {
      const raw1 = await mint();
      await service.rotateRefreshToken(raw1, CLIENT_ID); // legit first rotation

      // Replay of the spent raw1: reuse detected.
      await expect(service.rotateRefreshToken(raw1, CLIENT_ID)).rejects.toBeInstanceOf(InvalidGrantError);

      // Chain revoked: every row for this (clientId,userId,mcpServerId) tuple is gone (successor included).
      const remaining = [...store.values()].filter((r) => r.clientId === CLIENT_ID && r.userId === USER_ID && r.mcpServerId === SERVER_ID);
      expect(remaining).toHaveLength(0);

      // Routed through the audit sink (which enforces payload hygiene).
      expect(audit.record).toHaveBeenCalledWith('oauth.refresh.reuse_detected', {
        clientId: CLIENT_ID,
        userId: USER_ID,
        mcpServerId: SERVER_ID,
        organizationId: ORG,
      });
      // The event payload must NEVER carry token material.
      const payload = audit.record.mock.calls[0][1];
      expect(Object.keys(payload).sort()).toEqual(['clientId', 'mcpServerId', 'organizationId', 'userId']);
    });

    it('plain miss (unknown raw) → InvalidGrantError, no reuse event', async () => {
      await expect(service.rotateRefreshToken('never-issued', CLIENT_ID)).rejects.toBeInstanceOf(InvalidGrantError);
      expect(audit.record).not.toHaveBeenCalled();
    });

    it('expired refresh token is not consumed → InvalidGrantError', async () => {
      const raw = await mint();
      // Force the stored row to be expired.
      const row = [...store.values()][0];
      row.expiresAt = new Date(Date.now() - 1000);

      await expect(service.rotateRefreshToken(raw, CLIENT_ID)).rejects.toBeInstanceOf(InvalidGrantError);
      // No successor minted, no reuse event (it was a plain expired miss, not a replay).
      expect(audit.record).not.toHaveBeenCalled();
    });
  });
});
