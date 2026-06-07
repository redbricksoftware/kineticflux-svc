import { Test } from '@nestjs/testing';
import { jest as jestEsm } from '@jest/globals';
import type { ConnectorRegistryService as ConnectorRegistryServiceType } from './connectorRegistry.service.js';
import { CredentialTestStatusENUM } from '@kineticflux/shared-dto';

// ── ESM mock setup ────────────────────────────────────────────────────────────
// Declare each testCredentials mock fn before registering the module mock so
// they can be referenced in the describe blocks below.  jestEsm.unstable_mockModule
// must precede the dynamic import of the SUT.

// Mock assertPublicUrlAsync from shared-dto/network (sec G6/G7 — replaces the
// legacy prod-only isBlockedSsrfHostname gate). Default resolves (public host).
// Include assertPublicUrlSync + other exports so runner transitive imports pass.
const assertPublicUrlAsync = jest.fn().mockResolvedValue(undefined);
const assertPublicUrlSync = jest.fn();
jestEsm.unstable_mockModule('@kineticflux/shared-dto/network', () => ({
  assertPublicUrlAsync,
  assertPublicUrlSync,
  isBlockedIp: jest.fn().mockReturnValue(false),
  normalizeNumericHost: jest.fn((h: string) => h),
  signWebhookBody: jest.fn().mockReturnValue('sha256=mock'),
  verifyWebhookSignature: jest.fn().mockReturnValue(true),
  parseWebhookTimestamp: jest.fn().mockReturnValue(Date.now()),
  // Internal-HMAC canonical-string helpers — pulled transitively by runner's
  // ADP proxy-signing path (worker/hmacSigner) since the SEC-ADP mTLS work.
  // The registry tests never assert on these (adp testCredentials is mocked),
  // so plausible passthroughs are enough to satisfy the ESM named-export link.
  internalHmacCanonicalString: jest.fn(
    (method: string, path: string, ts: string) => `${method}\n${path}\n${ts}`,
  ),
  internalHmacCanonicalStringV2: jest.fn(
    (method: string, path: string, ts: string, nonce: string, bodyHash: string) =>
      `${method}\n${path}\n${ts}\n${nonce}\n${bodyHash}`,
  ),
  INTERNAL_HMAC_MAX_AGE_SEC: 300,
  INTERNAL_HMAC_MAX_FUTURE_SEC: 60,
}));

const adpTestCredentials = jest.fn();
jestEsm.unstable_mockModule('@kineticflux/runner/dist/connectors/adp/index.js', () => {
  const actual = jestEsm.requireActual<typeof import('@kineticflux/runner/dist/connectors/adp/index.js')>('@kineticflux/runner/dist/connectors/adp/index.js');
  return { ...actual, adpTestCredentials };
});

const s3TestCredentials = jest.fn();
jestEsm.unstable_mockModule('@kineticflux/runner/dist/connectors/s3/index.js', () => {
  const actual = jestEsm.requireActual<typeof import('@kineticflux/runner/dist/connectors/s3/index.js')>('@kineticflux/runner/dist/connectors/s3/index.js');
  return { ...actual, s3TestCredentials };
});

const sftpTestCredentials = jest.fn();
jestEsm.unstable_mockModule('@kineticflux/runner/dist/connectors/sftp/index.js', () => {
  const actual = jestEsm.requireActual<typeof import('@kineticflux/runner/dist/connectors/sftp/index.js')>('@kineticflux/runner/dist/connectors/sftp/index.js');
  return { ...actual, sftpTestCredentials };
});

const stripeTestCredentials = jest.fn();
jestEsm.unstable_mockModule('@kineticflux/runner/dist/connectors/stripe/index.js', () => {
  const actual = jestEsm.requireActual<typeof import('@kineticflux/runner/dist/connectors/stripe/index.js')>('@kineticflux/runner/dist/connectors/stripe/index.js');
  return { ...actual, stripeTestCredentials };
});

