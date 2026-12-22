import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module.js';
import { AddOrganizationsStaffSuspendedAt1781260000000 } from '../src/migrations/1781260000000-AddOrganizationsStaffSuspendedAt.js';

/** Who suspended an organization was not known before, so staff did (ruling D33). In a transaction that is rolled back. */
describe('The migration that marks a suspension by staff (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    await app.init();
    ds = module.get(DataSource);
  });
  afterAll(() => app.close());

  it('marks every organization that is suspended already, and no other', async () => {
    const migration = new AddOrganizationsStaffSuspendedAt1781260000000();
    const runner = ds.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      await migration.down(runner);
      const slug = `staff-suspended-${Date.now()}`;
      for (const isActive of [true, false]) await runner.query(`INSERT INTO "organizations" ("name", "slug", "isActive") VALUES ($1, $1, $2)`, [`${slug}-${isActive}`, isActive]);
      await migration.up(runner);
      const rows: unknown = await runner.query(`SELECT "isActive", "staffSuspendedAt" IS NOT NULL AS marked FROM "organizations" WHERE "slug" LIKE $1 ORDER BY "isActive"`, [`${slug}%`]);
      expect(rows).toEqual([
        { isActive: false, marked: true },
        { isActive: true, marked: false },
      ]);
    } finally {
      await runner.rollbackTransaction();
      await runner.release();
    }
  });
});
