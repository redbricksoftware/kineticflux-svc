import { Test } from '@nestjs/testing';
import { BadRequestException } from '@nestjs/common';
import { jest as jestEsm } from '@jest/globals';
import type { ConnectorRegistryService as ConnectorRegistryServiceType, TestAdapter } from './connectorRegistry.service.js';
import { CredentialTestStatusENUM } from '@kineticflux/shared-dto';

// ── ESM mock setup ────────────────────────────────────────────────────────────
// Declare each testCredentials mock fn before registering the module mock so
// they can be referenced in the describe blocks below.  jestEsm.unstable_mockModule
// must precede the dynamic import of the SUT.

// Mock assertPublicUrlAsync from shared-dto/network (sec G6/G7 — replaces the
// legacy prod-only isBlockedSsrfHostname gate). Default resolves (public host).
//
// Spread the real module first: every module pulled into this graph (svc's own
// code plus runner's engine/ssrf.js, shared/hmacSigner.js, components/shared/net)
// links against this mock, so ANY named export it omits is a hard link error at
// suite load, not a test failure. Enumerating the exports by hand — which is what
// the internal-HMAC block below used to do — made the suite break every time
// runner picked up a new shared-dto/network import. Only the symbols a test
// actually steers are overridden below.
const assertPublicUrlAsync = jest.fn().mockResolvedValue(undefined);
const assertPublicUrlSync = jest.fn();
jestEsm.unstable_mockModule('@kineticflux/shared-dto/network', () => ({
  ...jestEsm.requireActual<typeof import('@kineticflux/shared-dto/network')>('@kineticflux/shared-dto/network'),
  assertPublicUrlAsync,
  assertPublicUrlSync,
  isBlockedIp: jest.fn().mockReturnValue(false),
  normalizeNumericHost: jest.fn((h: string) => h),
  signWebhookBody: jest.fn().mockReturnValue('sha256=mock'),
  verifyWebhookSignature: jest.fn().mockReturnValue(true),
  parseWebhookTimestamp: jest.fn().mockReturnValue(Date.now()),
}));

// The guard asks DNS for the reason of a refusal. No test here is about that.
jestEsm.unstable_mockModule('../../shared/network/classifyPublicUrl.js', () => ({ classifyPublicUrl: () => Promise.resolve('blocked') }));

// Credential probes are mocked at the F4 entries the registry now imports:
// the driver-free `/credentials` entry for the light ones, and the per-vendor
// `/credentials/probes/<vendor>` subpath for the SDK-backed ones (which the
// registry `await import()`s on demand). requireActual keeps the real
// credential SCHEMAS — only the probe functions are replaced.
const adpTestCredentials = jest.fn();
const s3TestCredentials = jest.fn();
const sftpTestCredentials = jest.fn();
const stripeTestCredentials = jest.fn();
const hubspotTestCredentials = jest.fn();
const pipedriveTestCredentials = jest.fn();
const calendlyTestCredentials = jest.fn();
const azureBlobTestCredentials = jest.fn();
const salesforceTestCredentials = jest.fn();
const anthropicTestCredentials = jest.fn();
const openaiTestCredentials = jest.fn();
const ollamaTestCredentials = jest.fn();
const slackTestCredentials = jest.fn();
const googleTestCredentials = jest.fn();
const elasticsearchTestCredentials = jest.fn();
const woocommerceTestCredentials = jest.fn();
const databricksTestCredentials = jest.fn();
// CONNREG-1-2: the remaining SSRF-gated vendors. Every vendor in
// SSRF_GATED_VENDORS is mocked so the gate table can be exercised end-to-end
// (both directions) without any probe reaching a real network.
const oktaTestCredentials = jest.fn();
const zuoraTestCredentials = jest.fn();
const gitlabTestCredentials = jest.fn();
const canvasTestCredentials = jest.fn();
const magentoTestCredentials = jest.fn();
const connectwiseTestCredentials = jest.fn();
const qdrantTestCredentials = jest.fn();
const weaviateTestCredentials = jest.fn();
const splunkTestCredentials = jest.fn();
const shopwareTestCredentials = jest.fn();
const sugarcrmTestCredentials = jest.fn();
const redisStreamsTestCredentials = jest.fn();
const rabbitmqTestCredentials = jest.fn();
const kafkaTestCredentials = jest.fn();

jestEsm.unstable_mockModule('@kineticflux/runner/credentials', () => {
  const actual = jestEsm.requireActual<typeof import('@kineticflux/runner/credentials')>('@kineticflux/runner/credentials');
  return {
    ...actual,
    adpTestCredentials,
    pipedriveTestCredentials,
    calendlyTestCredentials,
    anthropicTestCredentials,
    openaiTestCredentials,
    ollamaTestCredentials,
    googleTestCredentials,
    elasticsearchTestCredentials,
    woocommerceTestCredentials,
    databricksTestCredentials,
    oktaTestCredentials,
    zuoraTestCredentials,
    gitlabTestCredentials,
    canvasTestCredentials,
    magentoTestCredentials,
    connectwiseTestCredentials,
    qdrantTestCredentials,
    weaviateTestCredentials,
    splunkTestCredentials,
    shopwareTestCredentials,
    sugarcrmTestCredentials,
  };
});

jestEsm.unstable_mockModule('@kineticflux/runner/credentials/probes/s3', () => ({ s3TestCredentials }));
jestEsm.unstable_mockModule('@kineticflux/runner/credentials/probes/sftp', () => ({ sftpTestCredentials }));
jestEsm.unstable_mockModule('@kineticflux/runner/credentials/probes/stripe', () => ({ stripeTestCredentials }));
jestEsm.unstable_mockModule('@kineticflux/runner/credentials/probes/hubspot', () => ({ hubspotTestCredentials }));
jestEsm.unstable_mockModule('@kineticflux/runner/credentials/probes/azure-blob', () => ({ azureBlobTestCredentials }));
jestEsm.unstable_mockModule('@kineticflux/runner/credentials/probes/salesforce', () => ({ salesforceTestCredentials }));
jestEsm.unstable_mockModule('@kineticflux/runner/credentials/probes/slack', () => ({ slackTestCredentials }));
jestEsm.unstable_mockModule('@kineticflux/runner/credentials/probes/redis-streams', () => ({ redisStreamsTestCredentials }));
jestEsm.unstable_mockModule('@kineticflux/runner/credentials/probes/kafka', () => ({ kafkaTestCredentials }));
jestEsm.unstable_mockModule('@kineticflux/runner/credentials/probes/rabbitmq', () => ({ rabbitmqTestCredentials }));

// CONNREG-1-3: the adapter-level gates are now gated on isDeployedEnv() like
// every sibling check in CredentialSsrfGuardService (CONNSAVE-SSRF D3). This
// suite runs under NODE_ENV=test, where the REAL predicate returns false and
// every enforcement test would go vacuous — so it is mocked to `true`
// (deployed) by default and each test states its own environment explicitly.
const isDeployedEnvMock = jestEsm.fn<() => boolean>().mockReturnValue(true);
jestEsm.unstable_mockModule('../../shared/config/isDeployedEnv.js', () => ({
  isDeployedEnv: isDeployedEnvMock,
}));

// generic_http has no test adapter (testable: false) — no mock needed.

// SUT must be imported AFTER all jestEsm.unstable_mockModule calls.
const { ConnectorRegistryService, SSRF_GATED_VENDORS, ssrfGateOf, withSsrfGate } = await import('./connectorRegistry.service.js');
const { CredentialSsrfGuardService } = await import('./credentialSsrfGuard.service.js');

