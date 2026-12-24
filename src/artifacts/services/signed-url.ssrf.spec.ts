import { createServer, type Server, type ServerResponse } from 'node:http';
import { createServer as createNetServer, type AddressInfo, type Server as NetServer, type Socket } from 'node:net';
import type { Repository } from 'typeorm';
import type { ConnectorInstance, SecretRef } from '@kineticflux/shared-dto';
import type { RunArtifact } from '@kineticflux/shared-dto/run-artifact/run-artifact.entity';
import { DestinationKindENUM } from '@kineticflux/shared-dto/enums/index';
import { CredentialSsrfGuardService } from '../../connectors/services/credentialSsrfGuard.service.js';
import type { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { PLATFORM_S3_SENTINEL } from '../artifact.constants.js';
import { S3ArtifactStore } from './s3-artifact-store.service.js';
import { isAnswerOfS3, S3DeleteTimeoutError, SignedUrlService } from './signed-url.service.js';

/**
 * svc-006-02 / svc-007-01. Real AWS SDK, real guard, real socket: the endpoint
 * comes from a row an agent wrote, and rows older than the ingress check exist,
 * so what counts is whether a request reaches the listener.
 */
describe('SignedUrlService — endpoint SSRF', () => {
  const originalEnv = process.env.NODE_ENV;
  let server: Server;
  let port: number;
  let hits: string[];
  let service: SignedUrlService;
  let platformStore: S3ArtifactStore;
  let instance: { metadata: Record<string, string> };

  beforeEach(async () => {
    hits = [];
    server = createServer((req, res) => {
      hits.push(`${req.method} ${req.url}`);
      res.statusCode = 204;
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;

    const manager = { connection: {} };
    instance = { connectorInstanceId: 'ci-1', organizationId: 'org-1', secretRefId: 'sr-1', metadata: { accessKeyId: 'AKIA', region: 'us-east-1', bucket: 'my-index' } } as { metadata: Record<string, string> };
    const connectors = { findOne: jest.fn().mockResolvedValue(instance), manager } as unknown as Repository<ConnectorInstance>;
    const secretRefs = { findOne: jest.fn().mockResolvedValue({ secretRefId: 'sr-1' }) } as unknown as Repository<SecretRef>;
    const secrets = { resolve: jest.fn().mockResolvedValue(JSON.stringify({ secretAccessKey: 's' })) } as unknown as SecretRefService;
    Object.assign(process.env, { KF_S3_BUCKET: 'platform', KF_S3_ENDPOINT: `http://127.0.0.1:${port}`, KF_S3_ACCESS_KEY_ID: 'PLATFORMKEY', KF_S3_SECRET_ACCESS_KEY: 's' });
    platformStore = new S3ArtifactStore();
    service = new SignedUrlService(connectors, connectors, secretRefs, secrets, new CredentialSsrfGuardService(), platformStore);
  });

  afterEach(async () => {
    process.env.NODE_ENV = originalEnv;
    service.onModuleDestroy();
    platformStore.onModuleDestroy();
    for (const key of ['KF_S3_BUCKET', 'KF_S3_ENDPOINT', 'KF_S3_ACCESS_KEY_ID', 'KF_S3_SECRET_ACCESS_KEY']) delete process.env[key];
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  });

  const artifact = (endpoint: unknown) =>
    ({
      runArtifactId: 'a-1',
      organizationId: 'org-1',
      destinationKind: DestinationKindENUM.S3,
      destinationRef: { bucket: 'my-index', bucketKey: '_doc/1', region: 'us-east-1', endpoint, connectorInstanceId: 'ci-1' },
    }) as unknown as RunArtifact;

  // svc-006-06. The endpoint of the platform is the operator's, so it may be a local one.
  describe('a step trace in the bucket of the platform', () => {
    const KEY = 'step-traces/org-1/run-1/steps.jsonl';
    const trace = (over: Partial<RunArtifact> = {}, ref: Record<string, unknown> = {}) =>
      ({
        runArtifactId: 'a-1',
        organizationId: 'org-1',
        flowRunId: 'run-1',
        vertexId: 'run',
        destinationKind: DestinationKindENUM.S3,
        destinationRef: { bucket: 'platform', bucketKey: KEY, region: 'us-east-1', connectorInstanceId: PLATFORM_S3_SENTINEL, ...ref },
        ...over,
      }) as unknown as RunArtifact;

    it('is deleted with the credentials of the platform, and never signed: only svc takes the credentials out of it (svc-1011-01)', async () => {
      process.env.NODE_ENV = 'production';
      expect(await service.mint('org-1', trace())).toBeNull();
      expect(await service.deleteObject('org-1', trace())).toBe('deleted');
      expect(hits).toEqual([`DELETE /platform/${KEY}?x-id=DeleteObject`]);
    });

    const SUM = 'a'.repeat(64);
    it('is deleted when the checksum of its row is in the key (svc-1014-01)', async () => {
      const key = `step-traces/org-1/run-1/${SUM}.jsonl`;
      expect(await service.deleteObject('org-1', trace({ checksum: SUM }, { bucketKey: key }))).toBe('deleted');
      expect(hits).toEqual([`DELETE /platform/${key}?x-id=DeleteObject`]);
    });

    // The runner reports the destination of its files. It must not reach the bucket of the
    // platform by naming it.
    it.each([
      ['a row that svc did not write', trace({ vertexId: 'v1' })],
      ['the key of another organization', trace({}, { bucketKey: 'step-traces/org-2/run-1/steps.jsonl' })],
      ['the key of another run', trace({}, { bucketKey: 'step-traces/org-1/run-2/steps.jsonl' })],
      ['a key with another checksum', trace({ checksum: 'b'.repeat(64) }, { bucketKey: `step-traces/org-1/run-1/${SUM}.jsonl` })],
      ['another bucket', trace({}, { bucket: 'other' })],
    ])('is refused for %s', async (_what, row) => {
      expect(await service.mint('org-1', row)).toBeNull();
      expect(await service.deleteObject('org-1', row)).toBe('incomplete_ref');
      expect(hits).toEqual([]);
    });
  });

  it.each(['127.0.0.1', 'localhost'])('sends nothing to %s in a deployed environment', async (host) => {
    process.env.NODE_ENV = 'production';
    await expect(service.deleteObject('org-1', artifact(`http://${host}:${port}`))).rejects.toMatchObject({ response: { code: 'CONNECTOR_HOST_NOT_ALLOWED' } });
    expect(hits).toEqual([]);
  });

  // The AWS SDK also takes an endpoint as an object. Rows stored before the check
  // on createBatch may hold one. (svc-007-01)
  it.each<[string, () => unknown]>([
    ['a parsed endpoint', () => ({ protocol: 'http:', hostname: '127.0.0.1', port, path: '/' })],
    ['{ url }', () => ({ url: `http://127.0.0.1:${port}` })],
    ['{ url } with a parsed url', () => ({ url: { protocol: 'http:', hostname: '127.0.0.1', port, path: '/' } })],
    ['an array', () => [`http://127.0.0.1:${port}`]],
    ['a number', () => 2130706433],
  ])('sends nothing to an endpoint that is not a string: %s', async (_name, build) => {
    for (const env of ['production', 'test']) {
      process.env.NODE_ENV = env;
      await expect(service.deleteObject('org-1', artifact(build()))).resolves.toBe('incomplete_ref');
      await expect(service.mint('org-1', artifact(build()))).resolves.toBeNull();
    }
    expect(hits).toEqual([]);
  });

  // The browser of a user opens the link, so it may only lead to the storage of the connector.
  describe('the host of a download link (web-022-01)', () => {
    const R2 = 'https://account.r2.cloudflarestorage.com';

    it.each([
      ['the connector has the same', R2, R2],
      ['the connector has the same, written another way', 'https://Account.R2.cloudflarestorage.com:443/', R2],
    ])('is that of the row if %s', async (_what, configured, endpoint) => {
      instance.metadata.endpoint = configured;
      expect(await service.mint('org-1', artifact(endpoint))).toMatch(/^https:\/\/account\.r2\.cloudflarestorage\.com\/my-index\/_doc\/1\?/);
    });

    it('is AWS for a row without an endpoint', async () => {
      instance.metadata.endpoint = R2;
      expect(await service.mint('org-1', artifact(undefined))).toMatch(/^https:\/\/my-index\.s3\.us-east-1\.amazonaws\.com\/_doc\/1\?/);
    });

    it.each([
      ['another host', R2, 'https://evil.example'],
      ['another port', R2, `${R2}:8443`],
      ['no https any more', R2, 'http://account.r2.cloudflarestorage.com'],
      ['a host in front of which the right one stands', R2, `${R2}.evil.example`],
      ['no address', R2, 'evil'],
      ['a host, while the connector has none', '', 'https://evil.example'],
    ])('there is none if the row has %s', async (_what, configured, endpoint) => {
      instance.metadata.endpoint = configured;
      expect(await service.mint('org-1', artifact(endpoint))).toBeNull();
    });

    // Rows from before the check of the destination can hold any text as region. Two of them must
    // never share a client, or the second gets the address of the first.
    it('is never that of another row whose region and endpoint read the same when joined', async () => {
      const row = (region: string, endpoint?: string) => {
        const a = artifact(endpoint);
        Object.assign(a.destinationRef as object, { region });
        return a;
      };
      expect(await service.mint('org-1', row('us-east-1', 'https://evil.example/|'))).toBeNull();
      expect(await service.mint('org-1', row('us-east-1|https://evil.example/'))).toBeNull();
    });
  });

  describe('a server that accepts and never answers', () => {
    let deaf: NetServer;
    let sockets: Socket[];
    beforeEach(async () => {
      sockets = [];
      deaf = createNetServer((socket) => {
        sockets.push(socket);
        socket.on('error', () => undefined);
        socket.resume();
      });
      await new Promise<void>((r) => deaf.listen(0, '127.0.0.1', r));
    });
    afterEach(async () => {
      for (const s of sockets) s.destroy();
      await new Promise((r) => deaf.close(r));
    });

    it('aborts the request at the time limit, retries included, and closes the socket', async () => {
      service['deleteTimeoutMs'] = 300;
      const started = Date.now();
      await expect(service.deleteObject('org-1', artifact(`http://localhost:${(deaf.address() as AddressInfo).port}`))).rejects.toBeInstanceOf(S3DeleteTimeoutError);
      expect(Date.now() - started).toBeLessThan(2_000);
      await new Promise((r) => setTimeout(r, 50));
      expect(sockets).toHaveLength(1);
      expect(sockets[0].closed).toBe(true);
    }, 5_000);
  });

  // After an answer only the one file waits, otherwise the whole bucket. (svc-936-02)
  describe('isAnswerOfS3', () => {
    const failure = (endpoint: string) =>
      service.deleteObject('org-1', artifact(endpoint)).then(
        () => Promise.reject(new Error('should fail')),
        (err: unknown) => err,
      );

    it.each<[string, number, string]>([
      ['a locked object', 403, '<Error><Code>AccessDenied</Code><Message>Object is WORM protected</Message></Error>'],
      ['an error without a body', 403, ''],
      ['a page of a proxy', 502, '<html>Bad gateway'],
      ['an error of the server', 503, '<Error><Code>SlowDown</Code></Error>'],
    ])('is true for %s', async (_what, status, body) => {
      server.removeAllListeners('request').on('request', (_req, res: ServerResponse) => void res.writeHead(status, { 'content-type': 'application/xml' }).end(body));
      expect(isAnswerOfS3(await failure(`http://localhost:${port}`))).toBe(true);
    });

    it('is false when nobody answers', async () => {
      server.removeAllListeners('request').on('request', (req) => void req.socket.destroy());
      expect(isAnswerOfS3(await failure(`http://localhost:${port}`))).toBe(false);
      expect(isAnswerOfS3(await failure('http://nothing.invalid'))).toBe(false);
      expect(isAnswerOfS3(new S3DeleteTimeoutError(1))).toBe(false);
      process.env.NODE_ENV = 'production';
      expect(isAnswerOfS3(await failure(`http://localhost:${port}`))).toBe(false);
    });
  });

  it('refuses at connect time when the name turns private after the check (DNS rebinding)', async () => {
    process.env.NODE_ENV = 'production';
    // Stands in for the first, public answer: the check passes, the socket must not.
    jest.spyOn(service['ssrfGuard'], 'enforceUrlSsrfGuard').mockResolvedValue(undefined);
    await expect(service.deleteObject('org-1', artifact(`http://localhost:${port}`))).rejects.toThrow('host not allowed');
    expect(hits).toEqual([]);
  });

  it('still reaches a local S3 (LocalStack, MinIO) in development', async () => {
    await expect(service.deleteObject('org-1', artifact(`http://localhost:${port}`))).resolves.toBe('deleted');
    expect(hits).toEqual(['DELETE /my-index/_doc/1?x-id=DeleteObject']);
  });
});
