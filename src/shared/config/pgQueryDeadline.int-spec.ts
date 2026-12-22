/**
 * Postgres connections that stop answering (N1 of the svc-115 follow-up): against
 * a real Postgres behind a proxy that freezes the connections open at that moment.
 */
import { config as loadEnv } from 'dotenv';
loadEnv();

import { DataSource } from 'typeorm';
import { startFreezeProxy, type FreezeProxy } from '../../../test-support/freezeProxy.js';
import { pgPoolGuards } from './pgQueryDeadline.js';

const POOL = 4;

describe('pgPoolGuards — integration', () => {
  let proxy: FreezeProxy;
  let ds: DataSource;

  beforeEach(async () => {
    proxy = await startFreezeProxy(process.env.DB_HOST ?? 'localhost', Number(process.env.DB_PORT ?? 5432));
    ds = await new DataSource({
      type: 'postgres',
      host: '127.0.0.1',
      port: proxy.port,
      username: process.env.DB_USER ?? 'postgres',
      password: process.env.DB_PASSWORD ?? 'postgres',
      database: process.env.DB_NAME ?? 'postgres',
      extra: { min: POOL, max: POOL, connectionTimeoutMillis: 2_000, ...pgPoolGuards('0', '1000') },
    }).initialize();
    await Promise.all(Array.from({ length: POOL }, () => ds.query('SELECT pg_sleep(0.1)')));
  });
  afterEach(async () => {
    await ds.destroy();
    await proxy.close();
  });

  it('gives up on a frozen connection and does not hand it out again', async () => {
    proxy.freezeOpenConnections();
    const first = await Promise.allSettled(Array.from({ length: POOL }, () => ds.query('SELECT 1')));
    expect(first.map((r) => r.status)).toEqual(Array(POOL).fill('rejected'));
    // Every slot is usable again: nothing stayed checked out, nothing dead came back.
    const second = await Promise.allSettled(Array.from({ length: POOL }, () => ds.query('SELECT 1')));
    expect(second.map((r) => r.status)).toEqual(Array(POOL).fill('fulfilled'));
  });

  it('ends a transaction that freezes half way, including its ROLLBACK', async () => {
    const startedAt = Date.now();
    const tx = ds.transaction(async (em) => {
      await em.query('SELECT 1');
      proxy.freezeOpenConnections();
      await em.query('SELECT 2');
    });
    await expect(tx).rejects.toThrow('Query read timeout');
    expect(Date.now() - startedAt).toBeLessThan(1_900);
  });

  it('leaves a session alone that lifted its own statement_timeout, as long migrations do', async () => {
    const runner = ds.createQueryRunner();
    await runner.startTransaction();
    await runner.query(`SELECT set_config('statement_timeout', '0', true)`);
    await expect(runner.query('SELECT pg_sleep(1.5)')).resolves.toBeDefined();
    await runner.commitTransaction();
    await runner.release();
  });
});
