import { Reflector } from '@nestjs/core';
import type { ThrottlerModuleOptions } from '@nestjs/throttler';
import type { ThrottlerStorage } from '@nestjs/throttler';
import { LoginUsernameThrottleGuard, MAX_USERNAME_TRACKER_LEN } from './login-username-throttle.guard.js';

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
});
