import { jest as jestEsm } from '@jest/globals';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { type Relation } from 'typeorm';
import type { User, Organization, FlowRun as FlowRunEntity } from '@kineticflux/shared-dto';
import { ConnectorInstance, SecretRef } from '@kineticflux/shared-dto';
import { RunArtifact } from '@kineticflux/shared-dto/run-artifact/run-artifact.entity';
import { DestinationKindENUM } from '@kineticflux/shared-dto/enums/index';
import type { S3Client } from '@aws-sdk/client-s3';
import type { SignedUrlService as SignedUrlServiceType, S3CredsCache } from './signed-url.service.js';

// Mock getSignedUrl from @aws-sdk/s3-request-presigner
const getSignedUrl = jest.fn() as jest.Mock<Promise<string>, [S3Client, unknown, { expiresIn: number }]>;
getSignedUrl.mockResolvedValue('https://mock-signed-url.s3.amazonaws.com/key');
jestEsm.unstable_mockModule('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl,
}));

// Mock S3Client to avoid real AWS calls. `send` is stubbed so deleteObject()
// (which calls ctx.s3.send(new DeleteObjectCommand(...))) can be exercised
// without a real S3 connection.
jestEsm.unstable_mockModule('@aws-sdk/client-s3', () => ({
  S3Client: jest.fn().mockImplementation(() => ({ send: jest.fn().mockResolvedValue({}) })),
  GetObjectCommand: jest.fn().mockImplementation((params: unknown) => ({ params })),
  PutObjectCommand: jest.fn(),
  DeleteObjectCommand: jest.fn().mockImplementation((params: unknown) => ({ params })),
}));

const { SecretRefService: SecretRefServiceCls } = await import('../../secretRefs/services/secretRef.service.js');
const { SignedUrlService } = await import('./signed-url.service.js');
const { S3ArtifactStore } = await import('./s3-artifact-store.service.js');
const { CredentialSsrfGuardService } = await import('../../connectors/services/credentialSsrfGuard.service.js');
const { S3Client: S3ClientMock } = (await import('@aws-sdk/client-s3')) as unknown as { S3Client: jest.Mock };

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
    standardFields: { createdDate: new Date(), updatedDate: new Date(), modifiedByUser: null as unknown as Relation<User> },
    organization: null as unknown as Relation<Organization>,
    flowRun: null as unknown as Relation<FlowRunEntity>,
    ...overrides,
  };
}

