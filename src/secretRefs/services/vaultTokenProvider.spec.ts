import type {} from 'node:fs/promises';
import { jest as jestEsm } from '@jest/globals';
import { HttpException, InternalServerErrorException, Logger } from '@nestjs/common';

// Mock fs/promises at the module level so jest can intercept the named import
// inside vaultTokenProvider.ts
const readFileMock = jest.fn();
jestEsm.unstable_mockModule('fs/promises', () => ({
  readFile: readFileMock,
}));

const { StaticTokenProvider, AppRoleTokenProvider } = await import('./vaultTokenProvider.js');

describe('StaticTokenProvider', () => {
  it('returns the configured token from getToken()', async () => {
    const p = new StaticTokenProvider('hvs.test-token');
    await expect(p.getToken()).resolves.toBe('hvs.test-token');
  });

  it('throws on forceRefresh()', async () => {
    const p = new StaticTokenProvider('hvs.test-token');
    await expect(p.forceRefresh()).rejects.toThrow(/cannot refresh/i);
    // svc-910-05: Vault refused the token, so this is an error of Vault, like a failed login.
    await expect(p.forceRefresh()).rejects.toBeInstanceOf(InternalServerErrorException);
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
      json: () => Promise.resolve({ auth: { client_token: clientToken, lease_duration: leaseDurationSec } }),
    });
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
      ok: false,
      status: 400,
      text: () => Promise.resolve('invalid secret_id'),
    });
    const p = new AppRoleTokenProvider({ baseUrl, roleId, secretIdFile });
    await expect(p.getToken()).rejects.toThrow(/Vault.*login.*400/i);
    await p.stop();
  });

  it('logs no part of a credential from the answer of Vault (svc-954-01)', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    fetchSpy.mockImplementationOnce(() => Promise.resolve({ ok: false, status: 403, text: () => Promise.resolve(`${'word '.repeat(38)}ghp_${'aB3dE6gH9k'.repeat(4).slice(0, 36)} was refused`) }));
    const p = new AppRoleTokenProvider({ baseUrl, roleId, secretIdFile });
    await expect(p.forceRefresh()).rejects.toThrow();
    expect(JSON.stringify(warn.mock.calls)).toContain('word');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('ghp_');
    warn.mockRestore();
    await p.stop();
  });

  describe('svc-910-05: a failed login is an error of Vault, not an unknown one', () => {
    const answer = (status: number) => () => Promise.resolve({ ok: false, status, text: () => Promise.resolve('internal detail') });

    it.each([
      ['a refusal', answer(403), 500, /login failed \(403\)/],
      ['a sealed Vault', answer(503), 503, /login failed \(503\)/],
      ['a timeout', () => Promise.reject(Object.assign(new Error('aborted'), { name: 'TimeoutError' })), 503, /timed out/],
      ['no connection', () => Promise.reject(new TypeError('fetch failed')), 503, /could not reach Vault/],
    ])('%s', async (_label, login, httpStatus, message) => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      fetchSpy.mockImplementationOnce(login);
      const p = new AppRoleTokenProvider({ baseUrl, roleId, secretIdFile });
      const err = await p.forceRefresh().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(HttpException);
      expect((err as HttpException).getStatus()).toBe(httpStatus);
      expect((err as HttpException).message).toMatch(message);
      // The message can reach a client; Vault's own answer goes to the log only.
      expect((err as HttpException).message).not.toContain('internal detail');
      warn.mockRestore();
      await p.stop();
    });

    it('an unreadable secret_id file', async () => {
      readFileMock.mockRejectedValueOnce(new Error("ENOENT: no such file or directory, open '/etc/secret-id'"));
      const p = new AppRoleTokenProvider({ baseUrl, roleId, secretIdFile });
      const err = await p.getToken().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(InternalServerErrorException);
      expect((err as Error).message).not.toContain('/etc');
      await p.stop();
    });
  });

  // SVC-PERF-002: the login fetch must carry an AbortSignal so a hung Vault
  // socket can't pin the cold-cache request path until the OS TCP timeout.
  it('bounds the login fetch with an AbortSignal (default budget)', async () => {
    mockLogin('hvs.bounded', 3600);
    const p = new AppRoleTokenProvider({ baseUrl, roleId, secretIdFile });
    await p.getToken();
    const init = (fetchSpy.mock.calls[0] as unknown[])[1] as RequestInit;
    expect(init.signal).toBeInstanceOf(AbortSignal);
    await p.stop();
  });

  it('honors an explicit fetchTimeoutMs and reports a timeout with an actionable message', async () => {
    // Reproduce what AbortSignal.timeout rejects with: a DOMException-shaped
    // object whose `name` is 'TimeoutError' (duck-typed, cross-realm safe).
    const timeoutErr = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
    fetchSpy.mockRejectedValueOnce(timeoutErr);
    const p = new AppRoleTokenProvider({ baseUrl, roleId, secretIdFile, fetchTimeoutMs: 1234 });
    await expect(p.getToken()).rejects.toThrow(/AppRole login timed out after 1234ms/);
    await p.stop();
  });

  it('keeps the cause of a non-timeout fetch failure in the message', async () => {
    fetchSpy.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    const p = new AppRoleTokenProvider({ baseUrl, roleId, secretIdFile });
    await expect(p.getToken()).rejects.toThrow(/ECONNREFUSED/);
    await p.stop();
  });

  it('schedules a background refresh at 50% of lease duration', async () => {
    jest.useFakeTimers();
    try {
      mockLogin('hvs.first', 100); // 100s lease -> refresh at 50s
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

/**
 * RES-SVC-13. `getToken()` runs once per Vault operation, so a run resolving N
 * secrets calls it N times — and with a cold cache each of those started its
 * own AppRole login. One burst produced N logins against Vault, N secret_id
 * file reads, and N racing writes to the cached token, during exactly the
 * cold-start or post-outage moment when Vault can least afford it.
 */
describe('AppRoleTokenProvider — single-flight login (RES-SVC-13)', () => {
  const baseUrl = 'http://vault.example';
  const roleId = 'role-uuid';
  const secretIdFile = '/tmp/test-secret-id';
  let fetchSpy: jest.SpyInstance;

  beforeEach(() => {
    fetchSpy = jest.spyOn(globalThis, 'fetch');
    readFileMock.mockResolvedValue('secret-uuid');
  });
  afterEach(() => {
    fetchSpy.mockRestore();
    readFileMock.mockReset();
  });

  it('collapses concurrent cold getToken() calls into ONE login', async () => {
    let release: (v: unknown) => void = () => undefined;
    const gate = new Promise((r) => {
      release = r;
    });
    fetchSpy.mockImplementation(async () => {
      await gate;
      return { ok: true, status: 200, json: () => Promise.resolve({ auth: { client_token: 'hvs.shared', lease_duration: 3600 } }) };
    });

    const p = new AppRoleTokenProvider({ baseUrl, roleId, secretIdFile });
    const all = Promise.all([p.getToken(), p.getToken(), p.getToken(), p.getToken(), p.getToken()]);
    release(undefined);

    expect(await all).toEqual(['hvs.shared', 'hvs.shared', 'hvs.shared', 'hvs.shared', 'hvs.shared']);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    // The secret_id file read is per-login too — five reads per burst was the
    // other half of the cost.
    expect(readFileMock).toHaveBeenCalledTimes(1);
    await p.stop();
  });

  it('does not wedge on a FAILED shared login — the next caller retries', async () => {
    // The shared promise must be cleared on rejection too, or every later
    // caller would be permanently joined to one dead login.
    fetchSpy.mockResolvedValueOnce({ ok: false, status: 503, text: () => Promise.resolve('sealed') });
    const p = new AppRoleTokenProvider({ baseUrl, roleId, secretIdFile });
    await expect(p.getToken()).rejects.toThrow(/login failed \(503\)/);

    fetchSpy.mockResolvedValueOnce({ ok: true, status: 200, json: () => Promise.resolve({ auth: { client_token: 'hvs.recovered', lease_duration: 3600 } }) });
    await expect(p.getToken()).resolves.toBe('hvs.recovered');
    await p.stop();
  });

  it('forceRefresh starts a NEW login rather than joining one already in flight', async () => {
    // The caller is telling us the token it just used was REJECTED, so a login
    // that began before that rejection may mint the same doomed token.
    let release: (v: unknown) => void = () => undefined;
    const gate = new Promise((r) => {
      release = r;
    });
    let call = 0;
    fetchSpy.mockImplementation(async () => {
      call += 1;
      if (call === 1) await gate;
      return { ok: true, status: 200, json: () => Promise.resolve({ auth: { client_token: `hvs.login-${call.toString()}`, lease_duration: 3600 } }) };
    });

    const p = new AppRoleTokenProvider({ baseUrl, roleId, secretIdFile });
    const first = p.getToken();
    const refreshed = p.forceRefresh();
    release(undefined);

    await first;
    await expect(refreshed).resolves.toBe('hvs.login-2');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    await p.stop();
  });
});

/**
 * RES-SVC-13. A failed renew used to null the cached token and reschedule
 * NOTHING, so the provider went silent until some request paid a synchronous
 * cold login in its own path — during the Vault incident where the pod should
 * have been quietly retrying in the background.
 */
describe('AppRoleTokenProvider — renew retry backoff (RES-SVC-13)', () => {
  const baseUrl = 'http://vault.example';
  const roleId = 'role-uuid';
  const secretIdFile = '/tmp/test-secret-id';
  let fetchSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.useFakeTimers();
    fetchSpy = jest.spyOn(globalThis, 'fetch');
    readFileMock.mockResolvedValue('secret-uuid');
  });
  afterEach(() => {
    jest.useRealTimers();
    fetchSpy.mockRestore();
    readFileMock.mockReset();
  });

  it('keeps retrying in the background after a renew fails, and recovers without any request traffic', async () => {
    fetchSpy.mockResolvedValueOnce({ ok: true, status: 200, json: () => Promise.resolve({ auth: { client_token: 'hvs.first', lease_duration: 2 } }) });
    const p = new AppRoleTokenProvider({ baseUrl, roleId, secretIdFile });
    expect(await p.getToken()).toBe('hvs.first');

    // The renew fires at half the lease and fails — Vault is down.
    fetchSpy.mockResolvedValueOnce({ ok: false, status: 503, text: () => Promise.resolve('sealed') });
    await jest.advanceTimersByTimeAsync(1_100);
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    // Nothing calls getToken(). The background retry must still fire on its own.
    fetchSpy.mockResolvedValue({ ok: true, status: 200, json: () => Promise.resolve({ auth: { client_token: 'hvs.recovered', lease_duration: 3600 } }) });
    await jest.advanceTimersByTimeAsync(2_000);
    expect(fetchSpy.mock.calls.length).toBeGreaterThanOrEqual(3);

    // Recovered from the background attempt, with no request having driven it.
    expect(await p.getToken()).toBe('hvs.recovered');
    await p.stop();
  });

  it('keeps giving the token while its lease lasts, although Vault refuses to log in (svc-102-03)', async () => {
    fetchSpy.mockResolvedValueOnce({ ok: true, status: 200, json: () => Promise.resolve({ auth: { client_token: 'hvs.first', lease_duration: 3600 } }) });
    const p = new AppRoleTokenProvider({ baseUrl, roleId, secretIdFile });
    await p.getToken();

    fetchSpy.mockResolvedValue({ ok: false, status: 503, text: () => Promise.resolve('sealed') });
    await jest.advanceTimersByTimeAsync(1_900_000);
    expect(fetchSpy.mock.calls.length).toBeGreaterThan(2); // it goes on trying
    await expect(p.getToken()).resolves.toBe('hvs.first');

    // After the lease it is of no use.
    await jest.advanceTimersByTimeAsync(1_800_000);
    await expect(p.getToken()).rejects.toThrow(/503/);
    await p.stop();
  });

  it('stop() halts the retry loop', async () => {
    fetchSpy.mockResolvedValueOnce({ ok: true, status: 200, json: () => Promise.resolve({ auth: { client_token: 'hvs.first', lease_duration: 2 } }) });
    const p = new AppRoleTokenProvider({ baseUrl, roleId, secretIdFile });
    await p.getToken();

    fetchSpy.mockResolvedValue({ ok: false, status: 503, text: () => Promise.resolve('sealed') });
    await jest.advanceTimersByTimeAsync(1_100);
    await p.stop();

    const after = fetchSpy.mock.calls.length;
    await jest.advanceTimersByTimeAsync(120_000);
    expect(fetchSpy.mock.calls.length).toBe(after);
  });
});
