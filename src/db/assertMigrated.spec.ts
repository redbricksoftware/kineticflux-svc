import { DataSource } from 'typeorm';
import { assertMigrated } from './assertMigrated.js';

class First1 {}
class Second2 {
  name = 'Renamed2';
}

function database(rows: string[] | null): DataSource {
  const query = (sql: string) => Promise.resolve(sql.includes('to_regclass') ? [{ found: rows && 'migrations' }] : rows!.map((name) => ({ name })));
  return { migrations: [new First1(), new Second2()], query } as unknown as DataSource;
}

describe('assertMigrated', () => {
  it('accepts a database with every migration, also one that is ahead', async () => {
    await expect(assertMigrated(database(['First1', 'Renamed2', 'Later3']))).resolves.toBeUndefined();
  });

  it('names the first migration that is missing', async () => {
    await expect(assertMigrated(database(['First1']))).rejects.toThrow(/^1 database migration.*Renamed2/);
  });

  it('refuses an empty database', async () => {
    await expect(assertMigrated(database(null))).rejects.toThrow(/^2 database migration.*First1/);
  });
});
