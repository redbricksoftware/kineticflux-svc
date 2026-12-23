import { jest as jestEsm } from '@jest/globals';

// Mock @aws-sdk/client-s3 so no real network call is made; capture the
// constructor input and the command a test sends against `send`.
const sendMock = jest.fn();
const s3ClientCtorMock = jest.fn();
const PutObjectCommandMock = jest.fn().mockImplementation((params: unknown) => ({ __command: 'PutObjectCommand', params }));

jestEsm.unstable_mockModule('@aws-sdk/client-s3', () => ({
  S3Client: jest.fn().mockImplementation((config: unknown) => {
    s3ClientCtorMock(config);
    return { send: sendMock, destroy: jest.fn() };
  }),
  PutObjectCommand: PutObjectCommandMock,
  DeleteObjectCommand: jest.fn().mockImplementation((params: unknown) => ({ __command: 'DeleteObjectCommand', params })),
}));

const { S3ArtifactStore } = await import('./s3-artifact-store.service.js');

const ENV_KEYS = ['KF_S3_BUCKET', 'KF_S3_REGION', 'KF_S3_ENDPOINT', 'KF_S3_ACCESS_KEY_ID', 'KF_S3_SECRET_ACCESS_KEY', 'NODE_ENV'] as const;

function withEnv(overrides: Partial<Record<(typeof ENV_KEYS)[number], string>>): void {
  for (const key of ENV_KEYS) {
    if (overrides[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = overrides[key];
    }
  }
}

describe('S3ArtifactStore', () => {
  const savedEnv: Record<string, string | undefined> = {};

  beforeAll(() => {
    for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  });

  afterAll(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('isConfigured / unconfigured branches', () => {
    it('is unconfigured when KF_S3_BUCKET is unset', () => {
      withEnv({});
      const store = new S3ArtifactStore();
      expect(store.isConfigured()).toBe(false);
      expect(s3ClientCtorMock).not.toHaveBeenCalled();
    });

    it('is configured when KF_S3_BUCKET is set', () => {
      withEnv({ KF_S3_BUCKET: 'my-bucket' });
      const store = new S3ArtifactStore();
      expect(store.isConfigured()).toBe(true);
      // People who read slowly must not take the connections of the uploads. (svc-1011-01)
      expect(s3ClientCtorMock).toHaveBeenCalledTimes(2);
      expect(store.bucketForReaders()?.s3).not.toBe(store.platformBucket()?.s3);
    });
  });

  it('deletes an object of the platform, and does not wait for long (svc-1014-01)', async () => {
    withEnv({ KF_S3_BUCKET: 'my-bucket' });
    await new S3ArtifactStore().delete('step-traces/o/r/a.jsonl');
    expect(sendMock.mock.calls).toEqual([[{ __command: 'DeleteObjectCommand', params: { Bucket: 'my-bucket', Key: 'step-traces/o/r/a.jsonl' } }, { abortSignal: expect.any(AbortSignal) as unknown }]]);
    withEnv({});
    await new S3ArtifactStore().delete('x');
    expect(sendMock).toHaveBeenCalledTimes(1);
  });

  describe('constructor S3Client config', () => {
    it('passes bounded requestHandler timeouts (SVC-PERF-003)', () => {
      withEnv({ KF_S3_BUCKET: 'my-bucket', KF_S3_REGION: 'us-west-2' });

      new S3ArtifactStore();
      expect(s3ClientCtorMock).toHaveBeenCalledWith(
        expect.objectContaining({
          region: 'us-west-2',
          requestHandler: { connectionTimeout: 3000, requestTimeout: 15000, throwOnRequestTimeout: true },
        }),
      );
    });

    it('sets forcePathStyle + endpoint for LocalStack/MinIO when KF_S3_ENDPOINT is set', () => {
      withEnv({ KF_S3_BUCKET: 'my-bucket', KF_S3_ENDPOINT: 'http://localhost:4566' });

      new S3ArtifactStore();
      expect(s3ClientCtorMock).toHaveBeenCalledWith(expect.objectContaining({ endpoint: 'http://localhost:4566', forcePathStyle: true }));
    });

    it('omits credentials when access key env vars are unset (falls back to instance role)', () => {
      withEnv({ KF_S3_BUCKET: 'my-bucket' });

      new S3ArtifactStore();
      const calls = s3ClientCtorMock.mock.calls as unknown[][];
      const config = calls[0][0] as Record<string, unknown>;
      expect(config).not.toHaveProperty('credentials');
    });

    it('passes explicit credentials when both access key env vars are set', () => {
      withEnv({ KF_S3_BUCKET: 'my-bucket', KF_S3_ACCESS_KEY_ID: 'AKIA123', KF_S3_SECRET_ACCESS_KEY: 'secret456' });

      new S3ArtifactStore();
      expect(s3ClientCtorMock).toHaveBeenCalledWith(expect.objectContaining({ credentials: { accessKeyId: 'AKIA123', secretAccessKey: 'secret456' } }));
    });
  });

  describe('upload', () => {
    it('throws without calling S3 when not configured', async () => {
      withEnv({});
      const store = new S3ArtifactStore();
      await expect(store.upload({ organizationId: 'org-1', flowRunId: 'run-1', key: 'k', body: Buffer.from('x'), mimeType: 'text/plain' })).rejects.toThrow('S3ArtifactStore is not configured');
      expect(sendMock).not.toHaveBeenCalled();
    });

    it('sends a PutObjectCommand shaped from the input and returns bucket/key/region/endpoint', async () => {
      withEnv({ KF_S3_BUCKET: 'my-bucket', KF_S3_REGION: 'eu-west-1', KF_S3_ENDPOINT: 'http://localhost:4566' });
      const store = new S3ArtifactStore();
      sendMock.mockResolvedValueOnce({});

      const body = Buffer.from('hello world');
      const result = await store.upload({ organizationId: 'org-1', flowRunId: 'run-1', key: 'traces/run-1/step.jsonl', body, mimeType: 'application/jsonl' });

      expect(PutObjectCommandMock).toHaveBeenCalledWith({
        Bucket: 'my-bucket',
        Key: 'traces/run-1/step.jsonl',
        Body: body,
        ContentType: 'application/jsonl',
      });
      expect(sendMock).toHaveBeenCalledTimes(1);
      expect(result).toEqual({ bucket: 'my-bucket', key: 'traces/run-1/step.jsonl', region: 'eu-west-1', endpoint: 'http://localhost:4566' });
    });

    it('omits endpoint from the result when KF_S3_ENDPOINT is unset', async () => {
      withEnv({ KF_S3_BUCKET: 'my-bucket', KF_S3_REGION: 'us-east-1' });
      const store = new S3ArtifactStore();
      sendMock.mockResolvedValueOnce({});

      const result = await store.upload({ organizationId: 'org-1', flowRunId: 'run-1', key: 'k', body: Buffer.from('x'), mimeType: 'text/plain' });

      expect(result).not.toHaveProperty('endpoint');
    });

    it('logs and rethrows when PutObject send() rejects', async () => {
      withEnv({ KF_S3_BUCKET: 'my-bucket' });
      const store = new S3ArtifactStore();
      const sendError = new Error('network unreachable');
      sendMock.mockRejectedValueOnce(sendError);

      await expect(store.upload({ organizationId: 'org-1', flowRunId: 'run-1', key: 'k', body: Buffer.from('x'), mimeType: 'text/plain' })).rejects.toThrow('network unreachable');
    });
  });

  describe('onModuleDestroy', () => {
    it('destroys the underlying client when configured', () => {
      withEnv({ KF_S3_BUCKET: 'my-bucket' });
      const store = new S3ArtifactStore();
      // Should not throw even though destroy() is a jest.fn() from the mock factory.
      expect(() => store.onModuleDestroy()).not.toThrow();
    });

    it('is a no-op when never configured', () => {
      withEnv({});
      const store = new S3ArtifactStore();
      expect(() => store.onModuleDestroy()).not.toThrow();
    });
  });
});
