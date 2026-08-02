/**
 * Integration tests (real Redis testcontainer) for RedisLeaderLockService's
 * RELEASE_LUA (check-and-del) and ACQUIRE_OR_RENEW_LUA (sticky hold-and-renew)
 * scripts (SVC-TEST-003).
 *
 * redisLeaderLock.spec.ts hand-rolls an in-memory Redis whose `eval`
 * REIMPLEMENTS both Lua scripts' semantics in TypeScript — a bug in the real
 * Lua (wrong comparison, wrong return value, a dropped SET) could pass every
 * unit test while the JS mock behaved correctly. This spec runs the real
 * scripts against a real Redis.
 *
 * UNEXECUTED in this environment — Docker is unavailable in this worktree.
 * Typechecked via `npm run typecheck`. Run with `npm run test:int` (needs
 * Docker) in the user's next available window.
 */
import { GenericContainer, StartedTestContainer } from 'testcontainers';
import { Redis } from 'ioredis';
import { RedisLeaderLockService } from './redisLeaderLock.js';

let container: StartedTestContainer;
let redis: Redis;
let lockSeq = 0;
let lockName: string;

beforeAll(async () => {
  container = await new GenericContainer('redis:7').withExposedPorts(6379).withStartupTimeout(60_000).start();
  redis = new Redis({ host: container.getHost(), port: container.getMappedPort(6379), maxRetriesPerRequest: null });
}, 120_000);

afterAll(async () => {
  redis?.disconnect();
  await container?.stop();
});

beforeEach(() => {
  lockName = `job-${lockSeq++}`;
});

describe('RedisLeaderLockService (real Redis)', () => {
  it('acquire wins a free lock and a peer is denied while it is held', async () => {
    const a = new RedisLeaderLockService(redis);
    const b = new RedisLeaderLockService(redis);
    await expect(a.acquire(lockName, 5_000)).resolves.toBe(true);
    await expect(b.acquire(lockName, 5_000)).resolves.toBe(false);
  });

  it('acquire re-admits a peer once the real Redis PX TTL actually expires', async () => {
    const a = new RedisLeaderLockService(redis);
    const b = new RedisLeaderLockService(redis);
    await expect(a.acquire(lockName, 300)).resolves.toBe(true);
    await expect(b.acquire(lockName, 300)).resolves.toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 400));
    await expect(b.acquire(lockName, 5_000)).resolves.toBe(true);
  });

  it('release (real RELEASE_LUA) is a no-op for a non-holder and does not free a peer\'s lock', async () => {
    const a = new RedisLeaderLockService(redis);
    const b = new RedisLeaderLockService(redis);
    await expect(a.acquire(lockName, 5_000)).resolves.toBe(true);
    await b.release(lockName); // b never held it — must be a safe no-op
    await expect(b.acquire(lockName, 5_000)).resolves.toBe(false); // still held by a
  });

  it('release (real RELEASE_LUA) deletes the key when the caller is the holder — the check-and-del genuinely runs in Redis', async () => {
    const a = new RedisLeaderLockService(redis);
    const b = new RedisLeaderLockService(redis);
    await expect(a.acquire(lockName, 5_000)).resolves.toBe(true);
    await a.release(lockName);
    await expect(b.acquire(lockName, 5_000)).resolves.toBe(true);
  });

  it('acquireOrRenew (real ACQUIRE_OR_RENEW_LUA) lets the current holder renew without a peer stealing it', async () => {
    const a = new RedisLeaderLockService(redis);
    const b = new RedisLeaderLockService(redis);
    await expect(a.acquireOrRenew(lockName, 400)).resolves.toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 250));
    // a renews before its original TTL lapses.
    await expect(a.acquireOrRenew(lockName, 400)).resolves.toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 250));
    // Past the ORIGINAL 400ms window but within the renewed one — b still denied.
    await expect(b.acquireOrRenew(lockName, 400)).resolves.toBe(false);
  });

  it('acquireOrRenew lets a peer take over once a crashed holder stops renewing (real TTL lapse)', async () => {
    const a = new RedisLeaderLockService(redis);
    const b = new RedisLeaderLockService(redis);
    await expect(a.acquireOrRenew(lockName, 300)).resolves.toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 400));
    await expect(b.acquireOrRenew(lockName, 5_000)).resolves.toBe(true);
    // ...and the ghost holder is now the one denied.
    await expect(a.acquireOrRenew(lockName, 5_000)).resolves.toBe(false);
  });

  it('two concurrent acquires against the same fresh lock: exactly one wins (atomicity of SET NX)', async () => {
    const a = new RedisLeaderLockService(redis);
    const b = new RedisLeaderLockService(redis);
    const [wa, wb] = await Promise.all([a.acquire(lockName, 5_000), b.acquire(lockName, 5_000)]);
    expect([wa, wb].filter(Boolean)).toHaveLength(1);
  });

  it('two concurrent acquireOrRenews against the same fresh lock: exactly one wins (atomicity of the Lua)', async () => {
    const a = new RedisLeaderLockService(redis);
    const b = new RedisLeaderLockService(redis);
    const [wa, wb] = await Promise.all([a.acquireOrRenew(lockName, 5_000), b.acquireOrRenew(lockName, 5_000)]);
    expect([wa, wb].filter(Boolean)).toHaveLength(1);
  });
});
