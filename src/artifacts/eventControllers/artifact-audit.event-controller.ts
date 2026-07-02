import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';

export interface ArtifactCreatedPayload {
  runArtifactId: string;
  organizationId: string;
  flowRunId: string;
  vertexId: string;
  destinationKind: string;
  filename: string;
  sizeBytes: string | number;
}

export interface ArtifactDeletedPayload {
  runArtifactId: string;
  organizationId: string;
  actorUserId: string;
  destinationKind: string;
}

export interface ArtifactExpiredPayload {
  runArtifactId: string;
  organizationId: string;
  destinationKind: string;
}

export interface ArtifactSweepFailedPayload {
  runArtifactId: string;
  organizationId: string;
  reason: string;
  error?: string;
}

export interface ArtifactSweepAbortedPayload {
  reason: string;
  consecutiveFailedBatches: number;
  deletedCount: number;
}

/**
 * Listens to `artifact.*` events and writes structured audit log entries.
 *
 * In Phase 1 there is no dedicated audit log table — we emit structured pino
 * log lines at INFO level with `event=artifact.*`. This matches the pattern
 * used by other feature areas that don't yet have a formal audit log surface.
 * When a centralized audit log table ships, replace the log calls with inserts.
 *
 * See: meta/docs/superpowers/specs/2026-05-08-artifact-storage-design.md §13
 */
@Injectable()
export class ArtifactAuditEventController {
  private readonly logger = new Logger(ArtifactAuditEventController.name);

  @OnEvent('artifact.created')
  onArtifactCreated(payload: ArtifactCreatedPayload): void {
    // M24: NestJS Logger expects (message, ...meta) — the message string must
    // come first or the whole object is inspected as the message and the
    // structured fields are lost. Same correction applied to every handler.
    this.logger.log('artifact.created', {
      event: 'artifact.created',
      run_artifact_id: payload.runArtifactId,
      org_id: payload.organizationId,
      flow_run_id: payload.flowRunId,
      vertex_id: payload.vertexId,
      destination_kind: payload.destinationKind,
      filename: payload.filename,
      size_bytes: payload.sizeBytes,
    });
  }

  @OnEvent('artifact.deleted')
  onArtifactDeleted(payload: ArtifactDeletedPayload): void {
    this.logger.log('artifact.deleted', {
      event: 'artifact.deleted',
      run_artifact_id: payload.runArtifactId,
      org_id: payload.organizationId,
      actor_user_id: payload.actorUserId,
      destination_kind: payload.destinationKind,
    });
  }

  @OnEvent('artifact.expired')
  onArtifactExpired(payload: ArtifactExpiredPayload): void {
    this.logger.log('artifact.expired', {
      event: 'artifact.expired',
      run_artifact_id: payload.runArtifactId,
      org_id: payload.organizationId,
      destination_kind: payload.destinationKind,
    });
  }

  @OnEvent('artifact.sweep_failed')
  onArtifactSweepFailed(payload: ArtifactSweepFailedPayload): void {
    this.logger.warn('artifact.sweep_failed', {
      event: 'artifact.sweep_failed',
      run_artifact_id: payload.runArtifactId,
      org_id: payload.organizationId,
      reason: payload.reason,
      error: payload.error,
    });
  }

  // SVC-PERF-001: the S3 retention-sweep phase gave up after
  // MAX_CONSECUTIVE_ALL_FAIL_S3_BATCHES fully-failed batches in a row — logged
  // at error level since this signals a likely-systemic issue (e.g. a deleted
  // S3 connector) that will keep recurring on every scheduled sweep until fixed.
  @OnEvent('artifact.sweep_aborted')
  onArtifactSweepAborted(payload: ArtifactSweepAbortedPayload): void {
    this.logger.error('artifact.sweep_aborted', {
      event: 'artifact.sweep_aborted',
      reason: payload.reason,
      consecutive_failed_batches: payload.consecutiveFailedBatches,
      deleted_count: payload.deletedCount,
    });
  }
}
