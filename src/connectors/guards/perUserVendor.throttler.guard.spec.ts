import { Reflector } from '@nestjs/core';
import type { ThrottlerModuleOptions, ThrottlerOptions, ThrottlerStorage } from '@nestjs/throttler';
import { CRED_TEST_DEFAULT_LIMIT, CRED_TEST_DEFAULT_TTL_MS, CRED_TEST_THROTTLER_NAME, PerUserVendorThrottlerGuard, MAX_VENDOR_TRACKER_LEN } from './perUserVendor.throttler.guard.js';

/** The protected `getTracker` surface this unit test drives directly. */
interface GuardInternals {
  getTracker(req: Record<string, unknown>): Promise<string>;
}

/** Reaches the protected `getTracker` via one typed boundary cast. */
function trackerOf(guard: PerUserVendorThrottlerGuard, req: Record<string, unknown>): Promise<string> {
  return (guard as unknown as GuardInternals).getTracker(req);
}

/** The protected `throttlers`/`commonOptions` surface + lifecycle hook SVC-BUG-320's fix drives. */
interface GuardModuleInitInternals {
  onModuleInit(): Promise<void>;
  throttlers: ThrottlerOptions[];
  commonOptions: { skipIf?: (ctx: unknown) => boolean };
}

describe('PerUserVendorThrottlerGuard', () => {
  let guard: PerUserVendorThrottlerGuard;

  beforeEach(() => {
    // ThrottlerGuard takes (options, storageService, reflector). For a unit test
    // we instantiate with minimal stubs and only exercise getTracker via the
    // protected method. Same pattern as LoginUsernameThrottleGuard's spec.
    const options = {} as unknown as ThrottlerModuleOptions;
    const storage = {} as unknown as ThrottlerStorage;
    guard = new PerUserVendorThrottlerGuard(options, storage, new Reflector());
  });

  it('keys the tracker on (userId, vendor) from req.user.sub + req.body.vendor', async () => {
    const req = { user: { sub: 'user-A' }, body: { vendor: 'stripe' }, params: { vendor: 'stripe' } };
    const tracker = await trackerOf(guard, req);
    expect(tracker).toBe('cred-test:sub:user-A:stripe');
  });

  it('reads vendor from req.params when the route param is the canonical source (controller takes vendor from :vendor path segment)', async () => {
    const req = { user: { sub: 'user-A' }, body: {}, params: { vendor: 'adp' } };
    const tracker = await trackerOf(guard, req);
    expect(tracker).toBe('cred-test:sub:user-A:adp');
  });

  it('yields independent keys per (userId, vendor) pair — same user different vendor', async () => {
    const t1 = await trackerOf(guard, { user: { sub: 'user-A' }, body: {}, params: { vendor: 'stripe' } });
    const t2 = await trackerOf(guard, { user: { sub: 'user-A' }, body: {}, params: { vendor: 'adp' } });
    expect(t1).not.toBe(t2);
  });

  it('yields independent keys per (userId, vendor) pair — same vendor different user', async () => {
    const t1 = await trackerOf(guard, { user: { sub: 'user-A' }, body: {}, params: { vendor: 'stripe' } });
    const t2 = await trackerOf(guard, { user: { sub: 'user-B' }, body: {}, params: { vendor: 'stripe' } });
    expect(t1).not.toBe(t2);
  });

  it("falls back to ip when req.user is absent (anonymous edge — shouldn't happen behind AccessTokenGuard but defends in depth)", async () => {
    const req = { body: {}, params: { vendor: 'adp' }, ip: '9.9.9.9' };
    const tracker = await trackerOf(guard, req);
    expect(tracker).toBe('cred-test:ip:9.9.9.9:adp');
  });

  it('disambiguates an authed user whose sub is literally "ip:9.9.9.9" from an unauthed request from 9.9.9.9', async () => {
    const authed = await trackerOf(guard, { user: { sub: 'ip:9.9.9.9' }, body: {}, params: { vendor: 'adp' } });
    const anon = await trackerOf(guard, { body: {}, params: { vendor: 'adp' }, ip: '9.9.9.9' });
    expect(authed).toBe('cred-test:sub:ip:9.9.9.9:adp');
    expect(anon).toBe('cred-test:ip:9.9.9.9:adp');
    expect(authed).not.toBe(anon);
  });

  it('uses "unknown" vendor when neither params nor body has it', async () => {
    const req = { user: { sub: 'user-A' }, body: {}, params: {} };
    const tracker = await trackerOf(guard, req);
    expect(tracker).toBe('cred-test:sub:user-A:unknown');
  });

  it('caps the vendor segment length to defend against absurd payloads', async () => {
    const req = { user: { sub: 'user-A' }, body: { vendor: 'v'.repeat(10_000) }, params: {} };
    const tracker = await trackerOf(guard, req);
    expect(tracker.length).toBeLessThanOrEqual('cred-test:sub:user-A:'.length + MAX_VENDOR_TRACKER_LEN);
  });

  // SVC-BUG-320 -------------------------------------------------------------

  describe('onModuleInit — dedicated throttlers list, independent of the app-wide config', () => {
    it('replaces this.throttlers with a single cred-test-named entry, ignoring whatever the injected app-wide config declares', async () => {
      // Models the REAL app-wide config (app.module.ts): a single unnamed
      // ('default') entry at 300/min. If this guard's `this.throttlers` ever
      // fell back to reading straight from the injected options (rather than
      // overriding them), it would end up sharing 'default' with the global
      // guard again — exactly the regression this test guards against.
      const skipIfFn = () => true;
      const options = { throttlers: [{ ttl: 60_000, limit: 300 }], skipIf: skipIfFn } as unknown as ThrottlerModuleOptions;
      const storage = {} as unknown as ThrottlerStorage;
      const g = new PerUserVendorThrottlerGuard(options, storage, new Reflector());
      const internals = g as unknown as GuardModuleInitInternals;

      await internals.onModuleInit();

      expect(internals.throttlers).toEqual([{ name: CRED_TEST_THROTTLER_NAME, ttl: CRED_TEST_DEFAULT_TTL_MS, limit: CRED_TEST_DEFAULT_LIMIT }]);
      expect(internals.throttlers.some((t) => t.name === 'default')).toBe(false);
    });

    it('still runs super.onModuleInit() first — the app-wide skipIf (NODE_ENV=test bypass) survives into commonOptions', async () => {
      const skipIfFn = () => true;
      const options = { throttlers: [{ ttl: 60_000, limit: 300 }], skipIf: skipIfFn } as unknown as ThrottlerModuleOptions;
      const storage = {} as unknown as ThrottlerStorage;
      const g = new PerUserVendorThrottlerGuard(options, storage, new Reflector());
      const internals = g as unknown as GuardModuleInitInternals;

      await internals.onModuleInit();

      expect(internals.commonOptions.skipIf).toBe(skipIfFn);
    });
  });
});
