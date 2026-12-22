import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Repository } from 'typeorm';
import type { ConnectorInstance, SecretRef } from '@kineticflux/shared-dto';
import type { RunArtifact } from '@kineticflux/shared-dto/run-artifact/run-artifact.entity';
import { DestinationKindENUM } from '@kineticflux/shared-dto/enums/index';
import { CredentialSsrfGuardService } from '../../connectors/services/credentialSsrfGuard.service.js';
import type { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { SignedUrlService } from './signed-url.service.js';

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
    const instance = { connectorInstanceId: 'ci-1', organizationId: 'org-1', secretRefId: 'sr-1', metadata: { accessKeyId: 'AKIA', region: 'us-east-1', bucket: 'b' } };
    const connectors = { findOne: jest.fn().mockResolvedValue(instance), manager } as unknown as Repository<ConnectorInstance>;
    const secretRefs = { findOne: jest.fn().mockResolvedValue({ secretRefId: 'sr-1' }) } as unknown as Repository<SecretRef>;
    const secrets = { resolve: jest.fn().mockResolvedValue(JSON.stringify({ secretAccessKey: 's' })) } as unknown as SecretRefService;
    service = new SignedUrlService(connectors, connectors, secretRefs, secrets, new CredentialSsrfGuardService());
  });

  afterEach(async () => {
    process.env.NODE_ENV = originalEnv;
    service.onModuleDestroy();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  });

  const artifact = (endpoint: string) =>
    ({
      runArtifactId: 'a-1',
      organizationId: 'org-1',
      destinationKind: DestinationKindENUM.S3,
      destinationRef: { bucket: 'my-index', bucketKey: '_doc/1', region: 'us-east-1', endpoint, connectorInstanceId: 'ci-1' },
    }) as unknown as RunArtifact;

  it.each(['127.0.0.1', 'localhost'])('sends nothing to %s in a deployed environment', async (host) => {
    process.env.NODE_ENV = 'production';
    await expect(service.deleteObject('org-1', artifact(`http://${host}:${port}`))).rejects.toMatchObject({ response: { code: 'CONNECTOR_HOST_NOT_ALLOWED' } });
    expect(hits).toEqual([]);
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
