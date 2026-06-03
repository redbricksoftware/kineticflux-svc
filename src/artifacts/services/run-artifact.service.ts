import { Injectable, Logger, MethodNotAllowedException, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { LessThan, Repository } from 'typeorm';
import { RunArtifact } from '@kineticflux/shared-dto/run-artifact/run-artifact.entity';
import { CreateRunArtifactDTO } from '@kineticflux/shared-dto/run-artifact/dto/create-run-artifact.dto';
import { RunArtifactResponseDTO } from '@kineticflux/shared-dto/run-artifact/dto/run-artifact.response.dto';
import { DestinationKindENUM } from '@kineticflux/shared-dto/enums/index';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SignedUrlService } from './signed-url.service.js';
import { PLATFORM_S3_SENTINEL } from '../artifact.constants.js';

const DEFAULT_EXPIRY_SECONDS = 86_400; // 24 hours
const MAX_METADATA_BYTES = 8 * 1024; // 8 KB
const DEFAULT_PASSIVE_RETENTION_DAYS = 365;
// Hard cap on rows returned by listForRun (M21). A single run can emit one
// artifact per loop iteration, so an unbounded find() plus one signed-URL mint
// per row is an unbounded fan-out. 200 covers every realistic UI list while
// bounding S3 presign work and response size.
const MAX_LIST_FOR_RUN = 200;

/**
 * Core service for RunArtifact CRUD + sweep.
 *
 * Read paths use the read replica. Write paths use the default repo.
 * Every mutation emits a KFEventEmitterV2 event.
 *
 * Events:
 *   artifact.created  — batch-create (once per row)
 *   artifact.deleted  — manual DELETE endpoint
 *   artifact.expired  — retention sweep per swept row
 *   artifact.sweep_failed — when creds resolution fails during sweep
 *
 * See: meta/docs/superpowers/specs/2026-05-08-artifact-storage-design.md §6.4, §9
 */
@Injectable()
export class RunArtifactService {
  private readonly logger = new Logger(RunArtifactService.name);

  constructor(
    @InjectRepository(RunArtifact)
    private readonly artifactWrite: Repository<RunArtifact>,
    @InjectRepository(RunArtifact, 'read')
    private readonly artifactRead: Repository<RunArtifact>,
    private readonly events: KFEventEmitterV2,
    private readonly signedUrl: SignedUrlService,
  ) {}

