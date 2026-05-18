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
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { adpTestCredentials } = jest.requireMock('@kineticflux/runner/dist/connectors/adp');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { s3TestCredentials } = jest.requireMock('@kineticflux/runner/dist/connectors/s3');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { sftpTestCredentials } = jest.requireMock('@kineticflux/runner/dist/connectors/sftp');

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
      expect(svc.vendors()).toEqual(expect.arrayContaining(['adp', 's3', 'sftp']));
    });

    it('entries() yields every registration', () => {
      const got = [...svc.entries()].map(([v]) => v);
      expect(got).toEqual(expect.arrayContaining(['adp', 's3', 'sftp']));
    });
  });

  // ─── getTestAdapter / run ───────────────────────────────────────────────────

  describe('getTestAdapter / run', () => {
    it('run() returns VERIFIED + durationMs when the adapter returns ok', async () => {
      adpTestCredentials.mockResolvedValue({ ok: true });
      const result = await svc.run('adp', { clientId: 'x' });
      expect(result.status).toBe(CredentialTestStatusENUM.VERIFIED);
      expect(result.durationMs).toBeGreaterThanOrEqual(0);
      expect(result.reason).toBeUndefined();
    });

    it('run() returns FAILED + reason when adapter returns ok=false', async () => {
      adpTestCredentials.mockResolvedValue({ ok: false, reason: 'invalid_client' });
      const result = await svc.run('adp', {});
      expect(result.status).toBe(CredentialTestStatusENUM.FAILED);
      expect(result.reason).toBe('invalid_client');
    });

    it('run() throws NotFound for an unregistered vendor', async () => {
      await expect(svc.run('unknown-vendor', {})).rejects.toThrow(/no connector registered/i);
    });

    it('routes s3 to s3TestCredentials and returns VERIFIED on ok', async () => {
      s3TestCredentials.mockResolvedValue({ ok: true });
      const result = await svc.run('s3', { accessKeyId: 'x', secretAccessKey: 'y', region: 'us-east-1', bucket: 'b' });
      expect(s3TestCredentials).toHaveBeenCalledWith({ accessKeyId: 'x', secretAccessKey: 'y', region: 'us-east-1', bucket: 'b' });
      expect(result.status).toBe(CredentialTestStatusENUM.VERIFIED);
    });

    it('routes s3 to s3TestCredentials and returns FAILED on error', async () => {
      s3TestCredentials.mockResolvedValue({ ok: false, reason: 'Forbidden: Access Denied' });
      const result = await svc.run('s3', {});
      expect(result.status).toBe(CredentialTestStatusENUM.FAILED);
      expect(result.reason).toBe('Forbidden: Access Denied');
    });

    it('routes sftp to sftpTestCredentials and returns VERIFIED on ok', async () => {
      sftpTestCredentials.mockResolvedValue({ ok: true });
      const result = await svc.run('sftp', { host: 'sftp.example.com', username: 'user', authMode: 'password', password: 'secret' });
      expect(sftpTestCredentials).toHaveBeenCalledWith({ host: 'sftp.example.com', username: 'user', authMode: 'password', password: 'secret' });
      expect(result.status).toBe(CredentialTestStatusENUM.VERIFIED);
    });

    it('routes sftp to sftpTestCredentials and returns FAILED on error', async () => {
      sftpTestCredentials.mockResolvedValue({ ok: false, reason: 'AuthError: Authentication failed' });
      const result = await svc.run('sftp', {});
      expect(result.status).toBe(CredentialTestStatusENUM.FAILED);
      expect(result.reason).toBe('AuthError: Authentication failed');
    });

    it('run() invokes the underlying adapter with the supplied fields', async () => {
      adpTestCredentials.mockResolvedValue({ ok: true });
      await svc.run('adp', { clientId: 'x' });
      expect(adpTestCredentials).toHaveBeenCalledWith({ clientId: 'x' });
    });

    it('run() throws NotFound for an unregistered vendor (covers private getTestAdapter path)', async () => {
      await expect(svc.run('made-up', {})).rejects.toThrow(/no connector registered/i);
    });
  });

  // ─── validateFieldsShape — schema-driven 400-gate for the test path ─────────
  describe('validateFieldsShape', () => {
    it('passes a complete, well-typed adp payload', () => {
      expect(() =>
        svc.validateFieldsShape('adp', {
          clientId: 'cid',
          clientSecret: 'csec',
          certificatePem: '-----BEGIN CERTIFICATE-----\nx\n-----END CERTIFICATE-----',
          privateKeyPem: '-----BEGIN PRIVATE KEY-----\nx\n-----END PRIVATE KEY-----',
        }),
      ).not.toThrow();
    });

    it('passes an sftp payload with a number-typed port (Task 8: numeric coercion at the boundary)', () => {
      expect(() =>
        svc.validateFieldsShape('sftp', {
          host: 'sftp.example.com',
          port: 22,
          username: 'user',
          authMode: 'password',
          password: 'pw',
        }),
      ).not.toThrow();
    });

    it('rejects a string value where the schema declares a number', () => {
      expect(() =>
        svc.validateFieldsShape('sftp', {
          host: 'sftp.example.com',
          port: '22', // wrong type — should be number
          username: 'user',
          authMode: 'password',
          password: 'pw',
        }),
      ).toThrow(/invalid credential shape/i);
    });

    it('rejects missing required field (clientSecret)', () => {
      expect(() =>
        svc.validateFieldsShape('adp', {
          clientId: 'cid',
          // clientSecret omitted
          certificatePem: '-----BEGIN CERTIFICATE-----\nx\n-----END CERTIFICATE-----',
          privateKeyPem: '-----BEGIN PRIVATE KEY-----\nx\n-----END PRIVATE KEY-----',
        }),
      ).toThrow(/invalid credential shape/i);
    });

    it('rejects unknown keys (typo defence)', () => {
      expect(() =>
        svc.validateFieldsShape('adp', {
          clientId: 'cid',
          clientSecret: 'csec',
          certificatePem: 'x',
          privateKeyPem: 'x',
          extraTypo: 'oops',
        }),
      ).toThrow(/invalid credential shape/i);
    });

    it('honors requiredWhen — sftp password is required only when authMode=password', () => {
      // authMode=ssh_key → password not required (gated invisible)
      expect(() =>
        svc.validateFieldsShape('sftp', {
          host: 'h',
          username: 'u',
          authMode: 'ssh_key',
          privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nx\n-----END OPENSSH PRIVATE KEY-----',
        }),
      ).not.toThrow();

      // authMode=password → password IS required; omitting it throws
      expect(() =>
        svc.validateFieldsShape('sftp', {
          host: 'h',
          username: 'u',
          authMode: 'password',
          // password omitted
        }),
      ).toThrow(/invalid credential shape/i);
    });

    it('throws NotFound when the vendor is unregistered', () => {
      expect(() => svc.validateFieldsShape('made-up', {})).toThrow(/no credential schema/i);
    });

    it('treats empty string the same as undefined for required-field check (UI submits blank inputs as "")', () => {
      expect(() =>
        svc.validateFieldsShape('adp', {
          clientId: '',
          clientSecret: 'csec',
          certificatePem: 'x',
          privateKeyPem: 'x',
        }),
      ).toThrow(/invalid credential shape/i);
    });
  });
});