describe('ConnectorRegistryService', () => {
  let svc: ConnectorRegistryServiceType;
  let guard: InstanceType<typeof CredentialSsrfGuardService>;

  beforeEach(async () => {
    jest.clearAllMocks();
    // Reset assertPublicUrlAsync to the default "public host, resolves ok" state.
    assertPublicUrlAsync.mockResolvedValue(undefined);
    isDeployedEnvMock.mockReturnValue(true);
    // Real CredentialSsrfGuardService, not a stub: `validateAndRun` dispatches
    // it (CONNREG-1-1) and the point of these tests is that the REAL guard runs
    // on the chokepoint. Its DNS primitive is mocked above, so nothing resolves.
    const m = await Test.createTestingModule({ providers: [ConnectorRegistryService, CredentialSsrfGuardService] }).compile();
    svc = m.get<ConnectorRegistryServiceType>(ConnectorRegistryService);
    guard = m.get(CredentialSsrfGuardService);
  });

  // ─── completeness — alignment invariants enforced in CI ─────────────────────

  describe('completeness', () => {
    it('every registered vendor has either testable=false OR a testAdapter (and vice-versa)', () => {
      // `view.testable` is derived from adapter PRESENCE in the registry;
      // `view.schema.testable` is the schema's own flag. Comparing the two
      // independently-sourced facts proves the invariant without exposing the
      // callable adapter (C-F2 narrowed `entries()` to metadata).
      for (const [, view] of svc.entries()) {
        expect(view.schema.testable === view.testable).toBe(true);
      }
    });

    it('schema.vendor matches the registry key', () => {
      for (const [vendor, reg] of svc.entries()) {
        expect(reg.schema.vendor).toBe(vendor);
      }
    });
  });

  // ─── getSchema ──────────────────────────────────────────────────────────────

  describe('getSchema', () => {
    it('returns the schema for adp', () => {
      const result = svc.getSchema('adp');
      expect(result.vendor).toBe('adp');
      expect(result.testable).toBe(true);
      expect(result.fields.map((f) => f.key)).toEqual(expect.arrayContaining(['clientId', 'clientSecret', 'certificatePem', 'privateKeyPem']));
    });

    it('returns the schema for s3', () => {
      const result = svc.getSchema('s3');
      expect(result.vendor).toBe('s3');
      expect(result.testable).toBe(true);
      expect(result.fields.map((f) => f.key)).toEqual(expect.arrayContaining(['accessKeyId', 'secretAccessKey', 'region', 'bucket', 'endpoint']));
    });

    it('returns the schema for sftp', () => {
      const result = svc.getSchema('sftp');
      expect(result.vendor).toBe('sftp');
      expect(result.testable).toBe(true);
      expect(result.fields.map((f) => f.key)).toEqual(expect.arrayContaining(['host', 'port', 'username', 'authMode', 'password', 'privateKey', 'passphrase', 'hostKeyFingerprint']));
      const authMode = result.fields.find((f) => f.key === 'authMode');
      expect(authMode?.type).toBe('select');
      expect(authMode?.options).toHaveLength(3);
    });

    it('returns the schema for stripe', () => {
      const result = svc.getSchema('stripe');
      expect(result.vendor).toBe('stripe');
      expect(result.testable).toBe(true);
      expect(result.fields.map((f) => f.key)).toEqual(['apiKey']);
      const apiKey = result.fields.find((f) => f.key === 'apiKey');
      expect(apiKey?.type).toBe('password');
      expect(apiKey?.required).toBe(true);
    });

    it('returns the schema for hubspot', () => {
      const result = svc.getSchema('hubspot');
      expect(result.vendor).toBe('hubspot');
      expect(result.testable).toBe(true);
      expect(result.fields.map((f) => f.key)).toEqual(['apiKey']);
    });

    it('returns the schema for pipedrive', () => {
      const result = svc.getSchema('pipedrive');
      expect(result.vendor).toBe('pipedrive');
      expect(result.testable).toBe(true);
      expect(result.fields.map((f) => f.key)).toEqual(['apiKey']);
    });

    it('returns the schema for calendly', () => {
      const result = svc.getSchema('calendly');
      expect(result.vendor).toBe('calendly');
      expect(result.testable).toBe(true);
      expect(result.fields.map((f) => f.key)).toEqual(['apiKey']);
    });

    it('returns the schema for azure-blob', () => {
      const result = svc.getSchema('azure-blob');
      expect(result.vendor).toBe('azure-blob');
      expect(result.testable).toBe(true);
      expect(result.fields.map((f) => f.key)).toEqual(expect.arrayContaining(['accountName', 'accountKey']));
    });

    it('returns the schema for salesforce', () => {
      const result = svc.getSchema('salesforce');
      expect(result.vendor).toBe('salesforce');
      expect(result.testable).toBe(true);
      expect(result.fields.map((f) => f.key)).toEqual(expect.arrayContaining(['myDomainUrl', 'consumerKey', 'consumerSecret']));
    });

    it('returns the schema for anthropic', () => {
      const result = svc.getSchema('anthropic');
      expect(result.vendor).toBe('anthropic');
      expect(result.testable).toBe(true);
      expect(result.fields.map((f) => f.key)).toEqual(['apiKey']);
    });

    it('returns the schema for slack', () => {
      const result = svc.getSchema('slack');
      expect(result.vendor).toBe('slack');
      expect(result.testable).toBe(true);
      expect(result.fields.map((f) => f.key)).toEqual(['botToken']);
      const botToken = result.fields.find((f) => f.key === 'botToken');
      expect(botToken?.type).toBe('password');
      expect(botToken?.required).toBe(true);
    });

    it('returns the schema for google (BYO 3-field paste path; secret-typed fields split to vault)', () => {
      const result = svc.getSchema('google');
      expect(result.vendor).toBe('google');
      expect(result.testable).toBe(true);
      expect(result.fields.map((f) => f.key)).toEqual(['clientId', 'clientSecret', 'refreshToken']);
      // clientId is text-typed → metadata; clientSecret + refreshToken are
      // password-typed → vault under splitCredsByClassification.
      expect(result.fields.find((f) => f.key === 'clientId')?.type).toBe('text');
      expect(result.fields.find((f) => f.key === 'clientSecret')?.type).toBe('password');
      expect(result.fields.find((f) => f.key === 'refreshToken')?.type).toBe('password');
      for (const field of result.fields) {
        expect(field.required).toBe(true);
      }
    });

    it('returns the schema for generic_http (multi-mode discriminator, testable=false)', () => {
      const result = svc.getSchema('generic_http');
      expect(result.vendor).toBe('generic_http');
      expect(result.testable).toBe(false);
      // The discriminator + all per-mode field keys must be present.
      expect(result.fields.map((f) => f.key)).toEqual(expect.arrayContaining(['authType', 'token', 'username', 'password', 'headerName', 'value', 'clientId', 'clientSecret', 'tokenUrl']));
      const authType = result.fields.find((f) => f.key === 'authType');
      expect(authType?.type).toBe('select');
      expect(authType?.required).toBe(true);
      // Five auth modes exposed (NONE, BEARER, BASIC, API_KEY, OAUTH2_CLIENT_CREDENTIALS).
      expect(authType?.options).toHaveLength(5);
      // Every non-discriminator field is gated by requiredWhen on authType.
      for (const field of result.fields) {
        if (field.key === 'authType') continue;
        expect(field.requiredWhen?.fieldKey).toBe('authType');
      }
    });

    it('throws NotFoundException for unknown vendor', () => {
      expect(() => svc.getSchema('made-up')).toThrow(/no credential schema/i);
    });
  });

  // ─── tryGetSchema — soft lookup used by classify/split fall-back ────────────

  describe('tryGetSchema', () => {
    it('returns the same schema shape as getSchema for a known vendor', () => {
      expect(svc.tryGetSchema('adp')?.vendor).toBe('adp');
      expect(svc.tryGetSchema('adp')).toEqual(svc.getSchema('adp'));
    });

    it('returns null for an unregistered vendor (no throw)', () => {
      expect(svc.tryGetSchema('made-up')).toBeNull();
    });
  });

  // ─── vendors / entries ──────────────────────────────────────────────────────

  describe('vendors / entries', () => {
    it('vendors() lists registered slugs', () => {
      expect(svc.vendors()).toEqual(expect.arrayContaining(['adp', 's3', 'sftp', 'stripe', 'hubspot', 'pipedrive', 'calendly', 'azure-blob', 'salesforce', 'anthropic', 'openai', 'ollama', 'google', 'slack', 'generic_http', 'postgres', 'mysql', 'mssql']));
    });

    it('entries() yields every registration', () => {
      const got = [...svc.entries()].map(([v]) => v);
      expect(got).toEqual(expect.arrayContaining(['adp', 's3', 'sftp', 'stripe', 'hubspot', 'pipedrive', 'calendly', 'azure-blob', 'salesforce', 'anthropic', 'openai', 'ollama', 'slack', 'generic_http', 'postgres', 'mysql', 'mssql']));
    });

    // C-F2: the iteration surface is metadata-only. A holder must not be able to
    // pull a raw, ungated `testAdapter` off an entries() result and dial it
    // around the validateAndRun chokepoint (shape gate + layer-1 SSRF guard).
    it('entries() exposes a metadata view WITHOUT a callable adapter (C-F2)', () => {
      for (const [, view] of svc.entries()) {
        expect(view).toHaveProperty('schema');
        expect(typeof view.testable).toBe('boolean');
        // No callable adapter reachable through the public iterator.
        const asRecord = view as unknown as Record<string, unknown>;
        expect('testAdapter' in asRecord).toBe(false);
        expect(typeof asRecord.testAdapter).toBe('undefined');
      }
    });
  });

  // ─── validateAndRun — the public credential-test entrypoint ────────────────
  //
  // After Fix 2, `validateFieldsShape` and `run` are PRIVATE — the registry
  // only exposes `validateAndRun`, which composes the two halves in the
  // correct order (shape gate first, then adapter). These tests route the
  // adapter-dispatch and shape-gate behaviours through that single public
  // surface so callers can't accidentally skip the shape gate.

  // Valid payloads per vendor — enough to satisfy the shape gate so the
  // adapter is actually invoked. Used by the dispatch tests below.
  const VALID_ADP = {
    region: 'na',
    clientId: 'cid',
    clientSecret: 'csec',
    certificatePem: '-----BEGIN CERTIFICATE-----\nx\n-----END CERTIFICATE-----',
    privateKeyPem: '-----BEGIN PRIVATE KEY-----\nx\n-----END PRIVATE KEY-----',
  };
  const VALID_S3 = { accessKeyId: 'x', secretAccessKey: 'y', region: 'us-east-1', bucket: 'b' };
  const VALID_SFTP = { host: 'sftp.example.com', username: 'user', authMode: 'password', password: 'secret' };
  const VALID_STRIPE = { apiKey: 'sk_test_abc123' };
  const VALID_HUBSPOT = { apiKey: 'pat-na1-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' };
  const VALID_PIPEDRIVE = { apiKey: 'a'.repeat(40) };
  const VALID_CALENDLY = { apiKey: 'eyJhAAAAAAAA.test.token' };
  const VALID_AZURE_BLOB = { accountName: 'mystorage', accountKey: 'EXAMPLE_BASE64_KEY_88_CHARS=' };
  const VALID_SALESFORCE = {
    myDomainUrl: 'https://acme.my.salesforce.com',
    consumerKey: 'k',
    consumerSecret: 's',
  };
  const VALID_ANTHROPIC = { apiKey: 'sk-ant-aaa-bbb-ccc' };
  const VALID_OPENAI = { apiKey: 'sk-openai-aaa-bbb-ccc' };
  const VALID_OLLAMA = { baseUrl: 'http://ollama-host:11434' };
  const VALID_SLACK = { botToken: 'xoxb-1111111111-2222222222-AbCdEfGhIjKlMnOpQrStUvWx' };
  const VALID_GOOGLE = {
    clientId: '12345-abc.apps.googleusercontent.com',
    clientSecret: 'GOCSPX-shh-its-a-secret',
    refreshToken: '1//abcRefresh',
  };
  const VALID_GENERIC_HTTP_NONE = { authType: 'NONE' };
  const VALID_GENERIC_HTTP_BEARER = { authType: 'BEARER', token: 'xyz' };

  describe('validateAndRun — adapter dispatch', () => {
    it('returns VERIFIED + durationMs when the adapter returns ok', async () => {
      adpTestCredentials.mockResolvedValue({ ok: true });
      const result = await svc.validateAndRun('adp', VALID_ADP);
      expect(result.status).toBe(CredentialTestStatusENUM.VERIFIED);
      expect(result.durationMs).toBeGreaterThanOrEqual(0);
      expect(result.reason).toBeUndefined();
    });

    it('returns FAILED + reason when adapter returns ok=false', async () => {
      adpTestCredentials.mockResolvedValue({ ok: false, reason: 'invalid_client' });
      const result = await svc.validateAndRun('adp', VALID_ADP);
      expect(result.status).toBe(CredentialTestStatusENUM.FAILED);
      expect(result.reason).toBe('invalid_client');
    });

    it('tests Kafka with the TLS setting that a run will use (svc-035-02)', async () => {
      kafkaTestCredentials.mockResolvedValue({ ok: true });
      const fields = { brokers: 'broker.example.com:9092', saslMechanism: 'PLAIN', username: 'user', password: 'secret' };
      await svc.validateAndRun('kafka', { ...fields, ssl: 'false' });
      await svc.validateAndRun('kafka', { ...fields, ssl: 'true' });
      await svc.validateAndRun('kafka', fields);
      expect(kafkaTestCredentials.mock.calls.map(([given]: [{ ssl: unknown }]) => given.ssl)).toEqual([false, true, true]);
    });

    it('gives up on a server that never answers (svc-035-03)', async () => {
      jest.useFakeTimers();
      try {
        adpTestCredentials.mockReturnValue(new Promise(() => undefined));
        const result = svc.validateAndRun('adp', VALID_ADP);
        await jest.advanceTimersByTimeAsync(40_000);
        expect(await Promise.race([result, Promise.resolve('still waiting')])).toMatchObject({ status: CredentialTestStatusENUM.FAILED, reason: expect.stringMatching(/did not answer/) as string });
      } finally {
        jest.useRealTimers();
      }
    });

    it('throws NotFound for an unregistered vendor (shape gate raises before the adapter)', async () => {
      await expect(svc.validateAndRun('unknown-vendor', {})).rejects.toThrow(/no credential schema/i);
    });

    it('routes s3 to s3TestCredentials and returns VERIFIED on ok', async () => {
      s3TestCredentials.mockResolvedValue({ ok: true });
      const result = await svc.validateAndRun('s3', VALID_S3);
      expect(s3TestCredentials).toHaveBeenCalledWith(VALID_S3);
      expect(result.status).toBe(CredentialTestStatusENUM.VERIFIED);
    });

    it('routes s3 to s3TestCredentials and returns FAILED on error', async () => {
      s3TestCredentials.mockResolvedValue({ ok: false, reason: 'Forbidden: Access Denied' });
      const result = await svc.validateAndRun('s3', VALID_S3);
      expect(result.status).toBe(CredentialTestStatusENUM.FAILED);
      expect(result.reason).toBe('Forbidden: Access Denied');
    });

    it('routes sftp to sftpTestCredentials and returns VERIFIED on ok', async () => {
      sftpTestCredentials.mockResolvedValue({ ok: true });
      const result = await svc.validateAndRun('sftp', VALID_SFTP);
      expect(sftpTestCredentials).toHaveBeenCalledWith(VALID_SFTP);
      expect(result.status).toBe(CredentialTestStatusENUM.VERIFIED);
    });

    it('routes sftp to sftpTestCredentials and returns FAILED on error', async () => {
      sftpTestCredentials.mockResolvedValue({ ok: false, reason: 'AuthError: Authentication failed' });
      const result = await svc.validateAndRun('sftp', VALID_SFTP);
      expect(result.status).toBe(CredentialTestStatusENUM.FAILED);
      expect(result.reason).toBe('AuthError: Authentication failed');
    });

    it('routes stripe to stripeTestCredentials and returns VERIFIED on ok', async () => {
      stripeTestCredentials.mockResolvedValue({ ok: true });
      const result = await svc.validateAndRun('stripe', VALID_STRIPE);
      expect(stripeTestCredentials).toHaveBeenCalledWith(VALID_STRIPE);
      expect(result.status).toBe(CredentialTestStatusENUM.VERIFIED);
    });

    it('routes stripe to stripeTestCredentials and returns FAILED on error', async () => {
      stripeTestCredentials.mockResolvedValue({ ok: false, reason: 'invalid_api_key' });
      const result = await svc.validateAndRun('stripe', VALID_STRIPE);
      expect(result.status).toBe(CredentialTestStatusENUM.FAILED);
      expect(result.reason).toBe('invalid_api_key');
    });

    it('stripe shape gate rejects unknown keys (typo defence) and does not invoke adapter', async () => {
      await expect(svc.validateAndRun('stripe', { apiKey: 'sk_test_x', wrongField: 'oops' })).rejects.toThrow(/invalid credential shape/i);
      expect(stripeTestCredentials).not.toHaveBeenCalled();
    });

    it('invokes the underlying adapter with the supplied fields', async () => {
      adpTestCredentials.mockResolvedValue({ ok: true });
      await svc.validateAndRun('adp', VALID_ADP);
      expect(adpTestCredentials).toHaveBeenCalledWith(VALID_ADP);
    });

    it('routes hubspot to hubspotTestCredentials and returns VERIFIED on ok', async () => {
      hubspotTestCredentials.mockResolvedValue({ ok: true });
      const result = await svc.validateAndRun('hubspot', VALID_HUBSPOT);
      expect(hubspotTestCredentials).toHaveBeenCalledWith(VALID_HUBSPOT);
      expect(result.status).toBe(CredentialTestStatusENUM.VERIFIED);
    });

    it('routes hubspot to hubspotTestCredentials and returns FAILED on error', async () => {
      hubspotTestCredentials.mockResolvedValue({ ok: false, reason: 'unauthorized' });
      const result = await svc.validateAndRun('hubspot', VALID_HUBSPOT);
      expect(result.status).toBe(CredentialTestStatusENUM.FAILED);
      expect(result.reason).toBe('unauthorized');
    });

    it('routes pipedrive to pipedriveTestCredentials and returns VERIFIED on ok', async () => {
      pipedriveTestCredentials.mockResolvedValue({ ok: true });
      const result = await svc.validateAndRun('pipedrive', VALID_PIPEDRIVE);
      expect(pipedriveTestCredentials).toHaveBeenCalledWith(VALID_PIPEDRIVE);
      expect(result.status).toBe(CredentialTestStatusENUM.VERIFIED);
    });

    it('routes pipedrive to pipedriveTestCredentials and returns FAILED on error', async () => {
      pipedriveTestCredentials.mockResolvedValue({ ok: false, reason: 'invalid_api_token' });
      const result = await svc.validateAndRun('pipedrive', VALID_PIPEDRIVE);
      expect(result.status).toBe(CredentialTestStatusENUM.FAILED);
      expect(result.reason).toBe('invalid_api_token');
    });

    it('routes calendly to calendlyTestCredentials and returns VERIFIED on ok', async () => {
      calendlyTestCredentials.mockResolvedValue({ ok: true });
      const result = await svc.validateAndRun('calendly', VALID_CALENDLY);
      expect(calendlyTestCredentials).toHaveBeenCalledWith(VALID_CALENDLY);
      expect(result.status).toBe(CredentialTestStatusENUM.VERIFIED);
    });

    it('routes calendly to calendlyTestCredentials and returns FAILED on error', async () => {
      calendlyTestCredentials.mockResolvedValue({ ok: false, reason: 'invalid_token' });
      const result = await svc.validateAndRun('calendly', VALID_CALENDLY);
      expect(result.status).toBe(CredentialTestStatusENUM.FAILED);
      expect(result.reason).toBe('invalid_token');
    });

    it('routes azure-blob to azureBlobTestCredentials and returns VERIFIED on ok', async () => {
      azureBlobTestCredentials.mockResolvedValue({ ok: true });
      const result = await svc.validateAndRun('azure-blob', VALID_AZURE_BLOB);
      expect(azureBlobTestCredentials).toHaveBeenCalledWith(VALID_AZURE_BLOB);
      expect(result.status).toBe(CredentialTestStatusENUM.VERIFIED);
    });

    it('routes azure-blob to azureBlobTestCredentials and returns FAILED on error', async () => {
      azureBlobTestCredentials.mockResolvedValue({ ok: false, reason: 'AuthenticationFailed' });
      const result = await svc.validateAndRun('azure-blob', VALID_AZURE_BLOB);
      expect(result.status).toBe(CredentialTestStatusENUM.FAILED);
      expect(result.reason).toBe('AuthenticationFailed');
    });

    it('routes salesforce to salesforceTestCredentials and returns VERIFIED on ok', async () => {
      salesforceTestCredentials.mockResolvedValue({ ok: true });
      const result = await svc.validateAndRun('salesforce', VALID_SALESFORCE);
      expect(salesforceTestCredentials).toHaveBeenCalledWith(VALID_SALESFORCE);
      expect(result.status).toBe(CredentialTestStatusENUM.VERIFIED);
    });

    it('routes salesforce to salesforceTestCredentials and returns FAILED on error', async () => {
      salesforceTestCredentials.mockResolvedValue({ ok: false, reason: 'INVALID_LOGIN' });
      const result = await svc.validateAndRun('salesforce', VALID_SALESFORCE);
      expect(result.status).toBe(CredentialTestStatusENUM.FAILED);
      expect(result.reason).toBe('INVALID_LOGIN');
    });

    it('routes anthropic to anthropicTestCredentials and returns VERIFIED on ok', async () => {
      anthropicTestCredentials.mockResolvedValue({ ok: true });
      const result = await svc.validateAndRun('anthropic', VALID_ANTHROPIC);
      expect(anthropicTestCredentials).toHaveBeenCalledWith(VALID_ANTHROPIC);
      expect(result.status).toBe(CredentialTestStatusENUM.VERIFIED);
    });

    it('routes anthropic to anthropicTestCredentials and returns FAILED on error', async () => {
      anthropicTestCredentials.mockResolvedValue({ ok: false, reason: 'authentication_error' });
      const result = await svc.validateAndRun('anthropic', VALID_ANTHROPIC);
      expect(result.status).toBe(CredentialTestStatusENUM.FAILED);
      expect(result.reason).toBe('authentication_error');
    });

    it('routes openai to openaiTestCredentials and returns VERIFIED on ok', async () => {
      openaiTestCredentials.mockResolvedValue({ ok: true });
      const result = await svc.validateAndRun('openai', VALID_OPENAI);
      expect(openaiTestCredentials).toHaveBeenCalledWith(VALID_OPENAI);
      expect(result.status).toBe(CredentialTestStatusENUM.VERIFIED);
    });

    it('routes openai to openaiTestCredentials and returns FAILED on error', async () => {
      openaiTestCredentials.mockResolvedValue({
        ok: false,
        reason: 'Authentication failed — verify your OpenAI API key',
      });
      const result = await svc.validateAndRun('openai', VALID_OPENAI);
      expect(result.status).toBe(CredentialTestStatusENUM.FAILED);
      expect(result.reason).toBe('Authentication failed — verify your OpenAI API key');
    });

    it('routes ollama to ollamaTestCredentials (public hostname) and returns VERIFIED on ok', async () => {
      ollamaTestCredentials.mockResolvedValue({ ok: true });
      const result = await svc.validateAndRun('ollama', VALID_OLLAMA);
      expect(ollamaTestCredentials).toHaveBeenCalledWith(VALID_OLLAMA);
      expect(result.status).toBe(CredentialTestStatusENUM.VERIFIED);
    });

    it('routes ollama to ollamaTestCredentials and returns FAILED on adapter error', async () => {
      ollamaTestCredentials.mockResolvedValue({
        ok: false,
        reason: 'Unable to reach Ollama — check the base URL and that the server is running',
      });
      const result = await svc.validateAndRun('ollama', VALID_OLLAMA);
      expect(result.status).toBe(CredentialTestStatusENUM.FAILED);
      expect(result.reason).toMatch(/Unable to reach Ollama/);
    });

    // CONNREG-1-1: the four vendor-level gate describes that used to live here
    // (ollama / elasticsearch / woocommerce / databricks) asserted a FAILED
    // RESULT from the adapter wrapper. `validateAndRun` now dispatches
    // CredentialSsrfGuardService FIRST, so a blocked target is a thrown 400 at
    // the chokepoint and never reaches the wrapper. Both layers are covered
    // below: the chokepoint in 'validateAndRun — SSRF chokepoint', and the
    // adapter-level gate — for all 18 gated vendors, not just these four — in
    // 'SSRF gate table'.

    it('routes slack to slackTestCredentials and returns VERIFIED on ok', async () => {
      slackTestCredentials.mockResolvedValue({ ok: true });
      const result = await svc.validateAndRun('slack', VALID_SLACK);
      expect(slackTestCredentials).toHaveBeenCalledWith(VALID_SLACK);
      expect(result.status).toBe(CredentialTestStatusENUM.VERIFIED);
    });

    it('routes slack to slackTestCredentials and returns FAILED on error', async () => {
      slackTestCredentials.mockResolvedValue({ ok: false, reason: 'Authentication failed — verify your Slack bot token' });
      const result = await svc.validateAndRun('slack', VALID_SLACK);
      expect(result.status).toBe(CredentialTestStatusENUM.FAILED);
      expect(result.reason).toBe('Authentication failed — verify your Slack bot token');
    });

    it('routes google to googleTestCredentials and returns VERIFIED on ok', async () => {
      googleTestCredentials.mockResolvedValue({ ok: true });
      const result = await svc.validateAndRun('google', VALID_GOOGLE);
      expect(googleTestCredentials).toHaveBeenCalledWith(VALID_GOOGLE);
      expect(result.status).toBe(CredentialTestStatusENUM.VERIFIED);
    });

    it('routes google to googleTestCredentials and returns FAILED on error', async () => {
      googleTestCredentials.mockResolvedValue({ ok: false, reason: 'invalid_grant' });
      const result = await svc.validateAndRun('google', VALID_GOOGLE);
      expect(result.status).toBe(CredentialTestStatusENUM.FAILED);
      expect(result.reason).toBe('invalid_grant');
    });

    // generic_http — testable: false → validateAndRun must THROW
    // MethodNotAllowedException regardless of payload shape. Shape gate runs
    // first, so a malformed payload yields BadRequest; a well-shaped payload
    // makes it to the adapter-dispatch step and surfaces MethodNotAllowed.
    it('generic_http: validateAndRun throws MethodNotAllowedException for a well-shaped NONE payload', async () => {
      await expect(svc.validateAndRun('generic_http', VALID_GENERIC_HTTP_NONE)).rejects.toThrow(/no test adapter/i);
    });

    it('generic_http: validateAndRun throws MethodNotAllowedException for a well-shaped BEARER payload', async () => {
      await expect(svc.validateAndRun('generic_http', VALID_GENERIC_HTTP_BEARER)).rejects.toThrow(/no test adapter/i);
    });

    it('generic_http: validateAndRun rejects a bad shape (missing required token for BEARER) with BadRequest before reaching the adapter gate', async () => {
      await expect(svc.validateAndRun('generic_http', { authType: 'BEARER' /* token omitted */ })).rejects.toThrow(/invalid credential shape/i);
    });

    it('generic_http: validateAndRun rejects unknown keys', async () => {
      await expect(svc.validateAndRun('generic_http', { authType: 'NONE', extraTypo: 'oops' })).rejects.toThrow(/invalid credential shape/i);
    });

    it('generic_http: honors requiredWhen — NONE auth requires nothing beyond authType (shape gate passes, then MethodNotAllowed)', async () => {
      // The shape gate must accept { authType: 'NONE' } with no other fields
      // because every non-discriminator field has requiredWhen pointing at a
      // different authType value. The only way to know the shape gate passed
      // is that the error we see is MethodNotAllowed (testable:false), NOT
      // BadRequest (shape error).
      await expect(svc.validateAndRun('generic_http', { authType: 'NONE' })).rejects.toThrow(/no test adapter/i);
    });

    it('generic_http: honors requiredWhen — BEARER auth requires token (shape gate passes when token present)', async () => {
      await expect(svc.validateAndRun('generic_http', { authType: 'BEARER', token: 'xyz' })).rejects.toThrow(/no test adapter/i);
    });
  });

  // ─── validateAndRun — shape-gate behaviour ─────────────────────────────────
  describe('validateAndRun — shape gate', () => {
    it('passes a complete, well-typed adp payload (adapter invoked)', async () => {
      adpTestCredentials.mockResolvedValue({ ok: true });
      await expect(svc.validateAndRun('adp', VALID_ADP)).resolves.toMatchObject({
        status: CredentialTestStatusENUM.VERIFIED,
      });
      expect(adpTestCredentials).toHaveBeenCalled();
    });

    it('passes an sftp payload with a number-typed port (Task 8: numeric coercion at the boundary)', async () => {
      sftpTestCredentials.mockResolvedValue({ ok: true });
      await expect(
        svc.validateAndRun('sftp', {
          host: 'sftp.example.com',
          port: 22,
          username: 'user',
          authMode: 'password',
          password: 'pw',
        }),
      ).resolves.toMatchObject({ status: CredentialTestStatusENUM.VERIFIED });
    });

    it('rejects a string value where the schema declares a number (adapter not invoked)', async () => {
      await expect(
        svc.validateAndRun('sftp', {
          host: 'sftp.example.com',
          port: '22', // wrong type — should be number
          username: 'user',
          authMode: 'password',
          password: 'pw',
        }),
      ).rejects.toThrow(/invalid credential shape/i);
      expect(sftpTestCredentials).not.toHaveBeenCalled();
    });

    it('rejects missing required field (clientSecret) and does not invoke adapter', async () => {
      await expect(
        svc.validateAndRun('adp', {
          region: 'na',
          clientId: 'cid',
          // clientSecret omitted
          certificatePem: '-----BEGIN CERTIFICATE-----\nx\n-----END CERTIFICATE-----',
          privateKeyPem: '-----BEGIN PRIVATE KEY-----\nx\n-----END PRIVATE KEY-----',
        }),
      ).rejects.toThrow(/invalid credential shape/i);
      expect(adpTestCredentials).not.toHaveBeenCalled();
    });

    it('rejects unknown keys (typo defence) and does not invoke adapter', async () => {
      await expect(
        svc.validateAndRun('adp', {
          region: 'na',
          clientId: 'cid',
          clientSecret: 'csec',
          certificatePem: 'x',
          privateKeyPem: 'x',
          extraTypo: 'oops',
        }),
      ).rejects.toThrow(/invalid credential shape/i);
      expect(adpTestCredentials).not.toHaveBeenCalled();
    });

    it('honors requiredWhen — sftp password is required only when authMode=password', async () => {
      sftpTestCredentials.mockResolvedValue({ ok: true });
      // authMode=ssh_key → password not required (gated invisible)
      await expect(
        svc.validateAndRun('sftp', {
          host: 'h',
          username: 'u',
          authMode: 'ssh_key',
          privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nx\n-----END OPENSSH PRIVATE KEY-----',
        }),
      ).resolves.toMatchObject({ status: CredentialTestStatusENUM.VERIFIED });

      // authMode=password → password IS required; omitting it throws
      await expect(
        svc.validateAndRun('sftp', {
          host: 'h',
          username: 'u',
          authMode: 'password',
          // password omitted
        }),
      ).rejects.toThrow(/invalid credential shape/i);
    });

    it('throws NotFound when the vendor is unregistered', async () => {
      await expect(svc.validateAndRun('made-up', {})).rejects.toThrow(/no credential schema/i);
    });

    it('treats empty string the same as undefined for required-field check (UI submits blank inputs as "")', async () => {
      await expect(
        svc.validateAndRun('adp', {
          region: 'na',
          clientId: '',
          clientSecret: 'csec',
          certificatePem: 'x',
          privateKeyPem: 'x',
        }),
      ).rejects.toThrow(/invalid credential shape/i);
      expect(adpTestCredentials).not.toHaveBeenCalled();
    });
  });

  // ─── validateAndRun — SELECT membership (C-F3) ─────────────────────────────
  //
  // A select-typed field's value must be one of its declared options. Before
  // this gate a bogus-but-string discriminator (e.g. sftp authMode:'bogus')
  // cleared the shape gate, matched no `requiredWhen.equals` clause, and made
  // every conditionally-required sibling read as not-required — so an
  // under-specified payload reached the runner adapter with its required fields
  // silently dropped.
  describe('validateAndRun — select membership (C-F3)', () => {
    it('rejects a select value outside its declared options (400) and never dials the adapter', async () => {
      await expect(svc.validateAndRun('sftp', { host: 'sftp.example.com', username: 'user', authMode: 'bogus' })).rejects.toThrow(/invalid credential shape/i);
      expect(sftpTestCredentials).not.toHaveBeenCalled();
    });

    it('names the offending field and its allowed options in the 400 body', async () => {
      let caught: unknown;
      try {
        await svc.validateAndRun('sftp', { host: 'sftp.example.com', username: 'user', authMode: 'bogus' });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(BadRequestException);
      const body = (caught as BadRequestException).getResponse() as {
        errors: Array<{ property: string; constraints: Record<string, string> }>;
      };
      const authModeError = body.errors.find((e) => e.property === 'authMode');
      expect(authModeError).toBeDefined();
      expect(authModeError!.constraints.oneOf).toMatch(/must be one of/i);
      expect(authModeError!.constraints.oneOf).toContain("'password'");
      expect(authModeError!.constraints.oneOf).toContain("'ssh_key'");
    });

    it('accepts a valid select option value (shape gate passes, adapter invoked)', async () => {
      sftpTestCredentials.mockResolvedValue({ ok: true });
      await expect(svc.validateAndRun('sftp', { host: 'sftp.example.com', username: 'user', authMode: 'password', password: 'pw' })).resolves.toMatchObject({ status: CredentialTestStatusENUM.VERIFIED });
      expect(sftpTestCredentials).toHaveBeenCalled();
    });

    it('closes the requiredWhen gap: a bogus discriminator no longer lets an under-specified payload reach the adapter', async () => {
      // authMode:'bogus' matches NO requiredWhen.equals clause, so pre-fix the
      // password/privateKey/passphrase siblings were all treated as not-required
      // and this under-specified payload sailed through the shape gate into the
      // runner adapter. Now the unknown discriminator is a clean 400.
      sftpTestCredentials.mockResolvedValue({ ok: true });
      await expect(svc.validateAndRun('sftp', { host: 'sftp.example.com', username: 'user', authMode: 'bogus' })).rejects.toThrow(/invalid credential shape/i);
      expect(sftpTestCredentials).not.toHaveBeenCalled();
    });
  });

  // ─── CONNREG-1-1 — validateAndRun is the SSRF chokepoint ───────────────────
  //
  // The finding: the method's doc claimed it fused the gates for "every caller
  // (HTTP controller + assist tool)", but the SSRF dispatch stayed caller-side
  // and ONLY credentialTest.controller.ts ran it. src/assist/tools/mutation/
  // test-credentials.tool.ts called validateAndRun directly, so any vendor whose
  // only svc-side gate is CredentialSsrfGuardService's switch was dialable
  // ungated from svc's internet-facing process via Assist.

  describe('validateAndRun — SSRF chokepoint (CONNREG-1-1)', () => {
    const VALID_SALESFORCE_PRIVATE = { myDomainUrl: 'https://169.254.169.254/', consumerKey: 'k', consumerSecret: 's' };

    it('dispatches the schema-driven SSRF guard on every call', async () => {
      adpTestCredentials.mockResolvedValue({ ok: true });
      const guardSpy = jest.spyOn(guard, 'enforceCredentialFieldsSsrfGuard');
      await svc.validateAndRun('adp', { region: 'na', clientId: 'cid', clientSecret: 'csec', certificatePem: 'x', privateKeyPem: 'y' });
      expect(guardSpy).toHaveBeenCalledWith('adp', { region: 'na', clientId: 'cid', clientSecret: 'csec', certificatePem: 'x', privateKeyPem: 'y' });
    });

    // salesforce is the load-bearing case: it has NO adapter-level gate (no
    // withSsrfGate wrapper), so the guard dispatch is the ONLY svc-side gate on
    // its myDomainUrl. Pre-fix this returned VERIFIED through the Assist path.
    it('rejects a blocked host for a vendor whose only svc-side gate is the guard, and never dials', async () => {
      assertPublicUrlAsync.mockRejectedValue(new Error('myDomainUrl: host not allowed'));
      salesforceTestCredentials.mockResolvedValue({ ok: true });
      await expect(svc.validateAndRun('salesforce', VALID_SALESFORCE_PRIVATE)).rejects.toBeInstanceOf(BadRequestException);
      expect(salesforceTestCredentials).not.toHaveBeenCalled();
    });

    it('the Assist test_credentials tool path is gated too (it calls validateAndRun directly)', async () => {
      assertPublicUrlAsync.mockRejectedValue(new Error('myDomainUrl: host not allowed'));
      salesforceTestCredentials.mockResolvedValue({ ok: true });
      const { testCredentialsTool } = await import('../../assist/tools/mutation/test-credentials.tool.js');
      const ctx = {
        organizationId: 'org-1',
        services: {
          connectorRegistry: svc,
          secretRefs: { resolveByVariableName: jest.fn() },
        },
      } as unknown as Parameters<typeof testCredentialsTool.handler>[1];

      const result = await testCredentialsTool.handler({ vendor: 'salesforce', fields: VALID_SALESFORCE_PRIVATE }, ctx);

      // The tool converts the guard's BadRequestException into its INVALID_FIELDS
      // error result — the point is that the probe is never reached.
      expect(result).toMatchObject({ error: true, code: 'INVALID_FIELDS' });
      expect(salesforceTestCredentials).not.toHaveBeenCalled();
    });

    it('runs the shape gate BEFORE the guard, so a malformed payload issues no DNS query', async () => {
      const guardSpy = jest.spyOn(guard, 'enforceCredentialFieldsSsrfGuard');
      await expect(svc.validateAndRun('elasticsearch', { baseUrl: 'https://es.example.com', bogusKey: 'x' })).rejects.toThrow(/invalid credential shape/i);
      expect(guardSpy).not.toHaveBeenCalled();
      expect(assertPublicUrlAsync).not.toHaveBeenCalled();
    });
  });

  // ─── CONNREG-1-2 — the adapter-level gate table ────────────────────────────

  describe('SSRF gate table (CONNREG-1-2)', () => {
    /**
     * The runner probe each gated adapter delegates to once the gate passes.
     * Every gated vendor MUST appear here or the pass-through loop below would
     * dial a real network — which the first test asserts.
     */
    const INNER_PROBE_MOCK: Record<string, jest.Mock> = {
      sftp: sftpTestCredentials,
      ollama: ollamaTestCredentials,
      'redis-streams': redisStreamsTestCredentials,
      rabbitmq: rabbitmqTestCredentials,
      databricks: databricksTestCredentials,
      okta: oktaTestCredentials,
      zuora: zuoraTestCredentials,
      gitlab: gitlabTestCredentials,
      woocommerce: woocommerceTestCredentials,
      canvas: canvasTestCredentials,
      magento: magentoTestCredentials,
      connectwise: connectwiseTestCredentials,
      elasticsearch: elasticsearchTestCredentials,
      qdrant: qdrantTestCredentials,
      weaviate: weaviateTestCredentials,
      splunk: splunkTestCredentials,
      shopware: shopwareTestCredentials,
      sugarcrm: sugarcrmTestCredentials,
    };

    /**
     * A gate-wrapped adapter for a vendor, built from the exported `withSsrfGate`
     * factory over the vendor's mocked inner probe. `entries()` no longer exposes
     * the registry's callable adapter (C-F2), so the adapter-level gate is
     * exercised here through the factory — which reads the SAME `SSRF_GATED_VENDORS`
     * spec the registry wraps with, so field/kind fidelity is identical. That the
     * REGISTRY actually gated this vendor is asserted separately via `view.ssrfGate`.
     */
    function adapterFor(vendor: string): TestAdapter {
      const inner = INNER_PROBE_MOCK[vendor];
      if (!inner) throw new Error(`no probe mock registered for ${vendor}`);
      return withSsrfGate(vendor, inner);
    }

    /** A public-looking value of the right shape for the field's kind. */
    function publicValue(kind: 'url' | 'host'): string {
      return kind === 'url' ? 'https://tenant.example.com:9200' : 'tenant.example.com';
    }

    const GATED = [...SSRF_GATED_VENDORS.entries()];

    it('every gated vendor has a probe mock in this spec (no test may reach a real network)', () => {
      expect(Object.keys(INNER_PROBE_MOCK).sort()).toEqual([...SSRF_GATED_VENDORS.keys()].sort());
    });

    // Bidirectional structural alignment: the table and the registry cannot
    // drift apart. A wrapper added without a table entry cannot even be
    // constructed (withSsrfGate throws), and a table entry whose vendor lost its
    // wrapper fails here.
    it('every table entry maps to a gated registered adapter, and no gated adapter is missing from the table', () => {
      for (const [vendor, spec] of GATED) {
        expect(ssrfGateOf(adapterFor(vendor))).toEqual(spec);
      }
      // `view.ssrfGate` is the registry's own `ssrfGateOf(reg.testAdapter)` —
      // this proves the REGISTRY gated exactly the tabled set (C-F2: the view
      // carries the gate metadata so the invariant survives without the raw
      // adapter being exposed).
      const gatedInRegistry = [...svc.entries()].filter(([, view]) => view.ssrfGate !== undefined).map(([v]) => v);
      expect(gatedInRegistry.sort()).toEqual([...SSRF_GATED_VENDORS.keys()].sort());
    });

    // CI alignment spec: the gated field key must exist on the vendor's schema,
    // and `optional` must agree with the schema's `required` flag. This is what
    // turns a renamed schema field from a silently-skipped gate into a red build.
    it('every declared gate field exists on the vendor schema with matching optionality', () => {
      const drift: string[] = [];
      for (const [vendor, spec] of GATED) {
        const field = svc.getSchema(vendor).fields.find((f) => f.key === spec.field);
        if (!field) {
          drift.push(`${vendor}: SSRF_GATED_VENDORS declares field '${spec.field}', which the vendor schema does not declare`);
          continue;
        }
        const schemaOptional = !field.required || field.requiredWhen !== undefined;
        if (schemaOptional !== (spec.optional ?? false)) {
          drift.push(`${vendor}.${spec.field}: schema says ${schemaOptional ? 'optional' : 'required'}, table says ${spec.optional ? 'optional' : 'required'}`);
        }
      }
      expect(drift).toEqual([]);
    });

    it.each(GATED)('blocks %s at the adapter when the target fails the gate', async (vendor, spec) => {
      assertPublicUrlAsync.mockRejectedValue(new Error(`${spec.field}: host not allowed`));
      const result = await adapterFor(vendor)({ [spec.field]: publicValue(spec.kind) });
      expect(result).toEqual({ ok: false, reason: `${spec.field} is not reachable from this host` });
      expect(INNER_PROBE_MOCK[vendor]).not.toHaveBeenCalled();
    });

    it.each(GATED)('delegates %s to its probe once the target passes the gate', async (vendor, spec) => {
      INNER_PROBE_MOCK[vendor].mockResolvedValue({ ok: true });
      const raw = publicValue(spec.kind);
      const fields = { [spec.field]: raw };
      const result = await adapterFor(vendor)(fields);
      expect(assertPublicUrlAsync).toHaveBeenCalledWith(spec.kind === 'host' ? `https://${raw}` : raw, spec.field);
      expect(INNER_PROBE_MOCK[vendor]).toHaveBeenCalledWith(fields);
      expect(result).toEqual({ ok: true });
    });

    // The drift scenario itself: the vendor schema renamed baseUrl -> url, so the
    // payload carries the NEW key and the gate reads the OLD one. Pre-fix the
    // gate was skipped and the probe dialled the private target ungated; now the
    // adapter fails closed and never dials.
    it('fails CLOSED when the declared field is absent (simulated schema key rename)', async () => {
      const result = await adapterFor('elasticsearch')({ url: 'https://169.254.169.254:9200', username: 'elastic' });
      expect(result).toMatchObject({ ok: false });
      expect((result as { reason: string }).reason).toContain('baseUrl is missing from the submitted credentials');
      expect(elasticsearchTestCredentials).not.toHaveBeenCalled();
      expect(assertPublicUrlAsync).not.toHaveBeenCalled();
    });

    it('fails CLOSED when the declared field is present but not a string', async () => {
      const result = await adapterFor('databricks')({ host: 12345 });
      expect(result).toMatchObject({ ok: false });
      expect(databricksTestCredentials).not.toHaveBeenCalled();
    });

    // gitlab is the one genuinely-optional gate field: absent means gitlab.com.
    it('delegates ungated when a vendor-optional gate field is absent (gitlab baseUrl)', async () => {
      gitlabTestCredentials.mockResolvedValue({ ok: true });
      const result = await adapterFor('gitlab')({ token: 'glpat-x' });
      expect(assertPublicUrlAsync).not.toHaveBeenCalled();
      expect(gitlabTestCredentials).toHaveBeenCalledWith({ token: 'glpat-x' });
      expect(result).toEqual({ ok: true });
    });
  });

  // ─── CONNREG-1-3 — dev/test carve-out, unified with the sibling guard ──────

  describe('SSRF gate environment policy (CONNREG-1-3)', () => {
    it('relaxes in a non-deployed env so a local Ollama can be "Test connection"-ed in dev', async () => {
      isDeployedEnvMock.mockReturnValue(false);
      // assertPublicUrlAsync REJECTS throughout — a delegated probe call can only
      // mean the gate returned early, never that a DNS check passed.
      assertPublicUrlAsync.mockRejectedValue(new Error('baseUrl: host not allowed'));
      ollamaTestCredentials.mockResolvedValue({ ok: true });

      const result = await svc.validateAndRun('ollama', { baseUrl: 'http://localhost:11434' });

      expect(result.status).toBe(CredentialTestStatusENUM.VERIFIED);
      expect(ollamaTestCredentials).toHaveBeenCalledTimes(1);
      expect(assertPublicUrlAsync).not.toHaveBeenCalled();
    });

    it('still enforces in a deployed env (localhost Ollama is rejected at the chokepoint)', async () => {
      assertPublicUrlAsync.mockRejectedValue(new Error('baseUrl: host not allowed'));
      await expect(svc.validateAndRun('ollama', { baseUrl: 'http://localhost:11434' })).rejects.toBeInstanceOf(BadRequestException);
      expect(ollamaTestCredentials).not.toHaveBeenCalled();
    });
  });

  // ─── CONNREG-1-4 — malformed URL vs blocked host ──────────────────────────

  describe('SSRF gate failure reasons (CONNREG-1-4)', () => {
    it('reports a typo’d URL as invalid rather than blaming the network', async () => {
      // shared-dto’s PRE-DNS parse failure, verbatim — the message shape
      // isMalformedUrlError matches (pinned by credentialSsrfGuard.realResolver.spec).
      assertPublicUrlAsync.mockRejectedValue(new Error('baseUrl: not a valid URL'));
      // C-F2: `entries()` no longer exposes the raw adapter; exercise the same
      // adapter-level gate via the exported factory over the mocked inner probe.
      const result = await withSsrfGate('elasticsearch', elasticsearchTestCredentials)({ baseUrl: 'htp://typo' });
      expect(result).toEqual({ ok: false, reason: 'baseUrl is not a valid URL' });
    });

    it('reports a blocked host as unreachable', async () => {
      assertPublicUrlAsync.mockRejectedValue(new Error('baseUrl: host not allowed'));
      const result = await withSsrfGate('elasticsearch', elasticsearchTestCredentials)({ baseUrl: 'https://10.0.0.1:9200' });
      expect(result).toEqual({ ok: false, reason: 'baseUrl is not reachable from this host' });
    });

    // connectwise.siteUrl is a BARE hostname (runner builds https://${siteUrl}/...).
    // Gating it as kind:'url' ran assertPublicUrlAsync on an unparseable string, so
    // with the 1-4 split every legitimate connectwise test would now say "not a
    // valid URL" — the mis-kind became visible instead of hiding behind one
    // message. This test pins the corrected kind.
    it('wraps a bare-host gate field before validating (connectwise siteUrl)', async () => {
      connectwiseTestCredentials.mockResolvedValue({ ok: true });
      const result = await withSsrfGate('connectwise', connectwiseTestCredentials)({ siteUrl: 'api-na.myconnectwise.net' });
      expect(assertPublicUrlAsync).toHaveBeenCalledWith('https://api-na.myconnectwise.net', 'siteUrl');
      expect(result).toEqual({ ok: true });
    });
  });

  // ─── CONNREG-1-5 — adapter contract failures never become a 500 ───────────

  describe('adapter failures (CONNREG-1-5)', () => {
    const ADAPTER_FAILURE_RE = /problem with the connector itself/i;

    it('maps a rejected lazyProbe dynamic import to FAILED (missing dist probe / stale runner pin)', async () => {
      // The registered stripe adapter is a lazyProbe; make its module resolution
      // fail the way a stale runner pin does.
      stripeTestCredentials.mockImplementation(() => {
        throw new Error("Cannot find module '@kineticflux/runner/credentials/probes/stripe'");
      });
      const result = await svc.validateAndRun('stripe', { apiKey: 'sk_test_x' });
      expect(result.status).toBe(CredentialTestStatusENUM.FAILED);
      expect(result.reason).toMatch(ADAPTER_FAILURE_RE);
    });

    it('maps an adapter that rejects to FAILED rather than propagating a 500', async () => {
      adpTestCredentials.mockRejectedValue(new Error('boom'));
      const result = await svc.validateAndRun('adp', { region: 'na', clientId: 'cid', clientSecret: 'csec', certificatePem: 'x', privateKeyPem: 'y' });
      expect(result.status).toBe(CredentialTestStatusENUM.FAILED);
      expect(result.reason).toMatch(ADAPTER_FAILURE_RE);
    });

    it('never leaks the adapter’s own error text into the reason (it reaches the model + the auth modal)', async () => {
      adpTestCredentials.mockRejectedValue(new Error('invalid token sk-live-SUPERSECRET'));
      const result = await svc.validateAndRun('adp', { region: 'na', clientId: 'cid', clientSecret: 'csec', certificatePem: 'x', privateKeyPem: 'y' });
      expect(result.reason).not.toMatch(/SUPERSECRET/);
    });

    it('maps a contract-violating return value to FAILED', async () => {
      adpTestCredentials.mockResolvedValue(undefined);
      const result = await svc.validateAndRun('adp', { region: 'na', clientId: 'cid', clientSecret: 'csec', certificatePem: 'x', privateKeyPem: 'y' });
      expect(result.status).toBe(CredentialTestStatusENUM.FAILED);
      expect(result.reason).toMatch(ADAPTER_FAILURE_RE);
    });

    it('maps ok:false with no reason to FAILED (half-formed TestResult)', async () => {
      adpTestCredentials.mockResolvedValue({ ok: false });
      const result = await svc.validateAndRun('adp', { region: 'na', clientId: 'cid', clientSecret: 'csec', certificatePem: 'x', privateKeyPem: 'y' });
      expect(result.status).toBe(CredentialTestStatusENUM.FAILED);
      expect(result.reason).toMatch(ADAPTER_FAILURE_RE);
    });

    it('still throws MethodNotAllowed for a non-testable vendor (not swallowed into FAILED)', async () => {
      await expect(svc.validateAndRun('generic_http', { authType: 'NONE' })).rejects.toThrow(/no test adapter/i);
    });
  });
});