  /**
   * Batch-insert artifact rows from the runner's POST /internal/runs/:id/artifacts
   * or from the agent's POST /agent/runs/:id/artifacts.
   * Computes expiresAt from Destination.expirySeconds if present.
   *
   * NOTE on dto.flowRunId: CreateRunArtifactDTO carries a `flowRunId` field for
   * structural validation parity with the shared DTO. This method ignores it —
   * the authoritative `flowRunId` is always the `flowRunId` parameter supplied by
   * the caller (derived from the URL path param, ownership-verified before this
   * call). Never read `records[i].flowRunId` here; doing so would allow a caller
   * to forge artifact rows attributed to a different run.
   */
  async createBatch(orgId: string, flowRunId: string, records: CreateRunArtifactDTO[]): Promise<RunArtifact[]> {
    const now = new Date();
    const rows: Partial<RunArtifact>[] = records.map((dto) => {
      // Enforce metadata 8 KB cap. When over the cap, store an explicit
      // truncation marker rather than null — a silent null is indistinguishable
      // from "no metadata", hiding the fact that data was dropped (M17).
      let metadataJson: Record<string, unknown> | null = null;
      if (dto.metadata) {
        const raw = JSON.stringify(dto.metadata);
        if (raw.length > MAX_METADATA_BYTES) {
          this.logger.warn(`Artifact metadata for vertex ${dto.vertexId} exceeds 8 KB cap (${raw.length} bytes) — storing truncation marker`);
          metadataJson = { truncated: true, originalBytes: raw.length };
        } else {
          metadataJson = dto.metadata;
        }
      }

      // Compute expiresAt for S3 rows
      let expiresAt: Date | null = null;
      if (dto.expiresAt) {
        expiresAt = new Date(dto.expiresAt);
      } else if (dto.destinationKind === DestinationKindENUM.S3) {
        const ref = dto.destinationRef as { expirySeconds?: number } | undefined;
        const dest = dto.destination as { expirySeconds?: number } | undefined;
        const expirySecs = ref?.expirySeconds ?? dest?.expirySeconds ?? DEFAULT_EXPIRY_SECONDS;
        expiresAt = new Date(now.getTime() + expirySecs * 1000);
      }

      // Deviation from spec §4.1: store connectorInstanceId in destinationRef
      // so we can resolve creds for signed URL minting without vault lookup complexity.
      const dest = dto.destination as { connectorInstanceId?: string } | undefined;
      const enrichedDestRef: Record<string, unknown> = {
        ...dto.destinationRef,
        ...(dest?.connectorInstanceId ? { connectorInstanceId: dest.connectorInstanceId } : {}),
      };

      return {
        organizationId: orgId,
        flowRunId,
        vertexId: dto.vertexId,
        destinationKind: dto.destinationKind,
        destinationRef: enrichedDestRef,
        filename: dto.filename,
        mimeType: dto.mimeType,
        sizeBytes: String(dto.sizeBytes),
        checksum: dto.checksum,
        expiresAt,
        metadataJson,
      };
    });

    const saved = await this.artifactWrite.save(rows as RunArtifact[]);

    for (const artifact of saved) {
      this.events.emit('artifact.created', {
        runArtifactId: artifact.runArtifactId,
        organizationId: artifact.organizationId,
        flowRunId: artifact.flowRunId,
        vertexId: artifact.vertexId,
        destinationKind: artifact.destinationKind,
        filename: artifact.filename,
        sizeBytes: artifact.sizeBytes,
      });
    }

    return saved;
  }

  /**
   * List all artifacts for a run (scoped by org).
   * Includes fresh signed URLs for S3 rows.
   */
  async listForRun(orgId: string, flowRunId: string): Promise<RunArtifactResponseDTO[]> {
    // M21: cap the fan-out. take = MAX + 1 so we can detect (and log) truncation
    // without a second COUNT query.
    const rows = await this.artifactRead.find({
      where: { organizationId: orgId, flowRunId },
      order: { createdAt: 'ASC' },
      take: MAX_LIST_FOR_RUN + 1,
    });

    if (rows.length > MAX_LIST_FOR_RUN) {
      this.logger.warn(`listForRun for run ${flowRunId} hit the ${MAX_LIST_FOR_RUN}-row cap — returning the oldest ${MAX_LIST_FOR_RUN}`);
      rows.length = MAX_LIST_FOR_RUN;
    }

    return Promise.all(rows.map((r) => this.toResponse(orgId, r)));
  }

  /**
   * Get a single artifact (scoped by org). Throws 404 if not found or wrong org.
   * Re-mints the signed URL on every call.
   */
  async getOne(orgId: string, runArtifactId: string): Promise<RunArtifactResponseDTO> {
    const row = await this.artifactRead.findOne({
      where: { runArtifactId, organizationId: orgId },
    });
    if (!row) {
      throw new NotFoundException(`Artifact ${runArtifactId} not found`);
    }
    return this.toResponse(orgId, row);
  }

