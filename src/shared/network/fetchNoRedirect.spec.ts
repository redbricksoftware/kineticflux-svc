import { readdirSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JiraTokenService } from '../../connectors/services/jiraToken.service.js';
import { fetchNoRedirect } from './fetchNoRedirect.js';

describe('requests with the credentials of a connection follow no redirect (svc-032-09)', () => {
  let server: Server;
  let base: string;
  const seen: string[] = [];
  beforeAll(async () => {
    server = createServer((req, res) => {
      seen.push(req.url ?? '');
      const status = Number(/^\/from\/(\d+)$/.exec(req.url ?? '')?.[1]);
      req.resume();
      if (status) res.writeHead(status, { location: '/elsewhere' }).end();
      else res.writeHead(200, { 'content-type': 'application/json' }).end('{"access_token":"t","refresh_token":"r","expires_in":3600}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  beforeEach(() => void (seen.length = 0));
  afterAll(() => new Promise((resolve) => server.close(resolve)));

  it.each([301, 302, 303, 307, 308])('%i', async (status) => {
    await expect(fetchNoRedirect(`${base}/from/${status}`, { method: 'POST', body: 'client_secret=x' })).rejects.toThrow('fetch failed');
    expect(seen).toEqual([`/from/${status}`]);
    await expect(fetchNoRedirect(`${base}/direct`, { method: 'POST', body: 'client_secret=x' })).resolves.toMatchObject({ ok: true });
  });

  it('a token service takes one for an endpoint that cannot be reached, and tries again later', async () => {
    const real = globalThis.fetch;
    const spy = jest.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => real(`${base}/from/307`, init));
    await expect(new JiraTokenService().refresh({ clientId: 'c', clientSecret: 's', refreshToken: 'r' })).rejects.toMatchObject({ name: 'TransientMintError' });
    expect(seen).toEqual(['/from/307']);
    spy.mockRestore();
  });

  it('nothing in src/connectors calls fetch by itself', () => {
    const root = fileURLToPath(new URL('../../connectors', import.meta.url));
    const files = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts') && !f.endsWith('spec.ts'));
    expect(files.length).toBeGreaterThan(200);
    const own = files.filter((f) => /(?<![.\w$])(?:globalThis\.)?fetch\(/.test(readFileSync(join(root, f), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')));
    expect(own).toEqual([]);
  });
});