const hubspotTestCredentials = jest.fn();
jestEsm.unstable_mockModule('@kineticflux/runner/dist/connectors/hubspot/index.js', () => {
  const actual = jestEsm.requireActual<typeof import('@kineticflux/runner/dist/connectors/hubspot/index.js')>('@kineticflux/runner/dist/connectors/hubspot/index.js');
  return { ...actual, hubspotTestCredentials };
});

const pipedriveTestCredentials = jest.fn();
jestEsm.unstable_mockModule('@kineticflux/runner/dist/connectors/pipedrive/index.js', () => {
  const actual = jestEsm.requireActual<typeof import('@kineticflux/runner/dist/connectors/pipedrive/index.js')>('@kineticflux/runner/dist/connectors/pipedrive/index.js');
  return { ...actual, pipedriveTestCredentials };
});

const calendlyTestCredentials = jest.fn();
jestEsm.unstable_mockModule('@kineticflux/runner/dist/connectors/calendly/index.js', () => {
  const actual = jestEsm.requireActual<typeof import('@kineticflux/runner/dist/connectors/calendly/index.js')>('@kineticflux/runner/dist/connectors/calendly/index.js');
  return { ...actual, calendlyTestCredentials };
});

const azureBlobTestCredentials = jest.fn();
jestEsm.unstable_mockModule('@kineticflux/runner/dist/connectors/azure-blob/index.js', () => {
  const actual = jestEsm.requireActual<typeof import('@kineticflux/runner/dist/connectors/azure-blob/index.js')>('@kineticflux/runner/dist/connectors/azure-blob/index.js');
  return { ...actual, azureBlobTestCredentials };
});

const salesforceTestCredentials = jest.fn();
jestEsm.unstable_mockModule('@kineticflux/runner/dist/connectors/salesforce/index.js', () => {
  const actual = jestEsm.requireActual<typeof import('@kineticflux/runner/dist/connectors/salesforce/index.js')>('@kineticflux/runner/dist/connectors/salesforce/index.js');
  return { ...actual, salesforceTestCredentials };
});

const anthropicTestCredentials = jest.fn();
jestEsm.unstable_mockModule('@kineticflux/runner/dist/connectors/anthropic/index.js', () => {
  const actual = jestEsm.requireActual<typeof import('@kineticflux/runner/dist/connectors/anthropic/index.js')>('@kineticflux/runner/dist/connectors/anthropic/index.js');
  return { ...actual, anthropicTestCredentials };
});

const openaiTestCredentials = jest.fn();
jestEsm.unstable_mockModule('@kineticflux/runner/dist/connectors/openai/index.js', () => {
  const actual = jestEsm.requireActual<typeof import('@kineticflux/runner/dist/connectors/openai/index.js')>('@kineticflux/runner/dist/connectors/openai/index.js');
  return { ...actual, openaiTestCredentials };
});

const ollamaTestCredentials = jest.fn();
jestEsm.unstable_mockModule('@kineticflux/runner/dist/connectors/ollama/index.js', () => {
  const actual = jestEsm.requireActual<typeof import('@kineticflux/runner/dist/connectors/ollama/index.js')>('@kineticflux/runner/dist/connectors/ollama/index.js');
  return { ...actual, ollamaTestCredentials };
});

const slackTestCredentials = jest.fn();
jestEsm.unstable_mockModule('@kineticflux/runner/dist/connectors/slack/index.js', () => {
  const actual = jestEsm.requireActual<typeof import('@kineticflux/runner/dist/connectors/slack/index.js')>('@kineticflux/runner/dist/connectors/slack/index.js');
  return { ...actual, slackTestCredentials };
});

const googleTestCredentials = jest.fn();
jestEsm.unstable_mockModule('@kineticflux/runner/dist/connectors/google/index.js', () => {
  const actual = jestEsm.requireActual<typeof import('@kineticflux/runner/dist/connectors/google/index.js')>('@kineticflux/runner/dist/connectors/google/index.js');
  return { ...actual, googleTestCredentials };
});
// generic_http has no test adapter (testable: false) — no mock needed.

