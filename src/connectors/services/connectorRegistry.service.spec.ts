import { Test } from '@nestjs/testing';
import { BadRequestException, MethodNotAllowedException, NotFoundException } from '@nestjs/common';
import { jest as jestEsm } from '@jest/globals';
import { CredentialTestStatusENUM } from '@kineticflux/shared-dto';
import { CATALOG_CREDENTIAL_SCHEMAS } from '../../catalog/catalog.js';
import type { ConnectorRegistryService as ConnectorRegistryServiceType } from './connectorRegistry.service.js';
import type { CredentialSsrfGuardService as CredentialSsrfGuardServiceType } from './credentialSsrfGuard.service.js';
import type { ProbeClientService as ProbeClientServiceType } from './probeClient.service.js';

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

const isDeployedEnvMock = jestEsm.fn<() => boolean>().mockReturnValue(true);
jestEsm.unstable_mockModule('../../shared/config/isDeployedEnv.js', () => ({
  isDeployedEnv: isDeployedEnvMock,
}));

// SUT must be imported AFTER all jestEsm.unstable_mockModule calls.
const { ConnectorRegistryService } = await import('./connectorRegistry.service.js');
const { CredentialSsrfGuardService } = await import('./credentialSsrfGuard.service.js');
const { ProbeClientService } = await import('./probeClient.service.js');

describe('ConnectorRegistryService — order of the gates', () => {
  let ssrfGuard: { enforceCredentialFieldsSsrfGuard: jest.MockedFunction<CredentialSsrfGuardServiceType['enforceCredentialFieldsSsrfGuard']> };
  let probeClient: { runTest: jest.MockedFunction<ProbeClientServiceType['runTest']> };
  let service: ConnectorRegistryServiceType;

  beforeEach(() => {
    ssrfGuard = {
      enforceCredentialFieldsSsrfGuard: jestEsm.fn<CredentialSsrfGuardServiceType['enforceCredentialFieldsSsrfGuard']>().mockResolvedValue(undefined),
    };
    probeClient = {
      runTest: jestEsm.fn<ProbeClientServiceType['runTest']>().mockResolvedValue({
        status: CredentialTestStatusENUM.VERIFIED,
        durationMs: 12,
      }),
    };
    service = new ConnectorRegistryService(ssrfGuard as unknown as CredentialSsrfGuardServiceType, probeClient as unknown as ProbeClientServiceType);
  });

  it('loads all 192 credential schemas from catalog.v1.json', () => {
    expect(service.vendors().length).toBe(CATALOG_CREDENTIAL_SCHEMAS.size);
    expect(service.vendors().length).toBe(192);
    for (const [vendor, view] of service.entries()) {
      expect(view.schema.vendor).toBe(vendor);
      expect('testAdapter' in view).toBe(false);
    }
  });

  it('throws NotFoundException for unknown vendors', async () => {
    expect(() => service.getSchema('does-not-exist')).toThrow(NotFoundException);
    expect(service.tryGetSchema('does-not-exist')).toBeNull();
    await expect(service.validateAndRun('does-not-exist', {})).rejects.toThrow(NotFoundException);
    expect(probeClient.runTest).not.toHaveBeenCalled();
  });

  it('validates shape, then runs SSRF guard, then dispatches to ProbeClientService with organizationId', async () => {
    const order: string[] = [];
    ssrfGuard.enforceCredentialFieldsSsrfGuard.mockImplementation(() => {
      order.push('ssrf');
      return Promise.resolve(undefined);
    });
    probeClient.runTest.mockImplementation(() => {
      order.push('probe');
      return Promise.resolve({ status: CredentialTestStatusENUM.VERIFIED, durationMs: 25 });
    });

    const result = await service.validateAndRun('stripe', { apiKey: 'sk_test_123' }, 'org-1');
    expect(result).toEqual({ status: CredentialTestStatusENUM.VERIFIED, durationMs: 25 });
    expect(order).toEqual(['ssrf', 'probe']);
    expect(probeClient.runTest).toHaveBeenCalledWith('stripe', { apiKey: 'sk_test_123' }, 'org-1');
  });

  it('rejects unknown keys, missing required fields, wrong types, and invalid select options before SSRF or probe', async () => {
    await expect(service.validateAndRun('stripe', { apiKey: 'sk_test_123', extra: 'nope' })).rejects.toThrow(BadRequestException);
    await expect(service.validateAndRun('stripe', {})).rejects.toThrow(BadRequestException);
    await expect(service.validateAndRun('stripe', { apiKey: 123 })).rejects.toThrow(BadRequestException);
    await expect(service.validateAndRun('sftp', { host: 'sftp.example.com', username: 'u', authMode: 'bogus' })).rejects.toThrow(BadRequestException);
    expect(ssrfGuard.enforceCredentialFieldsSsrfGuard).not.toHaveBeenCalled();
    expect(probeClient.runTest).not.toHaveBeenCalled();
  });

  it('blocks SSRF-rejected targets before dispatching to ProbeClientService', async () => {
    ssrfGuard.enforceCredentialFieldsSsrfGuard.mockRejectedValueOnce(new BadRequestException('blocked'));
    await expect(service.validateAndRun('ollama', { baseUrl: 'http://169.254.169.254' })).rejects.toThrow(BadRequestException);
    expect(probeClient.runTest).not.toHaveBeenCalled();
  });

  it('throws MethodNotAllowedException for non-testable vendors without calling ProbeClientService', async () => {
    await expect(service.validateAndRun('generic_http', { authType: 'NONE' })).rejects.toThrow(MethodNotAllowedException);
    expect(probeClient.runTest).not.toHaveBeenCalled();
  });
});

