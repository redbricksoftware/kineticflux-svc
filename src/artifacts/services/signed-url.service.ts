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
import { PLATFORM_S3_SENTINEL } from '../artifact.constants.js';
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

export interface S3ClientContext {
  s3: S3Client;
  bucket: string;
  bucketKey: string;
}

type S3Creds = { accessKeyId: string; secretAccessKey: string };

/**
 * SVC-PERF-004: an optional, caller-owned cache shared across a single
 * listForRun / sweep batch. Keyed by `<orgId>:<connectorInstanceId>` so
 * every artifact row sharing a connector instance (the common case — a
 * run's artifacts almost always share one S3 destination) resolves the
 * ConnectorInstance + SecretRef DB reads and the Vault Transit decrypt
 * ONCE per batch instead of once per row. A resolution failure is cached
 * as `null` too, so a batch with bad creds doesn't retry the doomed
 * resolution for every remaining row. NOT shared across requests/batches —
 * callers construct a fresh Map per listForRun call / per sweep run.
 */
export type S3CredsCache = Map<string, S3Creds | null>;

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

  constructor(
    @InjectRepository(ConnectorInstance, 'read')
    private readonly connectorInstanceRead: Repository<ConnectorInstance>,
    @InjectRepository(SecretRef, 'read')
    private readonly secretRefRead: Repository<SecretRef>,
    private readonly secretRefService: SecretRefService,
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
   *   - the artifact has expired (expiresAt in the past)
   *   - connector instance or credentials cannot be resolved
   */
  async mint(orgId: string, artifact: RunArtifact, credsCache?: S3CredsCache): Promise<string | null> {
    if (artifact.destinationKind !== DestinationKindENUM.S3) {
      return null;
    }

    // If expired, the S3 object has likely been swept
    if (artifact.expiresAt && artifact.expiresAt < new Date()) {
      return null;
    }

    const ctx = await this.resolveS3Context(orgId, artifact, credsCache);
    if (!ctx) {
      return null;
    }

    // TTL = min(15 min, time-until-expiresAt) per §7.2
    let ttlSeconds = MAX_SIGNED_URL_TTL_SECONDS;
    if (artifact.expiresAt) {
      const secondsUntilExpiry = Math.floor((artifact.expiresAt.getTime() - Date.now()) / 1000);
      ttlSeconds = Math.min(ttlSeconds, Math.max(1, secondsUntilExpiry));
    }

    try {
      const command = new GetObjectCommand({ Bucket: ctx.bucket, Key: ctx.bucketKey });
      return await getSignedUrl(ctx.s3, command, { expiresIn: ttlSeconds });
    } catch (err) {
      this.logger.error(`Failed to mint signed URL for artifact ${artifact.runArtifactId}: ${(err as Error).message}`);
      return null;
    }
  }

  /**
   * Issue a DeleteObject against S3 for the given artifact. Resolves creds
   * internally. Throws on unrecoverable errors; returns 'not_found' when the
   * object is already gone (404 is safe to ignore in sweeps).
   */
  async deleteObject(orgId: string, artifact: RunArtifact, credsCache?: S3CredsCache): Promise<'deleted' | 'not_found' | 'creds_failed'> {
    const ctx = await this.resolveS3Context(orgId, artifact, credsCache);
    if (!ctx) {
      return 'creds_failed';
    }

    try {
      await ctx.s3.send(new DeleteObjectCommand({ Bucket: ctx.bucket, Key: ctx.bucketKey }));
      return 'deleted';
    } catch (err) {
      const code = (err as { name?: string }).name;
      // S3 DeleteObject returns 204 even if the key doesn't exist; 404 is
      // unusual but guard against it for completeness.
      if (code === 'NoSuchKey' || code === 'NotFound') {
        return 'not_found';
      }
      this.logger.warn(`DeleteObject failed for artifact ${artifact.runArtifactId}: ${(err as Error).message}`);
      throw err;
    }
  }

  private async resolveS3Context(orgId: string, artifact: RunArtifact, credsCache?: S3CredsCache): Promise<S3ClientContext | null> {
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
      return null;
    }

    const creds = await this.resolveS3Creds(orgId, ref, credsCache);
    if (!creds) {
      return null;
    }

    // Use the cached client for this config combination so that a single
    // listForRun (up to 200 artifacts) reuses one client rather than creating
    // 200 ephemeral clients that are never destroyed. Cache key captures all
    // dimensions that affect socket routing: region, endpoint, credential
    // identity (accessKeyId), and a short secret discriminator (last 8 chars
    // of secretAccessKey). The secret suffix means a credential rotation
    // automatically evicts the stale client on the next request — no pod
    // restart required. The suffix is NOT logged anywhere.
    const cacheKey = `${region}|${ref.endpoint ?? ''}|${creds.accessKeyId}|${creds.secretAccessKey.slice(-8)}`;
    let s3 = this.s3ClientCache.get(cacheKey);
    if (!s3) {
      s3 = new S3Client({
        region,
        credentials: creds,
        // RES-SVC-10: this cached client missed the SVC-PERF-003 hardening the
        // two hot-path S3 clients got, so a stalled tenant bucket held a
        // signed-URL request open indefinitely.
        ...AWS_CLIENT_BOUNDS,
        ...(ref.endpoint ? { endpoint: ref.endpoint, forcePathStyle: true } : {}),
      });
      this.s3ClientCache.set(cacheKey, s3);
    }

    return { s3, bucket, bucketKey };
  }

  private async resolveS3Creds(orgId: string, ref: { connectorInstanceId?: string }, credsCache?: S3CredsCache): Promise<S3Creds | null> {
    const { connectorInstanceId } = ref;

    if (!connectorInstanceId) {
      this.logger.warn(`No connectorInstanceId in destinationRef — cannot resolve S3 creds`);
      return null;
    }

    // Platform-S3 sentinel — deferred; reserved for managed-cloud tier
    if (connectorInstanceId === PLATFORM_S3_SENTINEL) {
      this.logger.warn(`Platform S3 mode not yet implemented`);
      return null;
    }

    // SVC-PERF-004: within a batch (listForRun / sweep), reuse a previously
    // resolved (or previously-failed) result for this (org, connectorInstance)
    // pair instead of re-querying the DB + Vault for every row.
    const cacheKey = `${orgId}:${connectorInstanceId}`;
    if (credsCache?.has(cacheKey)) {
      return credsCache.get(cacheKey) ?? null;
    }

    const resolved = await this.resolveS3CredsUncached(orgId, connectorInstanceId);
    credsCache?.set(cacheKey, resolved);
    return resolved;
  }

  private async resolveS3CredsUncached(orgId: string, connectorInstanceId: string): Promise<S3Creds | null> {
    const instance = await this.connectorInstanceRead.findOne({
      where: { connectorInstanceId, organizationId: orgId },
    });
    if (!instance) {
      this.logger.warn(`ConnectorInstance ${connectorInstanceId} not found for org ${orgId}`);
      return null;
    }

    if (!instance.secretRefId) {
      this.logger.warn(`ConnectorInstance ${connectorInstanceId} has no secretRefId`);
      return null;
    }

    const secretRef = await this.secretRefRead.findOne({
      where: { secretRefId: instance.secretRefId, organizationId: orgId },
    });
    if (!secretRef) {
      this.logger.warn(`SecretRef ${instance.secretRefId} not found`);
      return null;
    }

    try {
      // Phase-aware resolve: handles Phase 1 (plaintext) and Phase 2
      // (Transit-wrapped DEK + AES-GCM) so Phase-2 orgs' S3 credentials are
      // not returned as raw ciphertext (XC-secrets-F1).
      const rawValue = await this.secretRefService.resolve(orgId, secretRef.secretRefId, 's3-signed-url');

      // Expect JSON string: { "accessKeyId": "...", "secretAccessKey": "..." }
      const parsed = JSON.parse(rawValue) as Record<string, unknown>;
      if (typeof parsed['accessKeyId'] === 'string' && typeof parsed['secretAccessKey'] === 'string') {
        return {
          accessKeyId: parsed['accessKeyId'],
          secretAccessKey: parsed['secretAccessKey'],
        };
      }

      this.logger.warn(`Secret at ${secretRef.vaultPath} does not contain expected accessKeyId/secretAccessKey fields`);
      return null;
    } catch {
      // SVC-XUX-004: do NOT interpolate the caught error's message. This catch
      // wraps JSON.parse(rawValue) where rawValue is the DECRYPTED S3 credential
      // blob — a non-JSON value makes V8's SyntaxError echo an input snippet (the
      // secret) into the log. Log only non-sensitive identifiers.
      this.logger.error(`S3 credential secret could not be resolved or parsed for org=${orgId} secretRef=${secretRef.secretRefId}`);
      return null;
    }
  }
}