// G7: mocks for URL/host-bearing connectors that gained SSRF gates (sec G7).
// Use jestEsm.requireActual (same pattern as existing mocks above) to preserve
// the real credential schemas while replacing only the testCredentials fns.
const elasticsearchTestCredentials = jest.fn();
jestEsm.unstable_mockModule('@kineticflux/runner/dist/connectors/elasticsearch/index.js', () => {
  const actual = jestEsm.requireActual<typeof import('@kineticflux/runner/dist/connectors/elasticsearch/index.js')>('@kineticflux/runner/dist/connectors/elasticsearch/index.js');
  return { ...actual, elasticsearchTestCredentials };
});

const woocommerceTestCredentials = jest.fn();
jestEsm.unstable_mockModule('@kineticflux/runner/dist/connectors/woocommerce/index.js', () => {
  const actual = jestEsm.requireActual<typeof import('@kineticflux/runner/dist/connectors/woocommerce/index.js')>('@kineticflux/runner/dist/connectors/woocommerce/index.js');
  return { ...actual, woocommerceTestCredentials };
});

const databricksTestCredentials = jest.fn();
jestEsm.unstable_mockModule('@kineticflux/runner/dist/connectors/databricks/index.js', () => {
  const actual = jestEsm.requireActual<typeof import('@kineticflux/runner/dist/connectors/databricks/index.js')>('@kineticflux/runner/dist/connectors/databricks/index.js');
  return { ...actual, databricksTestCredentials };
});

// SUT must be imported AFTER all jestEsm.unstable_mockModule calls.
const { ConnectorRegistryService } = await import('./connectorRegistry.service.js');

