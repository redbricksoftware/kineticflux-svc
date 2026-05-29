import { assertPostgresVersion } from './assertPostgresVersion.js';
import type { DataSource } from 'typeorm';

const ds = (versionNum: string): DataSource =>
  ({
    query: jest.fn().mockResolvedValue([{ server_version_num: versionNum }]),
  }) as unknown as DataSource;

describe('assertPostgresVersion', () => {
  it('passes for PG18 exactly', async () => {
    await expect(assertPostgresVersion(ds('180000'))).resolves.toBeUndefined();
  });

  it('passes for PG19+', async () => {
    await expect(assertPostgresVersion(ds('190001'))).resolves.toBeUndefined();
  });

  it('throws for PG17 or older', async () => {
    await expect(assertPostgresVersion(ds('170005'))).rejects.toThrow(/PostgreSQL 18\+ required/);
  });

  it('throws if the query returns nothing', async () => {
    const empty = { query: jest.fn().mockResolvedValue([]) } as unknown as DataSource;
    await expect(assertPostgresVersion(empty)).rejects.toThrow(/Could not determine/);
  });
});
