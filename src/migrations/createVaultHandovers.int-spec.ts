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
    await ds.query(`CREATE TABLE "organization_vaults" ("organizationId" uuid, "kekVersion" int, "canaryCiphertext" text, "pendingKekVersion" int, "pendingCanaryCiphertext" text)`);
    await ds.query(`CREATE TABLE "secret_refs" ("secretRefId" uuid DEFAULT gen_random_uuid(), "organizationId" uuid, "vaultPath" text, "wrappedDek" text, "kekVersion" int, "migrationState" text)`);
  });
  afterEach(() => inTransaction('down'));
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
});
