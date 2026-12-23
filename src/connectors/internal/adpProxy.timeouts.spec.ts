/**
 * svc-028-01: what counts as the connect phase, against real sockets. The mocked
 * `node:https` of adpProxy.service.spec.ts has no socket, so it cannot tell a host that
 * does not answer the handshake from one that takes its time over the answer.
 */
import * as http from 'node:http';
import dns from 'node:dns';
import * as https from 'node:https';
import * as net from 'node:net';
import type { FlowRun, SecretRef } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto/connectors/connectorInstance.entity';
import { ServiceUnavailableException } from '@nestjs/common';
import type { Repository } from 'typeorm';
import type { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import type { VaultClient } from '../../secretRefs/services/vault.client.js';
import type { ConnectorRegistryService } from '../services/connectorRegistry.service.js';
import type { AdpProxyRequestDTO } from './adpProxy.request.dto.js';
import { adpCredentialsId, AdpProxyService, DEFAULT_TOKEN_URL, mtlsRequest } from './adpProxy.service.js';
import { LOCALHOST_TLS_CERT as cert, LOCALHOST_TLS_KEY as key } from '../../../test/fixtures/localhostTls.js';

const CONNECT_MS = 400;

describe('mtlsRequest — connect phase (svc-028-01)', () => {
  let trusted: https.AgentOptions['ca'];
  const servers: net.Server[] = [];

  beforeAll(() => {
    // Some tests call the service, whose host is api.adp.com. `call` below sends them to a
    // local server through the global agent, but whatever replaces that agent (nock does)
    // would send them to ADP itself. So no name leads out of here. (svc-936-08)
    jest
      .spyOn(dns, 'lookup')
      .mockImplementation(((_host: string, options: { all?: boolean }, done: (err: null, address: unknown, family?: number) => void) =>
        options.all ? done(null, [{ address: '127.0.0.1', family: 4 }]) : done(null, '127.0.0.1', 4)) as unknown as typeof dns.lookup);
    trusted = https.globalAgent.options.ca;
    https.globalAgent.options.ca = cert;
  });

  afterEach(() => {
    https.globalAgent.destroy();
    for (const server of servers.splice(0)) server.close();
  });

  afterAll(() => {
    jest.restoreAllMocks();
    https.globalAgent.options.ca = trusted;
  });

  async function listen(server: net.Server): Promise<string> {
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return `https://localhost:${(server.address() as net.AddressInfo).port}/x`;
  }

  const answering = (handler: http.RequestListener) => listen(https.createServer({ key, cert }, handler));
  const send = (url: string, extra: { method?: string; timeoutMs?: number } = {}) => mtlsRequest({ url, method: 'POST', headers: {}, cert, key, rawBody: Buffer.from('{}'), timeoutMs: 5_000, connectTimeoutMs: CONNECT_MS, ...extra });

  it('waits for an answer that takes longer than the connect bound, on a new and on a kept connection', async () => {
    let connections = 0;
    const url = await answering((_req, res) => void setTimeout(() => res.end('{"ok":true}'), 2 * CONNECT_MS));
    servers[0].on('secureConnection', () => void connections++);

    await expect(send(url)).resolves.toEqual({ statusCode: 200, body: { ok: true } });
    await expect(send(url)).resolves.toEqual({ statusCode: 200, body: { ok: true } });
    expect(connections).toBe(1);
  });

  it('still ends a request without an answer at the bound of the whole request', async () => {
    const url = await answering(() => undefined);
    await expect(send(url, { timeoutMs: 2 * CONNECT_MS })).rejects.toThrow(`timed out after ${2 * CONNECT_MS}ms`);
  });

  it('gives up at the connect bound on a host that takes the connection and never shakes hands', async () => {
    const url = await listen(net.createServer((socket) => void socket.on('error', () => undefined)));
    const started = performance.now();
    await expect(send(url)).rejects.toThrow(`connect timed out after ${CONNECT_MS}ms`);
    expect(performance.now() - started).toBeLessThan(4 * CONNECT_MS);
  });

  it('gives up at the connect bound on a host whose address is not even looked up', async () => {
    const lookup = https.globalAgent.options.lookup;
    https.globalAgent.options.lookup = () => undefined;
    try {
      await expect(send('https://localhost:1/x')).rejects.toThrow(`connect timed out after ${CONNECT_MS}ms`);
    } finally {
      https.globalAgent.options.lookup = lookup;
    }
  });

  describe('a resource call that fails', () => {
    /** What the service told about the call, for the runner. */
    const reached: boolean[] = [];

    /** The service with a cached token, its resource host replaced by a local one. */
    function call(url: string, method: string): Promise<unknown> {
      const run = { flowRunId: 'run', organizationId: 'org' };
      const instance = { connectorInstanceId: 'inst', organizationId: 'org', enabled: true, secretRefId: 'ref', authType: null, connector: { vendor: 'adp', authType: 'MTLS_OAUTH2' }, metadata: { clientId: 'id' } };
      const repo = (row: unknown, connection: object) => ({ findOne: () => Promise.resolve(row), manager: { connection } });
      const service = new AdpProxyService(
        repo(run, {}) as unknown as Repository<FlowRun>,
        repo(run, {}) as unknown as Repository<FlowRun>,
        repo(instance, {}) as unknown as Repository<ConnectorInstance>,
        repo({ secretRefId: 'ref' }, {}) as unknown as Repository<SecretRef>,
        {} as VaultClient,
        { resolve: () => Promise.resolve(JSON.stringify({ clientSecret: 's', certificatePem: cert, privateKeyPem: key })) } as unknown as SecretRefService,
        { getSchema: () => ({ fields: ['clientId', 'clientSecret', 'certificatePem', 'privateKeyPem'].map((k) => ({ key: k, type: 'text' })) }) } as unknown as ConnectorRegistryService,
      );
      service.tokenCache.set('inst', {
        token: 't',
        expiresAt: Date.now() + 3_600_000,
        credentialsId: adpCredentialsId({ clientId: 'id', clientSecret: 's', certificatePem: cert, privateKeyPem: key, tokenUrl: DEFAULT_TOKEN_URL }),
      });
      reached.length = 0;
      const port = Number(new URL(url).port);
      https.globalAgent.options.lookup = (_host, _options, callback) => callback(null, [{ address: '127.0.0.1', family: 4 }]);
      https.globalAgent.options.port = port;
      https.globalAgent.options.servername = 'localhost';
      https.globalAgent.options.checkServerIdentity = () => undefined;
      return service
        .executeForRun('inst', 'run', { method, path: '/x', body: {} } as AdpProxyRequestDTO, (value) => void reached.push(value))
        .finally(() => {
          for (const option of ['lookup', 'port', 'servername', 'checkServerIdentity'] as const) delete https.globalAgent.options[option];
        });
    }

    /** Takes the request, then resets the connection. */
    async function resetting(): Promise<string> {
      let tcp: net.Socket;
      const url = await answering(() => void tcp.resetAndDestroy());
      servers[0].on('connection', (socket) => (tcp = socket));
      return url;
    }

    it('is 503, to be tried again, for a read', async () => {
      const refused = call(await resetting(), 'GET');
      await expect(refused).rejects.toBeInstanceOf(ServiceUnavailableException);
      await expect(refused).rejects.toThrow(/ECONNRESET/);
    });

    it('is no reason to try again for a write that ADP may have done', async () => {
      const refused = call(await resetting(), 'POST');
      // The runner reads a 400 as "nothing was written". (svc-936-01)
      await expect(refused).rejects.toMatchObject({ status: 424 });
      await expect(refused).rejects.toThrow(/may have been carried out/);
      expect(reached).toEqual([true]);
    });

    // Node says "socket hang up" and "aborted"; only the code tells what it was. (svc-028-03)
    it.each<[string, http.RequestListener]>([
      ['before the answer', (req) => void req.socket.destroy()],
      ['in the middle of the answer', (req, res) => void res.write('{"a":', () => req.socket.destroy())],
    ])('is the same when the connection is closed %s: 503 for a read, unknown for a write', async (_when, handler) => {
      const read = call(await answering(handler), 'GET');
      await expect(read).rejects.toBeInstanceOf(ServiceUnavailableException);
      await expect(read).rejects.toThrow(/ECONNRESET/);

      const write = call(await answering(handler), 'POST');
      await expect(write).rejects.toMatchObject({ status: 424 });
      await expect(write).rejects.toThrow(/may have been carried out/);
    });

    it('is 503 for a write that found nobody to connect to', async () => {
      const url = await listen(net.createServer());
      await new Promise((resolve) => servers.pop()!.close(resolve));
      const refused = call(url, 'POST');
      await expect(refused).rejects.toBeInstanceOf(ServiceUnavailableException);
      await expect(refused).rejects.toThrow(/ECONNREFUSED/);
      expect(reached).toEqual([]);
    });

    it('counts a write that ADP refused with 401 as not done, until it is sent again', async () => {
      // Every answer is 401: the call, the new token, and so the end.
      const url = await answering((_req, res) => void res.writeHead(401).end('{}'));
      await expect(call(url, 'POST')).resolves.toMatchObject({ statusCode: 401 });
      expect(reached).toEqual([true, false]);
    });
  });
});
