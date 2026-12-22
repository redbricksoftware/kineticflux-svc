/**
 * CHALLENGE-AUDIT-TRAIL — proves the real migration
 * (AddChallengeWebhookDeliveryResultEnumValue1780550000000) makes 'CHALLENGE'
 * round-trip through a real Postgres `webhook_deliveries_result_enum` column,
 * against an isolated scratch Postgres testcontainer rather than the shared
 * dev/test DB.
 *
 * The schema is created manually as InitialSchema originally shipped it
 * (WITHOUT 'CHALLENGE') — mirroring the testcontainer pattern
 * flowRunVertexResult.upsertWithCost.int-spec.ts uses — so the migration's
 * `up()` is exercised against a pre-migration enum, exactly as it runs in
 * production against an existing deployment. The migration CLASS itself is
 * imported and invoked (not a hand-copied SQL string), so a drift between the
 * migration file and this test would fail the drift, not pass around it.
 */
import { GenericContainer, StartedTestContainer, Wait } from 'testcontainers';
import { DataSource } from 'typeorm';
import { AddChallengeWebhookDeliveryResultEnumValue1780550000000 } from './1780550000000-AddChallengeWebhookDeliveryResultEnumValue.js';

// The pre-migration enum, exactly as InitialSchema defines it (minus CHALLENGE).
const CREATE_SCHEMA_SQL = `
  DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'webhook_deliveries_result_enum') THEN
      CREATE TYPE "public"."webhook_deliveries_result_enum" AS ENUM (
        'ACCEPTED','SIGNATURE_INVALID','REPLAY_WINDOW_EXPIRED','PAYLOAD_TOO_LARGE',
        'TRIGGER_DISABLED','NOT_FOUND','BAD_REQUEST','ERROR','FLOW_DELETED','TRIGGER_UNPUBLISHED'
      );
    END IF;
  END $$;

  CREATE TABLE IF NOT EXISTS "webhook_deliveries_probe" (
    "id"     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    "result" "public"."webhook_deliveries_result_enum" NOT NULL
  );
`;

let container: StartedTestContainer;
let ds: DataSource;

beforeAll(async () => {
  container = await new GenericContainer('postgres:16-alpine')
    .withExposedPorts(5432)
    .withEnvironment({ POSTGRES_DB: 'kf_test', POSTGRES_USER: 'postgres', POSTGRES_PASSWORD: 'password' })
    .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2).withStartupTimeout(60_000))
    .start();

  ds = new DataSource({
    type: 'postgres',
    host: container.getHost(),
    port: container.getMappedPort(5432),
    username: 'postgres',
    password: 'password',
    database: 'kf_test',
    entities: [],
    logging: false,
  });
  await ds.initialize();
  // gen_random_uuid() lives in pgcrypto on postgres:16-alpine's default install.
  await ds.query(`CREATE EXTENSION IF NOT EXISTS pgcrypto`);
  await ds.query(CREATE_SCHEMA_SQL);
}, 120_000);

afterAll(async () => {
  if (ds?.isInitialized) await ds.destroy();
  await container?.stop();
});

describe('AddChallengeWebhookDeliveryResultEnumValue1780550000000', () => {
  it('rejects CHALLENGE before the migration runs — proves the fixture starts pre-migration', async () => {
    await expect(ds.query(`INSERT INTO "webhook_deliveries_probe" ("result") VALUES ('CHALLENGE')`)).rejects.toThrow(/invalid input value for enum/);
  });

  it('adds CHALLENGE to the enum, and a row carrying it round-trips through a real Postgres column', async () => {
    const migration = new AddChallengeWebhookDeliveryResultEnumValue1780550000000();
    const queryRunner = ds.createQueryRunner();
    try {
      await migration.up(queryRunner);
    } finally {
      await queryRunner.release();
    }

    await ds.query(`INSERT INTO "webhook_deliveries_probe" ("result") VALUES ('CHALLENGE')`);
    const rows = await ds.query<Array<{ result: string }>>(`SELECT "result" FROM "webhook_deliveries_probe" WHERE "result" = 'CHALLENGE'`);
    expect(rows).toHaveLength(1);
    expect(rows[0].result).toBe('CHALLENGE');

    // Every pre-existing member still round-trips too — an ADD VALUE must never
    // disturb the members already in the type.
    await ds.query(`INSERT INTO "webhook_deliveries_probe" ("result") VALUES ('ACCEPTED')`);
    const acceptedRows = await ds.query<Array<{ result: string }>>(`SELECT "result" FROM "webhook_deliveries_probe" WHERE "result" = 'ACCEPTED'`);
    expect(acceptedRows).toHaveLength(1);
  });

  it('ADD VALUE IF NOT EXISTS is idempotent — running the migration twice does not throw', async () => {
    const migration = new AddChallengeWebhookDeliveryResultEnumValue1780550000000();
    const queryRunner = ds.createQueryRunner();
    try {
      await expect(migration.up(queryRunner)).resolves.not.toThrow();
    } finally {
      await queryRunner.release();
    }
  });

  it('down() is an intentional no-op — enum value removal is unsafe in Postgres', async () => {
    const migration = new AddChallengeWebhookDeliveryResultEnumValue1780550000000();
    await expect(migration.down()).resolves.toBeUndefined();

    // CHALLENGE is still there and still usable — down() did not attempt to
    // (and cannot safely) remove it.
    await ds.query(`INSERT INTO "webhook_deliveries_probe" ("result") VALUES ('CHALLENGE')`);
    const rows = await ds.query<Array<{ result: string }>>(`SELECT "result" FROM "webhook_deliveries_probe" WHERE "result" = 'CHALLENGE'`);
    expect(rows.length).toBeGreaterThan(0);
  });
});
