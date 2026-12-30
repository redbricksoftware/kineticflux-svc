import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Logger } from '@nestjs/common';
import { jest as jestEsm } from '@jest/globals';
import type { FetchPinnedOptions } from '../../shared/network/fetchPinned.js';

// The real one, only that it may reach the store of this test on 127.0.0.1.
const real = await import('../../shared/network/fetchPinned.js');
let allowPrivateTargets = true;
jestEsm.unstable_mockModule('../../shared/network/fetchPinned.js', () => ({
  ...real,
  fetchPinned: (url: string, init: RequestInit, consume: (r: Response) => Promise<unknown>, options: FetchPinnedOptions) => real.fetchPinned(url, init, consume, { ...options, allowPrivateTargets }),
}));
const { ClientCredentialsTokenService } = await import('./clientCredentialsToken.service.js');
const { isTransientMintError } = await import('../internal/mintErrorClassifier.js');

const KEYS = ['client-1', 'secret-key-1'] as const;
const VENDORS = [
  ['helpscout', '/v2/oauth2/token', 172_800],
  ['zuora', '/oauth/token', 3600],
  ['greenhouse', '/token', 3600],
] as const;

describe('ClientCredentialsTokenService (runner-080-02, runner-149-03)', () => {
  const service = new ClientCredentialsTokenService();
  let store: http.Server;
  let baseUrl: string;
  let asked: Array<{ method?: string; url?: string; type?: string; auth?: string; body: unknown }>;
  let answer: { status: number; headers?: Record<string, string>; body?: string };

  beforeEach(async () => {
    allowPrivateTargets = true;
    asked = [];
    answer = { status: 200, body: JSON.stringify({ token_type: 'Bearer', expires_in: 900, access_token: 'token-1' }) };
    store = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk: Buffer) => (body += chunk.toString()));
      req.on('end', () => {
        asked.push({ method: req.method, url: req.url, type: req.headers['content-type'], ...(req.headers.authorization ? { auth: req.headers.authorization } : {}), body: Object.fromEntries(new URLSearchParams(body)) });
        res.writeHead(answer.status, { 'content-type': 'application/json', ...answer.headers }).end(answer.body);
      });
    });
    await new Promise<void>((resolve) => store.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(store.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    store.closeAllConnections();
    await new Promise((resolve) => store.close(resolve));
  });

  const mint = (url = baseUrl) => service.mintToken('zuora', url, ...KEYS);
  const failure = async (url?: string): Promise<Error> =>
    mint(url).then(
      () => Promise.reject(new Error('it did not fail')),
      (e: Error) => e,
    );

  it.each(VENDORS.flatMap(([vendor, path]) => ['', '/', '//'].map((end) => [vendor, path, end] as const)))('%s: asks for a token as the documentation says, at %s, with "%s" after the address', async (vendor, path, end) => {
    const before = Date.now();
    const { accessToken, expiresAt } = await service.mintToken(vendor, baseUrl + end, ...KEYS);
    expect(accessToken).toBe('token-1');
    expect(expiresAt.getTime()).toBeGreaterThanOrEqual(before + 900_000);
    expect(expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + 900_000);
    const keys = vendor === 'greenhouse' ? { auth: `Basic ${Buffer.from(KEYS.join(':')).toString('base64')}`, body: { grant_type: 'client_credentials' } } : { body: { grant_type: 'client_credentials', client_id: KEYS[0], client_secret: KEYS[1] } };
    expect(asked).toEqual([{ method: 'POST', url: path, type: 'application/x-www-form-urlencoded', ...keys }]);
  });

  it.each(VENDORS.flatMap(([vendor, , usual]) => [120, undefined, 'soon', 0, -1, 1e300].map((seconds) => [vendor, seconds, seconds === 120 ? 120 : usual] as const)))(
    '%s: with expires_in %s the token counts as valid for %i seconds',
    async (vendor, seconds, expected) => {
      answer.body = JSON.stringify({ access_token: 'token-1', expires_in: seconds });
      const { expiresAt } = await service.mintToken(vendor, baseUrl, ...KEYS);
      expect(Math.round((expiresAt.getTime() - Date.now()) / 1000)).toBe(expected);
    },
  );

  it('the lifetime counts from before the request', async () => {
    let now = Date.now();
    const asked = now;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    store.prependListener('request', () => void (now += 25_000));
    expect((await mint()).expiresAt.getTime()).toBe(asked + 900_000);
  });

  it('reads no more than 64 KB of an answer', async () => {
    const big = (bytes: number) => JSON.stringify({ access_token: 'token-1', filler: 'x'.repeat(bytes) });
    answer.body = big(60 * 1024);
    await expect(mint()).resolves.toMatchObject({ accessToken: 'token-1' });
    answer.body = big(65 * 1024);
    expect((await failure()).message).toBe('The answer of the token endpoint is too large. Check the URL.');
  });

  it('asks for the token of a user of the vendor', async () => {
    await service.mintToken('greenhouse', baseUrl, ...KEYS, '4711');
    expect(asked[0].body).toEqual({ grant_type: 'client_credentials', sub: '4711' });
  });

  it.each([400, 401])('HTTP %i: the keys are wrong, and nobody tries again', async (status) => {
    answer = { status, body: JSON.stringify({ errors: [{ title: `no ${KEYS[1]}` }] }) };
    const e = await failure();
    expect(e.message).toMatch(/refused the keys/);
    expect(e.message).not.toContain(KEYS[1]);
    expect(isTransientMintError(e)).toBe(false);
  });

  it.each([429, 500, 503])('HTTP %i can be tried again', async (status) => {
    answer = { status };
    expect(isTransientMintError(await failure())).toBe(true);
  });

  it('a vendor that is not reached can be tried again', async () => {
    await new Promise((resolve) => store.close(resolve));
    expect(isTransientMintError(await failure())).toBe(true);
  });

  it('sends the keys to no other address', async () => {
    answer = { status: 307, headers: { location: `${baseUrl}/elsewhere` } };
    const e = await failure();
    expect(e.message).toMatch(/HTTP 307/);
    expect(isTransientMintError(e)).toBe(false);
    expect(asked).toHaveLength(1);
  });

  it.each(['<html>', '{}', 'null', '{"access_token":""}', '{"access_token":7}'])('says so when there is no token in the answer: %s', async (body) => {
    answer.body = body;
    expect((await failure()).message).toMatch(/no access token/);
  });

  it('asks nothing of an address that is not public', async () => {
    allowPrivateTargets = false;
    const e = await failure();
    expect(e).toBeInstanceOf(real.SsrfPolicyError);
    expect(isTransientMintError(e)).toBe(false);
    expect(asked).toEqual([]);
  });

  it('logs neither the keys nor the token', async () => {
    const logged: unknown[] = [];
    for (const level of ['log', 'debug', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => void logged.push(args));
    await mint();
    await new Promise((resolve) => store.close(resolve));
    store.closeAllConnections();
    await failure();
    expect(JSON.stringify(logged)).not.toMatch(/client-1|secret-key-1|token-1/);
  });
});
