import { GenericContainer, StartedTestContainer, Wait } from 'testcontainers';
import { DataSource } from 'typeorm';
import { AddSecretRefsMadeFor1781370000000 } from './1781370000000-AddSecretRefsMadeFor.js';

/** svc-951-01, 02, 03: what the migration says existing secrets were made for, and those of an earlier svc. Runs the real migration on a scratch Postgres. */
describe('AddSecretRefsMadeFor1781370000000', () => {
  const ORG = '00000000-0000-0000-0000-000000000001';
  let container: StartedTestContainer;
  let ds: DataSource;

  beforeAll(async () => {
    container = await new GenericContainer('postgres:18-alpine')
      .withExposedPorts(5432)
      .withEnvironment({ POSTGRES_PASSWORD: 'password' })
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2).withStartupTimeout(60_000))
      .start();
    ds = await new DataSource({ type: 'postgres', host: container.getHost(), port: container.getMappedPort(5432), username: 'postgres', password: 'password', database: 'postgres' }).initialize();
    await ds.query(`
      CREATE TABLE secret_refs ("secretRefId" uuid PRIMARY KEY DEFAULT uuidv7(), "organizationId" uuid NOT NULL DEFAULT '${ORG}', name text NOT NULL, kind text NOT NULL DEFAULT 'GENERIC', "isActive" boolean NOT NULL DEFAULT true);
      CREATE TABLE connector_instances ("organizationId" uuid NOT NULL DEFAULT '${ORG}', "secretRefId" uuid, metadata jsonb);
    `);
  }, 180_000);

  afterAll(async () => {
    if (ds?.isInitialized) await ds.destroy();
    await container?.stop();
  });

  const add = async (name: string, kind = 'GENERIC', isActive = true) =>
    (await ds.query<Array<{ secretRefId: string }>>(`INSERT INTO secret_refs (name, kind, "isActive") VALUES ($1, $2, $3) RETURNING "secretRefId"`, [name, kind, isActive]))[0].secretRefId;
  const connect = (secretRefId: string, metadata: object | null) => ds.query(`INSERT INTO connector_instances ("secretRefId", metadata) VALUES ($1, $2)`, [secretRefId, metadata]);
  const madeFor = async () => Object.fromEntries((await ds.query<Array<{ name: string; madeFor: string | null }>>(`SELECT name, "madeFor" FROM secret_refs`)).map((r) => [r.name, r.madeFor]));

  it('marks what svc made, leaves what people made, and undoes itself', async () => {
    for (const name of [
      'connector-instance:a',
      '__assist_user_key__a',
      '__assist_org_key__a',
      'token-svc/alert-webhook-secret/a',
      'Zendesk OAuth — acme',
      'Intercom OAuth',
      'QuickBooks Online — 1',
      'Monday.com OAuth — 1',
      'KF_VAR_a_1',
      'Stripe OAuth — mine',
      'My Slack OAuth — x',
    ])
      await add(name);
    await add('Slack OAuth — replaced (T1)', 'GENERIC', false);
    await add('Slack OAuth — Production', 'API_KEY');
    await connect(await add('named otherwise'), { oauthAccountId: 'T1' });
    await connect(await add('credentials changed by hand'), { oauthAccountId: null });
    await connect(await add('own, used by a connection'), null);

    const migration = new AddSecretRefsMadeFor1781370000000();
    const queryRunner = ds.createQueryRunner();
    try {
      await migration.up(queryRunner);
      expect(await madeFor()).toEqual({
        'connector-instance:a': 'CONNECTION',
        __assist_user_key__a: 'ASSIST_USER',
        __assist_org_key__a: 'ASSIST_ORG',
        'token-svc/alert-webhook-secret/a': 'BILLING',
        'Zendesk OAuth — acme': 'OAUTH',
        'Intercom OAuth': 'OAUTH',
        'QuickBooks Online — 1': 'OAUTH',
        'Monday.com OAuth — 1': 'OAUTH',
        'Slack OAuth — replaced (T1)': 'OAUTH',
        'named otherwise': 'OAUTH',
        KF_VAR_a_1: null,
        'Stripe OAuth — mine': null,
        'My Slack OAuth — x': null,
        'Slack OAuth — Production': null,
        'credentials changed by hand': null,
        'own, used by a connection': null,
      });

      // An earlier svc, which does not know the column.
      await add('connector-instance:later');
      await add('own later');
      await connect(await add('Notion OAuth — later'), { oauthAccountId: 'N1' });
      expect(await madeFor()).toMatchObject({ 'connector-instance:later': 'CONNECTION', 'own later': null, 'Notion OAuth — later': 'OAUTH' });

      await migration.down(queryRunner);
      await expect(madeFor()).rejects.toThrow(/madeFor/);
      await add('connector-instance:after');
      await connect(await add('after'), { oauthAccountId: 'N2' });
    } finally {
      await queryRunner.release();
    }
  });
});