  /**
   * Delete an artifact. For S3: issues DeleteObject against the destination,
   * then removes the row. For SFTP/LOCAL_FS: returns 405 — we don't own the
   * destination.
   */
  async deleteOne(orgId: string, runArtifactId: string, actorUserId: string): Promise<void> {
    const row = await this.artifactRead.findOne({
      where: { runArtifactId, organizationId: orgId },
    });
    if (!row) {
      throw new NotFoundException(`Artifact ${runArtifactId} not found`);
    }

    if (row.destinationKind !== DestinationKindENUM.S3) {
      throw new MethodNotAllowedException(`Cannot delete ${row.destinationKind} artifacts via the platform — ` + `this destination is customer-owned. Delete the file at source and ` + `this metadata row will be cleaned up by the retention sweep.`);
    }

    // Delete S3 object (404 is fine — object may already be gone)
    try {
      const result = await this.signedUrl.deleteObject(orgId, row);
      if (result === 'creds_failed') {
        this.logger.warn(`Could not resolve S3 creds to delete artifact ${runArtifactId} — deleting row only`);
      }
    } catch (err) {
      this.logger.error(`S3 DeleteObject failed for artifact ${runArtifactId}: ${(err as Error).message} — proceeding with row delete`);
    }

    await this.artifactWrite.delete({ runArtifactId, organizationId: orgId });

    this.events.emit('artifact.deleted', {
      runArtifactId,
      organizationId: orgId,
      actorUserId,
      destinationKind: row.destinationKind,
    });
  }

  /**
   * Daily retention sweep (§9):
   *   - S3 rows with expiresAt < now(): DeleteObject + delete row.
   *     On 404: delete row. On creds failure: log warn + emit sweep_failed.
   *   - SFTP/LOCAL_FS rows older than retention window: delete row (metadata only).
   */
  async sweepExpired(): Promise<{ deletedCount: number }> {
    const now = new Date();
    let deletedCount = 0;

    // Sweep S3 rows
    const s3Expired = await this.artifactRead.find({
      where: {
        destinationKind: DestinationKindENUM.S3,
        expiresAt: LessThan(now),
      },
      take: 1000,
    });

    for (const artifact of s3Expired) {
      try {
        const result = await this.signedUrl.deleteObject(artifact.organizationId, artifact);
        if (result === 'creds_failed') {
          this.logger.warn(`sweep: creds failed for artifact ${artifact.runArtifactId} — leaving row in place`);
          this.events.emit('artifact.sweep_failed', {
            runArtifactId: artifact.runArtifactId,
            organizationId: artifact.organizationId,
            reason: 'creds_failed',
          });
          continue;
        }
        // deleted or not_found — both mean the bytes are gone (or never were)
      } catch (err) {
        this.logger.warn(`sweep: S3 delete failed for artifact ${artifact.runArtifactId}: ${(err as Error).message} — leaving row in place`);
        this.events.emit('artifact.sweep_failed', {
          runArtifactId: artifact.runArtifactId,
          organizationId: artifact.organizationId,
          reason: 'delete_error',
          error: (err as Error).message,
        });
        continue;
      }

      await this.artifactWrite.delete({ runArtifactId: artifact.runArtifactId });
      this.events.emit('artifact.expired', {
        runArtifactId: artifact.runArtifactId,
        organizationId: artifact.organizationId,
        destinationKind: DestinationKindENUM.S3,
      });
      deletedCount++;
    }

    // Sweep SFTP + LOCAL_FS rows past the passive metadata retention window
    const passiveDays = this.passiveRetentionDays();
    const passiveCutoff = new Date(now.getTime() - passiveDays * 24 * 60 * 60 * 1000);

    for (const kind of [DestinationKindENUM.SFTP, DestinationKindENUM.LOCAL_FS]) {
      const staleRows = await this.artifactRead.find({
        where: {
          destinationKind: kind,
          createdAt: LessThan(passiveCutoff),
        },
        take: 1000,
      });

      for (const artifact of staleRows) {
        await this.artifactWrite.delete({ runArtifactId: artifact.runArtifactId });
        this.events.emit('artifact.expired', {
          runArtifactId: artifact.runArtifactId,
          organizationId: artifact.organizationId,
          destinationKind: kind,
        });
        deletedCount++;
      }
    }

    return { deletedCount };
  }

