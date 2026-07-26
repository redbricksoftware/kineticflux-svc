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
import { sha256Hex } from '../oauth.crypto.js';

/**
 * Map-backed fake for the refresh-token repository. Models the ATOMIC SOFT-consume
 * "UPDATE … SET consumedAt = now() WHERE tokenSha256 AND consumedAt IS NULL AND
 * expiresAt > now() RETURNING *" contract that multi-generation reuse detection
 * depends on (SVC-SEC-112): the first rotation of a raw token STAMPS consumedAt
 * and returns the row but RETAINS it as a tombstone; a later rotation of the
 * same raw matches zero rows (its consumedAt is no longer NULL). Keyed by
 * `tokenSha256`; the tombstone reuse-lookup and the tuple revocation iterate the
 * store. A freshly saved row defaults consumedAt to null, mirroring the DB column.
 *
 * `rotateRefreshToken` runs the consume+mint inside `this.refresh.manager
 * .transaction(cb)`, doing the UPDATE via `manager.createQueryBuilder()` and the
 * mint via `manager.getRepository(...).save()`. The fake's `manager` runs the
 * callback against a manager-like object that shares the same store + save/CAS
 * helpers (the map store is not transactional, so rollback-on-throw is proven in
 * the real-Postgres int-spec, not here).
 */
function makeRefreshRepoMock(store: Map<string, OAuthRefreshToken>) {
  const save = jest.fn((row: Partial<OAuthRefreshToken>) => {
    const saved = {
      ...row,
      refreshTokenId: row.refreshTokenId ?? randomUUID(),
      createdAt: row.createdAt ?? new Date(),
      rotatedFromSha256: row.rotatedFromSha256 ?? null,
      consumedAt: row.consumedAt ?? null,
    } as OAuthRefreshToken;
    store.set(saved.tokenSha256, saved);
    return Promise.resolve(saved);
  });

  // Models `.createQueryBuilder().update(Entity).set({consumedAt:()=>'now()'})
  // .where(sql,{sha,clientId}).returning('*').execute()`. Atomic single-use
  // soft-consume: stamps consumedAt on the matching un-consumed, unexpired row,
  // RETAINS it in the store as a tombstone, and returns it in `.raw`.
  const createQueryBuilder = () => {
    let params: { sha?: string; clientId?: string } = {};
    const qb = {
      update: () => qb,
      set: () => qb,
      where: (_sql: string, p: { sha: string; clientId: string }) => {
        params = p;
        return qb;
      },
      returning: () => qb,
      execute: () => {
        const matches: OAuthRefreshToken[] = [];
        for (const row of store.values()) {
          if (row.tokenSha256 === params.sha && row.clientId === params.clientId && row.consumedAt === null && row.expiresAt.getTime() > Date.now()) {
            row.consumedAt = new Date(); // stamp the tombstone; row stays in the store
            matches.push(row);
          }
        }
        return Promise.resolve({ raw: matches, affected: matches.length });
      },
    };
    return qb;
  };

  // The transactional manager the consume+mint run against: same store/helpers.
  const managerLike = { createQueryBuilder: jest.fn(createQueryBuilder), getRepository: jest.fn(() => ({ save })) };

  return {
    save,
    // Models both the non-consuming peek (`{ tokenSha256, clientId, consumedAt:
    // IsNull(), expiresAt: MoreThan(now) }`) and the tombstone reuse-lookup
    // (`{ tokenSha256, clientId }` — no consumedAt/expiresAt filter, so a
    // consumed tombstone still matches). Honors clientId, the IsNull() consumedAt
    // operator, and the MoreThan(now) expiresAt operator.
    findOne: jest.fn(({ where }: { where: Partial<OAuthRefreshToken> & { expiresAt?: unknown; consumedAt?: unknown } }) => {
      for (const row of store.values()) {
        // Lookups are keyed by EITHER tokenSha256 (peek / tombstone reuse-check)
        // OR rotatedFromSha256 (successor lookup, SVC-SEC-135). Requiring
        // tokenSha256 unconditionally would silently return null for the latter.
        if (where.tokenSha256 !== undefined && row.tokenSha256 !== where.tokenSha256) continue;
        if (where.rotatedFromSha256 !== undefined && row.rotatedFromSha256 !== where.rotatedFromSha256) continue;
        if (where.tokenSha256 === undefined && where.rotatedFromSha256 === undefined) continue;
        if (where.clientId !== undefined && row.clientId !== where.clientId) continue;
        // consumedAt: IsNull() → row must be un-consumed (live).
        if (where.consumedAt !== undefined && row.consumedAt !== null) continue;
        if (where.expiresAt !== undefined) {
          // TypeORM MoreThan(date) → a FindOperator exposing `.value`; the row's
          // expiry must be strictly after that bound.
          const bound = (where.expiresAt as { value?: Date }).value ?? where.expiresAt;
          if (!(row.expiresAt.getTime() > new Date(bound).getTime())) continue;
        }
        return Promise.resolve(row);
      }
      return Promise.resolve(null);
    }),
    // Chain-revocation delete by (clientId,userId,mcpServerId) tuple — tombstones included.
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
    createQueryBuilder: jest.fn(createQueryBuilder),
    // rotateRefreshToken wraps consume+mint in `manager.transaction(cb)`.
    manager: { transaction: jest.fn((cb: (m: typeof managerLike) => Promise<unknown>) => cb(managerLike)) },
  };
}

