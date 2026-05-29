import { LoginUsernameThrottleGuard, MAX_USERNAME_TRACKER_LEN } from './login-username-throttle.guard.js';

describe('LoginUsernameThrottleGuard', () => {
  let guard: LoginUsernameThrottleGuard;

  beforeEach(() => {
    // ThrottlerGuard takes (options, storageService, reflector). For a unit test
    // we instantiate with stubs and only exercise getTracker via the protected
    // method (cast to any).
    guard = new LoginUsernameThrottleGuard({} as any, {} as any, {} as any);
  });

  it('lower-cases + trims the emailOrUserName from the body', async () => {
    const req = { body: { emailOrUserName: '  Alice@Example.COM  ' }, ip: '1.2.3.4' };
    const tracker = await (guard as any).getTracker(req);
    expect(tracker).toBe('user:alice@example.com');
  });

  it('falls back to IP when body field is missing', async () => {
    const req = { body: {}, ip: '1.2.3.4' };
    expect(await (guard as any).getTracker(req)).toBe('ip:1.2.3.4');
  });

  it('falls back to IP when body is undefined', async () => {
    const req = { ip: '5.6.7.8' };
    expect(await (guard as any).getTracker(req)).toBe('ip:5.6.7.8');
  });

  it('falls back to IP when emailOrUserName is an empty string after trimming', async () => {
    const req = { body: { emailOrUserName: '   ' }, ip: '2.2.2.2' };
    expect(await (guard as any).getTracker(req)).toBe('ip:2.2.2.2');
  });

  it('falls back to IP when emailOrUserName is not a string', async () => {
    const req = { body: { emailOrUserName: 42 }, ip: '3.3.3.3' };
    expect(await (guard as any).getTracker(req)).toBe('ip:3.3.3.3');
  });

  it('caps the tracker length to defend against absurd payloads', async () => {
    const req = { body: { emailOrUserName: 'a'.repeat(10_000) }, ip: '1.2.3.4' };
    const tracker = await (guard as any).getTracker(req);
    expect(tracker.length).toBeLessThanOrEqual(MAX_USERNAME_TRACKER_LEN + 'user:'.length);
  });

  it('uses "unknown" when both emailOrUserName is missing and ip is undefined', async () => {
    const req = { body: {} };
    expect(await (guard as any).getTracker(req)).toBe('ip:unknown');
  });
});
