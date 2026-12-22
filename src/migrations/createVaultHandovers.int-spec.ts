/**
 * Runs the real migration on a scratch Postgres while an earlier version of svc
 * is changing the key of an organization (svc-919-03).
 */
import { randomUUID } from 'node:crypto';
import { GenericContainer, StartedTestContainer, Wait } from 'testcontainers';
import { DataSource } from 'typeorm';
import { computeAdvisoryLockKey } from '../orgVault/utils/advisoryLock.util.js';
import { CreateVaultHandoversAndSecretValuePurges1781290000000 } from './1781290000000-CreateVaultHandoversAndSecretValuePurges.js';

describe('CreateVaultHandoversAndSecretValuePurges1781290000000 (real Postgres)', () => {
  let container: StartedTestContainer;
  let ds: DataSource;
  const migration = new CreateVaultHandoversAndSecretValuePurges1781290000000();
  const inTransaction = (run: 'up' | 'down') => ds.transaction((em) => migration[run](em.queryRunner!));

  beforeAll(async () => {
    container = await new GenericContainer('postgres:18-alpine')
      .withEnvironment({ POSTGRES_USER: 'kf', POSTGRES_PASSWORD: 'kf', POSTGRES_DB: 'mig_test' })
      .withExposedPorts(5432)
      // The image starts Postgres twice; only the second start keeps running.
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2).withStartupTimeout(60_000))
      .start();
    ds = await new DataSource({ type: 'postgres', host: container.getHost(), port: container.getMappedPort(5432), username: 'kf', password: 'kf', database: 'mig_test' }).initialize();
    await ds.query(`CREATE TABLE "organizations" ("organizationId" uuid PRIMARY KEY)`);
    await ds.query(`CREATE TABLE "organization_vaults" ("organizationId" uuid, "kekVersion" int, "canaryCiphertext" text, "pendingKekVersion" int, "pendingCanaryCiphertext" text, "status" text NOT NULL DEFAULT 'ACTIVE')`);
    await ds.query(`CREATE TABLE "secret_refs" ("secretRefId" uuid DEFAULT gen_random_uuid(), "organizationId" uuid, "vaultPath" text, "wrappedDek" text, "kekVersion" int, "migrationState" text)`);
  });
  const clean = () => ds.query(`TRUNCATE "organizations", "organization_vaults", "secret_refs", "organization_vault_handovers", "organization_vault_kek_retirements", "secret_value_purges"`);
  afterEach(async () => {
    await clean();
    await inTransaction('down');
  });
  afterAll(async () => {
    if (ds?.isInitialized) await ds.destroy();
    await container?.stop();
  });

  /** An organization whose key an earlier svc is changing from version 1 to 2. */
  async function changing(): Promise<string> {
    const orgId = randomUUID();
    await ds.query(`INSERT INTO "organizations" VALUES ($1)`, [orgId]);
    await ds.query(`INSERT INTO "organization_vaults" VALUES ($1, 1, 'old', 2, 'new')`, [orgId]);
    for (const path of ['a', 'b']) await ds.query(`INSERT INTO "secret_refs" ("organizationId", "vaultPath", "kekVersion", "migrationState") VALUES ($1, $2, 1, 'PHASE2')`, [orgId, path]);
    return orgId;
  }
  const rewrap = (orgId: string, path: string) => ds.query(`UPDATE "secret_refs" SET "kekVersion" = 2 WHERE "organizationId" = $1 AND "vaultPath" = $2`, [orgId, path]);
  const finalize = (orgId: string) => ds.query(`UPDATE "organization_vaults" SET "kekVersion" = 2, "canaryCiphertext" = 'new', "pendingKekVersion" = NULL, "pendingCanaryCiphertext" = NULL WHERE "organizationId" = $1`, [orgId]);

  it('lets a change that is running come to its end, and refuses the next', async () => {
    const orgId = await changing();
    const session = ds.createQueryRunner();
    const key = computeAdvisoryLockKey(orgId, 'rotation');
    await session.query('SELECT pg_advisory_lock($1)', [key]);
    await rewrap(orgId, 'a');
    let done = false;
    const up = inTransaction('up').then(() => (done = true));
    for (let waiting = false; !waiting;) waiting = (await ds.query<unknown[]>(`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`)).length > 0;
    await rewrap(orgId, 'b');
    await finalize(orgId);
    expect(done).toBe(false);
    await session.query('SELECT pg_advisory_unlock($1)', [key]);
    await session.release();
    await up;
    await expect(ds.query(`UPDATE "organization_vaults" SET "pendingKekVersion" = 3, "pendingCanaryCiphertext" = 'newer' WHERE "organizationId" = $1`, [orgId])).rejects.toThrow(/VAULT_KEY_CHANGE_REFUSED/);
  });

  it('does not wait for a change that nobody is working on, and refuses the rest of it', async () => {
    const orgId = await changing();
    await inTransaction('up');
    await expect(rewrap(orgId, 'a')).rejects.toThrow(/VAULT_KEY_CHANGE_REFUSED/);
    await expect(finalize(orgId)).rejects.toThrow(/VAULT_KEY_CHANGE_REFUSED/);
  });

  it('is not reverted while a key change is half done, or while something waits to be destroyed (svc-921-04)', async () => {
    const orgId = await changing();
    await inTransaction('up');
    const kept = () => ds.query<Array<{ n: string | null }>>(`SELECT to_regclass('organization_vault_handovers') AS "n"`);

    await expect(inTransaction('down')).rejects.toThrow(/1 organization vault\(s\) are in the middle of a key change/);
    await ds.query(`UPDATE "organization_vaults" SET "pendingKekVersion" = NULL, "pendingCanaryCiphertext" = NULL`);

    await ds.query(`INSERT INTO "secret_value_purges" ("vaultPath", "organizationId", "destroyAfter") VALUES ('orgs/x/y', $1, now() + interval '7 days')`, [orgId]);
    await expect(inTransaction('down')).rejects.toThrow(/1 old secret value\(s\) and 0 old key version\(s\)/);
    await ds.query(`DELETE FROM "secret_value_purges"`);

    await ds.query(`INSERT INTO "organization_vault_kek_retirements" ("organizationId", "kekVersion", "destroyAfter") VALUES ($1, 2, now())`, [orgId]);
    await expect(inTransaction('down')).rejects.toThrow(/0 old secret value\(s\) and 1 old key version\(s\)/);
    expect(await kept()).toEqual([{ n: 'organization_vault_handovers' }]);

    // The old keys of a STRANDED vault are gone with its key, and nobody will ever check them.
    await ds.query(`UPDATE "organization_vaults" SET "status" = 'STRANDED'`);
    await inTransaction('down');
    expect(await kept()).toEqual([{ n: null }]);
    await inTransaction('up'); // afterEach takes it back
  });

  it('gives way to a transaction that already uses the tables, without a deadlock (svc-921-06)', async () => {
    const orgId = await changing();
    await ds.query(`UPDATE "organization_vaults" SET "pendingKekVersion" = NULL, "pendingCanaryCiphertext" = NULL`);
    const app = ds.createQueryRunner();
    await app.startTransaction();
    // What a key change does: it reads the vault, and writes to the secrets and the vault later.
    await app.query(`SELECT 1 FROM "organization_vaults" WHERE "organizationId" = $1 FOR UPDATE`, [orgId]);
    await app.query(`SELECT 1 FROM "secret_refs" WHERE "organizationId" = $1`, [orgId]);
    let done = false;
    const up = inTransaction('up').then(() => (done = true));
    const waiting = `SELECT 1 FROM pg_locks WHERE locktype = 'relation' AND NOT granted AND mode = 'AccessExclusiveLock'`;
    while ((await ds.query<unknown[]>(waiting)).length === 0);
    await app.query(`UPDATE "secret_refs" SET "wrappedDek" = 'x' WHERE "organizationId" = $1`, [orgId]);
    await app.query(`UPDATE "organization_vaults" SET "canaryCiphertext" = 'old' WHERE "organizationId" = $1`, [orgId]);
    expect(done).toBe(false);
    await app.commitTransaction();
    await app.release();
    await up;
    expect(await ds.query(`SELECT "wrappedDek", "valueVersion" FROM "secret_refs" WHERE "organizationId" = $1 LIMIT 1`, [orgId])).toEqual([{ wrappedDek: 'x', valueVersion: 0 }]);
  });
});
