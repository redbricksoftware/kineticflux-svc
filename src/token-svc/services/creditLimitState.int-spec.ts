import { randomUUID } from 'node:crypto';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { DataSource } from 'typeorm';
import { CreateRefusedFlowComputeAndCreditLimitStates1781540000000 } from '../../migrations/1781540000000-CreateRefusedFlowComputeAndCreditLimitStates.js';
import { CreditLimitState } from '../entities/creditLimitState.entity.js';
import { CreditLimitStateService } from './creditLimitState.service.js';
import type { TokenSvcClientService } from './token-svc-client.service.js';

let container: StartedTestContainer;
let ds: DataSource;
const migration = new CreateRefusedFlowComputeAndCreditLimitStates1781540000000();

beforeAll(async () => {
  container = await new GenericContainer('postgres:18-alpine')
    .withExposedPorts(5432)
    .withEnvironment({ POSTGRES_DB: 'kf', POSTGRES_USER: 'kf', POSTGRES_PASSWORD: 'kf' })
    .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2).withStartupTimeout(60_000))
    .start();
  ds = await new DataSource({ type: 'postgres', host: container.getHost(), port: container.getMappedPort(5432), username: 'kf', password: 'kf', database: 'kf', entities: [CreditLimitState] }).initialize();
  await ds.query(`CREATE TABLE "organizations" ("organizationId" uuid PRIMARY KEY)`);
  await ds.query(`CREATE TABLE "unsent_usage" ("body" jsonb NOT NULL)`);
  await ds.query(`CREATE TABLE "token_webhook_configs" ("organizationId" uuid PRIMARY KEY, "tokenSvcOrgId" text)`);
  await ds.query(`INSERT INTO "token_webhook_configs" VALUES (gen_random_uuid(), 'known to the private service')`);
  await ds.query(`INSERT INTO "unsent_usage" VALUES ('{"providerSource": "BYO"}'), ('{"payer": {"source": "BYO"}}')`);
  await ds.transaction((em) => migration.up(em.queryRunner!));
}, 120_000);
afterAll(async () => {
  if (ds?.isInitialized) await ds.destroy();
  await container?.stop();
});

/** A server that has just started. */
const server = () => new CreditLimitStateService(ds.getRepository(CreditLimitState), {} as TokenSvcClientService);
const newOrganization = async () => {
  const id = randomUUID();
  await ds.query(`INSERT INTO "organizations" VALUES ($1)`, [id]);
  return id;
};

describe('what svc last knew of the credit limits', () => {
  it('is known after a restart and to other servers', async () => {
    const org = await newOrganization();
    expect(await server().areOff(org)).toBe(false);
    await server().remember(org, false);
    expect(await server().areOff(org)).toBe(true);
    await server().remember(org, true);
    expect(await server().areOff(org)).toBe(false);
  });

  it('is the answer to the latest question, whichever server writes last', async () => {
    const org = await newOrganization();
    await server().remember(org, false, new Date(1_000));
    await server().remember(org, true, new Date(3_000));
    await server().remember(org, false, new Date(2_000));
    expect(await server().areOff(org)).toBe(false);
  });

  it('is written only when it changes', async () => {
    const org = await newOrganization();
    const at = async () => (await ds.getRepository(CreditLimitState).findOneByOrFail({ organizationId: org })).changedAt.getTime();
    await server().remember(org, false, new Date(1_000));
    await server().remember(org, false, new Date(2_000));
    expect(await at()).toBe(1_000);
  });

  it('goes with the organization, and one that svc does not have is no error', async () => {
    const org = await newOrganization();
    await server().remember(org, false);
    await ds.query(`DELETE FROM "organizations" WHERE "organizationId" = $1`, [org]);
    expect(await ds.getRepository(CreditLimitState).count({ where: { organizationId: org } })).toBe(0);
    await expect(server().remember(org, false)).resolves.toBeUndefined();
  });
});

it('the migration drops usage that does not say who paid, has every organization set up again, and can run twice and back', async () => {
  // So that TokenSvcProvisioningScheduler creates it at the public token service, which starts empty.
  expect(await ds.query(`SELECT "tokenSvcOrgId" FROM "token_webhook_configs"`)).toEqual([{ tokenSvcOrgId: null }]);
  expect(await ds.query(`SELECT "body" FROM "unsent_usage"`)).toEqual([{ body: { payer: { source: 'BYO' } } }]);
  await ds.transaction((em) => migration.up(em.queryRunner!));
  await ds.transaction((em) => migration.down(em.queryRunner!));
  await ds.transaction((em) => migration.up(em.queryRunner!));
});
