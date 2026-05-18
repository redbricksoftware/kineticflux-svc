import { PerUserVendorThrottlerGuard, MAX_VENDOR_TRACKER_LEN } from './perUserVendor.throttler.guard';

describe('PerUserVendorThrottlerGuard', () => {
  let guard: PerUserVendorThrottlerGuard;

  beforeEach(() => {
    // ThrottlerGuard takes (options, storageService, reflector). For a unit test
    // we instantiate with stubs and only exercise getTracker via the protected
    // method (cast to any). Same pattern as LoginUsernameThrottleGuard's spec.
    guard = new PerUserVendorThrottlerGuard({} as any, {} as any, {} as any);
  });

  it('keys the tracker on (userId, vendor) from req.user.sub + req.body.vendor', async () => {
    const req = { user: { sub: 'user-A' }, body: { vendor: 'stripe' }, params: { vendor: 'stripe' } };
    const tracker = await (guard as any).getTracker(req);
    expect(tracker).toBe('cred-test:user-A:stripe');
  });

  it('reads vendor from req.params when the route param is the canonical source (controller takes vendor from :vendor path segment)', async () => {
    const req = { user: { sub: 'user-A' }, body: {}, params: { vendor: 'adp' } };
    const tracker = await (guard as any).getTracker(req);
    expect(tracker).toBe('cred-test:user-A:adp');
  });

  it('yields independent keys per (userId, vendor) pair — same user different vendor', async () => {
    const t1 = await (guard as any).getTracker({ user: { sub: 'user-A' }, body: {}, params: { vendor: 'stripe' } });
    const t2 = await (guard as any).getTracker({ user: { sub: 'user-A' }, body: {}, params: { vendor: 'adp' } });
    expect(t1).not.toBe(t2);
  });

  it('yields independent keys per (userId, vendor) pair — same vendor different user', async () => {
    const t1 = await (guard as any).getTracker({ user: { sub: 'user-A' }, body: {}, params: { vendor: 'stripe' } });
    const t2 = await (guard as any).getTracker({ user: { sub: 'user-B' }, body: {}, params: { vendor: 'stripe' } });
    expect(t1).not.toBe(t2);
  });

  it('falls back to ip when req.user is absent (anonymous edge — shouldn\'t happen behind AccessTokenGuard but defends in depth)', async () => {
    const req = { body: {}, params: { vendor: 'adp' }, ip: '9.9.9.9' };
    const tracker = await (guard as any).getTracker(req);
    expect(tracker).toBe('cred-test:ip:9.9.9.9:adp');
  });

  it('uses "unknown" vendor when neither params nor body has it', async () => {
    const req = { user: { sub: 'user-A' }, body: {}, params: {} };
    const tracker = await (guard as any).getTracker(req);
    expect(tracker).toBe('cred-test:user-A:unknown');
  });

  it('caps the vendor segment length to defend against absurd payloads', async () => {
    const req = { user: { sub: 'user-A' }, body: { vendor: 'v'.repeat(10_000) }, params: {} };
    const tracker = await (guard as any).getTracker(req);
    expect(tracker.length).toBeLessThanOrEqual('cred-test:user-A:'.length + MAX_VENDOR_TRACKER_LEN);
  });
});
