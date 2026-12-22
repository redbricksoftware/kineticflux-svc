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

  const sleeps = 'SELECT pg_sleep(1.5)'; // longer than the pool's limit of 1 s

  // The vertex results and the artifacts name their limit as a parameter.
  it.each([
    ['a parameter', `SELECT set_config('lock_timeout', $1, true), set_config('statement_timeout', $2, true)`, ['500ms', '3000ms']],
    ['a literal', `SET LOCAL statement_timeout = '3s'`, undefined],
    ['0', `SELECT set_config('statement_timeout', '0', true)`, undefined],
  ])('waits as long as a transaction allows itself (%s), and no longer after it', async (_name, sql, values) => {
    const runner = ds.createQueryRunner();
    try {
      await runner.startTransaction();
      await runner.query(sql, values);
      await expect(runner.query(sleeps)).resolves.toBeDefined();
      await runner.commitTransaction();
      await expect(runner.query(sleeps)).rejects.toThrow('Query read timeout');
    } finally {
      await runner.release();
    }
  });

  it('does not take the END of a DO block, or a savepoint, for the end of the transaction', async () => {
    const runner = ds.createQueryRunner();
    try {
      await runner.startTransaction();
      await runner.query(`SELECT set_config('statement_timeout', '0', true)`);
      await runner.query('DO $$ BEGIN PERFORM 1; END $$');
      await runner.query('SAVEPOINT a');
      await runner.query('ROLLBACK TO SAVEPOINT a');
      await expect(runner.query(sleeps)).resolves.toBeDefined();
      await runner.rollbackTransaction();
    } finally {
      await runner.release();
    }
  });

  // A migration outside a transaction does this, and the pool keeps its connection.
  it('has its limit again when a connection that lifted it for the session is used by the next', async () => {
    const runner = ds.createQueryRunner();
    await runner.query('SET statement_timeout = 0');
    await expect(runner.query(sleeps)).resolves.toBeDefined();
    await runner.release();
    const all = await Promise.allSettled(Array.from({ length: POOL }, () => ds.query(sleeps)));
    expect(all.map((r) => r.status)).toEqual(Array(POOL).fill('rejected'));
  });
});
