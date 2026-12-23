import { config as loadEnv } from 'dotenv';
loadEnv();

import { DataSource } from 'typeorm';
import { JwtService } from '@nestjs/jwt';
import { InvalidGrantError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { OAuthRefreshToken } from '@kineticflux/shared-dto/oauth/oauthRefreshToken.entity';
import { ENTITIES } from '../../entities.js';
import { OAuthTokenService } from './oauthToken.service.js';
import type { OauthAuditService } from './oauthAudit.service.js';

/**
 * SVC-SEC-112 — real-Postgres proof of the soft-consume rotation CAS.
 *
 * WHY REAL POSTGRES: the single-use guarantee is a DB row-lock property. Two
 * concurrent `UPDATE … SET consumedAt = now() WHERE consumedAt IS NULL …`
 * statements against the SAME row serialize on the row lock — the second
 * re-evaluates `consumedAt IS NULL` (now false) and matches zero rows. A mocked
 * repo cannot exercise that; only Postgres can prove exactly one caller wins.
 *
 * Isolation: a throwaway database created/dropped per run, with an FK-free copy
 * of the `oauth_refresh_tokens` DDL (baseline + the new `consumedAt` column).
 * The FK REFERENCES to users/oauth_clients/mcp_servers are irrelevant to the CAS
 * atomicity under test, so we omit them rather than stand up three parent tables.
 *
 * Int tier (`npm run test:int`) — real local Postgres.
 */
describe('OAuthTokenService.rotateRefreshToken — real-Postgres single-use CAS (SVC-SEC-112)', () => {
  const DB = 'kf_svc_oauth_rotate_int';
  const conn = {
    type: 'postgres' as const,
    host: process.env.DB_HOST ?? 'localhost',
    port: Number(process.env.DB_PORT ?? 5432),
    username: process.env.DB_USER ?? 'postgres',
    password: process.env.DB_PASSWORD ?? 'postgres',
  };

  let admin: DataSource; // maintenance connection, used only to create/drop the throwaway DB
  let ds: DataSource; // the throwaway DB the service talks to
  let service: OAuthTokenService;
  let audit: { record: jest.Mock<void, [string, Record<string, unknown>]> };

  const CLIENT = 'client_int';
  const USER = '11111111-1111-1111-1111-111111111111';
  const ORG = '22222222-2222-2222-2222-222222222222';
  const SERVER = '33333333-3333-3333-3333-333333333333';
  const RESOURCE = 'https://api.example.test/organizations/x/mcp/y';

  const seedLiveToken = (): Promise<string> => service.mintRefreshToken({ clientId: CLIENT, userId: USER, organizationId: ORG, mcpServerId: SERVER, scopes: ['mcp'], resource: RESOURCE });

  beforeAll(async () => {
    admin = new DataSource({ ...conn, database: 'postgres' });
    await admin.initialize();
    await admin.query(`DROP DATABASE IF EXISTS ${DB}`);
    await admin.query(`CREATE DATABASE ${DB}`);

    // Register the full entity set so TypeORM can build OAuthRefreshToken's
    // ManyToOne relation metadata (client/user/mcpServer). synchronize:false, so
    // NO tables are auto-created — we create only the one table the service touches.
    ds = new DataSource({ ...conn, database: DB, entities: ENTITIES, synchronize: false, extra: { max: 5 } });
    await ds.initialize();
    await ds.query(`CREATE TABLE "oauth_refresh_tokens" (
      "refreshTokenId" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "tokenSha256" varchar(64) NOT NULL,
      "clientId" varchar(80) NOT NULL,
      "userId" uuid NOT NULL,
      "organizationId" uuid NOT NULL,
      "mcpServerId" uuid NOT NULL,
      "scopes" jsonb NOT NULL,
      "resource" text NOT NULL,
      "expiresAt" timestamptz NOT NULL,
      "rotatedFromSha256" varchar(64),
      "consumedAt" timestamptz,
      "createdAt" timestamptz NOT NULL DEFAULT now()
    )`);
    await ds.query(`CREATE UNIQUE INDEX "uq_ort_sha" ON "oauth_refresh_tokens" ("tokenSha256")`);

    audit = { record: jest.fn<void, [string, Record<string, unknown>]>() };
    service = new OAuthTokenService(new JwtService({}), ds.getRepository(OAuthRefreshToken), audit as unknown as OauthAuditService);
  });

  afterAll(async () => {
    if (ds?.isInitialized) await ds.destroy();
    if (admin?.isInitialized) {
      await admin.query(`DROP DATABASE IF EXISTS ${DB}`);
      await admin.destroy();
    }
  });

  beforeEach(async () => {
    audit.record.mockClear();
    await ds.query(`TRUNCATE "oauth_refresh_tokens"`);
  });

  it('two parallel consumes of the same token: EXACTLY ONE wins, the other is rejected with InvalidGrantError (single-use CAS)', async () => {
    const raw = await seedLiveToken();

    // Both fire the soft-consume CAS against the same row. Postgres serializes on
    // the row lock; the `consumedAt IS NULL` guard lets only the first win.
    const results = await Promise.allSettled([service.rotateRefreshToken(raw, CLIENT), service.rotateRefreshToken(raw, CLIENT)]);

    const fulfilled = results.filter((r): r is PromiseFulfilledResult<{ row: OAuthRefreshToken; newRaw: string }> => r.status === 'fulfilled');
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toBeInstanceOf(InvalidGrantError);
    expect(fulfilled[0].value.newRaw).not.toBe(raw);

    // SVC-SEC-135: the losing racer no longer shreds the grant. This NOTE used to
    // read "the losing racer trips reuse-detection + family revocation — the
    // documented, accepted T6 concurrent-double-submit residual"; that acceptance
    // predated SVC-SEC-112 changing the CONSEQUENCE from a harmless single-token
    // invalid_grant to full family revocation plus a false stolen-token alarm.
    // The loser is still rejected (single-use is absolute), but the grant survives:
    // the winner's successor is still the live head, so the client — which holds it
    // from the winning response — keeps working.
    expect(audit.record).not.toHaveBeenCalledWith('oauth.refresh.reuse_detected', expect.anything());
    await expect(service.rotateRefreshToken(fulfilled[0].value.newRaw, CLIENT)).resolves.toHaveProperty('newRaw');
  });

  it('crash between consume and mint ROLLS BACK the consume (one transaction) — no successor-less tombstone, token stays usable, no false reuse alarm', async () => {
    const raw = await seedLiveToken();

    // Simulate a crash/error AFTER the consume UPDATE but during the successor
    // mint, inside the rotation transaction.
    const mintSpy = jest.spyOn(service, 'mintRefreshToken').mockRejectedValueOnce(new Error('boom during mint'));
    await expect(service.rotateRefreshToken(raw, CLIENT)).rejects.toThrow('boom during mint');
    mintSpy.mockRestore();

    // The transaction rolled the consume back: still exactly one row, still
    // un-consumed (consumedAt NULL) — NOT a successor-less tombstone.
    const [{ n, consumed }] = await ds.query<Array<{ n: number; consumed: number }>>(`SELECT count(*)::int AS n, count("consumedAt")::int AS consumed FROM "oauth_refresh_tokens"`);
    expect(n).toBe(1); // no successor was inserted
    expect(consumed).toBe(0); // consumedAt is back to NULL
    expect(audit.record).not.toHaveBeenCalled(); // no false reuse/revocation

    // The client's innocent retry succeeds — the token was never actually spent.
    await expect(service.rotateRefreshToken(raw, CLIENT)).resolves.toHaveProperty('newRaw');
  });

  it('multi-generation reuse is detected against real Postgres: replaying a token rotated two generations ago is rejected and revokes the live chain (SVC-SEC-112)', async () => {
    const raw1 = await seedLiveToken();
    const { newRaw: raw2 } = await service.rotateRefreshToken(raw1, CLIENT); // generation 1
    const { newRaw: raw3 } = await service.rotateRefreshToken(raw2, CLIENT); // generation 2 — raw3 is the live token

    // With the pre-fix hard-DELETE, raw1's row was gone and this replay was an
    // undetectable plain miss. The retained tombstone makes it a detected reuse.
    await expect(service.rotateRefreshToken(raw1, CLIENT)).rejects.toBeInstanceOf(InvalidGrantError);
    expect(audit.record).toHaveBeenCalledWith('oauth.refresh.reuse_detected', expect.objectContaining({ clientId: CLIENT, organizationId: ORG, mcpServerId: SERVER }));

    // The whole chain — including the currently-live raw3 — is revoked.
    await expect(service.rotateRefreshToken(raw3, CLIENT)).rejects.toBeInstanceOf(InvalidGrantError);
    const [{ n }] = await ds.query<Array<{ n: string }>>(`SELECT count(*)::text AS n FROM "oauth_refresh_tokens"`);
    expect(n).toBe('0');
  });

  describe('revoking (svc-072-01)', () => {
    const left = async (): Promise<number> => ds.getRepository(OAuthRefreshToken).count();
    const reuse = (): unknown[] => audit.record.mock.calls.filter(([event]) => event === 'oauth.refresh.reuse_detected');

    it('an old token of the family ends the one that is in use, and tells of the reuse', async () => {
      const t1 = await seedLiveToken();
      const { newRaw: t2 } = await service.rotateRefreshToken(t1, CLIENT);
      await service.rotateRefreshToken(t2, CLIENT);
      await service.revokeRefreshToken(t1, CLIENT);
      expect(await left()).toBe(0);
      expect(reuse()).toHaveLength(1);
    });

    it('the token in use ends the family without an alarm, and another family stays', async () => {
      const { newRaw } = await service.rotateRefreshToken(await seedLiveToken(), CLIENT);
      await service.mintRefreshToken({ clientId: 'client_other', userId: USER, organizationId: ORG, mcpServerId: SERVER, scopes: ['mcp'], resource: RESOURCE });
      await service.revokeRefreshToken(newRaw, 'client_other');
      expect(await left()).toBe(3); // not a token of that client
      await service.revokeRefreshToken(newRaw, CLIENT);
      expect(await left()).toBe(1);
      expect(reuse()).toHaveLength(0);
    });

    it('waits for a rotation in progress and ends its new token as well', async () => {
      const t1 = await seedLiveToken();
      let revoked: Promise<void> | undefined;
      await ds.transaction(async (em) => {
        await em.query(`UPDATE "oauth_refresh_tokens" SET "consumedAt" = now()`);
        revoked = service.revokeRefreshToken(t1, CLIENT);
        await new Promise((r) => setTimeout(r, 300));
        await em.query(
          `INSERT INTO "oauth_refresh_tokens" ("tokenSha256","clientId","userId","organizationId","mcpServerId","scopes","resource","expiresAt","rotatedFromSha256")
          SELECT 'next', "clientId","userId","organizationId","mcpServerId","scopes","resource","expiresAt","tokenSha256" FROM "oauth_refresh_tokens"`,
        );
      });
      await revoked;
      expect(await left()).toBe(0);
    });

    it.each([
      ['revoked', (old: string) => service.revokeRefreshToken(old, CLIENT)],
      ['used again', (old: string) => service.rotateRefreshToken(old, CLIENT).catch(() => undefined)],
    ])('ends the token that is being made from the live one while an old one is %s (svc-961-01)', async (_how, end) => {
      const t1 = await seedLiveToken();
      const { newRaw: t2 } = await service.rotateRefreshToken(t1, CLIENT);
      const { newRaw: t3 } = await service.rotateRefreshToken(t2, CLIENT);

      // The rotation of the live token stops between its two writes until the other request waits for it.
      let goOn!: () => void;
      const mayGoOn = new Promise<void>((r) => (goOn = r));
      const mint = service.mintRefreshToken.bind(service);
      let atMint!: () => void;
      const isAtMint = new Promise<void>((r) => (atMint = r));
      const spy = jest.spyOn(service, 'mintRefreshToken').mockImplementationOnce(async (...args) => {
        atMint();
        await mayGoOn;
        return mint(...args);
      });
      const rotation = service.rotateRefreshToken(t3, CLIENT);
      await isAtMint;
      const ended = end(t1);
      const waiting = async (): Promise<boolean> => (await admin.query<unknown[]>(`SELECT 1 FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock'`, [DB])).length > 0;
      for (let i = 0; i < 100 && !(await waiting()); i++) await new Promise((r) => setTimeout(r, 20));
      expect(await waiting()).toBe(true);
      goOn();
      await Promise.all([rotation, ended]);
      spy.mockRestore();
      expect(await left()).toBe(0);
    });
  });

  it('a naturally-expired (never-consumed) token is a plain miss, NOT a false reuse alarm', async () => {
    const raw = await seedLiveToken();
    // Backdate its expiry so the CAS `expiresAt > now()` guard excludes it while consumedAt stays NULL.
    await ds.query(`UPDATE "oauth_refresh_tokens" SET "expiresAt" = now() - interval '1 second'`);

    await expect(service.rotateRefreshToken(raw, CLIENT)).rejects.toBeInstanceOf(InvalidGrantError);
    expect(audit.record).not.toHaveBeenCalled();
  });
});
