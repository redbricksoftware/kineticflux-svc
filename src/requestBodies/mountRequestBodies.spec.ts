import { once } from 'node:events';
import { createServer } from 'node:http';
import { limitConnections } from './mountRequestBodies.js';

describe('limitConnections', () => {
  const before = process.env.HTTP_MAX_CONNECTIONS;
  afterEach(() => {
    if (before === undefined) delete process.env.HTTP_MAX_CONNECTIONS;
    else process.env.HTTP_MAX_CONNECTIONS = before;
  });

  it('gives a real server limits, and refuses a setting that makes no sense', async () => {
    delete process.env.HTTP_MAX_CONNECTIONS;
    const server = createServer().listen(0);
    await once(server, 'listening');
    limitConnections(server);
    expect(server).toMatchObject({ maxConnections: 10_000, headersTimeout: 20_000, requestTimeout: 120_000 });
    process.env.HTTP_MAX_CONNECTIONS = '200';
    limitConnections(server);
    expect(server.maxConnections).toBe(200);
    process.env.HTTP_MAX_CONNECTIONS = 'many';
    expect(() => limitConnections(server)).toThrow(/HTTP_MAX_CONNECTIONS/);
    await new Promise((r) => server.close(r));
  });
});