  private async toResponse(orgId: string, row: RunArtifact): Promise<RunArtifactResponseDTO> {
    const signedUrl = await this.signedUrl.mint(orgId, row);
    return {
      runArtifactId: row.runArtifactId,
      organizationId: row.organizationId,
      flowRunId: row.flowRunId,
      vertexId: row.vertexId,
      destinationKind: row.destinationKind,
      destinationRef: row.destinationRef,
      filename: row.filename,
      mimeType: row.mimeType,
      sizeBytes: row.sizeBytes,
      checksum: row.checksum,
      createdAt: row.createdAt,
      expiresAt: row.expiresAt,
      metadataJson: row.metadataJson,
      signedUrl,
    };
  }

  /**
   * Check whether a step-trace artifact already exists for a given run.
   * Used by StepTraceFlushService for idempotency — terminal-handler replays
   * must not create duplicate run_artifacts rows.
   *
   * Org-scoped as required (feedback_org-filter-guard-pk-lookup-anti-pattern).
   */
  async existsStepTrace(organizationId: string, flowRunId: string): Promise<boolean> {
    const row = await this.artifactRead
      .createQueryBuilder('a')
      .select(['a.runArtifactId'])
      .where('a.organizationId = :organizationId', { organizationId })
      .andWhere('a.flowRunId = :flowRunId', { flowRunId })
      .andWhere("a.vertexId = 'run'")
      .andWhere(`a."metadataJson"->>'kind' = 'step-trace'`)
      .getOne();
    return row !== null;
  }

  /**
   * Create a single artifact row from an internal svc-side upload (e.g. step trace).
   * Unlike createBatch (which receives runner-reported records), this accepts a direct
   * platform-upload record with a pre-resolved destinationRef.
   *
   * Emits 'artifact.created' like createBatch.
   *
   * Note: vertexId='run' is the sentinel for run-scoped artifacts (see spec §7.3).
   */
  async createInternal(input: {
    organizationId: string;
    flowRunId: string;
    vertexId: string;
    destinationKind: DestinationKindENUM;
    destination: { bucket: string; key: string; region: string; endpoint?: string };
    filename: string;
    mimeType: string;
    sizeBytes: number;
    checksum: string;
    metadataJson: Record<string, unknown>;
  }): Promise<RunArtifact> {
    const row: Partial<RunArtifact> = {
      organizationId: input.organizationId,
      flowRunId: input.flowRunId,
      vertexId: input.vertexId,
      destinationKind: input.destinationKind,
      destinationRef: {
        bucket: input.destination.bucket,
        bucketKey: input.destination.key,
        region: input.destination.region,
        ...(input.destination.endpoint ? { endpoint: input.destination.endpoint } : {}),
        // Platform-S3 sentinel — no connectorInstanceId for platform-owned objects.
        // The SignedUrlService handles this via 'creds_failed' fallback (no org creds needed
        // for internal objects; a future platform-S3 IAM path will resolve this).
        connectorInstanceId: PLATFORM_S3_SENTINEL,
      },
      filename: input.filename,
      mimeType: input.mimeType,
      sizeBytes: String(input.sizeBytes),
      checksum: input.checksum,
      metadataJson: input.metadataJson,
      expiresAt: null,
    };

    const saved = await this.artifactWrite.save(row as RunArtifact);

    this.events.emit('artifact.created', {
      runArtifactId: saved.runArtifactId,
      organizationId: saved.organizationId,
      flowRunId: saved.flowRunId,
      vertexId: saved.vertexId,
      destinationKind: saved.destinationKind,
      filename: saved.filename,
      sizeBytes: saved.sizeBytes,
    });

    return saved;
  }

  private passiveRetentionDays(): number {
    const raw = process.env['ARTIFACT_PASSIVE_METADATA_RETENTION_DAYS'];
    if (!raw) return DEFAULT_PASSIVE_RETENTION_DAYS;
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return DEFAULT_PASSIVE_RETENTION_DAYS;
    return Math.trunc(n);
  }
}