describe('ConnectorRegistryService', () => {
  let svc: ConnectorRegistryServiceType;

  beforeEach(async () => {
    jest.clearAllMocks();
    // Reset assertPublicUrlAsync to the default "public host, resolves ok" state.
    assertPublicUrlAsync.mockResolvedValue(undefined);
    const m = await Test.createTestingModule({ providers: [ConnectorRegistryService] }).compile();
    svc = m.get<ConnectorRegistryServiceType>(ConnectorRegistryService);
  });

  // ─── completeness — alignment invariants enforced in CI ─────────────────────

  describe('completeness', () => {
    it('every registered vendor has either testable=false OR a testAdapter (and vice-versa)', () => {
      for (const [, reg] of svc.entries()) {
        expect(reg.schema.testable === !!reg.testAdapter).toBe(true);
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
      expect(result.fields.map((f) => f.key)).toEqual(expect.arrayContaining(['loginUrl', 'username', 'password', 'securityToken']));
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
    loginUrl: 'https://login.salesforce.com',
    username: 'a@b.com',
    password: 'pw',
    securityToken: 'tok',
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

    describe('ollama SSRF gate (DNS-resolving, every env — sec G6)', () => {
      it('blocks a private host BEFORE calling the runner adapter (assertPublicUrlAsync rejects)', async () => {
        assertPublicUrlAsync.mockRejectedValueOnce(new Error('host not allowed'));
        const result = await svc.validateAndRun('ollama', { baseUrl: 'http://localhost:11434' });
        expect(result.status).toBe(CredentialTestStatusENUM.FAILED);
        expect(result.reason).toMatch(/not reachable from this host/);
        expect(ollamaTestCredentials).not.toHaveBeenCalled();
      });

      it('allows a public host (assertPublicUrlAsync resolves) and delegates to runner adapter', async () => {
        ollamaTestCredentials.mockResolvedValue({ ok: true });
        const result = await svc.validateAndRun('ollama', { baseUrl: 'https://ollama.example.com' });
        expect(assertPublicUrlAsync).toHaveBeenCalledWith('https://ollama.example.com', 'baseUrl');
        expect(result.status).toBe(CredentialTestStatusENUM.VERIFIED);
        expect(ollamaTestCredentials).toHaveBeenCalledTimes(1);
      });
    });

    // ─── G7: SSRF gates for URL-bearing connectors ──────────────────────────────
    describe('G7 SSRF gate — elasticsearch (baseUrl)', () => {
      const VALID_ES = { baseUrl: 'https://es.example.com:9200', username: 'elastic', password: 'pw' };
      it('blocks a private baseUrl before calling the runner adapter', async () => {
        assertPublicUrlAsync.mockRejectedValueOnce(new Error('host not allowed'));
        const result = await svc.validateAndRun('elasticsearch', VALID_ES);
        expect(result.status).toBe(CredentialTestStatusENUM.FAILED);
        expect(result.reason).toMatch(/not reachable from this host/);
        expect(elasticsearchTestCredentials).not.toHaveBeenCalled();
      });

      it('allows a public baseUrl and delegates to runner adapter', async () => {
        elasticsearchTestCredentials.mockResolvedValue({ ok: true });
        const result = await svc.validateAndRun('elasticsearch', VALID_ES);
        expect(assertPublicUrlAsync).toHaveBeenCalledWith(VALID_ES.baseUrl, 'baseUrl');
        expect(result.status).toBe(CredentialTestStatusENUM.VERIFIED);
        expect(elasticsearchTestCredentials).toHaveBeenCalledTimes(1);
      });
    });

    describe('G7 SSRF gate — woocommerce (storeUrl)', () => {
      const VALID_WC = { storeUrl: 'https://myshop.example.com', consumerKey: 'ck_abc', consumerSecret: 'cs_xyz' };
      it('blocks a private storeUrl before calling the runner adapter', async () => {
        assertPublicUrlAsync.mockRejectedValueOnce(new Error('host not allowed'));
        const result = await svc.validateAndRun('woocommerce', VALID_WC);
        expect(result.status).toBe(CredentialTestStatusENUM.FAILED);
        expect(result.reason).toMatch(/not reachable from this host/);
        expect(woocommerceTestCredentials).not.toHaveBeenCalled();
      });

      it('allows a public storeUrl and delegates to runner adapter', async () => {
        woocommerceTestCredentials.mockResolvedValue({ ok: true });
        const result = await svc.validateAndRun('woocommerce', VALID_WC);
        expect(assertPublicUrlAsync).toHaveBeenCalledWith(VALID_WC.storeUrl, 'storeUrl');
        expect(result.status).toBe(CredentialTestStatusENUM.VERIFIED);
        expect(woocommerceTestCredentials).toHaveBeenCalledTimes(1);
      });
    });

    describe('G7 SSRF gate — databricks (host)', () => {
      const VALID_DB = { host: 'adb-1234.5.azuredatabricks.net', token: 'dapi_abc', httpPath: '/sql/1.0/warehouses/abc' };
      it('blocks a private host before calling the runner adapter', async () => {
        assertPublicUrlAsync.mockRejectedValueOnce(new Error('host not allowed'));
        const result = await svc.validateAndRun('databricks', VALID_DB);
        expect(result.status).toBe(CredentialTestStatusENUM.FAILED);
        expect(result.reason).toMatch(/not reachable from this host/);
        expect(databricksTestCredentials).not.toHaveBeenCalled();
      });

      it('allows a public host and delegates to runner adapter', async () => {
        databricksTestCredentials.mockResolvedValue({ ok: true });
        const result = await svc.validateAndRun('databricks', VALID_DB);
        // assertPublicUrlAsync is called with https://<host> for bare-hostname fields
        expect(assertPublicUrlAsync).toHaveBeenCalledWith(`https://${VALID_DB.host}`, 'host');
        expect(result.status).toBe(CredentialTestStatusENUM.VERIFIED);
        expect(databricksTestCredentials).toHaveBeenCalledTimes(1);
      });
    });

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
          clientId: '',
          clientSecret: 'csec',
          certificatePem: 'x',
          privateKeyPem: 'x',
        }),
      ).rejects.toThrow(/invalid credential shape/i);
      expect(adpTestCredentials).not.toHaveBeenCalled();
    });
  });
});
