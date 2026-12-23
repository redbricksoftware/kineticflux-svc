import { BadRequestException } from '@nestjs/common';
import { jest as jestEsm } from '@jest/globals';

// Mock the DNS-resolving primitive so no test issues a real DNS query. Default:
// resolves (public host). Tests that exercise a rejection override per-block.
const assertPublicUrlAsyncMock = jestEsm.fn<(url: string, field: string) => Promise<void>>().mockResolvedValue(undefined);
jestEsm.unstable_mockModule('@kineticflux/shared-dto/network', () => ({
  assertPublicUrlAsync: assertPublicUrlAsyncMock,
  assertPublicUrlSync: jest.fn(),
}));

// The guard asks DNS for the reason of a refusal. No test here is about that.
jestEsm.unstable_mockModule('../../shared/network/classifyPublicUrl.js', () => ({ classifyPublicUrl: () => Promise.resolve('blocked') }));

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

    // A client library may accept more than a string (the AWS SDK takes an endpoint
    // object, kafkajs a broker array), so a value this guard cannot read is not a
    // value it may wave through. (svc-007-01)
    it.each([
      ['s3', 'endpoint', { protocol: 'http:', hostname: '127.0.0.1', port: 80, path: '/' }],
      ['s3', 'endpoint', ['http://127.0.0.1']],
      ['generic_http', 'tokenUrl', ['http://127.0.0.1']],
      ['ldap', 'url', ['ldap://127.0.0.1']],
      ['elasticsearch', 'baseUrl', { url: 'http://127.0.0.1' }],
      ['redis-streams', 'host', ['127.0.0.1']],
      ['sftp', 'host', ['127.0.0.1']],
      ['zendesk', 'subdomain', ['evil.com/#']],
      ['datadog', 'site', ['evil.com']],
      ['mongodb', 'connectionString', ['mongodb://127.0.0.1/db']],
      ['kafka', 'brokers', ['127.0.0.1:9092']],
      // JSON.parse turns a one-element array back into its string.
      ['gcs', 'serviceAccountJson', ['{"type":"external_account"}']],
    ])('%s: refuses a %s that is not a string', async (vendor, field, value) => {
      await expect(service.enforceSchemaRegisteredUrlSsrfGuard(vendor, { [field]: value })).rejects.toMatchObject({ response: { errors: [{ property: field }] } });
      // Absent stays the schema validator's business.
      await expect(service.enforceSchemaRegisteredUrlSsrfGuard(vendor, { [field]: undefined })).resolves.toBeUndefined();
      await expect(service.enforceSchemaRegisteredUrlSsrfGuard(vendor, { [field]: null })).resolves.toBeUndefined();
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

  describe('Google service-account credential-type confusion (F3)', () => {
    const VENDORS = ['bigquery', 'gcs', 'pubsub', 'vertex-ai'] as const;

    const realisticKey = JSON.stringify({
      type: 'service_account',
      project_id: 'test-project',
      client_email: 'svc@test-project.iam.gserviceaccount.com',
      private_key: '-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----\n',
      token_uri: 'https://oauth2.googleapis.com/token',
    });

    it.each(VENDORS)('accepts a real service_account key file (%s)', async (vendor) => {
      await expect(service.enforceSchemaRegisteredUrlSsrfGuard(vendor, { serviceAccountJson: realisticKey })).resolves.toBeUndefined();
    });

    // The four GoogleAuth.fromJSON branches that read an attacker-controlled URL
    // out of the blob. Each must be rejected by the ALLOWLIST, not by enumerating
    // them — a fifth branch added by Google must fail closed too.
    const REJECTED_TYPES: Array<[string, Record<string, unknown>]> = [
      ['external_account', { credential_source: { url: 'http://169.254.169.254/' } }],
      ['impersonated_service_account', { service_account_impersonation_url: 'http://169.254.169.254/' }],
      ['external_account_authorized_user', { token_url: 'http://169.254.169.254/' }],
      ['gdch_service_account', { token_uri: 'http://169.254.169.254/' }],
      ['some_future_google_type', {}],
    ];

    it.each(REJECTED_TYPES)('rejects type=%s', async (type, extra) => {
      const err = await service.enforceSchemaRegisteredUrlSsrfGuard('bigquery', { serviceAccountJson: JSON.stringify({ type, ...extra }) }).catch((e: unknown) => e);

      expect(responseBody(err)).toMatchObject({ code: 'INVALID_GOOGLE_SERVICE_ACCOUNT' });
    });

    it('rejects a blob with no type field at all', async () => {
      const err = await service.enforceSchemaRegisteredUrlSsrfGuard('gcs', { serviceAccountJson: JSON.stringify({ project_id: 'p' }) }).catch((e: unknown) => e);

      expect(responseBody(err)).toMatchObject({ code: 'INVALID_GOOGLE_SERVICE_ACCOUNT' });
    });

    it('rejects a non-object blob', async () => {
      const err = await service.enforceSchemaRegisteredUrlSsrfGuard('pubsub', { serviceAccountJson: '["not","an","object"]' }).catch((e: unknown) => e);

      expect(responseBody(err)).toMatchObject({ code: 'INVALID_GOOGLE_SERVICE_ACCOUNT' });
    });

    it('rejects invalid JSON without leaking the blob', async () => {
      const err = await service.enforceSchemaRegisteredUrlSsrfGuard('vertex-ai', { serviceAccountJson: '{"type":' }).catch((e: unknown) => e);

      const body = responseBody(err);
      expect(body).toMatchObject({ code: 'INVALID_GOOGLE_SERVICE_ACCOUNT' });
      expect(JSON.stringify(body)).not.toContain('"type":');
    });

    it('never echoes the attacker-supplied type verbatim', async () => {
      const err = await service.enforceSchemaRegisteredUrlSsrfGuard('bigquery', { serviceAccountJson: JSON.stringify({ type: '<script>alert(1)</script>\nX' }) }).catch((e: unknown) => e);

      const serialized = JSON.stringify(responseBody(err));
      expect(serialized).not.toContain('<script>');
      expect(serialized).not.toContain('\\n');
    });

    // THE decisive test: unlike every host check in this switch, the type check is
    // NOT environment-gated. A non-service_account blob is never legitimate.
    it('still rejects in a NON-deployed env, unlike the host checks', async () => {
      isDeployedEnvMock.mockReturnValue(false);

      const err = await service.enforceSchemaRegisteredUrlSsrfGuard('bigquery', { serviceAccountJson: JSON.stringify({ type: 'external_account' }) }).catch((e: unknown) => e);

      expect(responseBody(err)).toMatchObject({ code: 'INVALID_GOOGLE_SERVICE_ACCOUNT' });
    });

    // The credential-test controller (controllers/credentialTest.controller.ts)
    // reaches the dispatcher through this delegate, so the Test-connection surface
    // the F3 CRITICAL was exploitable through is covered by the same check.
    it('rejects through enforceCredentialFieldsSsrfGuard (credential-test surface)', async () => {
      const err = await service.enforceCredentialFieldsSsrfGuard('gcs', { serviceAccountJson: JSON.stringify({ type: 'impersonated_service_account' }) }).catch((e: unknown) => e);

      expect(responseBody(err)).toMatchObject({ code: 'INVALID_GOOGLE_SERVICE_ACCOUNT' });
    });

    it('leaves a missing serviceAccountJson to the schema validator', async () => {
      await expect(service.enforceSchemaRegisteredUrlSsrfGuard('bigquery', {})).resolves.toBeUndefined();
    });

    // Negative control: a non-Google vendor carrying the same key name is NOT
    // parsed by this check — the vendor set gates it, so an unrelated connector
    // cannot start failing on a field that happens to share the name.
    it('ignores serviceAccountJson on a vendor outside the Google set', async () => {
      await expect(service.enforceSchemaRegisteredUrlSsrfGuard('slack', { serviceAccountJson: '{"type":"external_account"}' })).resolves.toBeUndefined();
    });
  });
});
