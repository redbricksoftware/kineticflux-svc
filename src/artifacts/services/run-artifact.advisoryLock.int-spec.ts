/**
 * Integration tests for the SQL-level primitives behind
 * `RunArtifactService.createInternal`'s svc-30-F3 race guard (F2), against a
 * real Postgres testcontainer.
 *
 * The unit specs mock `manager.transaction`, so they can prove the statements
 * are ISSUED in the right order but nothing about whether Postgres accepts
 * them or whether the lock actually serializes. Both of those have burned us:
 *
 *  - SVC-BUG-NUL: a lock key built with a literal NUL separator made every
 *    call throw ('invalid byte sequence for encoding "UTF8": 0x00') — a
 *    mocked `query()` happily accepted it.
 *  - The guard this replaced caught Postgres 23505, which no constraint on
 *    `run_artifacts` can produce, so it never fired in production either.
 *
 * These tests exercise the exported SQL/key constants directly, so a change to
 * either breaks here rather than in production.
 */
import { GenericContainer, StartedTestContainer, Wait } from 'testcontainers';
import { DataSource } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { INTERNAL_ARTIFACT_ADVISORY_LOCK_SQL, INTERNAL_ARTIFACT_TIMEOUTS_SQL, internalArtifactLockKey } from './run-artifact.service.js';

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
}, 120_000);

afterAll(async () => {
  if (ds?.isInitialized) await ds.destroy();
  await container?.stop();
});

describe('createInternal advisory-lock primitives (F2)', () => {
  const orgId = randomUUID();
  const runId = randomUUID();

  it('Postgres accepts the lock key as a text parameter (SVC-BUG-NUL regression guard)', async () => {
    const key = internalArtifactLockKey(orgId, runId);
    // A literal NUL in the separator would reject here, not in the mock.
    await expect(
      ds.transaction(async (mgr) => {
        await mgr.query(INTERNAL_ARTIFACT_ADVISORY_LOCK_SQL, [key]);
        return 'acquired';
      }),
    ).resolves.toBe('acquired');
  });

  it('Postgres accepts the transaction-scoped timeout preamble', async () => {
    await expect(
      ds.transaction(async (mgr) => {
        await mgr.query(INTERNAL_ARTIFACT_TIMEOUTS_SQL, ['5000ms', '15000ms']);
        return 'applied';
      }),
    ).resolves.toBe('applied');

    // …and it really is transaction-LOCAL: nothing leaks onto the pooled session.
    const [{ lock_timeout }]: Array<{ lock_timeout: string }> = await ds.query(`SHOW lock_timeout`);
    expect(lock_timeout).toBe('0');
  });

  it('serializes two transactions holding the SAME key', async () => {
    const key = internalArtifactLockKey(orgId, runId);
    const order: string[] = [];
    let releaseFirst: () => void = () => {};
    const firstMayCommit = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const first = ds.transaction(async (mgr) => {
      await mgr.query(INTERNAL_ARTIFACT_ADVISORY_LOCK_SQL, [key]);
      order.push('first-acquired');
      await firstMayCommit;
      order.push('first-committing');
    });

    // Give `first` a head start so it is provably holding the lock.
    await new Promise((r) => setTimeout(r, 200));

    const second = ds.transaction(async (mgr) => {
      await mgr.query(INTERNAL_ARTIFACT_ADVISORY_LOCK_SQL, [key]);
      order.push('second-acquired');
    });

    // `second` must still be blocked at this point.
    await new Promise((r) => setTimeout(r, 300));
    expect(order).toEqual(['first-acquired']);

    releaseFirst();
    await Promise.all([first, second]);
    expect(order).toEqual(['first-acquired', 'first-committing', 'second-acquired']);
  }, 30_000);

  it('negative control: a DIFFERENT run’s key does not block', async () => {
    const keyA = internalArtifactLockKey(orgId, runId);
    const keyB = internalArtifactLockKey(orgId, randomUUID());
    let releaseFirst: () => void = () => {};
    const firstMayCommit = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const first = ds.transaction(async (mgr) => {
      await mgr.query(INTERNAL_ARTIFACT_ADVISORY_LOCK_SQL, [keyA]);
      await firstMayCommit;
    });
    await new Promise((r) => setTimeout(r, 200));

    // Acquiring the other key while keyA is held must complete promptly.
    await expect(
      ds.transaction(async (mgr) => {
        await mgr.query(INTERNAL_ARTIFACT_ADVISORY_LOCK_SQL, [keyB]);
        return 'acquired';
      }),
    ).resolves.toBe('acquired');

    releaseFirst();
    await first;
  }, 30_000);

  it('lock_timeout aborts the waiter instead of blocking forever (BUG-QA-5)', async () => {
    const key = internalArtifactLockKey(orgId, runId);
    let releaseFirst: () => void = () => {};
    const firstMayCommit = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const first = ds.transaction(async (mgr) => {
      await mgr.query(INTERNAL_ARTIFACT_ADVISORY_LOCK_SQL, [key]);
      await firstMayCommit;
    });
    await new Promise((r) => setTimeout(r, 200));

    // Second waiter with a deliberately tiny lock_timeout: it must FAIL FAST
    // (SQLSTATE 55P03 lock_not_available), not hang.
    const started = Date.now();
    await expect(
      ds.transaction(async (mgr) => {
        await mgr.query(INTERNAL_ARTIFACT_TIMEOUTS_SQL, ['300ms', '5000ms']);
        await mgr.query(INTERNAL_ARTIFACT_ADVISORY_LOCK_SQL, [key]);
      }),
    ).rejects.toMatchObject({ code: '55P03' });
    expect(Date.now() - started).toBeLessThan(4_000);

    releaseFirst();
    await first;
  }, 30_000);
});
