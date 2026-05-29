import { resolveOauthTargetOrigin } from './oauthTargetOrigin.js';

describe('resolveOauthTargetOrigin', () => {
  const orig = process.env;
  afterEach(() => {
    process.env = orig;
  });

  it('returns WEB_ORIGIN when set', () => {
    process.env = { ...orig, WEB_ORIGIN: 'https://app.kineticflux.io' };
    expect(resolveOauthTargetOrigin()).toBe('https://app.kineticflux.io');
  });

  it('falls back to localhost in dev when WEB_ORIGIN is unset', () => {
    process.env = { ...orig, NODE_ENV: 'development' };
    delete process.env.WEB_ORIGIN;
    expect(resolveOauthTargetOrigin()).toBe('http://localhost:5173');
  });

  it('falls back to localhost in dev when WEB_ORIGIN is literally "*"', () => {
    process.env = { ...orig, NODE_ENV: 'development', WEB_ORIGIN: '*' };
    expect(resolveOauthTargetOrigin()).toBe('http://localhost:5173');
  });

  it('throws in production when WEB_ORIGIN is unset (boot assertion should have caught it)', () => {
    process.env = { ...orig, NODE_ENV: 'production' };
    delete process.env.WEB_ORIGIN;
    expect(() => resolveOauthTargetOrigin()).toThrow(/WEB_ORIGIN must be set/);
  });

  it('throws in production when WEB_ORIGIN is "*"', () => {
    process.env = { ...orig, NODE_ENV: 'production', WEB_ORIGIN: '*' };
    expect(() => resolveOauthTargetOrigin()).toThrow(/WEB_ORIGIN must be set/);
  });

  it('never returns "*" in any environment', () => {
    process.env = { ...orig, NODE_ENV: 'development', WEB_ORIGIN: '*' };
    expect(resolveOauthTargetOrigin()).not.toBe('*');
    process.env = { ...orig, NODE_ENV: 'test' };
    delete process.env.WEB_ORIGIN;
    expect(resolveOauthTargetOrigin()).not.toBe('*');
  });
});
