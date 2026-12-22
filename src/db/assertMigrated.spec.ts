import { jest } from '@jest/globals';
import { ConsoleLogger } from '@nestjs/common';
import { getDataSourceToken } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { AppModule } from '../app.module.js';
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
    await expect(assertMigrated(database(['First1']), names)).rejects.toThrow(/lacks 1 migration.*Second2.*migration:run:prod/);
  });

  it('refuses an empty database', async () => {
    await expect(assertMigrated(database(null), names)).rejects.toThrow(/lacks 2 migration.*First1/);
  });

  it('knows the migrations of this build by the names that TypeORM records', () => {
    expect(MIGRATION_NAMES).toContain('InitialSchema1700000000000');
    expect(new Set(MIGRATION_NAMES).size).toBe(MIGRATION_NAMES.length);
  });
});

describe('the connections of AppModule', () => {
  interface Provider {
    provide?: unknown;
    useFactory?: (...args: unknown[]) => unknown;
  }
  const providers: Provider[] = [];
  const walk = (mod: unknown): void => {
    const { imports = [], providers: own = [] } = (mod ?? {}) as { imports?: unknown[]; providers?: Provider[] };
    providers.push(...own);
    imports.forEach(walk);
  };
  (Reflect.getMetadata('imports', AppModule) as unknown[]).forEach(walk);

  afterEach(() => jest.restoreAllMocks());

  it.each([
    ['primary', getDataSourceToken()],
    ['read replica', getDataSourceToken('read')],
  ])('%s: is closed again when a migration is missing', async (_, token) => {
    jest.spyOn(DataSource.prototype, 'initialize').mockImplementation(function (this: DataSource) {
      return Promise.resolve(this);
    });
    jest.spyOn(DataSource.prototype, 'query').mockResolvedValue([{ found: null }]);
    const destroy = jest.spyOn(DataSource.prototype, 'destroy').mockResolvedValue();
    const said = jest.spyOn(ConsoleLogger.prototype, 'error').mockImplementation(() => undefined);
    const connect = providers.find((p) => p.provide === token)!.useFactory!;
    await expect(connect({ type: 'postgres', retryAttempts: 1, retryDelay: 1 })).rejects.toThrow(/lacks \d+ migration/);
    expect(destroy).toHaveBeenCalled();
    // Once per process, so only for the first of these two.
    if (token === getDataSourceToken()) expect(said).toHaveBeenCalledWith(expect.stringContaining('migration:run:prod'));
  });

  it('never run migrations themselves', () => {
    const options = providers.filter((p) => p.provide === 'TypeOrmModuleOptions' && p.useFactory).map((p) => p.useFactory!() as { migrationsRun?: boolean });
    expect(options).toHaveLength(2);
    for (const o of options) expect(o.migrationsRun ?? false).toBe(false);
  });
});
