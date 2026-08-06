import { BadGatewayException, BadRequestException, Injectable, Logger, MethodNotAllowedException, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, LessThan, MoreThan, Repository } from 'typeorm';
import { FlowRun } from '@kineticflux/shared-dto';
import { RunArtifact } from '@kineticflux/shared-dto/run-artifact/run-artifact.entity';
import { CreateRunArtifactDTO } from '@kineticflux/shared-dto/run-artifact/dto/create-run-artifact.dto';
import { RunArtifactResponseDTO } from '@kineticflux/shared-dto/run-artifact/dto/run-artifact.response.dto';
import type { ArtifactSubstitutionDTO } from '@kineticflux/shared-dto/run-artifact/dto/reconcile-artifacts.dto';
import { DestinationKindENUM } from '@kineticflux/shared-dto/enums/index';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SignedUrlService, type S3CredsCache } from './signed-url.service.js';
import { PLATFORM_S3_SENTINEL, RUN_SENTINEL_VERTEX_ID, STEP_TRACE_METADATA_KIND } from '../artifact.constants.js';
import { substituteArtifactPlaceholders } from '../helpers/substitute-artifact-placeholders.js';
import { requirePosIntEnv } from '../../shared/config/requirePosIntEnv.js';

const DEFAULT_EXPIRY_SECONDS = 86_400; // 24 hours
const MAX_METADATA_BYTES = 8 * 1024; // 8 KB
const DEFAULT_PASSIVE_RETENTION_DAYS = 365;
// Hard cap on rows returned by listForRun (M21). A single run can emit one
// artifact per loop iteration, so an unbounded find() plus one signed-URL mint
// per row is an unbounded fan-out. 200 covers every realistic UI list while
// bounding S3 presign work and response size.
const MAX_LIST_FOR_RUN = 200;
// SVC-PERF-001: give up on the S3 sweep phase after this many consecutive
// FULLY-failed 500-row batches (every row in the batch left in place). Forward
// progress alone (the keyset cursor in sweepExpired) already rules out an
// infinite loop, but without this a single org with dead S3 creds would still
// burn through every remaining expired S3 row in the table on every single
// cron tick — each attempt doomed to fail. Bailing after a handful of
// consecutive all-fail batches turns that into a fast, loud no-op; the next
// scheduled sweep retries (and succeeds once the creds are fixed).
const MAX_CONSECUTIVE_ALL_FAIL_S3_BATCHES = 3;

/**
 * svc-30-F3: serializes every writer of an internal (svc-side) artifact for one
 * run, so the check-then-insert in {@link RunArtifactService.createInternal} is
 * atomic.
 *
 * Why a lock and not ON CONFLICT: `run_artifacts` is `PARTITION BY RANGE
 * ("createdAt")` and Postgres requires every partitioning column to be part of
 * any unique constraint on a partitioned table. The only unique index that
 * exists is therefore `PK_run_artifact (runArtifactId, createdAt)` — a
 * server-generated uuidv7 plus a timestamp, which two concurrent inserts can
 * never collide on. `ix_run_artifact_dedupe` is deliberately NON-unique and
 * additionally excludes `vertexId = 'run'`, so it is not an arbiter either.
 * That is why the 23505 catch this replaced could never fire: there was no
 * constraint left to violate, and the race it claimed to close stayed open.
 *
 * `pg_advisory_xact_lock` is TRANSACTION-scoped: it releases on commit/rollback
 * and is safe under PgBouncer transaction pooling. Hash collisions between two
 * distinct keys are possible (any 64-bit hash) and are harmless — they only
 * over-serialize two unrelated runs' internal artifact writes.
 */
export const INTERNAL_ARTIFACT_ADVISORY_LOCK_SQL = `SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0::bigint))`;

/**
 * Advisory-lock key text for one run's internal artifact writes.
 *
 * The `\u001F` (Unit Separator) separator cannot occur in a uuid, so distinct
 * (org, run) pairs cannot alias each other by concatenation. It MUST stay an
 * escape and never a literal NUL: this value is passed as a query PARAMETER,
 * and Postgres rejects 0x00 in text params ('invalid byte sequence for encoding
 * "UTF8": 0x00'), which would make every call throw (SVC-BUG-NUL).
 */