describe('OAuthTokenService', () => {
  let service: OAuthTokenService;
  let store: Map<string, OAuthRefreshToken>;
  let refreshRepo: ReturnType<typeof makeRefreshRepoMock>;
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
    refreshRepo = repo;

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

    /**
     * Age a consumed tombstone so a replay of it falls OUTSIDE the SVC-SEC-135
     * concurrent-replay grace window. An immediate replay is now treated as a
     * benign double-submit (see the grace-window block below), so a test that
     * means "a genuine later replay" must say so explicitly.
     */
    function ageTombstone(rawToken: string, msAgo = 60_000) {
      const row = store.get(sha256Hex(rawToken));
      if (!row?.consumedAt) throw new Error('ageTombstone: token is not a consumed tombstone');
      row.consumedAt = new Date(Date.now() - msAgo);
    }

    it('double-rotate of the SAME raw (outside the grace window) → InvalidGrantError, revokes the whole chain, and records oauth.refresh.reuse_detected', async () => {
      const raw1 = await mint();
      await service.rotateRefreshToken(raw1, CLIENT_ID); // legit first rotation
      ageTombstone(raw1); // a genuine later replay, not a concurrent double-submit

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

    it('SVC-SEC-112: reuse is detected across MULTIPLE generations — replaying a token rotated twice ago still revokes the live chain', async () => {
      const raw1 = await mint();
      const { newRaw: raw2 } = await service.rotateRefreshToken(raw1, CLIENT_ID); // generation 1
      const { newRaw: raw3 } = await service.rotateRefreshToken(raw2, CLIENT_ID); // generation 2 — raw3 is now the LIVE token

      // Attacker replays raw1, TWO generations back. Under the old delete-based
      // rotation raw1's row was gone and this was an undetectable plain miss; the
      // retained tombstone makes it a detected reuse.
      await expect(service.rotateRefreshToken(raw1, CLIENT_ID)).rejects.toBeInstanceOf(InvalidGrantError);
      expect(audit.record).toHaveBeenCalledWith('oauth.refresh.reuse_detected', expect.objectContaining({ clientId: CLIENT_ID, userId: USER_ID, mcpServerId: SERVER_ID }));

      // The whole chain — including the currently-LIVE raw3 — is revoked, cutting off the attacker.
      const remaining = [...store.values()].filter((r) => r.clientId === CLIENT_ID && r.userId === USER_ID && r.mcpServerId === SERVER_ID);
      expect(remaining).toHaveLength(0);
      await expect(service.rotateRefreshToken(raw3, CLIENT_ID)).rejects.toBeInstanceOf(InvalidGrantError);
    });

    // -----------------------------------------------------------------------
    // SVC-SEC-135 — concurrent-replay grace window
    //
    // SVC-SEC-112 escalated a benign concurrent double-submit into FULL family
    // revocation: two in-flight requests present the same still-valid token, the
    // loser blocks on the row lock, re-evaluates `consumedAt IS NULL`, matches
    // zero rows, falls to the reuse path, finds the tombstone the WINNER just
    // wrote, and wipes the whole grant + raises a false stolen-token alarm.
    // Pre-SVC-SEC-112 the same race was a harmless single-token invalid_grant.
    //
    // The discriminator is NOT time alone — it is whether the replayed token's
    // SUCCESSOR is still the live head. Concurrent double-submit: the successor
    // the winner just minted is unconsumed. Genuine multi-generation replay: the
    // successor was itself already rotated away. Both conditions must hold.
    // -----------------------------------------------------------------------
    describe('SVC-SEC-135: concurrent-replay grace window', () => {
      it('a replay inside the window whose successor is still live does NOT revoke the family and raises NO stolen-token alarm', async () => {
        const raw1 = await mint();
        const { newRaw } = await service.rotateRefreshToken(raw1, CLIENT_ID); // the winning request

        // The loser of the race replays the same token microseconds later.
        await expect(service.rotateRefreshToken(raw1, CLIENT_ID)).rejects.toBeInstanceOf(InvalidGrantError);

        // The grant SURVIVES: the successor the winner minted is still usable, so
        // the client (which already holds it from the winning response) keeps working.
        const remaining = [...store.values()].filter((r) => r.clientId === CLIENT_ID && r.userId === USER_ID && r.mcpServerId === SERVER_ID);
        expect(remaining.length).toBeGreaterThan(0);
        await expect(service.rotateRefreshToken(newRaw, CLIENT_ID)).resolves.toHaveProperty('newRaw');

        // No FALSE stolen-token alarm.
        expect(audit.record).not.toHaveBeenCalledWith('oauth.refresh.reuse_detected', expect.anything());
      });

      it('records the race under its own event name so the benign case stays observable without paging anyone', async () => {
        const raw1 = await mint();
        await service.rotateRefreshToken(raw1, CLIENT_ID);
        await expect(service.rotateRefreshToken(raw1, CLIENT_ID)).rejects.toBeInstanceOf(InvalidGrantError);

        expect(audit.record).toHaveBeenCalledWith('oauth.refresh.replay_grace', {
          clientId: CLIENT_ID,
          userId: USER_ID,
          mcpServerId: SERVER_ID,
          organizationId: ORG,
        });
        // Payload hygiene: ids only, never token material.
        const graceCall = audit.record.mock.calls.find((c) => c[0] === 'oauth.refresh.replay_grace');
        expect(Object.keys(graceCall![1] as object).sort()).toEqual(['clientId', 'mcpServerId', 'organizationId', 'userId']);
      });

      it('a replay whose SUCCESSOR was already rotated away still revokes, even inside the time window', async () => {
        // This is the attack the window must not cover: T1 -> T2 -> T3 in quick
        // succession, then T1 replayed. Everything is within the grace window in
        // WALL-CLOCK terms, but T1's successor (T2) is consumed, so this is a
        // genuine multi-generation replay, not a double-submit.
        const raw1 = await mint();
        const { newRaw: raw2 } = await service.rotateRefreshToken(raw1, CLIENT_ID);
        await service.rotateRefreshToken(raw2, CLIENT_ID);

        await expect(service.rotateRefreshToken(raw1, CLIENT_ID)).rejects.toBeInstanceOf(InvalidGrantError);

        expect(audit.record).toHaveBeenCalledWith('oauth.refresh.reuse_detected', expect.objectContaining({ clientId: CLIENT_ID }));
        const remaining = [...store.values()].filter((r) => r.clientId === CLIENT_ID && r.userId === USER_ID && r.mcpServerId === SERVER_ID);
        expect(remaining).toHaveLength(0);
      });

      it('a replay OUTSIDE the time window still revokes even though the successor is live (a stolen token replayed later)', async () => {
        const raw1 = await mint();
        await service.rotateRefreshToken(raw1, CLIENT_ID);
        ageTombstone(raw1); // consumed a minute ago — no longer a plausible in-flight race

        await expect(service.rotateRefreshToken(raw1, CLIENT_ID)).rejects.toBeInstanceOf(InvalidGrantError);

        expect(audit.record).toHaveBeenCalledWith('oauth.refresh.reuse_detected', expect.objectContaining({ clientId: CLIENT_ID }));
        const remaining = [...store.values()].filter((r) => r.clientId === CLIENT_ID && r.userId === USER_ID && r.mcpServerId === SERVER_ID);
        expect(remaining).toHaveLength(0);
      });

      it('an unknown token is still a plain invalid_grant — no revocation, no alarm, no grace event', async () => {
        await expect(service.rotateRefreshToken('never-issued-token', CLIENT_ID)).rejects.toBeInstanceOf(InvalidGrantError);

        expect(refreshRepo.delete).not.toHaveBeenCalled();
        expect(audit.record).not.toHaveBeenCalled();
      });
    });

    it('a rotated (consumed) token is retained as a tombstone but is no longer peekable as live', async () => {
      const raw1 = await mint();
      await service.rotateRefreshToken(raw1, CLIENT_ID);

      // The tombstone stays in the store (needed for multi-gen detection)...
      expect([...store.values()].some((r) => r.consumedAt !== null)).toBe(true);
      // ...but peekRefreshRow (consumedAt IS NULL filter) must not treat it as live.
      expect(await service.peekRefreshRow(raw1, CLIENT_ID)).toBeNull();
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
