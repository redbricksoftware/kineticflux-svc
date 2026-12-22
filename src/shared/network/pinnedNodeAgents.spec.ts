import type { LookupAddress } from 'node:dns';
import { createServer, type Server } from 'node:http';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { makePinnedNodeLookup, buildPinnedNodeAgents } from './pinnedNodeAgents.js';

type LookupResult = { err: NodeJS.ErrnoException | null; address: string | LookupAddress[]; family?: number };

const lookup = (hostname: string, options: object): Promise<LookupResult> =>
  new Promise((resolve) => {
    makePinnedNodeLookup('endpoint')(hostname, options, (err, address, family) => resolve({ err, address, family }));
  });

describe('pinnedNodeAgents', () => {
  const originalEnv = process.env.NODE_ENV;
  let server: Server | undefined;

  afterEach(async () => {
    process.env.NODE_ENV = originalEnv;
    if (server) await new Promise((r) => server?.close(r));
    server = undefined;
  });

  it('refuses a name that resolves to a private address in a deployed environment', async () => {
    process.env.NODE_ENV = 'production';
    const { err } = await lookup('localhost', { all: true });
    expect(err?.message).toBe('endpoint: host not allowed');
  });

  it('answers in the shape the caller asked for, and honours family', async () => {
    const all = await lookup('localhost', { all: true, family: 4 });
    expect(all.err).toBeNull();
    expect(all.address).toEqual([{ address: '127.0.0.1', family: 4 }]);

    const one = await lookup('localhost', { family: 4 });
    expect(one).toEqual({ err: null, address: '127.0.0.1', family: 4 });
  });

  it('connects through a real socket outside deployed environments, and is refused inside them', async () => {
    server = createServer((_req, res) => res.end('ok'));
    await new Promise<void>((r) => server?.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    const get = () =>
      new Promise<number | string>((resolve) => {
        const { httpAgent } = buildPinnedNodeAgents('endpoint');
        http
          .get({ host: 'localhost', port, agent: httpAgent }, (res) => {
            res.resume();
            httpAgent.destroy();
            resolve(res.statusCode ?? 0);
          })
          .on('error', (e) => resolve(e.message));
      });

    await expect(get()).resolves.toBe(200);
    process.env.NODE_ENV = 'production';
    await expect(get()).resolves.toBe('endpoint: host not allowed');
  });
});
