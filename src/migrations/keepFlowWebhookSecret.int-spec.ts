import { config as loadEnv } from 'dotenv';
loadEnv();

import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { Flow, Organization, OrganizationVault, SecretAccessLog, SecretRef } from '@kineticflux/shared-dto';
import { DataSource } from 'typeorm';
import { migrateDatabase } from '../../test/helpers/migrateDatabase.js';
import { runMigrations } from '../db/runMigrations.js';
import { ENTITIES } from '../entities.js';
import { FlowRetentionService } from '../flows/services/flowRetention.service.js';
import { SecretRefService } from '../secretRefs/services/secretRef.service.js';
import { KeepFlowWebhookSecret1781530000000 } from './1781530000000-KeepFlowWebhookSecret.js';

const URL = 'https://hooks.example.invalid/T0k3n';

/** svc-122-05: no deletion takes the secret from a flow and leaves the address. In a database of its own. */
describe('the secret of a webhook stays as long as its flow has it (real DB)', () => {
  const database = `kfsvc_hook_${randomUUID().replace(/-/g, '')}`.slice(0, 60);
  const at = { type: 'postgres', host: process.env.DB_HOST, port: Number(process.env.DB_PORT ?? 5432), username: process.env.DB_USER, password: process.env.DB_PASSWORD } as const;
  let adminDs: DataSource;
  let ds: DataSource;
  let organizationId: string;

  const one = async <T>(sql: string, values: unknown[] = []): Promise<T> => (await ds.query<Array<{ x: T }>>(sql, values))[0]?.x;
  const newOrganization = () => one<string>(`INSERT INTO organizations (name, slug) VALUES ('hooks', $1) RETURNING "organizationId" AS x`, [randomUUID()]);
  const newSecret = (org = organizationId) => one<string>(`INSERT INTO secret_refs ("organizationId", name, kind, "vaultPath") VALUES ($1, $2, enum_first(NULL::secret_kind_enum), $2) RETURNING "secretRefId" AS x`, [org, randomUUID()]);
  const newFlow = (secret: string | null, deletedDate: string | null = null, org = organizationId) =>
    one<string>(`INSERT INTO flows ("organizationId", name, "webhookUrl", "webhookSecretRefId", "deletedDate") VALUES ($1, 'hooks', $2, $3, $4) RETURNING "flowId" AS x`, [org, URL, secret, deletedDate]);
  const webhookOf = async (flowId: string) => {
    const [row] = await ds.query<Array<{ url: string | null; secret: string | null }>>(`SELECT "webhookUrl" AS url, "webhookSecretRefId" AS secret FROM flows WHERE "flowId" = $1`, [flowId]);
    return row && [row.url, row.secret];
  };
  /** A version of the flow has the secret in a step, so the row of the secret stays, inactive. */
  const useInStep = async (secret: string, flowId: string) => {
    const user = await one<string>(`INSERT INTO users ("emailOrUserName", name) VALUES ($1, 'hooks') RETURNING "userId" AS x`, [`${randomUUID()}@example.invalid`]);
    const version = await one<string>(`INSERT INTO flow_versions ("organizationId", "flowId", "versionNumber", data, "createdByUserId") VALUES ($1, $2, 1, '{}', $3) RETURNING "flowVersionId" AS x`, [organizationId, flowId, user]);
    await ds.query(`INSERT INTO flow_secret_bindings ("organizationId", "flowId", "flowVersionId", "secretRefId", "nodeId", "fieldPath") VALUES ($1, $2, $3, $4, $5, 'token')`, [organizationId, flowId, version, secret, randomUUID()]);
  };
  const isActive = (secret: string) => one<boolean>(`SELECT "isActive" AS x FROM secret_refs WHERE "secretRefId" = $1`, [secret]);
  const exists = async (secret: string) => (await one<number>(`SELECT count(*)::int AS x FROM secret_refs WHERE "secretRefId" = $1`, [secret])) === 1;
  const remove = (secret: string) => ds.query(`DELETE FROM secret_refs WHERE "secretRefId" = $1`, [secret]);

  beforeAll(async () => {
    adminDs = await new DataSource({ ...at, database: 'postgres' }).initialize();
    await adminDs.query(`CREATE DATABASE "${database}"`);
    await migrateDatabase({ DB_NAME: database });
    ds = await new DataSource({ ...at, database, entities: ENTITIES, migrations: [KeepFlowWebhookSecret1781530000000] }).initialize();
    organizationId = await newOrganization();
  }, 180_000);
  afterAll(async () => {
    await ds?.destroy();
    await adminDs?.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
    await adminDs?.destroy();
  }, 60_000);

  it('leaves the flows that have an address and no secret, and says how many', async () => {
    const queryRunner = ds.createQueryRunner();
    await new KeepFlowWebhookSecret1781530000000().down(queryRunner);
    await queryRunner.release();
    await ds.query(`DELETE FROM migrations WHERE name = 'KeepFlowWebhookSecret1781530000000'`);
    // As it was: the deletion takes only the secret.
    const [secret, kept] = [await newSecret(), await newSecret()];
    const [before, never, whole] = [await newFlow(secret), await newFlow(null), await newFlow(kept)];
    await remove(secret);
    expect(await webhookOf(before)).toEqual([URL, null]);
    const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);

    expect(await runMigrations(ds)).toBe(1);

    expect(log.mock.calls.map(([text]) => String(text))).toContain('2 flows have a webhook without a secret. They stay as they are: their messages are not signed.');
    log.mockRestore();
    expect(await Promise.all([before, never, whole].map(webhookOf))).toEqual([
      [URL, null],
      [URL, null],
      [URL, kept],
    ]);
    await expect(remove(kept)).rejects.toMatchObject({ code: '23503', constraint: 'flows_webhook_secret_ref_id_fkey' });
  });

  it('an organization that is closed keeps both, for nothing of it is deleted', async () => {
    const org = await newOrganization();
    const secret = await newSecret(org);
    const flowId = await newFlow(secret, null, org);
    await ds.getRepository(Organization).softDelete({ organizationId: org });
    expect(await webhookOf(flowId)).toEqual([URL, secret]);
    // Neither can its row go for good before they do.
    await expect(ds.query(`DELETE FROM organizations WHERE "organizationId" = $1`, [org])).rejects.toMatchObject({ code: '23503' });
  });

  it.each([
    ['flows', 'secret_refs'],
    ['secret_refs', 'flows'],
  ])('one statement can delete both, %s before %s', async (first, second) => {
    const org = await newOrganization();
    const secret = await newSecret(org);
    const flows = [await newFlow(secret, null, org), await newFlow(secret, '2026-01-01', org)];
    await ds.query(`WITH first AS (DELETE FROM ${first} WHERE "organizationId" = $1) DELETE FROM ${second} WHERE "organizationId" = $1`, [org]);
    expect(await exists(secret)).toBe(false);
    expect(await Promise.all(flows.map(webhookOf))).toEqual([undefined, undefined]);
  });

  it('the clean-up of deleted flows takes the flow and leaves the secret', async () => {
    const secret = await newSecret();
    const flowId = await newFlow(secret, '2026-01-01');
    const flows = ds.getRepository(Flow);
    await new FlowRetentionService(flows, flows, { emit: jest.fn() } as never, {} as never).hardDeleteExpired();
    expect(await webhookOf(flowId)).toBeUndefined();
    expect(await exists(secret)).toBe(true);
    await remove(secret);
  });

  describe('when somebody deletes the secret', () => {
    const service = (dataSource = ds) =>
      new SecretRefService(
        ds.getRepository(SecretRef),
        ds.getRepository(SecretRef),
        ds.getRepository(OrganizationVault),
        ds.getRepository(SecretAccessLog),
        {} as never,
        { sendMessage: jest.fn() } as never,
        {} as never,
        { invalidate: jest.fn() } as never,
        dataSource,
        {} as never,
        {} as never,
        { discard: jest.fn() } as never,
      );

    it('a live flow keeps it, and a deleted one loses the address too', async () => {
      const secret = await newSecret();
      const [live, deleted] = [await newFlow(secret), await newFlow(secret, '2026-01-01')];
      await expect(service().softDelete(organizationId, secret, randomUUID())).rejects.toMatchObject({ response: { code: 'SECRET_IN_USE' } });
      expect(await Promise.all([live, deleted].map(webhookOf))).toEqual([
        [URL, secret],
        [URL, secret],
      ]);
      await ds.query(`UPDATE flows SET "deletedDate" = now() WHERE "flowId" = $1`, [live]);
      expect(await service().softDelete(organizationId, secret, randomUUID())).toEqual({ hardDeleted: true });
      expect(await Promise.all([live, deleted].map(webhookOf))).toEqual([
        [null, null],
        [null, null],
      ]);
    });

    it('a deleted flow loses the address too when a step of a version has the secret', async () => {
      const secret = await newSecret();
      const flowId = await newFlow(secret, '2026-01-01');
      await useInStep(secret, flowId);
      expect(await service().softDelete(organizationId, secret, randomUUID())).toEqual({ hardDeleted: false });
      expect(await isActive(secret)).toBe(false);
      await ds.getRepository(Flow).restore({ flowId, organizationId });
      expect(await webhookOf(flowId)).toEqual([null, null]);
    });

    it.each([
      ['UPDATE "triggers"', false],
      ['UPDATE "flows"', false],
      ['UPDATE "triggers"', true],
      ['UPDATE "flows"', true],
    ])('a flow that is restored just before %s keeps both, and the deletion is refused (a step has the secret: %s)', async (statement, inStep) => {
      const secret = await newSecret();
      const flowId = await newFlow(secret, '2026-01-01');
      if (inStep) await useInStep(secret, flowId);
      const restoring = {
        transaction: (work: (m: unknown) => Promise<unknown>) =>
          ds.transaction((m) => {
            const query = m.query.bind(m);
            m.query = (async (sql: string, values: unknown[]) => {
              if (sql.startsWith(statement)) await ds.query(`UPDATE flows SET "deletedDate" = NULL WHERE "flowId" = $1`, [flowId]);
              return query(sql, values);
            }) as typeof m.query;
            return work(m);
          }),
      } as unknown as DataSource;
      await expect(service(restoring).softDelete(organizationId, secret, randomUUID())).rejects.toMatchObject({ response: { code: 'SECRET_IN_USE' } });
      expect(await webhookOf(flowId)).toEqual([URL, secret]);
      expect(await isActive(secret)).toBe(true);
    });
  });
});
