import { BadRequestException, NotFoundException } from '@nestjs/common';
import { ConnectorAuthTypeENUM, ConnectorInstance, SecretRef, SecretAccessActorTypeENUM, SecretAccessSourceENUM } from '@kineticflux/shared-dto';
import { VaultClient } from '../../secretRefs/services/vault.client';
import { ConnectorInstanceInternalService } from './connectorInstanceInternal.service';

const INSTANCE_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const SECRET_REF_ID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const ORG_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const VAULT_PATH = 'kv/data/orgs/cccccccc/secrets/my-s3';

function buildS3Instance(overrides: Partial<ConnectorInstance> = {}): ConnectorInstance {
  return {
    connectorInstanceId: INSTANCE_ID,
    organizationId: ORG_ID,
    connectorId: 'dddddddd-dddd-dddd-dddd-dddddddddddd',
    name: 'My S3 Bucket',
    secretRefId: SECRET_REF_ID,
    enabled: true,
    lastUsedAt: null,
    metadata: {
      region: 'us-east-1',
      bucket: 'my-kf-artifacts',
    },
    // Catalog row authType is S3_ACCESS_KEY in Plan C; we cast the string
    // here because the enum value is added later. The service compares
    // by string so this still exercises the dispatch path correctly.
    connector: { vendor: 's3', authType: 'S3_ACCESS_KEY' } as any,
    standardFields: {} as any,
    ...overrides,
  } as ConnectorInstance;
}

function buildSftpInstance(overrides: Partial<ConnectorInstance> = {}): ConnectorInstance {
  return {
    connectorInstanceId: INSTANCE_ID,
    organizationId: ORG_ID,
    connectorId: 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee',
    name: 'Partner SFTP',
    secretRefId: SECRET_REF_ID,
    enabled: true,
    lastUsedAt: null,
    metadata: {},
    connector: { vendor: 'sftp', authType: ConnectorAuthTypeENUM.SFTP } as any,
    standardFields: {} as any,
    ...overrides,
  } as ConnectorInstance;
}

function buildSlackInstance(overrides: Partial<ConnectorInstance> = {}): ConnectorInstance {
  return {
    connectorInstanceId: INSTANCE_ID,
    organizationId: ORG_ID,
    connectorId: 'ffffffff-ffff-ffff-ffff-ffffffffffff',
    name: 'Workspace bot',
    secretRefId: SECRET_REF_ID,
    enabled: true,
    lastUsedAt: null,
    metadata: {},
    connector: { vendor: 'slack', authType: ConnectorAuthTypeENUM.BOT_TOKEN } as any,
    standardFields: {} as any,
    ...overrides,
  } as ConnectorInstance;
}

function buildStripeInstance(overrides: Partial<ConnectorInstance> = {}): ConnectorInstance {
  return {
    connectorInstanceId: INSTANCE_ID,
    organizationId: ORG_ID,
    connectorId: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
    name: 'Prod Stripe',
    secretRefId: SECRET_REF_ID,
    enabled: true,
    lastUsedAt: null,
    metadata: {},
    connector: { vendor: 'stripe', authType: ConnectorAuthTypeENUM.API_KEY } as any,
    standardFields: {} as any,
    ...overrides,
  } as ConnectorInstance;
}

function buildAdpInstance(overrides: Partial<ConnectorInstance> = {}): ConnectorInstance {
  return {
    connectorInstanceId: INSTANCE_ID,
    organizationId: ORG_ID,
    connectorId: '99999999-9999-9999-9999-999999999999',
    name: 'Production ADP',
    secretRefId: SECRET_REF_ID,
    enabled: true,
    lastUsedAt: null,
    metadata: { tokenUrl: 'https://accounts.adp.com/auth/oauth/v2/token' },
    connector: { vendor: 'adp', authType: ConnectorAuthTypeENUM.MTLS_OAUTH2 } as any,
    standardFields: {} as any,
    ...overrides,
  } as ConnectorInstance;
}

const ADP_VAULT_OK = JSON.stringify({
  clientId: 'adp-client-id-123',
  clientSecret: 'adp-secret-abc-def',
  certificatePem: '-----BEGIN CERTIFICATE-----\nFAKE_CERT_BYTES\n-----END CERTIFICATE-----\n',
  privateKeyPem: '-----BEGIN PRIVATE KEY-----\nFAKE_KEY_BYTES\n-----END PRIVATE KEY-----\n',
});

