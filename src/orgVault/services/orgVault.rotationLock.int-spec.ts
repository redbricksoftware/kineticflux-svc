import { config as loadEnv } from 'dotenv';
loadEnv();

import { randomUUID } from 'node:crypto';
import { ConflictException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { OrgVaultService } from './orgVault.service.js';

/**
 * SVC-BUG-143 regression — the EXCLUSIVE per-org rotation advisory lock must
 * acquire AND release on the SAME Postgres session, and must genuinely serialize
 * concurrent rotations.
 *
 * WHY REAL POSTGRES: Postgres advisory locks are session-scoped and re-entrant
 * per session — semantics the mocked unit harness (which stubs the DataSource)
 * cannot exercise. The pre-fix code acquired via `dataSource.query` and released
 * via a SECOND `dataSource.query`, each on a fresh pooled connection, so:
 *   1. `pg_advisory_unlock` on a non-holder session silently no-ops → the lock
 *      leaks on the idle acquire-session, 409-ing every later rotation/secret
 *      write for the org; AND
 *   2. a LIFO pool could re-hand the holder session to a second rotation whose
 *      re-entrant re-acquire returns acquired:true → two rotations overlap → DEK
 *      loss.
 * The fix pins ONE QueryRunner for acquire→release. These tests prove it against
 * a real pool.
 *
 * Runs in the int tier (`npm run test:int`) — real local Postgres, maxWorkers:1.
 * Only the exclusive-lock helper is exercised, which touches ONLY `dataSource`
 * (raw advisory-lock SQL) and the pure computeAdvisoryLockKey util, so the other
 * OrgVaultService dependencies are irrelevant here and passed as unused stubs.
 * No tables are read — the advisory-lock key is a hash of (orgId, 'rotation').
 */

// Private lock-helper surface exposed for the test (cast, no behavior change).
interface LockHelpers {
  withExclusiveRotationLock<T>(orgId: string, body: () => Promise<T>): Promise<T>;
  acquireExclusiveRotationLock(orgId: string): Promise<{ release: () => Promise<void> }>;
}

function makeDeferred<T = void>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function waitUntil(pred: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitUntil timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('OrgVaultService exclusive rotation lock — real Postgres session semantics (SVC-BUG-143)', () => {
  let dataSource: DataSource;
  let lock: LockHelpers;
  let service: OrgVaultService;

  beforeAll(async () => {
    dataSource = new DataSource({
      type: 'postgres',
      host: process.env.DB_HOST ?? 'localhost',
      port: Number(process.env.DB_PORT ?? 5432),
      username: process.env.DB_USER ?? 'postgres',
      password: process.env.DB_PASSWORD ?? 'postgres',
      database: process.env.DB_NAME ?? 'kineticflux_svc_test',
      entities: [],
      synchronize: false,
      logging: false,
      // Pool > 1 so the pinned lock runner (1 held connection) never starves the
      // concurrent acquire / body work. Documents the "+1 held connection per
      // in-flight rotation" min-pool invariant from the fix design.
      extra: { max: 5 },
    });
    await dataSource.initialize();

    // The exclusive-lock helper only uses `dataSource` (position 13) + the pure
    // computeAdvisoryLockKey util. Every other dependency is unused here — and
    // migrate() (SVC-BUG-312) acquires the lock FIRST, before touching any repo,
    // so the "refused while held" path never reaches the null-stub dependencies.
    const stub = null as unknown as never;
    // Position 11 is still `dataSource`; RES-SVC-12r added a primary FlowRun repo
    // and RES-SVC-13r the resolved-secret cache, both AFTER it. RES-X-4 appended
    // OrgVaultUnsealService LAST — unused here, same as every other stub.
    service = new OrgVaultService(stub, stub, stub, stub, stub, stub, stub, stub, stub, stub, stub, stub, dataSource, stub, stub, stub, stub, stub, stub, stub, stub, stub);
    lock = service as unknown as LockHelpers;
  });

  afterAll(async () => {
    // Destroying the DataSource drops every pooled connection → releases any
    // advisory lock still held, so a leaked lock can never bleed into a rerun.
    if (dataSource?.isInitialized) await dataSource.destroy();
  });

  it('releases on the SAME pinned session (no leak): a second rotation on the org succeeds after the first releases', async () => {
    const org = randomUUID();
    await lock.withExclusiveRotationLock(org, () => Promise.resolve(undefined));
    // If release had landed on a DIFFERENT pooled session (the pre-fix leak), the
    // lock would still be held on the idle acquire-session → this second call 409s.
    await expect(lock.withExclusiveRotationLock(org, () => Promise.resolve('ok'))).resolves.toBe('ok');
  });

  it('serializes concurrent rotations: refuses a second while the first holds the lock, then admits one after release', async () => {
    const org = randomUUID();
    let entered = false;
    let overlapped = false;
    const gate = makeDeferred();

    const first = lock.withExclusiveRotationLock(org, async () => {
      entered = true;
      await gate.promise; // hold the lock open
    });
    await waitUntil(() => entered);

    // A concurrent attempt takes a DIFFERENT pooled connection → its
    // pg_try_advisory_lock must observe the lock held by another session and be
    // refused with 409 — NOT re-enter via a re-acquired holder session (the
    // re-entrancy hazard the fix closes).
    await expect(lock.withExclusiveRotationLock(org, () => Promise.resolve((overlapped = true)))).rejects.toBeInstanceOf(ConflictException);
    expect(overlapped).toBe(false);

    gate.resolve();
    await first;

    // After the holder releases, a fresh rotation succeeds — proving the release
    // actually landed on the holder session (the anti-leak assertion).
    await expect(lock.withExclusiveRotationLock(org, () => Promise.resolve('done'))).resolves.toBe('done');
  });

  it('propagates body errors while still releasing the lock (finally on the throw path)', async () => {
    const org = randomUUID();
    await expect(lock.withExclusiveRotationLock(org, () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    // Released despite the throw → the next rotation succeeds.
    await expect(lock.withExclusiveRotationLock(org, () => Promise.resolve('after-throw'))).resolves.toBe('after-throw');
  });

  it('ownership-transfer handle: a held handle blocks a concurrent acquire; releasing admits the next', async () => {
    const org = randomUUID();
    const handle = await lock.acquireExclusiveRotationLock(org);
    await expect(lock.acquireExclusiveRotationLock(org)).rejects.toBeInstanceOf(ConflictException);
    await handle.release();
    const next = await lock.acquireExclusiveRotationLock(org);
    await next.release();
  });

  it('release() is idempotent (a double release does not throw or double-unlock)', async () => {
    const org = randomUUID();
    const handle = await lock.acquireExclusiveRotationLock(org);
    await handle.release();
    await expect(handle.release()).resolves.toBeUndefined();
    // Lock is free → re-acquire succeeds.
    const again = await lock.acquireExclusiveRotationLock(org);
    await again.release();
  });

  it('does not deadlock: body work runs on a SEPARATE pooled connection from the pinned lock runner', async () => {
    const org = randomUUID();
    const pid = await lock.withExclusiveRotationLock(org, async () => {
      // A real query on the shared pool while the pinned lock runner holds its own
      // dedicated connection. Completes (given pool > 1) → proves the pinned runner
      // does not starve body work, and that body work must use OTHER connections.
      const rows = await dataSource.query<Array<{ pid: number }>>('SELECT pg_backend_pid() AS pid');
      return rows[0].pid;
    });
    expect(typeof pid).toBe('number');
  });

  it('scopes the lock per org: two different orgs can hold the exclusive lock at the same time', async () => {
    const orgA = randomUUID();
    const orgB = randomUUID();
    const handleA = await lock.acquireExclusiveRotationLock(orgA);
    // Different org → different advisory key → not blocked by orgA's lock.
    const handleB = await lock.acquireExclusiveRotationLock(orgB);
    await handleA.release();
    await handleB.release();
  });

  // -------------------------------------------------------------------------
  // SVC-BUG-312 — migrate() reuses the EXCLUSIVE rotation lock (SAME advisory
  // key), so a KEK-rotation and a PHASE1→PHASE2 migration can never overlap.
  // Without this, a migration produces new PHASE2 rows AFTER a concurrent
  // rotation took its static rewrap snapshot; finalizeRotation then retires the
  // old Transit version and those rows become permanently undecryptable — with
  // the plaintext fallback already destroyed (silent secret loss).
  // -------------------------------------------------------------------------
  describe('migrate() is mutually exclusive with rotation (SVC-BUG-312)', () => {
    it('refuses migrate() with 409 while a rotation holds the exclusive lock, and does not leak that failed acquisition', async () => {
      const org = randomUUID();

      // A rotation (or another migration) holds the exclusive lock on org.
      const rotationHold = await lock.acquireExclusiveRotationLock(org);
      try {
        // migrate() acquires the SAME advisory key FIRST — before any repo/cache
        // read — so it is refused with 409 while the rotation holds it. (Reaching a
        // repo would throw a DIFFERENT error against the null stubs; a
        // ConflictException proves the lock gate fired first, i.e. migrate really
        // is serialized against rotation.)
        await expect(service.migrate(org, 'user-1')).rejects.toBeInstanceOf(ConflictException);
      } finally {
        await rotationHold.release();
      }

      // The refused migrate() must not have leaked its pinned runner / lock: a
      // fresh acquire on the same org now succeeds.
      const after = await lock.acquireExclusiveRotationLock(org);
      await after.release();
    });

    it('refuses a rotation while a (held) migration owns the exclusive lock, then admits one after release — proving mutual exclusion in BOTH directions', async () => {
      const org = randomUUID();

      // Model the migration's hold: migrate() transfers the lock handle to
      // runMigrationTask, which owns it for the whole (minutes-long) migration.
      const migrationHold = await lock.acquireExclusiveRotationLock(org);

      // A concurrent rotation attempt on the same org is refused — the shared
      // advisory key makes migration↔rotation mutually exclusive both ways.
      await expect(lock.acquireExclusiveRotationLock(org)).rejects.toBeInstanceOf(ConflictException);

      await migrationHold.release();

      // Once the migration releases, a rotation can acquire — proving the release
      // landed on the holder session (no leak).
      const rotationAfter = await lock.acquireExclusiveRotationLock(org);
      await rotationAfter.release();
    });
  });
});