export function internalArtifactLockKey(organizationId: string, flowRunId: string): string {
  return `runartifact\u001F${organizationId}\u001F${flowRunId}`;
}

/**
 * `pg_advisory_xact_lock` BLOCKS FOREVER by default, and so does every statement
 * behind it. createInternal's caller (StepTraceFlushService) runs inside the
 * strictly-serial run-events consumer, so an unbounded wait there stalls every
 * later event for every later run — the BUG-QA-5 failure mode. Bound both waits
 * so the loser fails fast, releases the lock, and the winner proceeds; the
 * consumer leaves its entry un-ACKed and the reaper redelivers.
 *
 * `statement_timeout` is the outer bound and must exceed `lock_timeout`.
 */
export const INTERNAL_ARTIFACT_LOCK_TIMEOUT_MS = requirePosIntEnv('INTERNAL_ARTIFACT_LOCK_TIMEOUT_MS', process.env.INTERNAL_ARTIFACT_LOCK_TIMEOUT_MS, 5_000);
export const INTERNAL_ARTIFACT_STATEMENT_TIMEOUT_MS = requirePosIntEnv('INTERNAL_ARTIFACT_STATEMENT_TIMEOUT_MS', process.env.INTERNAL_ARTIFACT_STATEMENT_TIMEOUT_MS, 15_000);

/**
 * `set_config(..., is_local => true)` rather than `SET LOCAL`: transaction-scoped
 * in exactly the same way but accepts BIND PARAMETERS, so the durations never
 * reach the server as interpolated SQL. Both settings ride one round-trip, and
 * this must be the FIRST statement of the transaction — ahead of the advisory
 * lock, which is the wait being bounded.
 */
export const INTERNAL_ARTIFACT_TIMEOUTS_SQL = `SELECT set_config('lock_timeout', $1, true), set_config('statement_timeout', $2, true)`;

/**
 * The application-layer idempotency key for a batch-created artifact row —
 * `ix_run_artifact_dedupe` covers exactly these columns. Used both to filter
 * already-present rows out of the insert set and to decide which of the
 * re-read rows this call actually created (and may therefore emit for).
 */
