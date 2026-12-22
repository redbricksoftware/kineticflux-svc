import type { DataSource } from 'typeorm';
import { assertMigrated, MIGRATION_NAMES } from './assertMigrated.js';

const names = ['First1', 'Second2'];

function database(rows: string[] | null): Pick<DataSource, 'query'> {
  const query = (sql: string) => Promise.resolve(sql.includes('to_regclass') ? [{ found: rows && 'migrations' }] : rows!.map((name) => ({ name })));
  return { query } as unknown as Pick<DataSource, 'query'>;
}

describe('assertMigrated', () => {
  it('accepts a database with every migration, also one that is ahead', async () => {
    await expect(assertMigrated(database(['First1', 'Second2', 'Later3']), names)).resolves.toBeUndefined();
  });

  it('names the first migration that is missing, and the command', async () => {
    await expect(assertMigrated(database(['First1']), names)).rejects.toThrow(/^1 database migration.*Second2.*migration:run:prod/);
  });

  it('refuses an empty database', async () => {
    await expect(assertMigrated(database(null), names)).rejects.toThrow(/^2 database migration.*First1/);
  });

  it('knows the migrations of this build by the names that TypeORM records', () => {
    expect(MIGRATION_NAMES).toContain('InitialSchema1700000000000');
    expect(new Set(MIGRATION_NAMES).size).toBe(MIGRATION_NAMES.length);
  });
});
