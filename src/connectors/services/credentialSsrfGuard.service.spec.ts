import { BadRequestException } from '@nestjs/common';
import { jest as jestEsm } from '@jest/globals';

// Mock the DNS-resolving primitive so no test issues a real DNS query. Default:
// resolves (public host). Tests that exercise a rejection override per-block.
const assertPublicUrlAsyncMock = jestEsm.fn<(url: string, field: string) => Promise<void>>().mockResolvedValue(undefined);
jestEsm.unstable_mockModule('@kineticflux/shared-dto/network', () => ({
  assertPublicUrlAsync: assertPublicUrlAsyncMock,
  assertPublicUrlSync: jest.fn(),
}));

// Mock node:dns/promises so the mongodb+srv:// SRV path never hits real DNS.
const resolveSrvMock = jestEsm.fn<() => Promise<Array<{ name: string; port: number; priority: number; weight: number }>>>().mockResolvedValue([]);
jestEsm.unstable_mockModule('node:dns/promises', () => ({
  resolveSrv: resolveSrvMock,
  default: { resolveSrv: resolveSrvMock },
}));

// The guard is gated on isDeployedEnv() (CONNSAVE-SSRF D3). This suite runs
// under NODE_ENV=test, where the REAL isDeployedEnv() returns false — every
// enforcement test would go vacuous. Mock it to `true` (deployed) by default so
// each test states its own environment explicitly.
const isDeployedEnvMock = jestEsm.fn<() => boolean>().mockReturnValue(true);
jestEsm.unstable_mockModule('../../shared/config/isDeployedEnv.js', () => ({
  isDeployedEnv: isDeployedEnvMock,
}));

const { CredentialSsrfGuardService } = await import('./credentialSsrfGuard.service.js');

/** Read the validation-error body off a thrown BadRequestException. */
function responseBody(err: unknown): Record<string, unknown> {
  expect(err).toBeInstanceOf(BadRequestException);
  return (err as BadRequestException).getResponse() as Record<string, unknown>;
}

