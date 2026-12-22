import { GenericContainer, StartedTestContainer, Wait } from 'testcontainers';
import { DataSource } from 'typeorm';
import { CreateOrganizationFirstOwnerClaims1781250000000 } from './1781250000000-CreateOrganizationFirstOwnerClaims.js';

/**
 * Which existing organizations may still be given a first owner by platform
 * staff (svc-073-05): only those that show no sign of ever having had an
 * administrator. Runs the real migration on a scratch Postgres.
 */
describe('CreateOrganizationFirstOwnerClaims1781250000000', () => {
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
      CREATE TYPE roles_roleenum_enum AS ENUM ('VIEWER','MEMBER','OPERATOR','ADMIN','OWNER','PLATFORM_ADMIN','SUPER_ADMIN');
      CREATE TABLE organizations ("organizationId" uuid PRIMARY KEY DEFAULT uuidv7(), name text NOT NULL);
      CREATE TABLE roles ("roleId" uuid PRIMARY KEY DEFAULT uuidv7(), "roleENUM" roles_roleenum_enum);
      CREATE TABLE role_memberships ("roleId" uuid NOT NULL, "organizationId" uuid, "isActive" boolean NOT NULL);
      CREATE TABLE organization_vaults ("organizationId" uuid NOT NULL);
      INSERT INTO organizations (name) VALUES ('empty'), ('members only'), ('admin'), ('former owner'), ('vault'), ('owner and vault');
      INSERT INTO roles ("roleENUM") VALUES ('MEMBER'), ('ADMIN'), ('OWNER'), ('SUPER_ADMIN'), (NULL);
      INSERT INTO role_memberships SELECT r."roleId", o."organizationId", v.active
        FROM (VALUES ('members only', 'MEMBER', true), ('admin', 'ADMIN', true), ('admin', 'OWNER', true), ('former owner', 'OWNER', false), ('owner and vault', 'OWNER', true)) v(org, role, active)
        JOIN organizations o ON o.name = v.org JOIN roles r ON r."roleENUM"::text = v.role;
      INSERT INTO role_memberships SELECT "roleId", NULL, true FROM roles WHERE "roleENUM" = 'SUPER_ADMIN';
      INSERT INTO organization_vaults SELECT "organizationId" FROM organizations WHERE name IN ('vault', 'owner and vault');
    `);
  }, 180_000);

  afterAll(async () => {
    if (ds?.isInitialized) await ds.destroy();
    await container?.stop();
  });

  it('closes the path for every organization that has or had an administrator, and undoes itself', async () => {
    const migration = new CreateOrganizationFirstOwnerClaims1781250000000();
    const queryRunner = ds.createQueryRunner();
    try {
      await migration.up(queryRunner);
      const rows: Array<{ name: string }> = await ds.query(`SELECT o.name FROM organization_first_owner_claims c JOIN organizations o USING ("organizationId") ORDER BY o.name`);
      expect(rows.map((r) => r.name)).toEqual(['admin', 'former owner', 'owner and vault', 'vault']);

      await migration.down(queryRunner);
      expect(await ds.query(`SELECT to_regclass('organization_first_owner_claims') AS t`)).toEqual([{ t: null }]);
    } finally {
      await queryRunner.release();
    }
  });
});
