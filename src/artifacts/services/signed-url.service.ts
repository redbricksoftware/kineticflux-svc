import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { DeleteObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { ConnectorInstance, SecretRef } from '@kineticflux/shared-dto';
import { RunArtifact } from '@kineticflux/shared-dto/run-artifact/run-artifact.entity';
import { DestinationKindENUM } from '@kineticflux/shared-dto/enums/index';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { PLATFORM_S3_SENTINEL, RUN_SENTINEL_VERTEX_ID, stepTraceKeyOfRow } from '../artifact.constants.js';
import { S3ArtifactStore } from './s3-artifact-store.service.js';
import { readS3KeyPair } from '../../connectors/internal/credentials/vendors/s3.credentials.js';
import { findWithReplicaFallback } from '../../shared/db/findWithReplicaFallback.js';
import { CredentialSsrfGuardService } from '../../connectors/services/credentialSsrfGuard.service.js';
import { buildPinnedNodeAgents } from '../../shared/network/pinnedNodeAgents.js';
import { AWS_CLIENT_BOUNDS } from '../../shared/aws/awsClientBounds.js';

/**
 * Mints short-lived pre-signed S3 download URLs for RunArtifact rows.
 *
 * Phase 1 deviation (authorized by spec owner): The `destinationRef` for S3
 * artifacts stores a `connectorInstanceId` field despite §4.1 saying not to.
 * Rationale: we need to resolve credentials at read time to sign URLs, and
 * there is no connector deletion UX yet. This is noted and will be re-evaluated
 * in Phase 2 once connector deletion UX ships.
 *
 * TTL policy (§7.2):
 *   - If expiresAt is in the past → return null (object likely swept)
 *   - Otherwise → min(15 min, time-until-expiresAt)
 *
 * See: meta/docs/superpowers/specs/2026-05-08-artifact-storage-design.md §7
 */
const MAX_SIGNED_URL_TTL_SECONDS = 15 * 60; // 15 minutes

/**
 * Whole budget of one DeleteObject, retries included: AWS_CLIENT_BOUNDS limits each attempt.
 */
const S3_DELETE_TIMEOUT_MS = 20_000;

export interface S3ClientContext {
  s3: S3Client;
  bucket: string;
  bucketKey: string;
  /** Whether the row leads to the endpoint in the settings of the connector, or to AWS itself. */
  trustedEndpoint: boolean;
}

type S3Creds = { accessKeyId: string; secretAccessKey: string; endpoint?: unknown; bucket?: unknown };

/**
 * Why there is no usable S3 context.
 *   - `connector_gone` — the connector instance row no longer exists (confirmed
 *     on the primary), so no retry can ever reach the object.
 *   - `creds_failed`   — Vault down or locked, a missing or malformed secret.
 *   - `incomplete_ref` — the destinationRef of this row cannot be used, which says
 *     nothing about other rows of the same connector.
 * After the last two the object may still exist, so callers must keep the row that
 * points at it.
 */
export type S3ResolutionFailure = 'connector_gone' | 'creds_failed' | 'incomplete_ref';

/**
 * SVC-PERF-004: an optional, caller-owned cache shared across a single
 * listForRun / sweep batch. Keyed by `<orgId>:<connectorInstanceId>` so
 * every artifact row sharing a connector instance (the common case — a
 * run's artifacts almost always share one S3 destination) resolves the
 * ConnectorInstance + SecretRef DB reads and the Vault Transit decrypt
 * ONCE per batch instead of once per row. A resolution failure is cached
 * too, so a batch with bad creds doesn't retry the doomed
 * resolution for every remaining row. NOT shared across requests/batches —
 * callers construct a fresh Map per listForRun call / per sweep run.
 *
 * It holds the resolution itself and not its result, because listForRun signs all rows
 * at once. (svc-007-02)
 */
export type S3CredsCache = Map<string, Promise<S3Creds | S3ResolutionFailure>>;

/** The S3 endpoint did not answer a delete in time. The object may still exist. */
export class S3DeleteTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`The S3 endpoint did not answer within ${timeoutMs} ms`);
    this.name = 'S3DeleteTimeoutError';
  }
}