describe('CredentialSsrfGuardService', () => {
  let service: InstanceType<typeof CredentialSsrfGuardService>;

  beforeEach(() => {
    jest.clearAllMocks();
    assertPublicUrlAsyncMock.mockResolvedValue(undefined);
    resolveSrvMock.mockResolvedValue([]);
    isDeployedEnvMock.mockReturnValue(true);
    service = new CredentialSsrfGuardService();
  });

  describe('CONNSAVE-SSRF: isDeployedEnv gate + error contract', () => {
    it('no-ops every enforce method when isDeployedEnv() is false (dev carve-out)', async () => {
      isDeployedEnvMock.mockReturnValue(false);
      // assertPublicUrlAsync REJECTS throughout this test — so a resolved call
      // can only mean the gate returned early, never that a DNS check passed.
      assertPublicUrlAsyncMock.mockRejectedValue(new Error('blocked'));

      await expect(service.enforceSftpHostSsrfGuard('127.0.0.1')).resolves.toBeUndefined();
      await expect(service.enforceHostSsrfGuard('127.0.0.1', 'Redis')).resolves.toBeUndefined();
      await expect(service.enforceUrlSsrfGuard('http://127.0.0.1', 'baseUrl', 'Elasticsearch')).resolves.toBeUndefined();
      await expect(service.enforceSchemaRegisteredUrlSsrfGuard('sftp', { host: '127.0.0.1' })).resolves.toBeUndefined();
      await expect(service.enforceMongoConnectionStringSsrfGuard('mongodb://127.0.0.1/db')).resolves.toBeUndefined();
      await expect(service.enforceKafkaBrokersSsrfGuard('127.0.0.1:9092')).resolves.toBeUndefined();
      // enforceCredentialFieldsSsrfGuard inherits the gate via its delegate.
      await expect(service.enforceCredentialFieldsSsrfGuard('sftp', { host: '127.0.0.1' })).resolves.toBeUndefined();

      expect(assertPublicUrlAsyncMock).not.toHaveBeenCalled();
    });

    it('still enforces every method when isDeployedEnv() is true', async () => {
      assertPublicUrlAsyncMock.mockRejectedValue(new Error('blocked'));

      await expect(service.enforceSftpHostSsrfGuard('10.0.0.1')).rejects.toBeInstanceOf(BadRequestException);
      await expect(service.enforceHostSsrfGuard('10.0.0.1', 'Redis')).rejects.toBeInstanceOf(BadRequestException);
      await expect(service.enforceUrlSsrfGuard('http://10.0.0.1', 'baseUrl', 'Elasticsearch')).rejects.toBeInstanceOf(BadRequestException);
      await expect(service.enforceSchemaRegisteredUrlSsrfGuard('sftp', { host: '10.0.0.1' })).rejects.toBeInstanceOf(BadRequestException);
      await expect(service.enforceMongoConnectionStringSsrfGuard('mongodb://10.0.0.1/db')).rejects.toBeInstanceOf(BadRequestException);
      await expect(service.enforceKafkaBrokersSsrfGuard('10.0.0.1:9092')).rejects.toBeInstanceOf(BadRequestException);
      await expect(service.enforceCredentialFieldsSsrfGuard('sftp', { host: '10.0.0.1' })).rejects.toBeInstanceOf(BadRequestException);
    });

    it('ssrf rejection carries the honest message and CONNECTOR_HOST_NOT_ALLOWED code', async () => {
      assertPublicUrlAsyncMock.mockRejectedValue(new Error('blocked'));
      const err = await service.enforceSftpHostSsrfGuard('10.0.0.1').catch((e: unknown) => e);
      const body = responseBody(err);
      expect(body.message).toBe('host not allowed (resolves to private/loopback/metadata address)');
      expect(body.code).toBe('CONNECTOR_HOST_NOT_ALLOWED');
      expect(body.message).not.toContain('credentials'); // never "Invalid <vendor> credentials" again
    });

    // The same contract on every other ssrf-constraint throw site — a vendor
    // label must never leak back into the message.
    it.each([
      ['enforceHostSsrfGuard', async (s: InstanceType<typeof CredentialSsrfGuardService>) => s.enforceHostSsrfGuard('10.0.0.1', 'Redis'), 'host'],
      ['enforceUrlSsrfGuard', async (s: InstanceType<typeof CredentialSsrfGuardService>) => s.enforceUrlSsrfGuard('http://10.0.0.1', 'baseUrl', 'Elasticsearch'), 'baseUrl'],
    ])('%s carries the honest message + code and keeps its errors[].property', async (_name, invoke, property) => {
      assertPublicUrlAsyncMock.mockRejectedValue(new Error('blocked'));
      const err = await invoke(service).catch((e: unknown) => e);
      const body = responseBody(err);
      expect(body.message).toBe('host not allowed (resolves to private/loopback/metadata address)');
      expect(body.code).toBe('CONNECTOR_HOST_NOT_ALLOWED');
      const errors = body.errors as Array<{ property?: string; constraints?: Record<string, string> }>;
      expect(errors[0].property).toBe(property);
      expect(Object.keys(errors[0].constraints ?? {})).toContain('ssrf');
    });

    it('mongodb SRV-resolution failure is an ssrf rejection and carries the new message + code', async () => {
      resolveSrvMock.mockRejectedValue(new Error('ENOTFOUND'));
      const err = await service.enforceMongoConnectionStringSsrfGuard('mongodb+srv://seed.example.com/db').catch((e: unknown) => e);
      const body = responseBody(err);
      expect(body.message).toBe('host not allowed (resolves to private/loopback/metadata address)');
      expect(body.code).toBe('CONNECTOR_HOST_NOT_ALLOWED');
    });

    // Format-constraint rejections are NOT ssrf rejections — they describe a
    // malformed field, not a blocked target, and keep their existing messages.
    it('leaves the two format-constraint throws untouched', async () => {
      const mongoErr = await service.enforceMongoConnectionStringSsrfGuard('not-a-mongo-uri').catch((e: unknown) => e);
      const mongoBody = responseBody(mongoErr);
      expect(mongoBody.message).toBe('Invalid MongoDB credentials');
      expect(mongoBody.code).toBeUndefined();

      const kafkaErr = await service.enforceKafkaBrokersSsrfGuard('user@broker.example.com:9092').catch((e: unknown) => e);
      const kafkaBody = responseBody(kafkaErr);
      expect(kafkaBody.message).toBe('Invalid Kafka credentials');
      expect(kafkaBody.code).toBeUndefined();
    });
  });
});
