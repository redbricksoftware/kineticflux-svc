import { Test } from '@nestjs/testing';
import { CredentialSchemaService } from './credentialSchema.service';

describe('CredentialSchemaService', () => {
  let svc: CredentialSchemaService;

  beforeEach(async () => {
    const m = await Test.createTestingModule({ providers: [CredentialSchemaService] }).compile();
    svc = m.get(CredentialSchemaService);
  });

  it('returns ADP schema when vendor=adp', () => {
    const result = svc.forVendor('adp');
    expect(result.vendor).toBe('adp');
    expect(result.testable).toBe(true);
    expect(result.fields.map((f) => f.key)).toEqual(
      expect.arrayContaining(['clientId', 'clientSecret', 'certificatePem', 'privateKeyPem']),
    );
  });

  it('throws NotFoundException for unknown vendor', () => {
    expect(() => svc.forVendor('made-up')).toThrow(/no credential schema/i);
  });

  it('vendors() lists registered vendors', () => {
    expect(svc.vendors()).toEqual(expect.arrayContaining(['adp']));
  });

  it('returns S3 schema when vendor=s3', () => {
    const result = svc.forVendor('s3');
    expect(result.vendor).toBe('s3');
    expect(result.testable).toBe(true);
    expect(result.fields.map((f) => f.key)).toEqual(
      expect.arrayContaining(['accessKeyId', 'secretAccessKey', 'region', 'bucket', 'endpoint']),
    );
  });

  it('returns SFTP schema when vendor=sftp', () => {
    const result = svc.forVendor('sftp');
    expect(result.vendor).toBe('sftp');
    expect(result.testable).toBe(true);
    expect(result.fields.map((f) => f.key)).toEqual(
      expect.arrayContaining(['host', 'port', 'username', 'authMode', 'password', 'privateKey', 'passphrase', 'hostKeyFingerprint']),
    );
    const authMode = result.fields.find((f) => f.key === 'authMode');
    expect(authMode?.type).toBe('select');
    expect(authMode?.options).toHaveLength(3);
  });
});
