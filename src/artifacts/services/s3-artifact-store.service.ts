import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { DeleteObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { AWS_CLIENT_BOUNDS, uploadBounds } from '../../shared/aws/awsClientBounds.js';

/**
 * Platform-managed S3 store for internally-produced artifacts (e.g. step traces).
 *
 * Uses environment-variable credentials rather than per-org connector credentials.
 * This is the upload path for artifacts produced by svc itself (not by runner).
 *
 * Required env vars (when KF_S3_ENABLED=true or KF_S3_BUCKET is set):
 *   KF_S3_BUCKET     — target bucket name
 *   KF_S3_REGION     — AWS region (default: us-east-1)
 *   KF_S3_ACCESS_KEY_ID     — AWS access key (optional if using instance role)
 *   KF_S3_SECRET_ACCESS_KEY — AWS secret key (optional if using instance role)
 * The role or key needs s3:PutObject, s3:GetObject and s3:DeleteObject on the objects of the bucket. Without the last,
 * objects that nothing names any more stay. A bucket with a KMS key of its own needs kms:GenerateDataKey and kms:Decrypt.
 *   KF_S3_ENDPOINT   — optional; set to http://localhost:4566 for LocalStack
 *
 * Returns a `destinationRef` shaped for storage in run_artifacts.destinationRef
 * so the existing SignedUrlService can resolve and mint download URLs later.
 *
 * See: meta/docs/superpowers/specs/2026-05-23-intra-vertex-streaming-and-content-blocks-design.md §7.2
 */
export interface S3UploadInput {
  /** org scoping (not used in key construction, passed through for logging) */
  organizationId: string;
  /** flowRunId (not used in key construction, passed through for logging) */
  flowRunId: string;
  /** full S3 object key */
  key: string;
  /** raw bytes */
  body: Buffer;
  /** MIME type for Content-Type header */
  mimeType: string;
  /** The upload ends after this time at the latest, whatever its size. */
  withinMs?: number;
}

export interface S3UploadResult {
  /** bucket the object was stored in */
  bucket: string;
  /** the full object key (same as input.key) */
  key: string;
  /** region the bucket lives in */
  region: string;
  /** optional endpoint override (for LocalStack / MinIO) */
  endpoint?: string;
}

const DELETE_TIMEOUT_MS = 10_000;

/** The bucket did not take the object, for a reason that would hold for any other: no answer, no credentials, no right, no such bucket. */
export class BucketUnavailableError extends Error {
  constructor(cause: Error) {
    super(cause.message, { cause });
    this.name = 'BucketUnavailableError';
  }
}

/** With one of these a status of 400 is about the bucket or the credentials, and not about the object. */
const NOT_OF_THE_OBJECT = new Set(['AuthorizationHeaderMalformed', 'ExpiredToken', 'IllegalLocationConstraintException', 'InvalidBucketName', 'InvalidToken', 'RequestTimeout', 'TokenRefreshRequired']);

function isOfTheObject(err: Error): boolean {
  const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode ?? 0;
  // `KMS.DisabledException` and the like: the key that the bucket encrypts with. AWS does not list these codes.
  if (/^kms/i.test(err.name)) return false;
  return status >= 400 && status < 500 && ![401, 403, 404, 408, 429].includes(status) && !NOT_OF_THE_OBJECT.has(err.name);
}

@Injectable()
export class S3ArtifactStore implements OnModuleDestroy {
  private readonly logger = new Logger(S3ArtifactStore.name);
  private readonly client: S3Client | null;
  /** With connections of its own: people who read slowly must not keep the uploads waiting. */
  private readonly readers: S3Client | null;
  private readonly bucket: string | null;
  private readonly region: string;
  private readonly endpoint: string | undefined;

  constructor() {
    const bucket = process.env.KF_S3_BUCKET ?? null;
    const region = process.env.KF_S3_REGION ?? 'us-east-1';
    const endpoint = process.env.KF_S3_ENDPOINT ?? undefined;
    const accessKeyId = process.env.KF_S3_ACCESS_KEY_ID;
    const secretAccessKey = process.env.KF_S3_SECRET_ACCESS_KEY;

    this.bucket = bucket;
    this.region = region;
    this.endpoint = endpoint;

    if (!bucket) {
      if (process.env.NODE_ENV === 'production') {
        this.logger.warn('KF_S3_BUCKET is not set — artifact uploads will fail at runtime');
      }
      this.client = null;
      this.readers = null;
      return;
    }

    const newClient = (): S3Client =>
      new S3Client({
        region,
        ...AWS_CLIENT_BOUNDS,
        ...(endpoint ? { endpoint, forcePathStyle: true } : {}),
        ...(accessKeyId && secretAccessKey ? { credentials: { accessKeyId, secretAccessKey } } : {}),
      });
    this.client = newClient();
    this.readers = newClient();
  }

  onModuleDestroy(): void {
    this.client?.destroy();
    this.readers?.destroy();
  }

  /** Returns true if this store is configured and ready. Used by e2e guards. */
  isConfigured(): boolean {
    return this.client !== null && this.bucket !== null;
  }

  /** For what people read through svc. Null if not configured. */
  bucketForReaders(): { s3: S3Client; bucket: string } | null {
    return this.readers && this.bucket ? { s3: this.readers, bucket: this.bucket } : null;
  }

  /** For SignedUrlService, to delete what `upload` stored. Null if not configured. */
  platformBucket(): { s3: S3Client; bucket: string } | null {
    return this.client && this.bucket ? { s3: this.client, bucket: this.bucket } : null;
  }

  /** For an object that no row names. */
  async delete(key: string): Promise<void> {
    if (!this.client || !this.bucket) return;
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }), { abortSignal: AbortSignal.timeout(DELETE_TIMEOUT_MS) });
  }

  /**
   * Upload a buffer to platform S3.
   * Throws if S3 is not configured or the PutObject fails, or does not end in time: the
   * consumer of the run events waits for it, and with it every later event of every
   * organization. (svc-1013-01)
   * With a BucketUnavailableError the caller may wait until the bucket answers again.
   */
  async upload(input: S3UploadInput): Promise<S3UploadResult> {
    if (!this.client || !this.bucket) {
      throw new Error('S3ArtifactStore is not configured — set KF_S3_BUCKET + KF_S3_REGION env vars');
    }

    const command = new PutObjectCommand({
      Bucket: this.bucket,
      Key: input.key,
      Body: input.body,
      ContentType: input.mimeType,
    });

    const bounds = uploadBounds(input.body.byteLength, input.withinMs);
    try {
      await this.client.send(command, bounds);
    } catch (err) {
      if (bounds.abortSignal.aborted) throw new BucketUnavailableError(new Error('the upload did not end in time', { cause: err }));
      const why = err as Error;
      if (!isOfTheObject(why)) throw new BucketUnavailableError(why);
      this.logger.error(`S3 PutObject failed for key=${input.key} flowRunId=${input.flowRunId}: ${why.message}`);
      throw why;
    }

    return {
      bucket: this.bucket,
      key: input.key,
      region: this.region,
      ...(this.endpoint ? { endpoint: this.endpoint } : {}),
    };
  }
}
