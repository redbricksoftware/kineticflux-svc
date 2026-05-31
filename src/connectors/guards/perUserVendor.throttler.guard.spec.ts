import { Reflector } from '@nestjs/core';
import type { ThrottlerModuleOptions, ThrottlerStorage } from '@nestjs/throttler';
import { PerUserVendorThrottlerGuard, MAX_VENDOR_TRACKER_LEN } from './perUserVendor.throttler.guard.js';

/** The protected `getTracker` surface this unit test drives directly. */
interface GuardInternals {
  getTracker(req: Record<string, unknown>): Promise<string>;
}

/** Reaches the protected `getTracker` via one typed boundary cast. */
function trackerOf(guard: PerUserVendorThrottlerGuard, req: Record<string, unknown>): Promise<string> {
  return (guard as unknown as GuardInternals).getTracker(req);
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
});