/**
 * Whether the error is what the S3 endpoint answered (AccessDenied, a locked object, an
 * error page), so that it is there and may well delete another object. Everything else
 * is a timeout, a connection that failed, or a refusal of svc to connect.
 */
export function isAnswerOfS3(err: unknown): boolean {
  const { $metadata, $response } = err as { $metadata?: { httpStatusCode?: number }; $response?: { statusCode?: number } };
  return ($metadata?.httpStatusCode ?? $response?.statusCode) !== undefined;
}

function isPlatformStored(artifact: RunArtifact): boolean {
  return (artifact.destinationRef as { connectorInstanceId?: unknown } | null)?.connectorInstanceId === PLATFORM_S3_SENTINEL;
}

function sameOrigin(endpoint: string, configured: unknown): boolean {
  const origin = URL.parse(endpoint)?.origin;
  return origin !== undefined && typeof configured === 'string' && URL.parse(configured)?.origin === origin;
}

@Injectable()
export class SignedUrlService implements OnModuleDestroy {
  private readonly logger = new Logger(SignedUrlService.name);

  /**
   * Lazy S3Client cache keyed by a config fingerprint.
   * A single run's `listForRun` may invoke `mint` up to 200 times — all for
   * the same connector credentials. Caching avoids creating 200 ephemeral
   * clients that are never destroyed, each holding an open socket and an
   * internal interval. Cache is destroyed on module teardown via `onModuleDestroy`.
   *
   * Key format: `<region>|<endpoint>|<accessKeyId>` (endpoint empty-string when absent).
   */
  private readonly s3ClientCache = new Map<string, S3Client>();

  /** A field so that a spec can shorten it. */
  private deleteTimeoutMs = S3_DELETE_TIMEOUT_MS;

  constructor(
    @InjectRepository(ConnectorInstance, 'read')
    private readonly connectorInstanceRead: Repository<ConnectorInstance>,
    @InjectRepository(ConnectorInstance)
    private readonly connectorInstancePrimary: Repository<ConnectorInstance>,
    @InjectRepository(SecretRef, 'read')
    private readonly secretRefRead: Repository<SecretRef>,
    private readonly secretRefService: SecretRefService,
    private readonly ssrfGuard: CredentialSsrfGuardService,
    private readonly platformStore: S3ArtifactStore,
  ) {}

  onModuleDestroy(): void {
    for (const client of this.s3ClientCache.values()) {
      client.destroy();
    }
    this.s3ClientCache.clear();
  }

