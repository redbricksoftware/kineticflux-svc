import { BadRequestException, NotFoundException } from '@nestjs/common';
import { ConnectorInstance, SecretRef, SecretAccessActorTypeENUM, SecretAccessSourceENUM } from '@kineticflux/shared-dto';
import { VaultClient } from '../../secretRefs/services/vault.client';
import { ConnectorInstanceInternalService } from './connectorInstanceInternal.service';

const INSTANCE_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const SECRET_REF_ID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const ORG_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const VAULT_PATH = 'kv/data/orgs/cccccccc/secrets/my-s3';

function buildInstance(overrides: Partial<ConnectorInstance> = {}): ConnectorInstance {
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
    connector: { vendor: 's3' } as any,
    standardFields: {} as any,
    ...overrides,
  } as ConnectorInstance;
}

function buildSecretRef(overrides: Partial<SecretRef> = {}): SecretRef {
  return {
    secretRefId: SECRET_REF_ID,
    organizationId: ORG_ID,
    vaultPath: VAULT_PATH,
    name: 'My S3 Secret',
    ...overrides,
  } as SecretRef;
}

function build(opts: {
  instance?: ConnectorInstance | null;
  secretRef?: SecretRef | null;
  vaultValue?: string;
  vaultError?: Error;
} = {}) {
  const {
    instance = buildInstance(),
    secretRef = buildSecretRef(),
    vaultValue = JSON.stringify({ accessKeyId: 'AKIA123', secretAccessKey: 'secret456' }),
    vaultError,
  } = opts;

  const instanceRead = {
    findOne: jest.fn().mockResolvedValue(instance),
  } as any;

  const secretRefRead = {
    findOne: jest.fn().mockResolvedValue(secretRef),
  } as any;

  const vault = {
    read: vaultError
      ? jest.fn().mockRejectedValue(vaultError)
      : jest.fn().mockResolvedValue(vaultValue),
  } as unknown as VaultClient;

  const svc = new ConnectorInstanceInternalService(instanceRead, secretRefRead, vault);
  return { svc, instanceRead, secretRefRead, vault };
}

describe('ConnectorInstanceInternalService', () => {
  describe('resolveS3Credentials', () => {
    it('returns full 5-field shape for a valid S3 instance', async () => {
      const { svc } = build();
      const result = await svc.resolveS3Credentials(INSTANCE_ID);

      expect(result).toMatchObject({
        accessKeyId: 'AKIA123',
        secretAccessKey: 'secret456',
        region: 'us-east-1',
        bucket: 'my-kf-artifacts',
      });
      expect(result.endpoint).toBeUndefined();
    });

    it('includes optional endpoint when metadata.endpoint is set', async () => {
      const instance = buildInstance({
        metadata: { region: 'auto', bucket: 'r2-bucket', endpoint: 'https://abc.r2.cloudflarestorage.com' },
      });
      const { svc } = build({ instance });
      const result = await svc.resolveS3Credentials(INSTANCE_ID);

      expect(result.endpoint).toBe('https://abc.r2.cloudflarestorage.com');
    });

    it('uses the read replica for instance lookup', async () => {
      const { svc, instanceRead } = build();
      await svc.resolveS3Credentials(INSTANCE_ID);

      expect(instanceRead.findOne).toHaveBeenCalledWith(
        expect.objectContaining({ where: { connectorInstanceId: INSTANCE_ID } }),
      );
    });

    it('uses the read replica for secretRef lookup', async () => {
      const { svc, secretRefRead } = build();
      await svc.resolveS3Credentials(INSTANCE_ID);

      expect(secretRefRead.findOne).toHaveBeenCalledWith(
        expect.objectContaining({ where: { secretRefId: SECRET_REF_ID } }),
      );
    });

    it('calls vault.read with RUNNER source and SYSTEM actor', async () => {
      const { svc, vault } = build();
      await svc.resolveS3Credentials(INSTANCE_ID);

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
      await expect(svc.resolveS3Credentials(INSTANCE_ID)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('throws NotFoundException when SecretRef does not exist', async () => {
      const { svc } = build({ secretRef: null });
      await expect(svc.resolveS3Credentials(INSTANCE_ID)).rejects.toBeInstanceOf(NotFoundException);
    });

    // --- non-S3 vendor rejected ---

    it('throws BadRequestException when connector vendor is not s3', async () => {
      const instance = buildInstance({ connector: { vendor: 'slack' } as any });
      const { svc } = build({ instance });
      await expect(svc.resolveS3Credentials(INSTANCE_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when connector relation is missing (null vendor)', async () => {
      const instance = buildInstance({ connector: null as any });
      const { svc } = build({ instance });
      await expect(svc.resolveS3Credentials(INSTANCE_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    // --- missing secretRefId ---

    it('throws BadRequestException when instance has no secretRefId', async () => {
      const instance = buildInstance({ secretRefId: null });
      const { svc } = build({ instance });
      await expect(svc.resolveS3Credentials(INSTANCE_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    // --- vault errors ---

    it('re-throws vault errors', async () => {
      const { svc } = build({ vaultError: new Error('vault_unavailable') });
      await expect(svc.resolveS3Credentials(INSTANCE_ID)).rejects.toThrow('vault_unavailable');
    });

    it('throws BadRequestException when vault secret is not JSON', async () => {
      const { svc } = build({ vaultValue: 'not-json' });
      await expect(svc.resolveS3Credentials(INSTANCE_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when vault secret is missing accessKeyId', async () => {
      const { svc } = build({ vaultValue: JSON.stringify({ secretAccessKey: 'secret456' }) });
      await expect(svc.resolveS3Credentials(INSTANCE_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when vault secret is missing secretAccessKey', async () => {
      const { svc } = build({ vaultValue: JSON.stringify({ accessKeyId: 'AKIA123' }) });
      await expect(svc.resolveS3Credentials(INSTANCE_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    // --- missing metadata fields ---

    it('throws BadRequestException when metadata.region is missing', async () => {
      const instance = buildInstance({ metadata: { bucket: 'my-bucket' } });
      const { svc } = build({ instance });
      await expect(svc.resolveS3Credentials(INSTANCE_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when metadata.bucket is missing', async () => {
      const instance = buildInstance({ metadata: { region: 'us-east-1' } });
      const { svc } = build({ instance });
      await expect(svc.resolveS3Credentials(INSTANCE_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when metadata is null', async () => {
      const instance = buildInstance({ metadata: null });
      const { svc } = build({ instance });
      await expect(svc.resolveS3Credentials(INSTANCE_ID)).rejects.toBeInstanceOf(BadRequestException);
    });
  });
});
