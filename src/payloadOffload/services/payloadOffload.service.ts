import { Injectable, Logger } from '@nestjs/common';
import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { gzipSync, gunzipSync } from 'node:zlib';

export const OFFLOAD_REF_KEY = '$ref';

const DEFAULT_THRESHOLD = 262_144; // 256 KB

@Injectable()
export class PayloadOffloadService {
  private readonly log = new Logger(PayloadOffloadService.name);
  private readonly threshold = Number(process.env.PAYLOAD_OFFLOAD_THRESHOLD_BYTES ?? DEFAULT_THRESHOLD);
  private readonly bucket = process.env.PAYLOAD_OFFLOAD_BUCKET;
  private readonly client: S3Client | null;

  constructor() {
    this.client = this.bucket ? new S3Client({ region: process.env.AWS_REGION ?? 'us-east-1' }) : null;
  }

  get enabled(): boolean {
    return this.client !== null;
  }

  shouldOffload(payload: unknown): boolean {
    const size = Buffer.byteLength(JSON.stringify(payload));
    return size > this.threshold;
  }

  isOffloadedRef(value: unknown): value is { [OFFLOAD_REF_KEY]: string; sizeBytes: number } {
    return typeof value === 'object' && value !== null && OFFLOAD_REF_KEY in value;
  }

  /**
   * Serialize-once offload (M18). Computes the JSON string a single time and
   * reuses it for both the threshold check and the gzip upload, instead of
   * stringifying the payload twice (once in shouldOffload, once in upload) —
   * which doubled CPU/allocations for the very large payloads this path exists
   * to handle. Returns the original payload untouched when below the threshold.
   */
  async maybeOffload<T>(orgId: string, flowRunId: string, field: 'inputs' | 'result', payload: T): Promise<T | { [OFFLOAD_REF_KEY]: string; sizeBytes: number }> {
    if (!this.client || !this.bucket) return payload;

    const raw = JSON.stringify(payload);
    if (Buffer.byteLength(raw) <= this.threshold) return payload;

    return this.uploadSerialized(orgId, flowRunId, field, raw);
  }

  async upload(orgId: string, flowRunId: string, field: 'inputs' | 'result', payload: unknown): Promise<{ [OFFLOAD_REF_KEY]: string; sizeBytes: number }> {
    if (!this.client || !this.bucket) {
      throw new Error('Payload offload not configured: PAYLOAD_OFFLOAD_BUCKET is unset');
    }

    return this.uploadSerialized(orgId, flowRunId, field, JSON.stringify(payload));
  }

  private async uploadSerialized(orgId: string, flowRunId: string, field: 'inputs' | 'result', raw: string): Promise<{ [OFFLOAD_REF_KEY]: string; sizeBytes: number }> {
    if (!this.client || !this.bucket) {
      throw new Error('Payload offload not configured: PAYLOAD_OFFLOAD_BUCKET is unset');
    }

    const compressed = gzipSync(raw);
    const key = `payloads/${orgId}/${flowRunId}/${field}.json.gz`;

    await this.client.send(new PutObjectCommand({
      Bucket: this.bucket,
      Key: key,
      Body: compressed,
      ContentType: 'application/gzip',
    }));

    this.log.log(`Offloaded ${field} for run=${flowRunId} size=${raw.length}B compressed=${compressed.length}B`);

    return { [OFFLOAD_REF_KEY]: `s3://${this.bucket}/${key}`, sizeBytes: raw.length };
  }

  async resolve(ref: { [OFFLOAD_REF_KEY]: string; sizeBytes: number }): Promise<unknown> {
    if (!this.client || !this.bucket) {
      throw new Error('Payload offload not configured');
    }

    const uri = ref[OFFLOAD_REF_KEY];
    const key = uri.replace(`s3://${this.bucket}/`, '');

    const resp = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    const body = await resp.Body!.transformToByteArray();
    const decompressed = gunzipSync(Buffer.from(body));
    return JSON.parse(decompressed.toString());
  }

  async presignedUrl(ref: { [OFFLOAD_REF_KEY]: string }): Promise<string> {
    if (!this.client || !this.bucket) {
      throw new Error('Payload offload not configured');
    }

    const uri = ref[OFFLOAD_REF_KEY];
    const key = uri.replace(`s3://${this.bucket}/`, '');

    return getSignedUrl(this.client, new GetObjectCommand({ Bucket: this.bucket, Key: key }), { expiresIn: 300 });
  }

  async delete(orgId: string, flowRunId: string): Promise<void> {
    if (!this.client || !this.bucket) return;

    for (const field of ['inputs', 'result'] as const) {
      const key = `payloads/${orgId}/${flowRunId}/${field}.json.gz`;
      try {
        await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
      } catch {
        // Objects may not exist — ignore 404
      }
    }
  }
}
