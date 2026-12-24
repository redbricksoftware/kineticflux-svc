import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { BadRequestException } from '@nestjs/common';
import { isTransientMintError } from '../internal/mintErrorClassifier.js';
import { OauthRefreshTokenService, oauthExpiresInSec } from './oauthRefreshToken.service.js';

const OPTS = { clientId: 'client-id', clientSecret: 'client-secret-value', refreshToken: 'old-refresh-value' };

function answer(status: number, body: unknown): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
}

describe('OauthRefreshTokenService', () => {
  const service = new OauthRefreshTokenService();
  let fetchSpy: jest.SpyInstance<Promise<Response>, Parameters<typeof fetch>>;

  beforeEach(() => {
    fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(answer(200, { access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 100 }));
  });
  afterEach(() => jest.restoreAllMocks());

  function sent() {
    const [url, init] = fetchSpy.mock.calls[0];
    return { url, headers: init!.headers as Record<string, string>, body: Object.fromEntries(new URLSearchParams(init!.body as string)) };
  }

  it('Airtable: HTTP Basic client authentication, and no secret in the body', async () => {
    await expect(service.refresh('airtable', OPTS)).resolves.toEqual({ accessToken: 'new-access', refreshToken: 'new-refresh', expiresInSec: 100 });
    const { url, headers, body } = sent();
    expect(url).toBe('https://airtable.com/oauth2/v1/token');
    expect(headers.Authorization).toBe(`Basic ${Buffer.from('client-id:client-secret-value').toString('base64')}`);
    expect(body).toEqual({ grant_type: 'refresh_token', refresh_token: 'old-refresh-value' });
  });

  it('waits 30 seconds for an answer and no longer (svc-1008-07)', async () => {
    const end = new AbortController();
    const timeout = jest.spyOn(AbortSignal, 'timeout').mockReturnValue(end.signal);
    fetchSpy.mockImplementation((_url, init) => new Promise((_, reject) => init!.signal!.addEventListener('abort', () => reject(new Error('timed out')))));
    const refreshed = service.refresh('airtable', OPTS).then(
      () => undefined,
      (e: unknown) => e,
    );
    end.abort();
    expect(isTransientMintError(await refreshed)).toBe(true);
    expect(timeout.mock.calls).toEqual([[30_000]]);
  });

  it('Linear: client credentials in the body', async () => {
    await service.refresh('linear', OPTS);
    const { url, headers, body } = sent();
    expect(url).toBe('https://api.linear.app/oauth/token');
    expect(headers.Authorization).toBeUndefined();
    expect(body).toEqual({ grant_type: 'refresh_token', refresh_token: 'old-refresh-value', client_id: 'client-id', client_secret: 'client-secret-value' });
  });

  it('Outreach: client credentials in the body, and two hours when the answer does not say', async () => {
    await service.refresh('outreach', OPTS);
    const { url, headers, body } = sent();
    expect(url).toBe('https://api.outreach.io/oauth/token');
    expect(headers.Authorization).toBeUndefined();
    expect(body).toEqual({ grant_type: 'refresh_token', refresh_token: 'old-refresh-value', client_id: 'client-id', client_secret: 'client-secret-value' });
    expect(oauthExpiresInSec('outreach', undefined)).toBe(7_200);
  });

  it.each([
    ['docusign', 'https://account.docusign.com/oauth/token'],
    ['docusign-demo', 'https://account-d.docusign.com/oauth/token'],
  ] as const)('%s: HTTP Basic client authentication at %s', async (vendor, expected) => {
    await service.refresh(vendor, OPTS);
    const { url, headers, body } = sent();
    expect(url).toBe(expected);
    expect(headers.Authorization).toBe(`Basic ${Buffer.from('client-id:client-secret-value').toString('base64')}`);
    expect(body).toEqual({ grant_type: 'refresh_token', refresh_token: 'old-refresh-value' });
  });

  it('follows no redirect: it would take the refresh token and the client secret along', async () => {
    const asked: string[] = [];
    const store = http.createServer((req, res) => {
      asked.push(req.url!);
      res.writeHead(307, { location: '/elsewhere' }).end();
    });
    await new Promise<void>((resolve) => store.listen(0, '127.0.0.1', resolve));
    fetchSpy.mockRestore();
    const real = fetch;
    fetchSpy = jest.spyOn(global, 'fetch').mockImplementation((_url, init) => real(`http://127.0.0.1:${(store.address() as AddressInfo).port}/token`, init));
    try {
      expect(isTransientMintError(await service.refresh('docusign', OPTS).catch((e: unknown) => e))).toBe(true);
      expect(asked).toEqual(['/token']);
    } finally {
      store.closeAllConnections();
      await new Promise((resolve) => store.close(resolve));
    }
  });

  it.each([
    ['ringcentral', 'https://platform.ringcentral.com/restapi/oauth/token'],
    ['ringcentral-sandbox', 'https://platform.devtest.ringcentral.com/restapi/oauth/token'],
  ] as const)('%s: HTTP Basic, and the refresh token stays when no new one comes (svc-031-05, svc-040-07)', async (vendor, expected) => {
    fetchSpy.mockResolvedValue(answer(200, { access_token: 'new-access', expires_in: 3600 }));
    await expect(service.refresh(vendor, OPTS)).resolves.toEqual({ accessToken: 'new-access', refreshToken: 'old-refresh-value', expiresInSec: 3600 });
    const { url, headers } = sent();
    expect(url).toBe(expected);
    expect(headers.Authorization).toMatch(/^Basic /);
  });

  it('AdRoll: client credentials in the body, 24 hours (svc-032-08)', async () => {
    fetchSpy.mockResolvedValue(answer(200, { access_token: 'new-access', refresh_token: 'new-refresh' }));
    await expect(service.refresh('adroll', OPTS)).resolves.toEqual({ accessToken: 'new-access', refreshToken: 'new-refresh', expiresInSec: 86_400 });
    const { url, body } = sent();
    expect(url).toBe('https://services.adroll.com/auth/token');
    expect(body).toMatchObject({ client_id: 'client-id', client_secret: 'client-secret-value' });
  });

  it('Pinterest: Basic, and a new refresh token; an older app keeps the one it has (svc-1030-01)', async () => {
    fetchSpy.mockResolvedValueOnce(answer(200, { access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 2_592_000 })).mockResolvedValueOnce(answer(200, { access_token: 'new-access' }));
    await expect(service.refresh('pinterest', OPTS)).resolves.toEqual({ accessToken: 'new-access', refreshToken: 'new-refresh', expiresInSec: 2_592_000 });
    const { url, headers } = sent();
    expect(url).toBe('https://api.pinterest.com/v5/oauth/token');
    expect(headers.Authorization).toMatch(/^Basic /);
    await expect(service.refresh('pinterest', OPTS)).resolves.toMatchObject({ refreshToken: OPTS.refreshToken, expiresInSec: 30 * 86_400 });
  });

  it('LinkedIn: client credentials in the body, 60 days (svc-1030-01)', async () => {
    fetchSpy.mockResolvedValue(answer(200, { access_token: 'new-access', refresh_token: 'same' }));
    await expect(service.refresh('linkedin', OPTS)).resolves.toEqual({ accessToken: 'new-access', refreshToken: 'same', expiresInSec: 60 * 86_400 });
    const { url, body } = sent();
    expect(url).toBe('https://www.linkedin.com/oauth/v2/accessToken');
    expect(body).toMatchObject({ grant_type: 'refresh_token', client_id: 'client-id', client_secret: 'client-secret-value' });
  });

  it('uses the documented lifetime when the answer has none', () => {
    expect(oauthExpiresInSec('docusign', undefined)).toBe(28_800);
    expect(oauthExpiresInSec('airtable', undefined)).toBe(3600);
    expect(oauthExpiresInSec('linear', undefined)).toBe(86_400);
    expect(oauthExpiresInSec('linear', 5)).toBe(5);
  });

  it.each([409, 429, 500, 503])('HTTP %i is worth another try', async (status) => {
    fetchSpy.mockResolvedValue(answer(status, '<html>busy</html>'));
    const err: unknown = await service.refresh('airtable', OPTS).catch((e: unknown) => e);
    expect(isTransientMintError(err)).toBe(true);
  });

  it('a network error is worth another try', async () => {
    fetchSpy.mockRejectedValue(new TypeError('fetch failed'));
    expect(isTransientMintError(await service.refresh('airtable', OPTS).catch((e: unknown) => e))).toBe(true);
  });

  it.each([400, 401])('HTTP %i asks for a reconnect and repeats nothing the vendor said', async (status) => {
    fetchSpy.mockResolvedValue(answer(status, { error: 'invalid_grant', error_description: `token ${OPTS.refreshToken} is revoked` }));
    const err = (await service.refresh('airtable', OPTS).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(BadRequestException);
    expect(isTransientMintError(err)).toBe(false);
    expect(err.message).toMatch(/reconnect/);
    expect(err.message).not.toContain(OPTS.refreshToken);
  });

  it('refuses an answer without a new refresh token: the old one is spent', async () => {
    fetchSpy.mockResolvedValue(answer(200, { access_token: 'new-access' }));
    await expect(service.refresh('linear', OPTS)).rejects.toThrow(/reconnect/);
  });
});
