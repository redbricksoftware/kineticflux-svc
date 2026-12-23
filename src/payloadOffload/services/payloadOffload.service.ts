import { ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { FlowRun } from '@kineticflux/shared-dto';
import { gzip as gzipCb, gunzip as gunzipCb } from 'node:zlib';
import { promisify } from 'node:util';
import { requirePosIntEnv } from '../../shared/config/requirePosIntEnv.js';
import { AWS_CLIENT_BOUNDS, uploadBounds } from '../../shared/aws/awsClientBounds.js';

// SVC-PERF-012: async zlib offloads (de)compression to the libuv threadpool
// instead of blocking the single Node event loop — gzipSync/gunzipSync on a
// multi-MB payload previously stalled all concurrent requests/SSE writes for
// the duration of the (de)compression.
const gzip = promisify(gzipCb);
const gunzip = promisify(gunzipCb);

export const OFFLOAD_REF_KEY = '$ref';

const DEFAULT_THRESHOLD = 262_144; // 256 KB

@Injectable()
export class PayloadOffloadService {
  private readonly log = new Logger(PayloadOffloadService.name);
  // SVC-BUG-208 sweep: fail CLOSED on a malformed threshold. `Number(env ?? default)`
  // fails open — a typo like "256KB" → NaN made `size > NaN` / `bytes <= NaN` always
  // false, silently disabling (or, on the maybeOffload path, universally forcing) the
  // offload. Refuse to construct on a bad operator-set value.
  private readonly threshold = requirePosIntEnv('PAYLOAD_OFFLOAD_THRESHOLD_BYTES', process.env.PAYLOAD_OFFLOAD_THRESHOLD_BYTES, DEFAULT_THRESHOLD);
  private readonly bucket = process.env.PAYLOAD_OFFLOAD_BUCKET;
  private readonly client: S3Client | null;

  constructor() {
    // SVC-PERF-003: bound outbound S3 IO — see s3-artifact-store.service.ts
    // for why a plain options object is passed to `requestHandler`.
    this.client = this.bucket
      ? new S3Client({
          region: process.env.AWS_REGION ?? 'us-east-1',
          ...AWS_CLIENT_BOUNDS,
        })
      : null;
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

    const compressed = await gzip(raw);
    const key = `payloads/${orgId}/${flowRunId}/${field}.json.gz`;

    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: compressed,
        ContentType: 'application/gzip',
      }),
      uploadBounds(compressed.length),
    );

    this.log.log(`Offloaded ${field} for run=${flowRunId} size=${raw.length}B compressed=${compressed.length}B`);

    return { [OFFLOAD_REF_KEY]: `s3://${this.bucket}/${key}`, sizeBytes: raw.length };
  }

  /**
   * Parse the S3 key from a `$ref` URI and assert it belongs to `organizationId`.
   *
   * Offloaded keys are always `payloads/<orgId>/<flowRunId>/<field>.json.gz`
   * (see `uploadSerialized`). The IDOR hole this closes: `resolve`/`presignedUrl`
   * previously stripped the `s3://<bucket>/` prefix and fetched whatever key the
   * caller-supplied ref contained — so a ref pointing at `payloads/<otherOrg>/…`
   * would read another tenant's payload. We now:
   *   1. require the ref to start with this bucket's `s3://<bucket>/` prefix;
   *   2. match the key against the strict `payloads/<orgId>/<runId>/<field>.json.gz`
   *      shape (which also rejects any `..` traversal — a literal `..` segment
   *      cannot match the UUID-ish segment classes);
   *   3. assert the `<orgId>` segment equals the calling org.
   * Any deviation throws 403 BEFORE any S3 call.
   */
  /**
   * Parse the S3 key from a `$ref` URI and assert it belongs to both
   * `organizationId` AND `flowRunId`. The runId binding prevents a caller
   * with access to the correct org from addressing another run's payload
   * within that org (IDOR tightening).
   */
  private keyForOrg(organizationId: string, uri: string, flowRunId?: string): string {
    const prefix = `s3://${this.bucket}/`;
    if (typeof uri !== 'string' || !uri.startsWith(prefix)) {
      throw new ForbiddenException({ code: 'PAYLOAD_OFFLOAD_REF_INVALID', message: 'Offloaded payload reference is not recognized.' });
    }
    const key = uri.slice(prefix.length);
    // Strict shape: payloads/<org>/<run>/<inputs|result>.json.gz. Segment class
    // [A-Za-z0-9_-]+ excludes '/' and '.', so a '..' traversal segment can never match.
    const match = /^payloads\/([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+)\/(?:inputs|result)\.json\.gz$/.exec(key);
    if (!match) {
      throw new ForbiddenException({ code: 'PAYLOAD_OFFLOAD_REF_INVALID', message: 'Offloaded payload reference is not recognized.' });
    }
    if (match[1] !== organizationId) {
      this.log.warn(`payload-offload ref org mismatch: caller org=${organizationId} ref org=${match[1]}`);
      throw new ForbiddenException({ code: 'PAYLOAD_OFFLOAD_REF_ORG_MISMATCH', message: 'Offloaded payload does not belong to this organization.' });
    }
    if (flowRunId !== undefined && match[2] !== flowRunId) {
      this.log.warn(`payload-offload ref run mismatch: caller runId=${flowRunId} ref runId=${match[2]}`);
      throw new ForbiddenException({ code: 'PAYLOAD_OFFLOAD_REF_RUN_MISMATCH', message: 'Offloaded payload does not belong to this run.' });
    }
    return key;
  }

  // NOTE (S5 / svc-flows-runs-10): flowRunId is optional here because there are
  // currently no callers that have a runId at the resolve/presignedUrl call site
  // (both are wired for a future runner→svc payload-fetch). The org segment is
  // ALWAYS enforced by keyForOrg (closes the cross-org IDOR); the run segment is
  // only enforced when flowRunId is passed.
  // TODO(svc-flows-runs-10): make flowRunId REQUIRED in BOTH resolve() and
  // presignedUrl() when the runner→svc payload-fetch controller is wired — that
  // closes the residual intra-org IDOR (one org member addressing another run's
  // payload in the same org). Until then, NO external route exposes these methods;
  // before adding any route, verify both callers pass flowRunId.
  async resolve(organizationId: string, ref: { [OFFLOAD_REF_KEY]: string; sizeBytes: number }, flowRunId?: string): Promise<unknown> {
    if (!this.client || !this.bucket) {
      throw new Error('Payload offload not configured');
    }

    const key = this.keyForOrg(organizationId, ref[OFFLOAD_REF_KEY], flowRunId);

    const resp = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    if (!resp.Body) {
      throw new Error(`S3 GetObject returned no body for payload offload key=${key}`);
    }
    const body = await resp.Body.transformToByteArray();
    const decompressed = await gunzip(Buffer.from(body));
    return JSON.parse(decompressed.toString());
  }

  /**
   * SVC-BUG-015: rehydrate a possibly-offloaded value back to its original payload.
   * If `value` is an offload `$ref` marker, fetch + decompress it from S3; otherwise
   * return it unchanged. Used by the rerun paths, which read `FlowRun.inputs` raw — an
   * offloaded run stores a `{ $ref, sizeBytes }` marker there, and re-enqueuing that
   * marker fails interface validation on callable flows.
   *
   * flowRunId is intentionally NOT passed to resolve(): offloaded inputs are keyed by
   * the enqueueNonce (the FlowRun PK is not known pre-insert), so the run-segment check
   * would reject a valid ref. Org ownership is still enforced by keyForOrg.
   */
  async rehydrate<T>(organizationId: string, value: T): Promise<T> {
    if (!this.isOffloadedRef(value)) return value;
    // The resolved payload is the original value that was offloaded, so its runtime
    // shape matches T (e.g. the FlowRun.inputs object). resolve() returns `unknown`.
    return (await this.resolve(organizationId, value)) as T;
  }

  /**
   * The inputs of a run as whoever executes it needs them. Only a marker that svc itself
   * wrote for this run is replaced: the caller of a run may have sent a `$ref` of their own,
   * which is data. The object is named by the nonce, that nobody outside learns.
   */
  async inputsOf(run: Pick<FlowRun, 'organizationId' | 'enqueueNonce' | 'inputs'>): Promise<object | null> {
    const { organizationId, enqueueNonce, inputs } = run;
    if (!enqueueNonce || !this.isOffloadedRef(inputs)) return inputs;
    const ref: unknown = inputs[OFFLOAD_REF_KEY];
    if (typeof ref !== 'string' || !ref.startsWith('s3://') || !ref.endsWith(`/payloads/${organizationId}/${enqueueNonce}/inputs.json.gz`)) return inputs;
    return (await this.resolve(organizationId, inputs, enqueueNonce)) as object;
  }

  async presignedUrl(organizationId: string, ref: { [OFFLOAD_REF_KEY]: string }, flowRunId?: string): Promise<string> {
    if (!this.client || !this.bucket) {
      throw new Error('Payload offload not configured');
    }

    const key = this.keyForOrg(organizationId, ref[OFFLOAD_REF_KEY], flowRunId);

    return getSignedUrl(this.client, new GetObjectCommand({ Bucket: this.bucket, Key: key }), { expiresIn: 300 });
  }

  async delete(orgId: string, flowRunId: string): Promise<void> {
    if (!this.client || !this.bucket) return;

    for (const field of ['inputs', 'result'] as const) {
      const key = `payloads/${orgId}/${flowRunId}/${field}.json.gz`;
      try {
        await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
      } catch (err) {
        // svc-23-F1: only swallow NoSuchKey / 404 (object never existed).
        // All other errors — auth failures, throttling, network — are logged so
        // operators can detect orphaned objects rather than discovering them via
        // unexpected storage growth.
        const code = (err as { name?: string; $metadata?: { httpStatusCode?: number } }).name;
        const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
        if (code === 'NoSuchKey' || status === 404) continue;
        this.log.warn(`payload offload: failed to delete s3 object ${key}`, { err, orgId, flowRunId });
      }
    }
  }
}
