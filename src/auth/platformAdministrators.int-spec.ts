import { config as loadEnv } from 'dotenv';
loadEnv();

import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { RoleENUM } from '@kineticflux/shared-dto';
import { DataSource } from 'typeorm';
import { migrateDatabase } from '../../test/helpers/migrateDatabase.js';

/** The platform administrators of a new installation: a database of its own, because these tests count all of them. */
describe('Platform administrators, from an empty database on (real DB)', () => {
  const database = `kfsvc_padm_${randomUUID().replace(/-/g, '')}`.slice(0, 60);
  const EMAIL = 'first-admin@new-installation.invalid';
  const saved = { ...process.env };
  let adminDs: DataSource;
  let app: INestApplication;
  let ds: DataSource;

  const activeSuperAdmins = (): Promise<Array<{ userId: string; email: string }>> =>
    ds.query(
      `SELECT u."userId", u."emailOrUserName" AS email FROM role_memberships m JOIN roles r USING ("roleId") JOIN users u ON u."userId" = m."userId"
        WHERE m."organizationId" IS NULL AND m."isActive" AND u."isAccountActive" AND r."roleENUM" = $1 ORDER BY 2`,
      [RoleENUM.SUPER_ADMIN],
    );

  beforeAll(async () => {
    adminDs = await new DataSource({ type: 'postgres', host: process.env.DB_HOST, port: Number(process.env.DB_PORT ?? 5432), username: process.env.DB_USER, password: process.env.DB_PASSWORD, database: 'postgres' }).initialize();
    await adminDs.query(`CREATE DATABASE "${database}"`);
    await migrateDatabase({ DB_NAME: database });
    Object.assign(process.env, { DB_NAME: database, DB_READ_NAME: database, SUPER_ADMIN_EMAIL: EMAIL, SUPER_ADMIN_PASSWORD_HASH: '$2b$12$notAHashOfAnyPasswordAtAll' });
    // Read when the module is loaded, so not before the lines above.
    const { AppModule } = await import('../app.module.js');
    app = (await Test.createTestingModule({ imports: [AppModule] }).compile()).createNestApplication();
    await app.init();
    ds = app.get(DataSource);
  }, 180_000);

  afterAll(async () => {
    await app?.close();
    for (const key of ['DB_NAME', 'DB_READ_NAME', 'SUPER_ADMIN_EMAIL', 'SUPER_ADMIN_PASSWORD_HASH']) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    await adminDs?.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
    await adminDs?.destroy();
  }, 60_000);

  it('there is one after the first start, not only after the second (svc-018-03, svc-019-03)', async () => {
    expect((await activeSuperAdmins()).map((a) => a.email)).toEqual([EMAIL]);
  });
});