function buildSecretRef(overrides: Partial<SecretRef> = {}): SecretRef {
  return {
    secretRefId: SECRET_REF_ID,
    organizationId: ORG_ID,
    vaultPath: VAULT_PATH,
    name: 'My Connector Secret',
    ...overrides,
  } as SecretRef;
}

function build(
  opts: {
    instance?: ConnectorInstance | null;
    secretRef?: SecretRef | null;
    vaultValue?: string;
    vaultError?: Error;
  } = {},
) {
  const { instance = buildS3Instance(), secretRef = buildSecretRef(), vaultValue = JSON.stringify({ accessKeyId: 'AKIA123', secretAccessKey: 'secret456' }), vaultError } = opts;

  const instanceRead = {
    findOne: jest.fn().mockResolvedValue(instance),
  } as any;

  const secretRefRead = {
    findOne: jest.fn().mockResolvedValue(secretRef),
  } as any;

  const vault = {
    read: vaultError ? jest.fn().mockRejectedValue(vaultError) : jest.fn().mockResolvedValue(vaultValue),
  } as unknown as VaultClient;

  const svc = new ConnectorInstanceInternalService(instanceRead, secretRefRead, vault);
  return { svc, instanceRead, secretRefRead, vault };
}

describe('ConnectorInstanceInternalService', () => {
  describe('resolveCredentialsEnvelope (S3)', () => {
    it('returns an S3_ACCESS_KEY envelope with the full 4-field creds for a valid S3 instance', async () => {
      const { svc } = build();
      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID);

      expect(result.authType).toBe('S3_ACCESS_KEY');
      expect(result.creds).toMatchObject({
        accessKeyId: 'AKIA123',
        secretAccessKey: 'secret456',
        region: 'us-east-1',
        bucket: 'my-kf-artifacts',
      });
      expect((result.creds as { endpoint?: string }).endpoint).toBeUndefined();
    });

    it('includes optional endpoint when metadata.endpoint is set', async () => {
      const instance = buildS3Instance({
        metadata: { region: 'auto', bucket: 'r2-bucket', endpoint: 'https://abc.r2.cloudflarestorage.com' },
      });
      const { svc } = build({ instance });
      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID);

      expect(result.authType).toBe('S3_ACCESS_KEY');
      expect((result.creds as { endpoint?: string }).endpoint).toBe('https://abc.r2.cloudflarestorage.com');
    });

    it('uses the read replica for instance lookup', async () => {
      const { svc, instanceRead } = build();
      await svc.resolveCredentialsEnvelope(INSTANCE_ID);

      expect(instanceRead.findOne).toHaveBeenCalledWith(expect.objectContaining({ where: { connectorInstanceId: INSTANCE_ID } }));
    });

    it('uses the read replica for secretRef lookup', async () => {
      const { svc, secretRefRead } = build();
      await svc.resolveCredentialsEnvelope(INSTANCE_ID);

      expect(secretRefRead.findOne).toHaveBeenCalledWith(
        expect.objectContaining({ where: { secretRefId: SECRET_REF_ID, organizationId: ORG_ID } }),
      );
    });

    it('calls vault.read with RUNNER source and SYSTEM actor', async () => {
      const { svc, vault } = build();
      await svc.resolveCredentialsEnvelope(INSTANCE_ID);

      expect(vault.read).toHaveBeenCalledWith(
        VAULT_PATH,
        expect.objectContaining({
          actorType: SecretAccessActorTypeENUM.SYSTEM,
          source: SecretAccessSourceENUM.RUNNER,
          organizationId: ORG_ID,
          secretRefId: SECRET_REF_ID,
        }),
      );
    });

    // --- not found ---

    it('throws NotFoundException when ConnectorInstance does not exist', async () => {
      const { svc } = build({ instance: null });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('throws NotFoundException when SecretRef does not exist', async () => {
      const { svc } = build({ secretRef: null });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID)).rejects.toBeInstanceOf(NotFoundException);
    });

    // --- unsupported authType rejected ---

    it('throws BadRequestException when connector authType is not in the supported set', async () => {
      const instance = buildS3Instance({ connector: { vendor: 'slack', authType: ConnectorAuthTypeENUM.OAUTH2 } as any });
      const { svc } = build({ instance });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when connector relation is missing (null authType)', async () => {
      const instance = buildS3Instance({ connector: null as any });
      const { svc } = build({ instance });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    // --- missing secretRefId ---

    it('throws BadRequestException when instance has no secretRefId', async () => {
      const instance = buildS3Instance({ secretRefId: null });
      const { svc } = build({ instance });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    // --- vault errors ---

    it('re-throws vault errors', async () => {
      const { svc } = build({ vaultError: new Error('vault_unavailable') });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID)).rejects.toThrow('vault_unavailable');
    });

    it('throws BadRequestException when vault secret is not JSON', async () => {
      const { svc } = build({ vaultValue: 'not-json' });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when vault secret is missing accessKeyId', async () => {
      const { svc } = build({ vaultValue: JSON.stringify({ secretAccessKey: 'secret456' }) });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when vault secret is missing secretAccessKey', async () => {
      const { svc } = build({ vaultValue: JSON.stringify({ accessKeyId: 'AKIA123' }) });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    // --- missing metadata fields ---

    it('throws BadRequestException when metadata.region is missing', async () => {
      const instance = buildS3Instance({ metadata: { bucket: 'my-bucket' } });
      const { svc } = build({ instance });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when metadata.bucket is missing', async () => {
      const instance = buildS3Instance({ metadata: { region: 'us-east-1' } });
      const { svc } = build({ instance });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when metadata is null', async () => {
      const instance = buildS3Instance({ metadata: null });
      const { svc } = build({ instance });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID)).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('resolveCredentialsEnvelope (SFTP)', () => {
    it('returns an SFTP envelope for a password-mode SFTP instance', async () => {
      const instance = buildSftpInstance();
      const vaultValue = JSON.stringify({
        host: 'sftp.partner.example.com',
        port: 2222,
        username: 'svc_kineticflux',
        authMode: 'password',
        password: 'hunter2',
        hostKeyFingerprint: 'SHA256:abcdefghijklmnopqrstuvwxyz0123456789',
      });
      const { svc } = build({ instance, vaultValue });

      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID);

      expect(result.authType).toBe('SFTP');
      expect(result.creds).toMatchObject({
        host: 'sftp.partner.example.com',
        port: 2222,
        username: 'svc_kineticflux',
        authMode: 'password',
        hostKeyFingerprint: 'SHA256:abcdefghijklmnopqrstuvwxyz0123456789',
        password: 'hunter2',
      });
    });

    it('returns an SFTP envelope with hostKeyFingerprint=null when missing in the secret', async () => {
      const instance = buildSftpInstance();
      const vaultValue = JSON.stringify({
        host: 'sftp.example.com',
        username: 'svc',
        authMode: 'password',
        password: 'pw',
      });
      const { svc } = build({ instance, vaultValue });

      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID);

      expect(result.authType).toBe('SFTP');
      expect((result.creds as { hostKeyFingerprint: string | null }).hostKeyFingerprint).toBeNull();
    });

    it('returns an SFTP envelope for an ssh_key_with_passphrase instance', async () => {
      const instance = buildSftpInstance();
      const vaultValue = JSON.stringify({
        host: 'sftp.example.com',
        username: 'svc',
        authMode: 'ssh_key_with_passphrase',
        privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nfake\n-----END OPENSSH PRIVATE KEY-----',
        passphrase: 'phr',
      });
      const { svc } = build({ instance, vaultValue });

      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID);

      expect(result.authType).toBe('SFTP');
      expect(result.creds).toMatchObject({
        host: 'sftp.example.com',
        username: 'svc',
        authMode: 'ssh_key_with_passphrase',
        passphrase: 'phr',
      });
      expect((result.creds as { privateKey: string }).privateKey).toContain('BEGIN OPENSSH PRIVATE KEY');
    });

    it('throws BadRequestException when SFTP secret is missing host', async () => {
      const instance = buildSftpInstance();
      const vaultValue = JSON.stringify({
        username: 'svc',
        authMode: 'password',
        password: 'pw',
      });
      const { svc } = build({ instance, vaultValue });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when SFTP secret has invalid authMode', async () => {
      const instance = buildSftpInstance();
      const vaultValue = JSON.stringify({
        host: 'sftp.example.com',
        username: 'svc',
        authMode: 'kerberos',
      });
      const { svc } = build({ instance, vaultValue });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when SFTP password mode is missing password', async () => {
      const instance = buildSftpInstance();
      const vaultValue = JSON.stringify({
        host: 'sftp.example.com',
        username: 'svc',
        authMode: 'password',
      });
      const { svc } = build({ instance, vaultValue });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when SFTP ssh_key mode is missing privateKey', async () => {
      const instance = buildSftpInstance();
      const vaultValue = JSON.stringify({
        host: 'sftp.example.com',
        username: 'svc',
        authMode: 'ssh_key',
      });
      const { svc } = build({ instance, vaultValue });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when SFTP ssh_key_with_passphrase is missing passphrase', async () => {
      const instance = buildSftpInstance();
      const vaultValue = JSON.stringify({
        host: 'sftp.example.com',
        username: 'svc',
        authMode: 'ssh_key_with_passphrase',
        privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nfake\n-----END OPENSSH PRIVATE KEY-----',
      });
      const { svc } = build({ instance, vaultValue });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID)).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('resolveCredentialsEnvelope (Slack / BOT_TOKEN)', () => {
    it('returns a BOT_TOKEN envelope with the botToken for a valid Slack instance', async () => {
      const instance = buildSlackInstance();
      const vaultValue = JSON.stringify({ botToken: 'xoxb-1234567890-test' });
      const { svc } = build({ instance, vaultValue });

      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID);

      expect(result.authType).toBe('BOT_TOKEN');
      expect(result.creds).toEqual({ botToken: 'xoxb-1234567890-test' });
    });

    it('throws BadRequestException when Slack vault secret is missing botToken', async () => {
      const instance = buildSlackInstance();
      const vaultValue = JSON.stringify({});
      const { svc } = build({ instance, vaultValue });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when Slack vault secret botToken is empty', async () => {
      const instance = buildSlackInstance();
      const vaultValue = JSON.stringify({ botToken: '' });
      const { svc } = build({ instance, vaultValue });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when Slack vault secret botToken is not a string', async () => {
      const instance = buildSlackInstance();
      const vaultValue = JSON.stringify({ botToken: 12345 });
      const { svc } = build({ instance, vaultValue });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID)).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('resolveCredentialsEnvelope (Vendor API_KEY)', () => {
    it('returns an API_KEY envelope with the apiKey for a valid Stripe instance', async () => {
      const instance = buildStripeInstance();
      const vaultValue = JSON.stringify({ apiKey: 'sk_test_4eC39HqLyjWDarjtT1zdp7dc' });
      const { svc } = build({ instance, vaultValue });

      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID);

      expect(result.authType).toBe('API_KEY');
      expect(result.creds).toEqual({ apiKey: 'sk_test_4eC39HqLyjWDarjtT1zdp7dc' });
    });

    it('throws BadRequestException when vendor API_KEY vault secret is missing apiKey', async () => {
      const instance = buildStripeInstance();
      const vaultValue = JSON.stringify({});
      const { svc } = build({ instance, vaultValue });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when vendor API_KEY vault secret apiKey is empty', async () => {
      const instance = buildStripeInstance();
      const vaultValue = JSON.stringify({ apiKey: '' });
      const { svc } = build({ instance, vaultValue });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when vendor API_KEY vault secret apiKey is not a string', async () => {
      const instance = buildStripeInstance();
      const vaultValue = JSON.stringify({ apiKey: 12345 });
      const { svc } = build({ instance, vaultValue });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID)).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('resolveCredentialsEnvelope (ADP / MTLS_OAUTH2)', () => {
    it('returns an MTLS_OAUTH2 envelope with all 4 vault fields + tokenUrl from metadata', async () => {
      const instance = buildAdpInstance();
      const { svc } = build({ instance, vaultValue: ADP_VAULT_OK });

      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID);

      expect(result.authType).toBe('MTLS_OAUTH2');
      expect(result.creds).toEqual({
        clientId: 'adp-client-id-123',
        clientSecret: 'adp-secret-abc-def',
        certificatePem: '-----BEGIN CERTIFICATE-----\nFAKE_CERT_BYTES\n-----END CERTIFICATE-----\n',
        privateKeyPem: '-----BEGIN PRIVATE KEY-----\nFAKE_KEY_BYTES\n-----END PRIVATE KEY-----\n',
        tokenUrl: 'https://accounts.adp.com/auth/oauth/v2/token',
      });
    });

    it('returns creds without tokenUrl when metadata.tokenUrl is absent', async () => {
      const instance = buildAdpInstance({ metadata: {} });
      const { svc } = build({ instance, vaultValue: ADP_VAULT_OK });

      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID);

      expect(result.authType).toBe('MTLS_OAUTH2');
      expect((result.creds as { tokenUrl?: string }).tokenUrl).toBeUndefined();
    });

    it('throws BadRequestException identifying clientId when ADP vault secret is missing clientId', async () => {
      const instance = buildAdpInstance();
      const vaultValue = JSON.stringify({
        clientSecret: 'x',
        certificatePem: '-----BEGIN CERTIFICATE-----\nFAKE\n-----END CERTIFICATE-----\n',
        privateKeyPem: '-----BEGIN PRIVATE KEY-----\nFAKE\n-----END PRIVATE KEY-----\n',
      });
      const { svc } = build({ instance, vaultValue });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID)).rejects.toThrow(/ADP.*clientId/);
    });

    it('throws BadRequestException identifying certificatePem when ADP vault secret certificatePem is not a string', async () => {
      const instance = buildAdpInstance();
      const vaultValue = JSON.stringify({
        clientId: 'x',
        clientSecret: 'y',
        certificatePem: 12345,
        privateKeyPem: '-----BEGIN PRIVATE KEY-----\nFAKE\n-----END PRIVATE KEY-----\n',
      });
      const { svc } = build({ instance, vaultValue });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID)).rejects.toThrow(/ADP.*certificatePem/);
    });

    it('throws BadRequestException identifying privateKeyPem when ADP vault secret privateKeyPem is an empty string', async () => {
      const instance = buildAdpInstance();
      const vaultValue = JSON.stringify({
        clientId: 'x',
        clientSecret: 'y',
        certificatePem: '-----BEGIN CERTIFICATE-----\nFAKE\n-----END CERTIFICATE-----\n',
        privateKeyPem: '',
      });
      const { svc } = build({ instance, vaultValue });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID)).rejects.toThrow(/ADP.*privateKeyPem/);
    });
  });

  describe('resolveCredentialsEnvelope (generic_http — Phase 4)', () => {
    function buildHttpInstance(
      authType: ConnectorAuthTypeENUM,
      overrides: Partial<ConnectorInstance> = {},
    ): ConnectorInstance {
      return {
        connectorInstanceId: INSTANCE_ID,
        organizationId: ORG_ID,
        connectorId: '88888888-8888-8888-8888-888888888888',
        name: 'HTTP target',
        secretRefId: SECRET_REF_ID,
        authType,
        enabled: true,
        lastUsedAt: null,
        metadata: {},
        connector: { vendor: 'generic_http', authType: ConnectorAuthTypeENUM.NONE } as any,
        standardFields: {} as any,
        ...overrides,
      } as ConnectorInstance;
    }

    it('returns a generic_http NONE envelope WITHOUT touching Vault (secretRefId=null path)', async () => {
      const instance = buildHttpInstance(ConnectorAuthTypeENUM.NONE, { secretRefId: null });
      const { svc, vault } = build({ instance, secretRef: null });
      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID);

      expect(result).toMatchObject({
        vendor: 'generic_http',
        authType: ConnectorAuthTypeENUM.NONE,
        creds: {},
      });
      expect(vault.read).not.toHaveBeenCalled();
    });

    it('returns a generic_http BEARER envelope with {token}', async () => {
      const instance = buildHttpInstance(ConnectorAuthTypeENUM.BEARER);
      const vaultValue = JSON.stringify({ token: 'sk_test_abc' });
      const { svc } = build({ instance, vaultValue });
      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID);

      expect(result).toMatchObject({
        vendor: 'generic_http',
        authType: ConnectorAuthTypeENUM.BEARER,
        creds: { token: 'sk_test_abc' },
      });
    });

    it('returns a generic_http BASIC envelope with {username, password}', async () => {
      const instance = buildHttpInstance(ConnectorAuthTypeENUM.BASIC);
      const vaultValue = JSON.stringify({ username: 'svc', password: 'hunter2' });
      const { svc } = build({ instance, vaultValue });
      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID);

      expect(result).toMatchObject({
        vendor: 'generic_http',
        authType: ConnectorAuthTypeENUM.BASIC,
        creds: { username: 'svc', password: 'hunter2' },
      });
    });

    it('returns a generic_http API_KEY envelope with {headerName, value} (headerName from metadata)', async () => {
      const instance = buildHttpInstance(ConnectorAuthTypeENUM.API_KEY, {
        metadata: { headerName: 'X-Custom-Key' },
      });
      const vaultValue = JSON.stringify({ value: 'sk_live_xyz' });
      const { svc } = build({ instance, vaultValue });
      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID);

      expect(result).toMatchObject({
        vendor: 'generic_http',
        authType: ConnectorAuthTypeENUM.API_KEY,
        creds: { headerName: 'X-Custom-Key', value: 'sk_live_xyz' },
      });
    });

    it('returns a generic_http OAUTH2_CLIENT_CREDENTIALS envelope with creds + tokenUrl + scopes from metadata', async () => {
      const instance = buildHttpInstance(ConnectorAuthTypeENUM.OAUTH2_CLIENT_CREDENTIALS, {
        metadata: {
          tokenUrl: 'https://auth.example.com/oauth/token',
          scopes: 'read:foo write:bar',
        },
      });
      const vaultValue = JSON.stringify({ clientId: 'app-id', clientSecret: 'app-secret' });
      const { svc } = build({ instance, vaultValue });
      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID);

      expect(result).toMatchObject({
        vendor: 'generic_http',
        authType: ConnectorAuthTypeENUM.OAUTH2_CLIENT_CREDENTIALS,
        creds: {
          clientId: 'app-id',
          clientSecret: 'app-secret',
          tokenUrl: 'https://auth.example.com/oauth/token',
          scopes: 'read:foo write:bar',
        },
      });
    });

    it('OAUTH2_CLIENT_CREDENTIALS without scopes returns creds without scopes', async () => {
      const instance = buildHttpInstance(ConnectorAuthTypeENUM.OAUTH2_CLIENT_CREDENTIALS, {
        metadata: { tokenUrl: 'https://auth.example.com/oauth/token' },
      });
      const vaultValue = JSON.stringify({ clientId: 'app-id', clientSecret: 'app-secret' });
      const { svc } = build({ instance, vaultValue });
      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID);

      expect(result).toMatchObject({
        vendor: 'generic_http',
        authType: ConnectorAuthTypeENUM.OAUTH2_CLIENT_CREDENTIALS,
        creds: {
          clientId: 'app-id',
          clientSecret: 'app-secret',
          tokenUrl: 'https://auth.example.com/oauth/token',
        },
      });
      expect((result as { creds: { scopes?: string } }).creds.scopes).toBeUndefined();
    });

    it('OAUTH2_CLIENT_CREDENTIALS throws when metadata.tokenUrl is missing', async () => {
      const instance = buildHttpInstance(ConnectorAuthTypeENUM.OAUTH2_CLIENT_CREDENTIALS, {
        metadata: {},
      });
      const vaultValue = JSON.stringify({ clientId: 'app-id', clientSecret: 'app-secret' });
      const { svc } = build({ instance, vaultValue });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID)).rejects.toThrow(/tokenUrl/);
    });

    it('BEARER throws when Vault secret is missing token', async () => {
      const instance = buildHttpInstance(ConnectorAuthTypeENUM.BEARER);
      const vaultValue = JSON.stringify({});
      const { svc } = build({ instance, vaultValue });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID)).rejects.toThrow(/token/);
    });

    it('respects instance.authType when set (multi-auth dispatch); falls back to connector.authType when null', async () => {
      // Sanity check that the resolver reads instance.authType first for the multi-auth path.
      const instance = buildHttpInstance(ConnectorAuthTypeENUM.BEARER);
      const vaultValue = JSON.stringify({ token: 'abc' });
      const { svc } = build({ instance, vaultValue });
      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID);
      expect((result as { authType: ConnectorAuthTypeENUM }).authType).toBe(ConnectorAuthTypeENUM.BEARER);
    });
  });

  describe('resolveS3Credentials (legacy)', () => {
    it('returns S3 creds for an S3 instance', async () => {
      const { svc } = build();
      const result = await svc.resolveS3Credentials(INSTANCE_ID);

      expect(result).toMatchObject({
        accessKeyId: 'AKIA123',
        secretAccessKey: 'secret456',
        region: 'us-east-1',
        bucket: 'my-kf-artifacts',
      });
    });

    it('throws BadRequestException for a non-S3 instance', async () => {
      const instance = buildSftpInstance();
      const vaultValue = JSON.stringify({
        host: 'sftp.example.com',
        username: 'svc',
        authMode: 'password',
        password: 'pw',
      });
      const { svc } = build({ instance, vaultValue });
      await expect(svc.resolveS3Credentials(INSTANCE_ID)).rejects.toBeInstanceOf(BadRequestException);
    });
  });
});
