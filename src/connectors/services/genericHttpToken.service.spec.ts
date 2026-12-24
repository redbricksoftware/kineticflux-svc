import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { BadRequestException, Logger } from '@nestjs/common';
import { jest as jestEsm } from '@jest/globals';
import type { FetchPinnedOptions } from '../../shared/network/fetchPinned.js';

// The real one, only that it may reach the token endpoint of this test on 127.0.0.1.
const real = await import('../../shared/network/fetchPinned.js');
let allowPrivateTargets = true;
jestEsm.unstable_mockModule('../../shared/network/fetchPinned.js', () => ({
  ...real,
  fetchPinned: (url: string, init: RequestInit, consume: (r: Response) => Promise<unknown>, options: FetchPinnedOptions) => real.fetchPinned(url, init, consume, { ...options, allowPrivateTargets }),
}));
const { GenericHttpTokenService } = await import('./genericHttpToken.service.js');
const { TransientMintError } = await import('../internal/mintErrorClassifier.js');

const SECRET = 'client-secret-value-1';

describe('GenericHttpTokenService (svc-1005-01, svc-1005-02)', () => {
  let endpoint: http.Server;
  let tokenUrl: string;
  let asked: Array<Record<string, string>>;
  let answer: { status: number; headers?: Record<string, string>; body?: string; breakOff?: true };

  beforeEach(async () => {
    allowPrivateTargets = true;
    asked = [];
    answer = { status: 200, body: JSON.stringify({ access_token: 'token-1' }) };
    endpoint = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk: Buffer) => (body += chunk.toString()));
      req.on('end', () => {
        asked.push(Object.fromEntries(new URLSearchParams(body)));
        res.writeHead(answer.status, { 'content-type': 'application/json', ...answer.headers });
        if (answer.breakOff) res.write('{"access_', () => res.destroy());
        else res.end(answer.body);
      });
    });
    await new Promise<void>((resolve) => endpoint.listen(0, '127.0.0.1', resolve));
    tokenUrl = `http://127.0.0.1:${(endpoint.address() as AddressInfo).port}/token`;
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    endpoint.closeAllConnections();
    await new Promise((resolve) => endpoint.close(resolve));
  });

  const mint = (url = tokenUrl) => new GenericHttpTokenService().mintClientCredentials({ clientId: 'client-1', clientSecret: SECRET, tokenUrl: url, scopes: 'read' });
  const failure = async (url?: string): Promise<Error> => {
    const e = await mint(url).then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(e).toBeInstanceOf(Error);
    expect((e as Error).message).not.toContain(SECRET);
    return e as Error;
  };

  it('gets a token for the credentials', async () => {
    await expect(mint()).resolves.toEqual({ accessToken: 'token-1' });
    expect(asked).toEqual([{ grant_type: 'client_credentials', client_id: 'client-1', client_secret: SECRET, scope: 'read' }]);
  });

  it.each([[300], ['300']])('says when the token ends (%j), for one that ends early (runner-166-01)', async (seconds) => {
    const before = Date.now();
    answer = { status: 200, body: JSON.stringify({ access_token: 'token-1', expires_in: seconds }) };
    const { expiresAt } = await mint();
    expect(expiresAt?.getTime()).toBeGreaterThanOrEqual(before + 300_000);
    expect(expiresAt?.getTime()).toBeLessThanOrEqual(Date.now() + 300_000);
  });

  it.each([0, -1, null, 'soon', {}])('an end that means nothing (%j) is not passed on', async (seconds) => {
    answer = { status: 200, body: JSON.stringify({ access_token: 'token-1', expires_in: seconds }) };
    expect(await mint()).toEqual({ accessToken: 'token-1' });
  });

  it('an end beyond every date is no failure', async () => {
    answer = { status: 200, body: JSON.stringify({ access_token: 'token-1', expires_in: 1e300 }) };
    expect(Number.isNaN((await mint()).expiresAt?.getTime())).toBe(false);
  });

  it.each([408, 429, 500, 502, 503])('%i is temporary', async (status) => {
    answer = { status, body: '<html>busy</html>' };
    expect(await failure()).toBeInstanceOf(TransientMintError);
  });

  it('an endpoint that cannot be reached is temporary', async () => {
    const address = tokenUrl;
    endpoint.closeAllConnections();
    await new Promise((resolve) => endpoint.close(resolve));
    expect(await failure(address)).toBeInstanceOf(TransientMintError);
    endpoint = http.createServer().listen(0, '127.0.0.1');
  });

  it('an answer that breaks off is temporary', async () => {
    answer = { status: 200, breakOff: true };
    expect(await failure()).toBeInstanceOf(TransientMintError);
  });

  it.each([
    ['a 404', { status: 404, body: '{}' }],
    ['a redirect', { status: 302, headers: { location: 'https://login.example.com/' } }],
    ['a web page', { status: 200, headers: { 'content-type': 'text/html' }, body: '<html>Sign in</html>' }],
  ])('%s names the address, not the credentials', async (_name, given) => {
    answer = given;
    const e = await failure();
    expect(e).toBeInstanceOf(BadRequestException);
    expect(e.message).toMatch(/token URL/);
    expect(e.message).not.toMatch(/credential|secret/i);
    expect(asked).toHaveLength(1);
  });

  it.each([400, 401])('%i names the credentials, without what the vendor says', async (status) => {
    answer = { status, body: JSON.stringify({ error: 'invalid_client', error_description: 'internal detail' }) };
    const e = await failure();
    expect(e).toBeInstanceOf(BadRequestException);
    expect(e.message).toMatch(/client secret/);
    expect(e.message).not.toContain('internal detail');
  });

  it('a private address is refused for good, and nothing is sent', async () => {
    allowPrivateTargets = false;
    const e = await failure();
    expect(e).toBeInstanceOf(BadRequestException);
    expect(e.message).toMatch(/not allowed/);
    expect(asked).toEqual([]);
  });

  it('JSON without a token is refused', async () => {
    answer = { status: 200, body: '{}' };
    expect((await failure()).message).toMatch(/access_token/);
  });
});