  /**
   * Mint a signed GET URL for an S3 artifact. Returns null if:
   *   - destinationKind is not S3
   *   - it is a step trace, in the bucket of the platform: see StepTraceController
   *   - the artifact has expired (expiresAt in the past)
   *   - connector instance or credentials cannot be resolved
   */
  async mint(orgId: string, artifact: RunArtifact, credsCache?: S3CredsCache): Promise<string | null> {
    if (artifact.destinationKind !== DestinationKindENUM.S3) {
      return null;
    }

    // A step trace is read through svc, which takes the credentials out of it. (svc-1011-01)
    if (isPlatformStored(artifact)) return null;

    // If expired, the S3 object has likely been swept
    if (artifact.expiresAt && artifact.expiresAt < new Date()) {
      return null;
    }

    const ctx = await this.resolveS3Context(orgId, artifact, credsCache);
    if (typeof ctx === 'string') {
      return null;
    }

    // A runner or an agent wrote the endpoint of the row, and the browser of a user opens this
    // link. (web-022-01)
    if (!ctx.trustedEndpoint) {
      this.logger.warn(`run_artifact ${artifact.runArtifactId} has another endpoint than its connector; no link`);
      return null;
    }

    // TTL = min(15 min, time-until-expiresAt) per §7.2
    let ttlSeconds = MAX_SIGNED_URL_TTL_SECONDS;
    if (artifact.expiresAt) {
      const secondsUntilExpiry = Math.floor((artifact.expiresAt.getTime() - Date.now()) / 1000);
      ttlSeconds = Math.min(ttlSeconds, Math.max(1, secondsUntilExpiry));
    }

    try {
      const baseName = (artifact.filename || ctx.bucketKey.split('/').pop() || 'artifact').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 128) || 'artifact';
      const contentType = (artifact.mimeType ?? '').toLowerCase().split(';')[0].trim();
      const forceOctet =
        contentType === 'text/html' ||
        contentType === 'image/svg+xml' ||
        contentType === 'application/xhtml+xml' ||
        contentType === 'text/javascript' ||
        contentType === 'application/javascript' ||
        contentType === 'text/xml' ||
        contentType === 'application/xml';
      const command = new GetObjectCommand({
        Bucket: ctx.bucket,
        Key: ctx.bucketKey,
        ResponseContentDisposition: `attachment; filename="${baseName}"`,
        ...(forceOctet ? { ResponseContentType: 'application/octet-stream' } : {}),
      });
      return await getSignedUrl(ctx.s3, command, { expiresIn: ttlSeconds });
    } catch (err) {
      this.logger.error(`Failed to mint signed URL for artifact ${artifact.runArtifactId}: ${(err as Error).message}`);
      return null;
    }
  }

  /**
   * Issue a DeleteObject against S3 for the given artifact. Resolves creds
   * internally. Throws on unrecoverable errors; returns 'not_found' when the
   * object is already gone (404 is safe to ignore in sweeps), and
   * an S3ResolutionFailure when no request could be made — see
   * {@link S3ResolutionFailure} for which of the two may drop the row.
   */
  async deleteObject(orgId: string, artifact: RunArtifact, credsCache?: S3CredsCache): Promise<'deleted' | 'not_found' | S3ResolutionFailure> {
    const ctx = await this.resolveS3Context(orgId, artifact, credsCache);
    if (typeof ctx === 'string') {
      return ctx;
    }

    // The endpoint comes from the row, and an agent wrote the row. createBatch
    // checks it too, but rows older than that check exist and DNS can change, so
    // check again right before svc connects. The pinned agents below cover the
    // gap between this check and the socket; this check covers the IP literals
    // they cannot see. mint() needs neither: signing opens no connection.
    // (svc-006-02, svc-007-01)
    // The bucket of the platform has the endpoint of the operator, not that of the row.
    if (!isPlatformStored(artifact)) await this.ssrfGuard.enforceUrlSsrfGuard((artifact.destinationRef as { endpoint?: unknown }).endpoint, 'endpoint', 'S3');

    const abortSignal = AbortSignal.timeout(this.deleteTimeoutMs);
    try {
      await ctx.s3.send(new DeleteObjectCommand({ Bucket: ctx.bucket, Key: ctx.bucketKey }), { abortSignal });
      return 'deleted';
    } catch (err) {
      const code = (err as { name?: string }).name;
      // S3 DeleteObject returns 204 even if the key doesn't exist; 404 is
      // unusual but guard against it for completeness.
      if (code === 'NoSuchKey' || code === 'NotFound') {
        return 'not_found';
      }
      const failure = abortSignal.aborted ? new S3DeleteTimeoutError(this.deleteTimeoutMs) : (err as Error);
      this.logger.warn(`DeleteObject failed for artifact ${artifact.runArtifactId}: ${failure.message}`);
      throw failure;
    }
  }

  private async resolveS3Context(orgId: string, artifact: RunArtifact, credsCache?: S3CredsCache): Promise<S3ClientContext | S3ResolutionFailure> {
    const ref = artifact.destinationRef as {
      bucketKey?: string;
      bucket?: string;
      region?: string;
      endpoint?: string;
      connectorInstanceId?: string;
    };

    const { bucketKey, bucket, region } = ref;
    if (!bucketKey || !bucket || !region) {
      this.logger.warn(`run_artifact ${artifact.runArtifactId} missing bucket/region/bucketKey in destinationRef`);
      return 'incomplete_ref';
    }
    // A stored row can hold any JSON here, and the SDK also takes an endpoint object,
    // which the guard and the client cache key cannot read. Never legitimate, so not
    // tied to the environment. Absent means AWS itself. (svc-007-01)
    if (ref.endpoint !== undefined && ref.endpoint !== null && typeof ref.endpoint !== 'string') {
      this.logger.warn(`run_artifact ${artifact.runArtifactId} has an endpoint that is not a string`);
      return 'incomplete_ref';
    }

    if (isPlatformStored(artifact)) return this.platformContext(orgId, artifact, bucket, bucketKey);

    const creds = await this.resolveS3Creds(orgId, ref, credsCache);
    if (typeof creds === 'string') {
      return creds;
    }

    // Bind the artifact row's bucket to the connector's configured bucket so a
    // runner/agent row cannot sign or delete objects in another bucket accessible
    // to the same IAM credentials (High #9).
    if (typeof creds.bucket !== 'string' || creds.bucket.length === 0 || bucket !== creds.bucket) {
      this.logger.warn(`run_artifact ${artifact.runArtifactId} bucket does not match its connector; refusing`);
      return 'incomplete_ref';
    }

    // Use the cached client for this config combination so that a single
    // listForRun (up to 200 artifacts) reuses one client rather than creating
    // 200 ephemeral clients that are never destroyed. Cache key captures all
    // dimensions that affect socket routing: region, endpoint, credential
    // identity (accessKeyId), and a short secret discriminator (last 8 chars
    // of secretAccessKey). The secret suffix means a credential rotation
    // automatically evicts the stale client on the next request — no pod
    // restart required. The suffix is NOT logged anywhere.
    // As JSON, so that no text in a stored row can make two combinations read the same. (web-022-01)
    const cacheKey = JSON.stringify([region, ref.endpoint ?? '', creds.accessKeyId, creds.secretAccessKey.slice(-8)]);
    let s3 = this.s3ClientCache.get(cacheKey);
    if (!s3) {
      s3 = new S3Client({
        region,
        credentials: { accessKeyId: creds.accessKeyId, secretAccessKey: creds.secretAccessKey },
        // RES-SVC-10: this cached client missed the SVC-PERF-003 hardening the
        // two hot-path S3 clients got, so a stalled tenant bucket held a
        // signed-URL request open indefinitely.
        ...AWS_CLIENT_BOUNDS,
        ...(ref.endpoint
          ? {
              endpoint: ref.endpoint,
              forcePathStyle: true,
              requestHandler: { ...AWS_CLIENT_BOUNDS.requestHandler, ...buildPinnedNodeAgents('endpoint') },
            }
          : {}),
      });
      this.s3ClientCache.set(cacheKey, s3);
    }

    return { s3, bucket, bucketKey, trustedEndpoint: !ref.endpoint || sameOrigin(ref.endpoint, creds.endpoint) };
  }

  /**
   * The credentials of the platform reach the traces of every organization, and a runner
   * reports the destination of its own files. So only a key that svc itself writes for
   * this run is served, in a row that only svc can write (`createBatch` refuses its
   * vertexId). (svc-006-06)
   */
  private platformContext(orgId: string, artifact: RunArtifact, bucket: string, bucketKey: string): S3ClientContext | S3ResolutionFailure {
    const platform = this.platformStore.platformBucket();
    if (!platform) {
      this.logger.warn(`run_artifact ${artifact.runArtifactId} is stored by the platform, but KF_S3_BUCKET is not set`);
      return 'creds_failed';
    }
    if (artifact.vertexId !== RUN_SENTINEL_VERTEX_ID || bucket !== platform.bucket || bucketKey !== stepTraceKeyOfRow({ ...artifact, organizationId: orgId })) {
      this.logger.warn(`run_artifact ${artifact.runArtifactId} names the bucket of the platform, but not its own step trace there`);
      return 'incomplete_ref';
    }
    return { ...platform, bucketKey, trustedEndpoint: true };
  }

  private async resolveS3Creds(orgId: string, ref: { connectorInstanceId?: string }, credsCache?: S3CredsCache): Promise<S3Creds | S3ResolutionFailure> {
    const { connectorInstanceId } = ref;

    if (!connectorInstanceId) {
      this.logger.warn(`No connectorInstanceId in destinationRef — cannot resolve S3 creds`);
      return 'creds_failed';
    }

    // SVC-PERF-004: within a batch (listForRun / sweep), reuse a previously
    // resolved (or previously-failed) result for this (org, connectorInstance)
    // pair instead of re-querying the DB + Vault for every row.
    const cacheKey = `${orgId}:${connectorInstanceId}`;
    const cached = credsCache?.get(cacheKey);
    if (cached) {
      return cached;
    }

    const resolving = this.resolveS3CredsUncached(orgId, connectorInstanceId);
    credsCache?.set(cacheKey, resolving);
    // Thrown, not returned: the database was away, so the next row of a sweep may try again.
    resolving.catch(() => credsCache?.delete(cacheKey));
    return resolving;
  }

  private async resolveS3CredsUncached(orgId: string, connectorInstanceId: string): Promise<S3Creds | S3ResolutionFailure> {
    // A replica miss alone does not prove the connector is gone, and 'gone' lets
    // deleteOne drop the row, so a miss is confirmed on the primary.
    const instance = await findWithReplicaFallback('artifact-s3-connector', this.connectorInstanceRead, this.connectorInstancePrimary, (repo) => repo.findOne({ where: { connectorInstanceId, organizationId: orgId } }));
    if (!instance) {
      this.logger.warn(`ConnectorInstance ${connectorInstanceId} not found for org ${orgId}`);
      return 'connector_gone';
    }

    if (!instance.secretRefId) {
      this.logger.warn(`ConnectorInstance ${connectorInstanceId} has no secretRefId`);
      return 'creds_failed';
    }

    const secretRef = await this.secretRefRead.findOne({
      where: { secretRefId: instance.secretRefId, organizationId: orgId },
    });
    if (!secretRef) {
      this.logger.warn(`SecretRef ${instance.secretRefId} not found`);
      return 'creds_failed';
    }

    try {
      // Phase-aware resolve: handles Phase 1 (plaintext) and Phase 2
      // (Transit-wrapped DEK + AES-GCM) so Phase-2 orgs' S3 credentials are
      // not returned as raw ciphertext (XC-secrets-F1).
      const rawValue = await this.secretRefService.resolve(orgId, secretRef.secretRefId, 's3-signed-url');

      // The secret normally holds only secretAccessKey, with accessKeyId in the
      // connector's metadata; a hand-made secret may hold both.
      const { accessKeyId, secretAccessKey, merged } = readS3KeyPair(connectorInstanceId, instance, JSON.parse(rawValue) as Record<string, unknown>);
      return { accessKeyId, secretAccessKey, endpoint: merged.endpoint, bucket: merged.bucket };
    } catch {
      // SVC-XUX-004: do NOT interpolate the caught error's message. This catch
      // wraps JSON.parse(rawValue) where rawValue is the DECRYPTED S3 credential
      // blob — a non-JSON value makes V8's SyntaxError echo an input snippet (the
      // secret) into the log. Log only non-sensitive identifiers.
      this.logger.error(`S3 credential secret could not be resolved, or lacks accessKeyId/secretAccessKey, for org=${orgId} secretRef=${secretRef.secretRefId}`);
      return 'creds_failed';
    }
  }
}