describe('SignedUrlService', () => {
  let service: SignedUrlServiceType;
  let connectorInstanceRead: { findOne: jest.Mock; manager: { connection: string } };
  let connectorInstancePrimary: { findOne: jest.Mock; manager: { connection: string } };
  let secretRefRead: { findOne: jest.Mock };
  let secretRefService: { resolve: jest.Mock };

  beforeEach(async () => {
    // Distinct connections, as in a deployment with a real replica: a miss on the
    // replica must be confirmed on the primary.
    connectorInstanceRead = { findOne: jest.fn(), manager: { connection: 'replica' } };
    connectorInstancePrimary = { findOne: jest.fn().mockResolvedValue(null), manager: { connection: 'primary' } };
    secretRefRead = { findOne: jest.fn() };
    // Phase-aware resolve mock — replaces the old vault.read mock (XC-secrets-F1).
    secretRefService = { resolve: jest.fn() };

    const module = await Test.createTestingModule({
      providers: [
        SignedUrlService,
        { provide: getRepositoryToken(ConnectorInstance, 'read'), useValue: connectorInstanceRead },
        { provide: getRepositoryToken(ConnectorInstance), useValue: connectorInstancePrimary },
        CredentialSsrfGuardService,
        { provide: S3ArtifactStore, useValue: { platformBucket: () => null } },
        { provide: getRepositoryToken(SecretRef, 'read'), useValue: secretRefRead },
        { provide: SecretRefServiceCls, useValue: secretRefService },
      ],
    }).compile();

    service = module.get<SignedUrlServiceType>(SignedUrlService);

    // The shape ConnectorInstanceService.create really writes: accessKeyId is a
    // `text` field, so the credential split puts it in `metadata`, and the Vault
    // value holds only the secret. (This fixture used to hold both keys in Vault,
    // which hid svc-006-01.)
    connectorInstanceRead.findOne.mockResolvedValue({
      connectorInstanceId: CONNECTOR_INSTANCE_ID,
      organizationId: ORG_ID,
      secretRefId: SECRET_REF_ID,
      metadata: { accessKeyId: 'AKIA123', region: 'us-east-1', bucket: 'test-bucket' },
    });

    secretRefRead.findOne.mockResolvedValue({
      secretRefId: SECRET_REF_ID,
      organizationId: ORG_ID,
      vaultPath: 'kv/org/ci-0001/s3',
    });

    secretRefService.resolve.mockResolvedValue(JSON.stringify({ secretAccessKey: 'secret456' }));

    getSignedUrl.mockClear();
    S3ClientMock.mockClear();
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
      const options = callArgs[2];
      expect(options.expiresIn).toBe(15 * 60); // 15 minutes
    });

    it('clamps TTL to time-until-expiresAt when close', async () => {
      const fiveMinutes = 5 * 60 * 1000;
      const artifact = makeS3Artifact({
        expiresAt: new Date(Date.now() + fiveMinutes),
      });

      await service.mint(ORG_ID, artifact);

      const callArgs = getSignedUrl.mock.calls[0];
      const options = callArgs[2];
      // TTL should be ~300 seconds (5 min), not 900 (15 min)
      expect(options.expiresIn).toBeLessThanOrEqual(300);
      expect(options.expiresIn).toBeGreaterThan(0);
    });

    it('returns null when connector instance not found', async () => {
      connectorInstanceRead.findOne.mockResolvedValue(null);
      const result = await service.mint(ORG_ID, makeS3Artifact());
      expect(result).toBeNull();
    });

    it('returns null when Phase-aware resolve fails (XC-secrets-F1)', async () => {
      secretRefService.resolve.mockRejectedValue(new Error('vault unavailable'));
      const result = await service.mint(ORG_ID, makeS3Artifact());
      expect(result).toBeNull();
    });
  });

  // ---------------------------------------------------------------------------
  // svc-006-01 — where the two halves of the key pair live
  // ---------------------------------------------------------------------------

  describe('credential shape (svc-006-01)', () => {
    const credentialsUsed = () => (S3ClientMock.mock.calls[0] as [{ credentials: unknown }])[0].credentials;

    it('merges accessKeyId from metadata with secretAccessKey from Vault', async () => {
      await expect(service.deleteObject(ORG_ID, makeS3Artifact())).resolves.toBe('deleted');
      expect(credentialsUsed()).toEqual({ accessKeyId: 'AKIA123', secretAccessKey: 'secret456' });
    });

    it('still works for a hand-made secret that holds both keys, with nothing in metadata', async () => {
      connectorInstanceRead.findOne.mockResolvedValue({ connectorInstanceId: CONNECTOR_INSTANCE_ID, organizationId: ORG_ID, secretRefId: SECRET_REF_ID, metadata: null });
      secretRefService.resolve.mockResolvedValue(JSON.stringify({ accessKeyId: 'AKIAHAND', secretAccessKey: 'hand', bucket: 'test-bucket' }));

      await expect(service.deleteObject(ORG_ID, makeS3Artifact())).resolves.toBe('deleted');
      expect(credentialsUsed()).toEqual({ accessKeyId: 'AKIAHAND', secretAccessKey: 'hand' });
    });

    it('rejects mint and deleteObject when destinationRef.bucket does not match connector metadata.bucket (High #9)', async () => {
      const mismatched = makeS3Artifact({
        destinationRef: {
          bucketKey: 'exports/run-1/output.csv',
          bucket: 'other-bucket',
          region: 'us-east-1',
          connectorInstanceId: CONNECTOR_INSTANCE_ID,
        },
      });
      await expect(service.mint(ORG_ID, mismatched)).resolves.toBeNull();
      expect(getSignedUrl).not.toHaveBeenCalled();
      await expect(service.deleteObject(ORG_ID, mismatched)).resolves.toBe('incomplete_ref');
      expect(S3ClientMock).not.toHaveBeenCalled();
    });

    it('fails closed when connector has no configured bucket in metadata or secret (High #9)', async () => {
      connectorInstanceRead.findOne.mockResolvedValue({
        connectorInstanceId: CONNECTOR_INSTANCE_ID,
        organizationId: ORG_ID,
        secretRefId: SECRET_REF_ID,
        metadata: { accessKeyId: 'AKIA123', region: 'us-east-1' },
      });
      const artifact = makeS3Artifact();
      await expect(service.mint(ORG_ID, artifact)).resolves.toBeNull();
      expect(getSignedUrl).not.toHaveBeenCalled();
      await expect(service.deleteObject(ORG_ID, artifact)).resolves.toBe('incomplete_ref');
      expect(S3ClientMock).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // svc-006-01 / svc-006-05 — "the connector is gone" vs "I could not read it"
  // ---------------------------------------------------------------------------

  describe('deleteObject when credentials cannot be resolved', () => {
    it("answers 'connector_gone' only when the primary has no such connector either", async () => {
      connectorInstanceRead.findOne.mockResolvedValue(null);
      await expect(service.deleteObject(ORG_ID, makeS3Artifact())).resolves.toBe('connector_gone');
      expect(connectorInstancePrimary.findOne).toHaveBeenCalledTimes(1);
    });

    it('uses the primary row when the replica has not caught up', async () => {
      connectorInstancePrimary.findOne.mockResolvedValue({
        connectorInstanceId: CONNECTOR_INSTANCE_ID,
        organizationId: ORG_ID,
        secretRefId: SECRET_REF_ID,
        metadata: { accessKeyId: 'AKIA123', bucket: 'test-bucket' },
      });
      connectorInstanceRead.findOne.mockResolvedValue(null);
      await expect(service.deleteObject(ORG_ID, makeS3Artifact())).resolves.toBe('deleted');
    });

    it.each<[string, () => void]>([
      ['Vault is down', () => secretRefService.resolve.mockRejectedValue(new Error('vault unavailable'))],
      ['the secret is not JSON', () => secretRefService.resolve.mockResolvedValue('not json')],
      ['the secret has no secretAccessKey', () => secretRefService.resolve.mockResolvedValue('{}')],
      ['the SecretRef row is missing', () => secretRefRead.findOne.mockResolvedValue(null)],
      ['the connector has no SecretRef', () => connectorInstanceRead.findOne.mockResolvedValue({ connectorInstanceId: CONNECTOR_INSTANCE_ID, organizationId: ORG_ID, secretRefId: null })],
    ])("answers 'creds_failed' when %s", async (_label, arrange) => {
      arrange();
      await expect(service.deleteObject(ORG_ID, makeS3Artifact())).resolves.toBe('creds_failed');
    });
  });

  // ---------------------------------------------------------------------------
  // SVC-PERF-004 — per-batch credential memoization via the optional credsCache
  // ---------------------------------------------------------------------------

  describe('credsCache (SVC-PERF-004)', () => {
    it('without a credsCache, resolves creds fresh for every call (pre-existing per-call behavior preserved)', async () => {
      await service.mint(ORG_ID, makeS3Artifact());
      await service.mint(ORG_ID, makeS3Artifact());

      expect(connectorInstanceRead.findOne).toHaveBeenCalledTimes(2);
      expect(secretRefRead.findOne).toHaveBeenCalledTimes(2);
      expect(secretRefService.resolve).toHaveBeenCalledTimes(2);
    });

    it('resolves once for artifacts that are signed at the same time, as listForRun does (svc-007-02)', async () => {
      const credsCache: S3CredsCache = new Map();
      const urls = await Promise.all(['art-1', 'art-2', 'art-3'].map((runArtifactId) => service.mint(ORG_ID, makeS3Artifact({ runArtifactId }), credsCache)));
      expect(urls.every((u) => u !== null)).toBe(true);
      expect(secretRefService.resolve).toHaveBeenCalledTimes(1);
      expect(connectorInstanceRead.findOne).toHaveBeenCalledTimes(1);
    });

    it('does not remember that the database was away', async () => {
      const credsCache: S3CredsCache = new Map();
      connectorInstanceRead.findOne.mockRejectedValueOnce(new Error('connection terminated'));
      await expect(service.mint(ORG_ID, makeS3Artifact(), credsCache)).rejects.toThrow('connection terminated');
      expect(await service.mint(ORG_ID, makeS3Artifact(), credsCache)).not.toBeNull();
    });

    it('with a shared credsCache, resolves creds ONCE for multiple artifacts sharing (org, connectorInstance)', async () => {
      const credsCache: S3CredsCache = new Map();

      await service.mint(ORG_ID, makeS3Artifact({ runArtifactId: 'art-1' }), credsCache);
      await service.mint(ORG_ID, makeS3Artifact({ runArtifactId: 'art-2' }), credsCache);
      await service.mint(ORG_ID, makeS3Artifact({ runArtifactId: 'art-3' }), credsCache);

      expect(connectorInstanceRead.findOne).toHaveBeenCalledTimes(1);
      expect(secretRefRead.findOne).toHaveBeenCalledTimes(1);
      expect(secretRefService.resolve).toHaveBeenCalledTimes(1);
    });

    it('caches a FAILED resolution too, so a batch with bad creds does not retry the doomed resolution per row', async () => {
      const credsCache: S3CredsCache = new Map();
      connectorInstanceRead.findOne.mockResolvedValue(null); // creds resolution will fail

      const r1 = await service.mint(ORG_ID, makeS3Artifact({ runArtifactId: 'art-1' }), credsCache);
      const r2 = await service.mint(ORG_ID, makeS3Artifact({ runArtifactId: 'art-2' }), credsCache);

      expect(r1).toBeNull();
      expect(r2).toBeNull();
      expect(connectorInstanceRead.findOne).toHaveBeenCalledTimes(1);
    });

    it('does not share cache entries across different connectorInstanceIds', async () => {
      const credsCache: S3CredsCache = new Map();
      const otherConnectorId = 'ci-0002-0000-0000-0000-000000000002';
      connectorInstanceRead.findOne.mockImplementation((opts: { where: { connectorInstanceId: string } }) =>
        Promise.resolve({
          connectorInstanceId: opts.where.connectorInstanceId,
          organizationId: ORG_ID,
          secretRefId: SECRET_REF_ID,
          metadata: { accessKeyId: 'AKIA123', region: 'us-east-1', bucket: 'test-bucket' },
        }),
      );

      await service.mint(ORG_ID, makeS3Artifact({ runArtifactId: 'art-1' }), credsCache);
      await service.mint(ORG_ID, makeS3Artifact({ runArtifactId: 'art-2', destinationRef: { bucketKey: 'k', bucket: 'test-bucket', region: 'us-east-1', connectorInstanceId: otherConnectorId } }), credsCache);

      expect(connectorInstanceRead.findOne).toHaveBeenCalledTimes(2);
    });

    it('does not share cache entries across different orgs even for the same connectorInstanceId', async () => {
      const credsCache: S3CredsCache = new Map();
      const otherOrg = 'bbbb0000-0000-0000-0000-000000000002';

      await service.mint(ORG_ID, makeS3Artifact({ runArtifactId: 'art-1' }), credsCache);
      await service.mint(otherOrg, makeS3Artifact({ runArtifactId: 'art-2', organizationId: otherOrg }), credsCache);

      expect(connectorInstanceRead.findOne).toHaveBeenCalledTimes(2);
    });

    it('deleteObject participates in the same shared credsCache as mint', async () => {
      const credsCache: S3CredsCache = new Map();

      await service.mint(ORG_ID, makeS3Artifact({ runArtifactId: 'art-1' }), credsCache);
      await service.deleteObject(ORG_ID, makeS3Artifact({ runArtifactId: 'art-2' }), credsCache);

      expect(connectorInstanceRead.findOne).toHaveBeenCalledTimes(1);
    });
  });
});
