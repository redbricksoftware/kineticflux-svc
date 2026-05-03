import {
  StaticTokenProvider,
  AppRoleTokenProvider,
} from './vaultTokenProvider';

// Mock fs/promises at the module level so jest can intercept the named import
// inside vaultTokenProvider.ts
jest.mock('fs/promises', () => ({
  readFile: jest.fn(),
}));
import * as fs from 'fs/promises';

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

describe('AppRoleTokenProvider', () => {
  const baseUrl = 'http://vault.example';
  const roleId = 'role-uuid';
  const secretIdFile = '/tmp/test-secret-id';

  let fetchSpy: jest.SpyInstance;
  const readFileMock = fs.readFile as jest.Mock;
  beforeEach(() => {
    fetchSpy = jest.spyOn(globalThis, 'fetch');
    readFileMock.mockResolvedValue('secret-uuid');
  });
  afterEach(() => {
    fetchSpy.mockRestore();
    readFileMock.mockReset();
  });

  function mockLogin(clientToken: string, leaseDurationSec: number) {
    fetchSpy.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ auth: { client_token: clientToken, lease_duration: leaseDurationSec } }),
    } as unknown as Response);
  }

  it('exchanges role-id+secret-id for a client token on first getToken()', async () => {
    mockLogin('hvs.fresh-token', 3600);
    const p = new AppRoleTokenProvider({ baseUrl, roleId, secretIdFile });
    const token = await p.getToken();
    expect(token).toBe('hvs.fresh-token');
    expect(fetchSpy).toHaveBeenCalledWith(
      `${baseUrl}/v1/auth/approle/login`,
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ role_id: roleId, secret_id: 'secret-uuid' }),
      }),
    );
    await p.stop();
  });

  it('reuses the cached token on subsequent getToken() calls', async () => {
    mockLogin('hvs.cached', 3600);
    const p = new AppRoleTokenProvider({ baseUrl, roleId, secretIdFile });
    expect(await p.getToken()).toBe('hvs.cached');
    expect(await p.getToken()).toBe('hvs.cached');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    await p.stop();
  });

  it('forceRefresh() re-reads the secret-id file and re-exchanges', async () => {
    mockLogin('hvs.first', 3600);
    const p = new AppRoleTokenProvider({ baseUrl, roleId, secretIdFile });
    await p.getToken();

    readFileMock.mockResolvedValueOnce('rotated-secret-id');
    mockLogin('hvs.second', 3600);
    const refreshed = await p.forceRefresh();
    expect(refreshed).toBe('hvs.second');
    expect(readFileMock).toHaveBeenCalledWith(secretIdFile, 'utf-8');
    await p.stop();
  });

  it('throws on Vault login failure', async () => {
    fetchSpy.mockResolvedValueOnce({
      ok: false, status: 400, text: async () => 'invalid secret_id',
    } as unknown as Response);
    const p = new AppRoleTokenProvider({ baseUrl, roleId, secretIdFile });
    await expect(p.getToken()).rejects.toThrow(/Vault.*login.*400/i);
    await p.stop();
  });

  it('schedules a background refresh at 50% of lease duration', async () => {
    jest.useFakeTimers();
    try {
      mockLogin('hvs.first', 100);     // 100s lease -> refresh at 50s
      const p = new AppRoleTokenProvider({ baseUrl, roleId, secretIdFile });
      await p.getToken();

      mockLogin('hvs.second', 100);
      jest.advanceTimersByTime(50_000);
      // microtask drain
      await Promise.resolve();
      await Promise.resolve();
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      await p.stop();
    } finally {
      jest.useRealTimers();
    }
  });
});
