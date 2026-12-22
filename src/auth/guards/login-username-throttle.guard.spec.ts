import { Reflector } from '@nestjs/core';
import type { ThrottlerModuleOptions } from '@nestjs/throttler';
import type { ThrottlerStorage } from '@nestjs/throttler';
import type { Redis } from 'ioredis';
import { LoginUsernameThrottleGuard, MAX_USERNAME_TRACKER_LEN } from './login-username-throttle.guard.js';
import { ThrottlerRedisStorage } from '../../shared/throttlerRedisStorage.js';

// Minimal in-memory Redis emulating the storage's INCREMENT_LUA (svc has no
// ioredis-mock; same convention as throttlerRedisStorage.spec.ts). Lets us drive
// the genuine cluster-shared storage and assert the DENY path: the auth route's
// 10/min budget rejects the 11th attempt for one username key.
function makeRedis(): Redis {
  const counters = new Map<string, { value: number; expiresAt: number }>();
  const now = 0;
  const evalFn = jest.fn((_script: string, _numKeys: number, hitKey: string, _blockKey: string, ttlStr: string, limitStr: string): Promise<[number, number, number, number]> => {
    const ttl = Number(ttlStr);
    const limit = Number(limitStr);
    const existing = counters.get(hitKey);
    const totalHits = (existing?.value ?? 0) + 1;
    const expiresAt = existing ? existing.expiresAt : now + ttl;
    counters.set(hitKey, { value: totalHits, expiresAt });
    const isBlocked = totalHits > limit ? 1 : 0;
    return Promise.resolve([totalHits, expiresAt - now, isBlocked, isBlocked ? expiresAt - now : 0]);
  }) as unknown as Redis['eval'];
  return { eval: evalFn, on: jest.fn() } as unknown as Redis;
}

// Subclass to reach the protected getTracker in a type-safe way (no `as any`).
class TestableGuard extends LoginUsernameThrottleGuard {
  public callGetTracker(req: Record<string, unknown>): Promise<string> {
    return this.getTracker(req);
  }
}

describe('LoginUsernameThrottleGuard', () => {
  let guard: TestableGuard;

  beforeEach(() => {
    // ThrottlerGuard takes (options, storageService, reflector). For a unit test
    // we instantiate with minimal stubs and only exercise getTracker.
    const options = [] as unknown as ThrottlerModuleOptions;
    const storage = {} as unknown as ThrottlerStorage;
    guard = new TestableGuard(options, storage, new Reflector());
  });

  it('lower-cases + trims the emailOrUserName from the body', async () => {
    const req = { body: { emailOrUserName: '  Alice@Example.COM  ' }, ip: '1.2.3.4' };
    const tracker = await guard.callGetTracker(req);
    expect(tracker).toBe('user:alice@example.com');
  });

  it('falls back to IP when body field is missing', async () => {
    const req = { body: {}, ip: '1.2.3.4' };
    expect(await guard.callGetTracker(req)).toBe('ip:1.2.3.4');
  });

  it('falls back to IP when body is undefined', async () => {
    const req = { ip: '5.6.7.8' };
    expect(await guard.callGetTracker(req)).toBe('ip:5.6.7.8');
  });

  it('falls back to IP when emailOrUserName is an empty string after trimming', async () => {
    const req = { body: { emailOrUserName: '   ' }, ip: '2.2.2.2' };
    expect(await guard.callGetTracker(req)).toBe('ip:2.2.2.2');
  });

  it('falls back to IP when emailOrUserName is not a string', async () => {
    const req = { body: { emailOrUserName: 42 }, ip: '3.3.3.3' };
    expect(await guard.callGetTracker(req)).toBe('ip:3.3.3.3');
  });

  it('caps the tracker length to defend against absurd payloads', async () => {
    const req = { body: { emailOrUserName: 'a'.repeat(10_000) }, ip: '1.2.3.4' };
    const tracker = await guard.callGetTracker(req);
    expect(tracker.length).toBeLessThanOrEqual(MAX_USERNAME_TRACKER_LEN + 'user:'.length);
  });

  it('uses "unknown" when both emailOrUserName is missing and ip is undefined', async () => {
    const req = { body: {} };
    expect(await guard.callGetTracker(req)).toBe('ip:unknown');
  });

  // The e2e suite skips throttling under NODE_ENV=test, so the DENY transition is
  // unit-tested here against the real Redis-backed storage the auth routes use.
  describe('deny path through the Redis-backed storage (auth 10/min budget)', () => {
    const AUTH_TTL = 60_000;
    const AUTH_LIMIT = 10; // mirrors AUTH_THROTTLE in auth.controller.ts

    it('denies the 11th attempt for the same username key within the window', async () => {
      const storage = new ThrottlerRedisStorage(makeRedis());
      const key = 'user:alice@example.com';

      for (let i = 1; i <= AUTH_LIMIT; i += 1) {
        const attempt = await storage.increment(key, AUTH_TTL, AUTH_LIMIT, 0, 'auth');
        expect(attempt.isBlocked).toBe(false); // attempts 1..10 are allowed
      }
      const eleventh = await storage.increment(key, AUTH_TTL, AUTH_LIMIT, 0, 'auth');
      expect(eleventh.totalHits).toBe(11);
      expect(eleventh.isBlocked).toBe(true); // 11th attempt is denied
    });

    it('keys per username — a second username has an independent budget', async () => {
      const storage = new ThrottlerRedisStorage(makeRedis());
      // Burn through one user's budget...
      for (let i = 0; i <= AUTH_LIMIT; i += 1) {
        await storage.increment('user:alice@example.com', AUTH_TTL, AUTH_LIMIT, 0, 'auth');
      }
      // ...a different username's first attempt is still allowed.
      const otherUser = await storage.increment('user:bob@example.com', AUTH_TTL, AUTH_LIMIT, 0, 'auth');
      expect(otherUser.isBlocked).toBe(false);
    });
  });
});
