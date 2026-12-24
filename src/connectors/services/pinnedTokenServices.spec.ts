import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { BadRequestException, Logger } from '@nestjs/common';
import { jest as jestEsm } from '@jest/globals';
import type { FetchPinnedOptions } from '../../shared/network/fetchPinned.js';

// The real one, only that it may reach the server of this test on 127.0.0.1.
const real = await import('../../shared/network/fetchPinned.js');
let allowPrivateTargets = true;
jestEsm.unstable_mockModule('../../shared/network/fetchPinned.js', () => ({
  ...real,
  fetchPinned: (url: string, init: RequestInit, consume: (r: Response) => Promise<unknown>, options: FetchPinnedOptions) => real.fetchPinned(url, init, consume, { ...options, allowPrivateTargets }),
}));
const { GenericHttpTokenService } = await import('./genericHttpToken.service.js');
const { SugarcrmTokenService } = await import('./sugarcrmToken.service.js');

const MINT: Record<string, (baseUrl: string) => Promise<string>> = {
  generic_http: async (url) => (await new GenericHttpTokenService().mintClientCredentials({ clientId: 'id', clientSecret: 'secret', tokenUrl: url })).accessToken,
  sugarcrm: (url) => new SugarcrmTokenService().mintToken(url, 'user', 'password', 'sugar', ''),
};

describe.each(Object.entries(MINT))('%s asks the token endpoint of the customer', (_vendor, mint) => {
  let server: http.Server;
  let baseUrl: string;
  let asked: number;
  let answer: (res: http.ServerResponse) => void;

  beforeEach(async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    allowPrivateTargets = true;
    asked = 0;
    server = http.createServer((req, res) => {
      asked++;
      req.resume().on('end', () => answer(res));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  it('and gets the token', async () => {
    answer = (res) => res.end(JSON.stringify({ access_token: 'token-1' }));
    await expect(mint(baseUrl)).resolves.toBe('token-1');
  });

  // The check and the connection use one DNS answer, so a name cannot change in between. (svc-041-03)
  it('but connects to no private address', async () => {
    allowPrivateTargets = false;
    await expect(mint(baseUrl)).rejects.toThrow(/not allowed|private|blocked|public/i);
    expect(asked).toBe(0);
  });

  it('and does not read an answer without an end (svc-037-03)', async () => {
    let sent = 0;
    answer = (res) => {
      const more = (): void => {
        while (!res.destroyed && sent < 64 * 1024 * 1024) {
          sent += 64 * 1024;
          if (!res.write(' '.repeat(64 * 1024))) return void res.once('drain', more);
        }
        res.end();
      };
      more();
    };
    const failure = await mint(baseUrl).then(
      () => null,
      (e: Error) => e,
    );
    expect(failure).toBeInstanceOf(BadRequestException);
    expect(failure?.message).toMatch(/too large/);
    expect(sent).toBeLessThan(32 * 1024 * 1024);
  });

  it('and follows no redirect', async () => {
    answer = (res) => res.writeHead(302, { location: `${baseUrl}/elsewhere` }).end();
    await expect(mint(baseUrl)).rejects.toBeInstanceOf(BadRequestException);
    expect(asked).toBe(1);
  });
});
