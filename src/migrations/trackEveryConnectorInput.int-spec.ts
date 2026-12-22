import { GenericContainer, StartedTestContainer, Wait } from 'testcontainers';
import { DataSource } from 'typeorm';
import { TrackEveryConnectorInput1781310000000 } from './1781310000000-TrackEveryConnectorInput.js';

/** svc-049-01: which rows the migration adds. Runs the real migration on a scratch Postgres. */
describe('TrackEveryConnectorInput1781310000000', () => {
  const id = (n: number) => `00000000-0000-0000-0000-00000000000${n}`;
  const [ORG, OTHER_ORG, FLOW, VERSION, ODD_VERSION] = [id(1), id(2), id(3), id(4), id(5)];
  const [MAIL, OPENAI, POSTGRES, FOREIGN] = ['a', 'b', 'c', 'd'].map((c) => c.repeat(8) + '-0000-0000-0000-000000000000');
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
      CREATE TABLE connector_instances ("connectorInstanceId" uuid PRIMARY KEY, "organizationId" uuid NOT NULL);
      CREATE TABLE flow_versions ("flowVersionId" uuid PRIMARY KEY, "flowId" uuid NOT NULL, "organizationId" uuid NOT NULL, data jsonb NOT NULL);
      CREATE TABLE connector_instance_usages ("connectorInstanceUsageId" uuid PRIMARY KEY DEFAULT uuidv7(), "organizationId" uuid NOT NULL, "connectorInstanceId" uuid NOT NULL,
        "flowId" uuid NOT NULL, "flowVersionId" uuid NOT NULL, "vertexId" text NOT NULL, "vertexName" text NOT NULL);
      CREATE UNIQUE INDEX "UQ_connector_instance_usages_version_vertex" ON connector_instance_usages ("flowVersionId", "vertexId");
      INSERT INTO connector_instances VALUES ('${MAIL}', '${ORG}'), ('${OPENAI}', '${ORG}'), ('${POSTGRES}', '${ORG}'), ('${FOREIGN}', '${OTHER_ORG}');
      INSERT INTO connector_instance_usages ("organizationId", "connectorInstanceId", "flowId", "flowVersionId", "vertexId", "vertexName") VALUES ('${ORG}', '${MAIL}', '${FLOW}', '${VERSION}', 'mail', 'Mail');
    `);
    const nodes = [
      { id: 'mail', data: { label: 'Mail', connectorInstanceId: MAIL } },
      { id: 'rag', data: { label: ' ', embeddingOpenaiCredential: OPENAI.toUpperCase(), vectorStorePostgresConnection: POSTGRES } },
      { id: 'other', data: { postgresConnection: FOREIGN, text: 'no id', nested: { postgresConnection: POSTGRES } } },
      { id: 'empty' },
      {},
    ];
    const insert = `INSERT INTO flow_versions VALUES ($1, '${FLOW}', '${ORG}', $2)`;
    await ds.query(insert, [VERSION, { nodes }]);
    await ds.query(insert, [ODD_VERSION, { nodes: null }]);
  }, 180_000);

  afterAll(async () => {
    if (ds?.isInitialized) await ds.destroy();
    await container?.stop();
  });

  it('adds a row for each connection that was not recorded, and undoes itself', async () => {
    const migration = new TrackEveryConnectorInput1781310000000();
    const queryRunner = ds.createQueryRunner();
    const rows = () => ds.query(`SELECT "vertexId" v, "vertexName" n, "connectorInstanceId" i FROM connector_instance_usages ORDER BY 1, 3`);
    try {
      await migration.up(queryRunner);
      expect(await rows()).toEqual([
        { v: 'mail', n: 'Mail', i: MAIL },
        { v: 'rag', n: 'rag', i: OPENAI },
        { v: 'rag', n: 'rag', i: POSTGRES },
      ]);
      await migration.down(queryRunner);
      expect(await rows()).toHaveLength(2);
    } finally {
      await queryRunner.release();
    }
  });
});
