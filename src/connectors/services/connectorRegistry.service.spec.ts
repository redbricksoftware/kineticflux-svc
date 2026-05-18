import { Test } from '@nestjs/testing';
import { ConnectorRegistryService } from './connectorRegistry.service';
import { CredentialTestStatusENUM } from '@kineticflux/shared-dto';

jest.mock('@kineticflux/runner/dist/connectors/adp', () => {
  const actual = jest.requireActual('@kineticflux/runner/dist/connectors/adp');
  return { ...actual, adpTestCredentials: jest.fn() };
});
jest.mock('@kineticflux/runner/dist/connectors/s3', () => {
  const actual = jest.requireActual('@kineticflux/runner/dist/connectors/s3');
  return { ...actual, s3TestCredentials: jest.fn() };
});
jest.mock('@kineticflux/runner/dist/connectors/sftp', () => {
  const actual = jest.requireActual('@kineticflux/runner/dist/connectors/sftp');
  return { ...actual, sftpTestCredentials: jest.fn() };
});
jest.mock('@kineticflux/runner/dist/connectors/stripe', () => {
  const actual = jest.requireActual('@kineticflux/runner/dist/connectors/stripe');
  return { ...actual, stripeTestCredentials: jest.fn() };
});
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { adpTestCredentials } = jest.requireMock('@kineticflux/runner/dist/connectors/adp');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { s3TestCredentials } = jest.requireMock('@kineticflux/runner/dist/connectors/s3');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { sftpTestCredentials } = jest.requireMock('@kineticflux/runner/dist/connectors/sftp');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { stripeTestCredentials } = jest.requireMock('@kineticflux/runner/dist/connectors/stripe');

describe('ConnectorRegistryService', () => {
  let svc: ConnectorRegistryService;

  beforeEach(async () => {
    jest.clearAllMocks();
    const m = await Test.createTestingModule({ providers: [ConnectorRegistryService] }).compile();
    svc = m.get(ConnectorRegistryService);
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
      expect(result.fields.map((f) => f.key)).toEqual(
        expect.arrayContaining(['clientId', 'clientSecret', 'certificatePem', 'privateKeyPem']),
      );
    });

    it('returns the schema for s3', () => {
      const result = svc.getSchema('s3');
      expect(result.vendor).toBe('s3');
      expect(result.testable).toBe(true);
      expect(result.fields.map((f) => f.key)).toEqual(
        expect.arrayContaining(['accessKeyId', 'secretAccessKey', 'region', 'bucket', 'endpoint']),
      );
    });

    it('returns the schema for sftp', () => {
      const result = svc.getSchema('sftp');
      expect(result.vendor).toBe('sftp');
      expect(result.testable).toBe(true);
      expect(result.fields.map((f) => f.key)).toEqual(
        expect.arrayContaining(['host', 'port', 'username', 'authMode', 'password', 'privateKey', 'passphrase', 'hostKeyFingerprint']),
      );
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
      expect(svc.vendors()).toEqual(expect.arrayContaining(['adp', 's3', 'sftp', 'stripe']));
    });

    it('entries() yields every registration', () => {
      const got = [...svc.entries()].map(([v]) => v);
      expect(got).toEqual(expect.arrayContaining(['adp', 's3', 'sftp', 'stripe']));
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
      await expect(
        svc.validateAndRun('stripe', { apiKey: 'sk_test_x', wrongField: 'oops' }),
      ).rejects.toThrow(/invalid credential shape/i);
      expect(stripeTestCredentials).not.toHaveBeenCalled();
    });

    it('invokes the underlying adapter with the supplied fields', async () => {
      adpTestCredentials.mockResolvedValue({ ok: true });
      await svc.validateAndRun('adp', VALID_ADP);
      expect(adpTestCredentials).toHaveBeenCalledWith(VALID_ADP);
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
