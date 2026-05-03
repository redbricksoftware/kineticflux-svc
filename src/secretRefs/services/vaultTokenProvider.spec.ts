import {
  StaticTokenProvider,
} from './vaultTokenProvider';

describe('StaticTokenProvider', () => {
  it('returns the configured token from getToken()', async () => {
    const p = new StaticTokenProvider('hvs.test-token');
    await expect(p.getToken()).resolves.toBe('hvs.test-token');
  });

  it('throws on forceRefresh()', async () => {
    const p = new StaticTokenProvider('hvs.test-token');
    await expect(p.forceRefresh()).rejects.toThrow(/cannot refresh/i);
  });

  it('stop() is a no-op and idempotent', async () => {
    const p = new StaticTokenProvider('hvs.test-token');
    await expect(p.stop()).resolves.toBeUndefined();
    await expect(p.stop()).resolves.toBeUndefined();
  });

  it('throws on construction with empty token', () => {
    expect(() => new StaticTokenProvider('')).toThrow(/empty/i);
  });
});
