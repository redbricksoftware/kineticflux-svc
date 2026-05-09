import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { ConnectorInstance, SecretRef } from '@kineticflux/shared-dto';
import { RunArtifact } from '@kineticflux/shared-dto/dist/run-artifact/run-artifact.entity';
import { DestinationKindENUM } from '@kineticflux/shared-dto/dist/shared/enums';
import { VaultClient } from '../../secretRefs/services/vault.client';
import { SignedUrlService } from './signed-url.service';

// Mock getSignedUrl from @aws-sdk/s3-request-presigner
jest.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: jest.fn().mockResolvedValue('https://mock-signed-url.s3.amazonaws.com/key'),
}));

// Mock S3Client to avoid real AWS calls
jest.mock('@aws-sdk/client-s3', () => ({
  S3Client: jest.fn().mockImplementation(() => ({})),
  GetObjectCommand: jest.fn().mockImplementation((params) => ({ params })),
  DeleteObjectCommand: jest.fn().mockImplementation((params) => ({ params })),
}));

const { getSignedUrl } = jest.requireMock('@aws-sdk/s3-request-presigner') as { getSignedUrl: jest.Mock };

const ORG_ID = 'aaaa0000-0000-0000-0000-000000000001';
const ARTIFACT_ID = 'dddd0000-0000-0000-0000-000000000004';
const CONNECTOR_INSTANCE_ID = 'ci-0001-0000-0000-0000-000000000001';
const SECRET_REF_ID = 'sr-0001-0000-0000-0000-000000000001';

function makeS3Artifact(overrides: Partial<RunArtifact> = {}): RunArtifact {
  return {
    runArtifactId: ARTIFACT_ID,
    organizationId: ORG_ID,
    flowRunId: 'run-001',
    vertexId: 'v1',
    destinationKind: DestinationKindENUM.S3,
    destinationRef: {
      bucketKey: 'exports/run-1/output.csv',
      bucket: 'test-bucket',
      region: 'us-east-1',
      connectorInstanceId: CONNECTOR_INSTANCE_ID,
    },
    filename: 'output.csv',
    mimeType: 'text/csv',
    sizeBytes: '1024',
    checksum: 'abc',
    createdAt: new Date(),
    expiresAt: new Date(Date.now() + 86_400_000), // 24h from now
    metadataJson: null,
    standardFields: { createdDate: new Date(), updatedDate: new Date(), modifiedByUser: null },
    organization: null as never,
    flowRun: null as never,
    ...overrides,
  };
}

describe('SignedUrlService', () => {
  let service: SignedUrlService;
  let connectorInstanceRead: { findOne: jest.Mock };
  let secretRefRead: { findOne: jest.Mock };
  let vault: { read: jest.Mock };

  beforeEach(async () => {
    connectorInstanceRead = { findOne: jest.fn() };
    secretRefRead = { findOne: jest.fn() };
    vault = { read: jest.fn() };

    const module = await Test.createTestingModule({
      providers: [
        SignedUrlService,
        { provide: getRepositoryToken(ConnectorInstance, 'read'), useValue: connectorInstanceRead },
        { provide: getRepositoryToken(SecretRef, 'read'), useValue: secretRefRead },
        { provide: VaultClient, useValue: vault },
      ],
    }).compile();

    service = module.get(SignedUrlService);

    // Set up happy-path mocks
    connectorInstanceRead.findOne.mockResolvedValue({
      connectorInstanceId: CONNECTOR_INSTANCE_ID,
      organizationId: ORG_ID,
      secretRefId: SECRET_REF_ID,
    } as Partial<ConnectorInstance>);

    secretRefRead.findOne.mockResolvedValue({
      secretRefId: SECRET_REF_ID,
      organizationId: ORG_ID,
      vaultPath: 'kv/org/ci-0001/s3',
    } as Partial<SecretRef>);

    vault.read.mockResolvedValue(
      JSON.stringify({ accessKeyId: 'AKIA123', secretAccessKey: 'secret456' }),
    );

    getSignedUrl.mockClear();
  });

  describe('mint', () => {
    it('returns null for non-S3 artifact (SFTP)', async () => {
      const artifact = makeS3Artifact({ destinationKind: DestinationKindENUM.SFTP });
      const result = await service.mint(ORG_ID, artifact);
      expect(result).toBeNull();
      expect(getSignedUrl).not.toHaveBeenCalled();
    });

    it('returns null for non-S3 artifact (LOCAL_FS)', async () => {
      const artifact = makeS3Artifact({ destinationKind: DestinationKindENUM.LOCAL_FS });
      const result = await service.mint(ORG_ID, artifact);
      expect(result).toBeNull();
    });

    it('returns null for expired artifact', async () => {
      const expired = makeS3Artifact({ expiresAt: new Date(Date.now() - 1000) });
      const result = await service.mint(ORG_ID, expired);
      expect(result).toBeNull();
      expect(getSignedUrl).not.toHaveBeenCalled();
    });

    it('returns signed URL for fresh S3 artifact', async () => {
      const artifact = makeS3Artifact();
      getSignedUrl.mockResolvedValue('https://signed-url.example.com/test');

      const result = await service.mint(ORG_ID, artifact);

      expect(result).toBe('https://signed-url.example.com/test');
      expect(getSignedUrl).toHaveBeenCalledTimes(1);
    });

    it('caps TTL at 15 minutes when expiresAt is far away', async () => {
      const artifact = makeS3Artifact({
        expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000), // 30 days
      });

      await service.mint(ORG_ID, artifact);

      const callArgs = getSignedUrl.mock.calls[0];
      const options = callArgs[2] as { expiresIn: number };
      expect(options.expiresIn).toBe(15 * 60); // 15 minutes
    });

    it('clamps TTL to time-until-expiresAt when close', async () => {
      const fiveMinutes = 5 * 60 * 1000;
      const artifact = makeS3Artifact({
        expiresAt: new Date(Date.now() + fiveMinutes),
      });

      await service.mint(ORG_ID, artifact);

      const callArgs = getSignedUrl.mock.calls[0];
      const options = callArgs[2] as { expiresIn: number };
      // TTL should be ~300 seconds (5 min), not 900 (15 min)
      expect(options.expiresIn).toBeLessThanOrEqual(300);
      expect(options.expiresIn).toBeGreaterThan(0);
    });

    it('returns null when connector instance not found', async () => {
      connectorInstanceRead.findOne.mockResolvedValue(null);
      const result = await service.mint(ORG_ID, makeS3Artifact());
      expect(result).toBeNull();
    });

    it('returns null when vault read fails', async () => {
      vault.read.mockRejectedValue(new Error('vault unavailable'));
      const result = await service.mint(ORG_ID, makeS3Artifact());
      expect(result).toBeNull();
    });
  });
});