function dedupeKey(r: Pick<RunArtifact, 'flowRunId' | 'vertexId' | 'checksum' | 'filename'> | Partial<RunArtifact>): string {
  return `${r.flowRunId as string}|${r.vertexId as string}|${r.checksum as string}|${r.filename as string}`;
}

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
 *   artifact.sweep_aborted — S3 sweep phase gave up after too many
 *     consecutive fully-failed batches (SVC-PERF-001)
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
    @InjectRepository(FlowRun)
    private readonly flowRunWrite: Repository<FlowRun>,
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
    // F4: `vertexId` is validated at the SERVICE boundary, not on the DTO, so
    // both ingress paths (the internal runner controller and
    // AgentRuntimeService.batchCreateArtifacts) are covered by one check.
    //
    // RUN_SENTINEL_VERTEX_ID is reserved for run-scoped artifacts written by
    // svc itself via createInternal (spec §7.3). Accepting it here was doubly
    // broken:
    //   1. Sentinel rows skipped the dedup check entirely and were
    //      unconditionally re-saved, so every runner retry of a batch inserted
    //      duplicate rows.
    //   2. A caller-supplied sentinel row carrying metadata {kind:'step-trace'}
    //      makes existsStepTrace() return true for the run forever, so
    //      StepTraceFlushService permanently skips the REAL step-trace flush —
    //      a caller could suppress its own run's audit trail.
    // No legitimate runner or agent payload uses it, so reject the batch.
    if (records.some((r) => r.vertexId === RUN_SENTINEL_VERTEX_ID)) {
      throw new BadRequestException(`vertexId '${RUN_SENTINEL_VERTEX_ID}' is reserved for platform-generated run-scoped artifacts and cannot be supplied by a caller`);
    }

    const now = new Date();
    const rows: Partial<RunArtifact>[] = records.map((dto) => {
      // Enforce metadata 8 KB cap. When over the cap, store an explicit
      // truncation marker rather than null — a silent null is indistinguishable
      // from "no metadata", hiding the fact that data was dropped (M17).
      let metadataJson: Record<string, unknown> | null = null;
      if (dto.metadata) {
        const raw = JSON.stringify(dto.metadata);
        // MAX_METADATA_BYTES is a BYTE budget for the jsonb column, so the cap
        // must be measured in UTF-8 bytes. `raw.length` counts UTF-16 code
        // units, which under-reports every non-ASCII character — 4000 CJK
        // characters or 2500 emoji clear a length check while storing 2-3x the
        // documented budget.
        const rawBytes = Buffer.byteLength(raw, 'utf8');
        if (rawBytes > MAX_METADATA_BYTES) {
          this.logger.warn(`Artifact metadata for vertex ${dto.vertexId} exceeds 8 KB cap (${rawBytes} bytes) — storing truncation marker`);
          metadataJson = { truncated: true, originalBytes: rawBytes };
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

    // PATTERN-IDEMPOTENT: runner retries must be idempotent — the same artifact
    // batch POSTed twice must not produce duplicate rows.
    //
    // run_artifacts is PARTITION BY RANGE ("createdAt"), so a unique index on
    // (flowRunId, vertexId, checksum, filename) is not possible without including
    // the partition key — which would change the dedup semantic (different
    // createdAt timestamps → no conflict). We therefore enforce idempotency at
    // the application layer:
    //   1. Fetch existing rows matching the dedup key set for this batch.
    //   2. Filter out any rows whose key is already present.
    //   3. Plain-insert the remainder.
    // The non-unique index ix_run_artifact_dedupe makes step 1 fast.
    //
    // svc-02-F3 — RESIDUAL RACE (documented): two concurrent identical batch POSTs
    // (e.g. two worker retries in rapid succession) can both pass the check-then-insert
    // window and produce duplicate rows. The read-then-write is not atomic. Mitigations:
    //   (a) The runner issues batch POSTs sequentially (no parallel retries for the same
    //       flowRunId) so the window is narrow in practice.
    //   (b) A full fix requires either a multi-column unique index on the partitioned table
    //       (blocked until createdAt is included in the key, changing dedup semantics) or a
    //       Postgres advisory lock keyed on flowRunId. The advisory-lock approach is deferred
    //       because the runner's sequential retry pattern makes the race extremely unlikely and
    //       the artifact query already de-dupes on read. This comment tracks the gap for
    //       revisit when we introduce the partition-aware unique index migration.
    //       (createInternal, whose caller has a genuinely concurrent replay path,
    //       DOES take that advisory lock — see below.)
    //
    // The old vertexId='run' bypass is gone: those rows are rejected outright
    // at the top of this method (F4), so every row here goes through dedup.
    let newRows = rows;
    if (rows.length > 0) {
      const existing = await this.artifactWrite.find({
        where: rows.map((r) => ({
          flowRunId: r.flowRunId as string,
          vertexId: r.vertexId as string,
          checksum: r.checksum as string,
          filename: r.filename as string,
          organizationId: orgId,
        })),
        select: { flowRunId: true, vertexId: true, checksum: true, filename: true },
      });
      const existingKeys = new Set(existing.map(dedupeKey));
      newRows = rows.filter((r) => !existingKeys.has(dedupeKey(r)));
    }

    if (newRows.length > 0) {
      await this.artifactWrite.save(newRows as RunArtifact[]);
    }

    // Re-read rows to get stable PKs (upsert may return GeneratedValues in
    // non-deterministic order for large batches; re-query is authoritative).
    const saved = await this.artifactWrite.find({
      where: rows.map((r) => ({
        flowRunId: r.flowRunId as string,
        vertexId: r.vertexId as string,
        checksum: r.checksum as string,
        filename: r.filename as string,
        organizationId: orgId,
      })),
    });

    // F3: emit ONLY for rows this call actually inserted. `saved` is the re-read
    // of the whole batch's dedup keys, so it also contains rows a PREVIOUS call
    // created — emitting for those made a runner retry replay artifact.created
    // to every consumer (audit rows, notifications) with no mutation behind it,
    // breaking the emit-on-mutation contract.
    const insertedKeys = new Set(newRows.map(dedupeKey));
    for (const artifact of saved) {
      if (!insertedKeys.has(dedupeKey(artifact))) continue;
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
   * Reconcile placeholder artifact UUIDs in a terminal FlowRun.result (61-F1).
   *
   * Called from POST /internal/runs/:flowRunId/reconcile-artifacts when the
   * runner's artifact-retry-worker drains a fallback-queue batch that the live
   * POST-hook could not deliver before the run terminated. By then FlowRun.result
   * was already persisted WITH the engine's placeholder UUIDs; this swaps each
   * placeholder for the real runArtifactId so API consumers never see dangling
   * placeholders.
   *
   * `result` is a `select: false` column, so it is fetched explicitly here. The
   * substitution is pure + idempotent: a result that no longer contains a given
   * placeholder is a no-op (re-running the reconcile, or reconciling a run whose
   * result was never persisted with placeholders, changes nothing).
   *
   * Org is supplied by the caller (the controller resolves it server-side from
   * the FlowRun FK — svc-H2 — never from the request body). Scoped by both
   * flowRunId AND organizationId on the write.
   */
  async reconcileResult(orgId: string, flowRunId: string, substitutions: ArtifactSubstitutionDTO[]): Promise<{ changed: boolean }> {
    // `result` is select:false — fetch it explicitly. Org-scoped (never a bare
    // PK lookup on a tenant table).
    const run = await this.flowRunWrite
      .createQueryBuilder('r')
      .comment('@cross-org: internal runner→svc endpoint; orgId resolved from flowRunId by the controller')
      .select(['r.flowRunId', 'r.organizationId'])
      .addSelect('r.result')
      .where('r.flowRunId = :flowRunId', { flowRunId })
      .andWhere('r.organizationId = :orgId', { orgId })
      .getOne();
    if (!run) {
      throw new NotFoundException(`FlowRun ${flowRunId} not found`);
    }

    // Nothing persisted yet → nothing to reconcile (idempotent no-op).
    if (run.result == null) {
      return { changed: false };
    }

    const map = new Map<string, string>(substitutions.map((s) => [s.placeholderId, s.runArtifactId] as const));
    const before = JSON.stringify(run.result);
    const reconciled = substituteArtifactPlaceholders(run.result, map) as object;
    const after = JSON.stringify(reconciled);

    // Idempotent: if no placeholder was present, skip the write + the event.
    // This string comparison is reliable ONLY because substituteArtifactPlaceholders
    // reinserts object keys in Object.entries (insertion) order, so a no-op
    // re-serializes to a byte-identical string. A future refactor of that helper
    // that reorders keys would silently break this no-op detection (and force a
    // spurious write + event every reconcile) — keep its key reinsertion order
    // stable, or switch this to a structural diff.
    if (before === after) {
      return { changed: false };
    }

    await this.flowRunWrite.update({ flowRunId, organizationId: orgId }, { result: reconciled });

    this.events.emit('run.artifacts_reconciled', {
      flowRunId,
      organizationId: orgId,
      substitutionCount: substitutions.length,
    });

    return { changed: true };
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
      order: { createdAt: 'DESC' },
      take: MAX_LIST_FOR_RUN + 1,
    });

    if (rows.length > MAX_LIST_FOR_RUN) {
      this.logger.warn(`listForRun for run ${flowRunId} hit the ${MAX_LIST_FOR_RUN}-row cap — returning the newest ${MAX_LIST_FOR_RUN}`);
      rows.length = MAX_LIST_FOR_RUN;
    }

    // SVC-PERF-004: one cache for the whole batch — rows sharing a connector
    // instance (the common case) resolve its S3 credentials once instead of
    // once per row.
    const credsCache: S3CredsCache = new Map();
    return Promise.all(rows.map((r) => this.toResponse(orgId, r, credsCache)));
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

    // Remove the bytes BEFORE the row. The metadata row is the only pointer we
    // hold to the object, so deleting it after a failed DeleteObject orphans
    // the bytes with nothing left to retry against — and inverts the retention
    // sweep's invariant ("never delete the row without the S3 removal step").
    let credsFailed: boolean;
    try {
      // 'deleted' | 'not_found' both mean the bytes are gone (or never were).
      credsFailed = (await this.signedUrl.deleteObject(orgId, row)) === 'creds_failed';
    } catch (err) {
      // A thrown error (5xx, AccessDenied, network) means the object may well
      // still be there. Leave the row in place — same semantics as the sweep —
      // and surface a 502 so the caller knows nothing was removed and can retry.
      this.logger.error(`S3 DeleteObject failed for artifact ${runArtifactId}: ${(err as Error).message} — leaving the metadata row in place`);
      throw new BadGatewayException(`Could not delete artifact ${runArtifactId} from S3; the artifact was left in place. Retry, or contact support if this persists.`);
    }

    if (credsFailed) {
      // DELIBERATE CARVE-OUT, and the one place this endpoint diverges from the
      // sweep (which leaves creds_failed rows alone): 'creds_failed' means the
      // connector instance that owned the bucket is deleted or unreadable, so
      // NO retry of this endpoint can ever reach the object. Keeping the row
      // would make the artifact permanently undeletable from the UI. We drop
      // the metadata and accept the orphan — the bytes are in the customer's
      // own bucket and remain theirs to remove. The sweep can afford the
      // opposite default because it re-runs daily and the creds may come back.
      this.logger.warn(`Could not resolve S3 creds to delete artifact ${runArtifactId} — deleting the metadata row anyway (connector gone; no retry can reach the object)`);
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
   *
   * SVC-PERF-001: the S3 phase pages via a (createdAt, runArtifactId) keyset
   * cursor rather than re-issuing the identical `take 500 ORDER BY createdAt`
   * query. Re-querying the same page would return the SAME 500 rows forever
   * when a full batch persistently fails creds resolution (e.g. an org deleted
   * its S3 connector while still holding >=500 expired artifacts) — a row is
   * only ever removed from the result set by the cursor advancing past it,
   * regardless of whether it was deleted or left in place, so every page is a
   * genuinely new page and the loop is guaranteed to terminate. On top of
   * that, a circuit breaker aborts the S3 phase after
   * MAX_CONSECUTIVE_ALL_FAIL_S3_BATCHES consecutive fully-failed batches —
   * forward progress alone would still let one org's dead credentials burn
   * through every remaining expired S3 row in a single cron tick (each
   * attempt doomed to fail); bailing loudly instead lets the next scheduled
   * sweep retry from scratch, which succeeds once the creds are fixed.
   */
  async sweepExpired(): Promise<{ deletedCount: number; s3SweepAborted: boolean }> {
    const now = new Date();
    let deletedCount = 0;

    // Sweep S3 rows — paginate via a strictly-advancing keyset cursor until
    // fully drained so the daily cron clears ALL expired rows rather than
    // silently stopping at a fixed cap. Each page deletes its rows before the
    // next page is fetched, so the ORDER BY is stable (newly-expired rows
    // aren't interleaved).
    //
    // Deliberate replica read: we read from the read replica then delete via
    // the writer. A small lag window means a row that expired in the last few
    // seconds may be missed until the next cron tick — acceptable for a daily
    // sweep. The important invariant is that we never delete without the S3
    // object removal step, which this loop preserves.
    const S3_BATCH = 500;
    let s3Page: RunArtifact[];
    let cursor: { createdAt: Date; runArtifactId: string } | null = null;
    let consecutiveAllFailBatches = 0;
    let s3SweepAborted = false;
    // SVC-PERF-004: one cache for the ENTIRE sweep (spans every page), since
    // pages of the same cursor walk are likely to keep hitting the same
    // orgs' connector instances — amortizes the DB + Vault resolve across
    // the whole run, not just within a single 500-row page.
    const credsCache: S3CredsCache = new Map();
    do {
      const baseWhere = { destinationKind: DestinationKindENUM.S3, expiresAt: LessThan(now) };
      s3Page = await this.artifactRead.find({
        // No cursor yet (first page): a plain equality/range where. Once a
        // cursor exists, OR together "strictly later createdAt" with "same
        // createdAt, strictly later runArtifactId" — the standard keyset
        // pagination tie-break for a (createdAt ASC, runArtifactId ASC) order,
        // needed because a single createBatch() call can insert many rows
        // sharing the exact same createdAt timestamp.
        where: cursor
          ? [
              { ...baseWhere, createdAt: MoreThan(cursor.createdAt) },
              { ...baseWhere, createdAt: cursor.createdAt, runArtifactId: MoreThan(cursor.runArtifactId) },
            ]
          : baseWhere,
        order: { createdAt: 'ASC', runArtifactId: 'ASC' },
        take: S3_BATCH,
      });

      let deletedInPage = 0;
      for (const artifact of s3Page) {
        try {
          const result = await this.signedUrl.deleteObject(artifact.organizationId, artifact, credsCache);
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
        deletedInPage++;
      }

      if (s3Page.length > 0) {
        const last = s3Page[s3Page.length - 1];
        cursor = { createdAt: last.createdAt, runArtifactId: last.runArtifactId };
        consecutiveAllFailBatches = deletedInPage === 0 ? consecutiveAllFailBatches + 1 : 0;
      }

      if (consecutiveAllFailBatches >= MAX_CONSECUTIVE_ALL_FAIL_S3_BATCHES) {
        s3SweepAborted = true;
        this.logger.error(
          `sweep: aborting S3 phase after ${consecutiveAllFailBatches} consecutive fully-failed batches ` +
            `(${consecutiveAllFailBatches * S3_BATCH} rows attempted, 0 deleted) — likely a systemic issue ` +
            `(e.g. a deleted S3 connector). ${deletedCount} row(s) deleted so far this run; remaining expired ` +
            `S3 rows will retry on the next scheduled sweep.`,
        );
        this.events.emit('artifact.sweep_aborted', {
          reason: 'consecutive_all_fail_batches',
          consecutiveFailedBatches: consecutiveAllFailBatches,
          deletedCount,
        });
        break;
      }
    } while (s3Page.length === S3_BATCH);

    // Sweep SFTP + LOCAL_FS rows past the passive metadata retention window.
    // Paginate until drained for the same reason as the S3 sweep above.
    const passiveDays = this.passiveRetentionDays();
    const passiveCutoff = new Date(now.getTime() - passiveDays * 24 * 60 * 60 * 1000);
    const PASSIVE_BATCH = 500;

    for (const kind of [DestinationKindENUM.SFTP, DestinationKindENUM.LOCAL_FS]) {
      let passivePage: RunArtifact[];
      do {
        passivePage = await this.artifactRead.find({
          where: {
            destinationKind: kind,
            createdAt: LessThan(passiveCutoff),
          },
          order: { createdAt: 'ASC' },
          take: PASSIVE_BATCH,
        });

        for (const artifact of passivePage) {
          await this.artifactWrite.delete({ runArtifactId: artifact.runArtifactId });
          this.events.emit('artifact.expired', {
            runArtifactId: artifact.runArtifactId,
            organizationId: artifact.organizationId,
            destinationKind: kind,
          });
          deletedCount++;
        }
      } while (passivePage.length === PASSIVE_BATCH);
    }

    return { deletedCount, s3SweepAborted };
  }

  private async toResponse(orgId: string, row: RunArtifact, credsCache?: S3CredsCache): Promise<RunArtifactResponseDTO> {
    const signedUrl = await this.signedUrl.mint(orgId, row, credsCache);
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
      .andWhere('a.vertexId = :vertexId', { vertexId: RUN_SENTINEL_VERTEX_ID })
      .andWhere(`a."metadataJson"->>'kind' = :kind`, { kind: STEP_TRACE_METADATA_KIND })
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

    // svc-30-F3: the existsStepTrace check-then-act in StepTraceFlushService is not
    // atomic across replicas.  A concurrent re-process of the same run-finished event
    // (e.g. a startup-reconciler retry after a pod crash) can pass the existsStepTrace
    // guard simultaneously and both reach this INSERT.
    //
    // The previous fix here caught Postgres 23505 — but no unique constraint on
    // run_artifacts can ever produce one for this insert (see
    // INTERNAL_ARTIFACT_ADVISORY_LOCK_SQL), so the catch was unreachable and the
    // race was still open. Instead we serialize both writers on a
    // transaction-scoped advisory lock keyed on the run, then re-check
    // EXISTENCE ON THE WRITER inside that lock. The caller's own check reads the
    // replica, which is exactly the lag window this closes.
    const { row: saved, inserted } = await this.artifactWrite.manager.transaction(async (mgr): Promise<{ row: RunArtifact; inserted: boolean }> => {
      // Bound every wait in this transaction BEFORE taking any lock.
      await mgr.query(INTERNAL_ARTIFACT_TIMEOUTS_SQL, [`${INTERNAL_ARTIFACT_LOCK_TIMEOUT_MS}ms`, `${INTERNAL_ARTIFACT_STATEMENT_TIMEOUT_MS}ms`]);
      // Must be the first LOCKING statement — the existence check below cannot
      // lock a row that does not exist yet.
      await mgr.query(INTERNAL_ARTIFACT_ADVISORY_LOCK_SQL, [internalArtifactLockKey(input.organizationId, input.flowRunId)]);

      const existing = await this.findExistingInternalRow(mgr, input);
      if (existing) {
        return { row: existing, inserted: false };
      }
      return { row: await mgr.getRepository(RunArtifact).save(row as RunArtifact), inserted: true };
    });

    if (!inserted) {
      // The loser of the race returns the winner's row so the caller still gets
      // a stable runArtifactId — and emits nothing, because it mutated nothing.
      this.logger.warn(`createInternal: an internal artifact for run ${input.flowRunId} already existed — returning existing row ${saved.runArtifactId} (svc-30-F3)`);
      return saved;
    }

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

  /**
   * In-lock existence re-check for {@link createInternal}. Runs on the WRITER
   * (inside the caller's transaction) — reading the replica here would reopen
   * the very lag window the advisory lock exists to close.
   *
   * The predicate deliberately differs by row kind:
   *  - Step-trace sentinel: matched by the SAME predicate the caller's guard
   *    uses (`existsStepTrace`). A run has at most one step trace, and its
   *    checksum/filename vary with the captured content, so two racing flushes
   *    would produce different dedup keys — the batch dedup key cannot be the
   *    arbiter here.
   *  - Anything else: the standard (vertexId, checksum, filename) dedup key,
   *    matching createBatch.
   */
  private async findExistingInternalRow(mgr: EntityManager, input: { organizationId: string; flowRunId: string; vertexId: string; checksum: string; filename: string; metadataJson: Record<string, unknown> }): Promise<RunArtifact | null> {
    const qb = mgr.createQueryBuilder(RunArtifact, 'a').where('a.organizationId = :organizationId', { organizationId: input.organizationId }).andWhere('a.flowRunId = :flowRunId', { flowRunId: input.flowRunId });

    if (input.vertexId === RUN_SENTINEL_VERTEX_ID && input.metadataJson['kind'] === STEP_TRACE_METADATA_KIND) {
      return await qb.andWhere('a.vertexId = :vertexId', { vertexId: RUN_SENTINEL_VERTEX_ID }).andWhere(`a."metadataJson"->>'kind' = :kind`, { kind: STEP_TRACE_METADATA_KIND }).getOne();
    }

    return await qb.andWhere('a.vertexId = :vertexId', { vertexId: input.vertexId }).andWhere('a.checksum = :checksum', { checksum: input.checksum }).andWhere('a.filename = :filename', { filename: input.filename }).getOne();
  }

  private passiveRetentionDays(): number {
    const raw = process.env['ARTIFACT_PASSIVE_METADATA_RETENTION_DAYS'];
    if (!raw) return DEFAULT_PASSIVE_RETENTION_DAYS;
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return DEFAULT_PASSIVE_RETENTION_DAYS;
    return Math.trunc(n);
  }
}