describe('ConnectorRegistryService', () => {
  const VERIFIED = { status: CredentialTestStatusENUM.VERIFIED, durationMs: 1 };
  const runTest = jestEsm.fn<ProbeClientServiceType['runTest']>();
  let svc: ConnectorRegistryServiceType;
  let guard: CredentialSsrfGuardServiceType;

  beforeEach(async () => {
    jest.clearAllMocks();
    // Reset assertPublicUrlAsync to the default "public host, resolves ok" state.
    assertPublicUrlAsync.mockResolvedValue(undefined);
    isDeployedEnvMock.mockReturnValue(true);
    runTest.mockResolvedValue(VERIFIED);
    // Real CredentialSsrfGuardService, not a stub: `validateAndRun` dispatches
    // it (CONNREG-1-1) and the point of these tests is that the REAL guard runs
    // on the chokepoint. Its DNS primitive is mocked above, so nothing resolves.
    const m = await Test.createTestingModule({ providers: [ConnectorRegistryService, CredentialSsrfGuardService, { provide: ProbeClientService, useValue: { runTest } }] }).compile();
    svc = m.get<ConnectorRegistryServiceType>(ConnectorRegistryService);
    guard = m.get(CredentialSsrfGuardService);
  });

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
  });

  const VALID_ADP = {
    region: 'na',
    clientId: 'cid',
    clientSecret: 'csec',
    certificatePem: '-----BEGIN CERTIFICATE-----\nx\n-----END CERTIFICATE-----',
    privateKeyPem: '-----BEGIN PRIVATE KEY-----\nx\n-----END PRIVATE KEY-----',
  };
  const VALID_GENERIC_HTTP_NONE = { authType: 'NONE' };
  const VALID_GENERIC_HTTP_BEARER = { authType: 'BEARER', token: 'xyz' };

  describe('validateAndRun — what reaches the probe', () => {
    it('tests Kafka with the TLS setting that a run will use (svc-035-02)', async () => {
      runTest.mockResolvedValue(VERIFIED);
      const fields = { brokers: 'broker.example.com:9092', saslMechanism: 'PLAIN', username: 'user', password: 'secret' };
      await svc.validateAndRun('kafka', { ...fields, ssl: 'false' });
      await svc.validateAndRun('kafka', { ...fields, ssl: 'true' });
      await svc.validateAndRun('kafka', fields);
      expect(runTest.mock.calls.map(([, given]) => given.ssl)).toEqual([false, true, true]);
    });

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
      runTest.mockResolvedValue(VERIFIED);
      await expect(svc.validateAndRun('adp', VALID_ADP)).resolves.toMatchObject({
        status: CredentialTestStatusENUM.VERIFIED,
      });
      expect(runTest).toHaveBeenCalled();
    });

    it('passes an sftp payload with a number-typed port (Task 8: numeric coercion at the boundary)', async () => {
      runTest.mockResolvedValue(VERIFIED);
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
      expect(runTest).not.toHaveBeenCalled();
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
      expect(runTest).not.toHaveBeenCalled();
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
      expect(runTest).not.toHaveBeenCalled();
    });

    it('honors requiredWhen — sftp password is required only when authMode=password', async () => {
      runTest.mockResolvedValue(VERIFIED);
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
      expect(runTest).not.toHaveBeenCalled();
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
      expect(runTest).not.toHaveBeenCalled();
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
      runTest.mockResolvedValue(VERIFIED);
      await expect(svc.validateAndRun('sftp', { host: 'sftp.example.com', username: 'user', authMode: 'password', password: 'pw' })).resolves.toMatchObject({ status: CredentialTestStatusENUM.VERIFIED });
      expect(runTest).toHaveBeenCalled();
    });

    it('closes the requiredWhen gap: a bogus discriminator no longer lets an under-specified payload reach the adapter', async () => {
      // authMode:'bogus' matches NO requiredWhen.equals clause, so pre-fix the
      // password/privateKey/passphrase siblings were all treated as not-required
      // and this under-specified payload sailed through the shape gate into the
      // runner adapter. Now the unknown discriminator is a clean 400.
      runTest.mockResolvedValue(VERIFIED);
      await expect(svc.validateAndRun('sftp', { host: 'sftp.example.com', username: 'user', authMode: 'bogus' })).rejects.toThrow(/invalid credential shape/i);
      expect(runTest).not.toHaveBeenCalled();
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
      runTest.mockResolvedValue(VERIFIED);
      const guardSpy = jest.spyOn(guard, 'enforceCredentialFieldsSsrfGuard');
      await svc.validateAndRun('adp', { region: 'na', clientId: 'cid', clientSecret: 'csec', certificatePem: 'x', privateKeyPem: 'y' });
      expect(guardSpy).toHaveBeenCalledWith('adp', { region: 'na', clientId: 'cid', clientSecret: 'csec', certificatePem: 'x', privateKeyPem: 'y' });
    });

    // salesforce is the load-bearing case: it has NO adapter-level gate (no
    // withSsrfGate wrapper), so the guard dispatch is the ONLY svc-side gate on
    // its myDomainUrl. Pre-fix this returned VERIFIED through the Assist path.
    it('rejects a blocked host for a vendor whose only svc-side gate is the guard, and never dials', async () => {
      assertPublicUrlAsync.mockRejectedValue(new Error('myDomainUrl: host not allowed'));
      runTest.mockResolvedValue(VERIFIED);
      await expect(svc.validateAndRun('salesforce', VALID_SALESFORCE_PRIVATE)).rejects.toBeInstanceOf(BadRequestException);
      expect(runTest).not.toHaveBeenCalled();
    });

    it('the Assist test_credentials tool path is gated too (it calls validateAndRun directly)', async () => {
      assertPublicUrlAsync.mockRejectedValue(new Error('myDomainUrl: host not allowed'));
      runTest.mockResolvedValue(VERIFIED);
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
      expect(runTest).not.toHaveBeenCalled();
    });

    it('runs the shape gate BEFORE the guard, so a malformed payload issues no DNS query', async () => {
      const guardSpy = jest.spyOn(guard, 'enforceCredentialFieldsSsrfGuard');
      await expect(svc.validateAndRun('elasticsearch', { baseUrl: 'https://es.example.com', bogusKey: 'x' })).rejects.toThrow(/invalid credential shape/i);
      expect(guardSpy).not.toHaveBeenCalled();
      expect(assertPublicUrlAsync).not.toHaveBeenCalled();
    });
  });

  // ─── CONNREG-1-3 — dev/test carve-out, unified with the sibling guard ──────

  describe('SSRF gate environment policy (CONNREG-1-3)', () => {
    it('relaxes in a non-deployed env so a local Ollama can be "Test connection"-ed in dev', async () => {
      isDeployedEnvMock.mockReturnValue(false);
      // assertPublicUrlAsync REJECTS throughout — a delegated probe call can only
      // mean the gate returned early, never that a DNS check passed.
      assertPublicUrlAsync.mockRejectedValue(new Error('baseUrl: host not allowed'));
      runTest.mockResolvedValue(VERIFIED);

      const result = await svc.validateAndRun('ollama', { baseUrl: 'http://localhost:11434' });

      expect(result.status).toBe(CredentialTestStatusENUM.VERIFIED);
      expect(runTest).toHaveBeenCalledTimes(1);
      expect(assertPublicUrlAsync).not.toHaveBeenCalled();
    });

    it('still enforces in a deployed env (localhost Ollama is rejected at the chokepoint)', async () => {
      assertPublicUrlAsync.mockRejectedValue(new Error('baseUrl: host not allowed'));
      await expect(svc.validateAndRun('ollama', { baseUrl: 'http://localhost:11434' })).rejects.toBeInstanceOf(BadRequestException);
      expect(runTest).not.toHaveBeenCalled();
    });
  });
});
