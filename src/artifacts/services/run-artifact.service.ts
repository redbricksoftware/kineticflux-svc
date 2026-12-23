import { BadGatewayException, BadRequestException, Injectable, Logger, MethodNotAllowedException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository } from 'typeorm';
import { FlowRun } from '@kineticflux/shared-dto';
import { RunArtifact } from '@kineticflux/shared-dto/run-artifact/run-artifact.entity';
import { CreateRunArtifactDTO } from '@kineticflux/shared-dto/run-artifact/dto/create-run-artifact.dto';
import { RunArtifactResponseDTO } from '@kineticflux/shared-dto/run-artifact/dto/run-artifact.response.dto';
import type { ArtifactSubstitutionDTO } from '@kineticflux/shared-dto/run-artifact/dto/reconcile-artifacts.dto';
import { DestinationKindENUM } from '@kineticflux/shared-dto/enums/index';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { CONNECTOR_HOST_NOT_ALLOWED } from '../../connectors/services/credentialSsrfGuard.service.js';
import { isDeployedEnv } from '../../shared/config/isDeployedEnv.js';
import { classifyPublicUrl } from '../../shared/network/classifyPublicUrl.js';
import { isAnswerOfS3, SignedUrlService, type S3CredsCache, type S3ResolutionFailure } from './signed-url.service.js';
import { PLATFORM_S3_SENTINEL, RUN_SENTINEL_VERTEX_ID, STEP_TRACE_METADATA_KIND, stepTraceKeyOfRow } from '../artifact.constants.js';
import { substituteArtifactPlaceholders } from '../helpers/substitute-artifact-placeholders.js';
import { PlatformSettingsService } from '../../platform-settings/services/platform-settings.service.js';
import { vertexPayloadRetentionDays } from '../../flowRunVertexResults/services/vertexPayloadPurge.schedule.js';
import { requirePosIntEnv } from '../../shared/config/requirePosIntEnv.js';

const DEFAULT_EXPIRY_SECONDS = 86_400; // 24 hours
const MAX_METADATA_BYTES = 8 * 1024; // 8 KB
const DEFAULT_PASSIVE_RETENTION_DAYS = 365;
// Hard cap on rows returned by listForRun (M21). A single run can emit one
// artifact per loop iteration, so an unbounded find() plus one signed-URL mint
// per row is an unbounded fan-out. 200 covers every realistic UI list while
// bounding S3 presign work and response size.
const MAX_LIST_FOR_RUN = 200;
/**
 * Rows that cannot be deleted must not stand in the way of the others: neither of
 * another organization nor of another destination of the same one (svc-902-01), nor
 * of the other files in the same bucket (svc-936-02). So a row that failed waits by
 * itself. A whole destination waits only when it is not there: its credentials cannot
 * be had, or it gave no answer this many times in a row.
 */
const MAX_NO_ANSWERS_IN_A_ROW = 2;
/**
 * Waiting time after the first failure, doubled for each further one up to
 * {@link MAX_SWEEP_RETRY_DOUBLINGS} times. Over a day, so that the next daily sweep
 * gets to what stood behind the failing rows, and an hour under two, so that the
 * one after it does not just miss them.
 */
const SWEEP_RETRY_MS = 47 * 60 * 60 * 1000;
const MAX_SWEEP_RETRY_DOUBLINGS = 4;
/** Under the leader lock of ArtifactRetentionScheduler (4 h), so that two sweeps never overlap. */
const S3_SWEEP_TIME_LIMIT_MS = 3 * 60 * 60 * 1000;
/**
 * The organizations take turns, and this is how long one turn is (plus the delete that is
 * under way), so that a slow destination takes time from its own organization only. (svc-936-03)
 */
const S3_SWEEP_TURN_MS = 60_000;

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
 * behind it. createInternal's caller (StepTraceFlushService) has a few places
 * for all runs, and an unbounded wait would keep one. Bound both waits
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
 * Opts every retention-sweep candidate query out of the MissingOrgFilter guard.
 *
 * `run_artifacts` is in TENANT_SCOPED_TABLES and the sweep has no organizationId
 * predicate by design (it is platform maintenance under a leader lock, not a
 * request). `main.ts` installs the guard on BOTH DataSources whenever
 * NODE_ENV !== 'production', so without this marker the sweep's first SELECT
 * throws MissingOrgFilterError, ArtifactRetentionScheduler catches and logs it,
 * and the whole sweep silently no-ops in dev, test, CI and staging.
 *
 * The guard only looks for the `@cross-org:` prefix; the reason text is for the
 * SQL audit trail. Same sanctioned pattern as `AlertsRetentionService`.
 */
export const SWEEP_CROSS_ORG_COMMENT = '@cross-org: artifact retention sweep — expired S3 objects and aged passive metadata are pruned across every org (leader-locked daily cron)';

const S3_ROW_IS_DUE = 'a."expiresAt" < :expiredBefore AND (a."sweepRetryAt" IS NULL OR a."sweepRetryAt" <= :expiredBefore)';

/** Raw-result alias carrying the exact (microsecond) `createdAt` for the keyset cursor. */
const SWEEP_CURSOR_ALIAS = 'sweep_cursor_created_at';

/**
 * Keyset position within one sweep scan. `createdAt` is deliberately the DB's
 * own `::text` rendering, NOT a JS `Date` — see `fetchSweepPage`.
 */
interface SweepCursor {
  createdAt: string;
  runArtifactId: string;
}

/** One sweep candidate plus the exact cursor value that row sits at. */
interface SweepPageRow {
  row: RunArtifact;
  cursorCreatedAt: string;
}

/** What an S3 row is deleted through. One broken part of it fails every row that has the same. */
interface S3SweepDestination {
  connectorInstanceId?: string;
  endpoint?: string;
  bucket?: string;
}

/** Where the sweep stands with one organization. Kept between its turns. */
interface S3SweepTurnState {
  organizationId: string;
  cursor: SweepCursor | null;
  /** Of each destination, how often in a row it gave no answer. */
  noAnswers: Map<string, number>;
  /** Kept here as well as in the rows, because the replica may lag. */
  waiting: Set<string>;
}

/** The keyset position just past the last row of a page. */
function cursorFromPage(page: SweepPageRow[]): SweepCursor {
  const last = page[page.length - 1];
  return { createdAt: last.cursorCreatedAt, runArtifactId: last.row.runArtifactId };
}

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
 *   artifact.sweep_aborted — S3 sweep phase stopped at its time limit
 *
 * See: meta/docs/superpowers/specs/2026-05-08-artifact-storage-design.md §6.4, §9
 */
@Injectable()
export class RunArtifactService {
  private readonly logger = new Logger(RunArtifactService.name);

  /** Fields so that a spec can shorten them. */
  private s3SweepTimeLimitMs = S3_SWEEP_TIME_LIMIT_MS;
  private s3SweepTurnMs = S3_SWEEP_TURN_MS;

  constructor(
    @InjectRepository(RunArtifact)
    private readonly artifactWrite: Repository<RunArtifact>,
    @InjectRepository(RunArtifact, 'read')
    private readonly artifactRead: Repository<RunArtifact>,
    @InjectRepository(FlowRun)
    private readonly flowRunWrite: Repository<FlowRun>,
    private readonly events: KFEventEmitterV2,
    private readonly signedUrl: SignedUrlService,
    private readonly settings: PlatformSettingsService,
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
    //      makes findStepTraceKey() find one for the run forever, so
    //      StepTraceFlushService permanently skips the REAL step-trace flush —
    //      a caller could suppress its own run's audit trail.
    // No legitimate runner or agent payload uses it, so reject the batch.
    if (records.some((r) => r.vertexId === RUN_SENTINEL_VERTEX_ID)) {
      throw new BadRequestException(`vertexId '${RUN_SENTINEL_VERTEX_ID}' is reserved for platform-generated run-scoped artifacts and cannot be supplied by a caller`);
    }

    await this.assertS3EndpointsAllowed(records);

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

    // runart-4: collapse WITHIN-BATCH duplicates (rows sharing one dedupeKey)
    // down to the first occurrence BEFORE the existence check below. There is
    // no unique index on (flowRunId,vertexId,checksum,filename) — it cannot
    // exist on this RANGE-partitioned table — so the existence filter only
    // knows rows ALREADY in the DB. Two identical-key records in the SAME batch
    // both survive that filter, are both save()d as distinct rows, and the emit
    // loop fires artifact.created twice for one logical artifact — breaking the
    // PATTERN-IDEMPOTENT contract. De-duping here means both the save and the
    // emit see exactly one row per key. First-wins preserves input ordering.
    const seenBatchKeys = new Set<string>();
    const dedupedRows = rows.filter((r) => {
      const key = dedupeKey(r);
      if (seenBatchKeys.has(key)) return false;
      seenBatchKeys.add(key);
      return true;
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
    let newRows = dedupedRows;
    if (dedupedRows.length > 0) {
      const existing = await this.artifactWrite.find({
        where: dedupedRows.map((r) => ({
          flowRunId: r.flowRunId as string,
          vertexId: r.vertexId as string,
          checksum: r.checksum as string,
          filename: r.filename as string,
          organizationId: orgId,
        })),
        select: { flowRunId: true, vertexId: true, checksum: true, filename: true },
      });
      const existingKeys = new Set(existing.map(dedupeKey));
      newRows = dedupedRows.filter((r) => !existingKeys.has(dedupeKey(r)));
    }

    if (newRows.length > 0) {
      await this.artifactWrite.save(newRows as RunArtifact[]);
    }

    // Re-read rows to get stable PKs (upsert may return GeneratedValues in
    // non-deterministic order for large batches; re-query is authoritative).
    // Keyed off the de-duped set — one where-clause per unique dedupeKey.
    const saved = await this.artifactWrite.find({
      where: dedupedRows.map((r) => ({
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

    // Callers pair their placeholders with this response by index, so return one
    // row per request record, in request order. The re-read has no order, holds
    // one row for two records that share a key, and may hold two for one key
    // (the residual race above). (svc-005-02, svc-006-07)
    const savedByKey = new Map<string, RunArtifact>();
    for (const artifact of saved) {
      const key = dedupeKey(artifact);
      if (!savedByKey.has(key)) savedByKey.set(key, artifact);
    }
    return rows.map((r) => savedByKey.get(dedupeKey(r))).filter((r) => r !== undefined);
  }

  /**
   * `destinationRef` is free-form JSON from the runner or a tenant's own agent,
   * and svc later sends DeleteObject to its `endpoint`. Refuse one that points
   * at a private, loopback or metadata address. SignedUrlService checks again
   * before it connects.
   *
   * A name that cannot be resolved right now is stored: the bytes are already in
   * S3, this row is the only pointer to them, and the runner does not send the
   * record a second time. (svc-006-02)
   */
  private async assertS3EndpointsAllowed(records: CreateRunArtifactDTO[]): Promise<void> {
    const endpoints = new Set<unknown>(records.filter((r) => r.destinationKind === DestinationKindENUM.S3).map((r) => (r.destinationRef as { endpoint?: unknown } | undefined)?.endpoint ?? undefined));
    for (const endpoint of endpoints) {
      if (endpoint === undefined) continue;
      if (typeof endpoint !== 'string') throw new BadRequestException('destinationRef.endpoint must be a string');
      // Local S3 stand-ins (LocalStack, MinIO) are fine on a developer's machine.
      if (!endpoint || !isDeployedEnv()) continue;
      const target = await classifyPublicUrl(endpoint);
      if (target === 'blocked') {
        throw new BadRequestException({ code: CONNECTOR_HOST_NOT_ALLOWED, message: 'destinationRef.endpoint must be a public http(s) URL' });
      }
      if (target !== 'public') this.logger.warn('createBatch: an S3 endpoint could not be resolved; stored, to be checked before each use');
    }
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
    let outcome: Awaited<ReturnType<SignedUrlService['deleteObject']>>;
    try {
      // 'deleted' | 'not_found' both mean the bytes are gone (or never were).
      outcome = await this.signedUrl.deleteObject(orgId, row);
    } catch (err) {
      // A thrown error (5xx, AccessDenied, network) means the object may well
      // still be there. Leave the row in place — same semantics as the sweep —
      // and surface a 502 so the caller knows nothing was removed and can retry.
      this.logger.error(`S3 DeleteObject failed for artifact ${runArtifactId}: ${(err as Error).message} — leaving the metadata row in place`);
      throw new BadGatewayException(`Could not delete artifact ${runArtifactId} from S3; the artifact was left in place. Retry, or contact support if this persists.`);
    }

    if (outcome === 'creds_failed' || outcome === 'incomplete_ref') {
      // Vault down or locked, or a broken secret. The object is most likely still
      // there and a retry can reach it once that is fixed, so the row stays.
      this.logger.error(`Could not resolve S3 creds to delete artifact ${runArtifactId} — leaving the metadata row in place`);
      throw new ServiceUnavailableException("The credentials of this artifact's S3 connector could not be read, so nothing was deleted. Check the connector, then retry.");
    }

    if (outcome === 'connector_gone') {
      // DELIBERATE CARVE-OUT, and the one place this endpoint diverges from the
      // sweep (which leaves such rows alone): the connector instance that owned
      // the bucket is deleted, so NO retry of this endpoint can ever reach the
      // object. Keeping the row would make the artifact permanently undeletable
      // from the UI. We drop the metadata and accept the orphan — the bytes are
      // in the customer's own bucket and remain theirs to remove.
      this.logger.warn(`S3 connector of artifact ${runArtifactId} is gone — deleting the metadata row only (no retry can reach the object)`);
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
   * SVC-PERF-001: BOTH phases page via a strictly-advancing (createdAt,
   * runArtifactId) keyset cursor rather than re-issuing the identical
   * `take 500 ORDER BY createdAt` query. Re-querying the same page would return
   * the SAME 500 rows forever when a full batch persistently fails (dead S3
   * creds, or — on the passive side — replica lag that has not yet caught up
   * with the writer's deletes). A row leaves the result set only when the
   * cursor advances past it, so every page is genuinely new and both loops
   * terminate regardless of replica lag.
   *
   * Wasted work is bounded for each organization, never by giving up on everybody:
   * a row that failed waits (`sweepRetryAt`), and so do all rows of a destination
   * that is not there. The organizations take turns of S3_SWEEP_TURN_MS, and
   * S3_SWEEP_TIME_LIMIT_MS bounds the whole. (svc-902-01, svc-936-03)
   *
   * CROSS-ORG BY DESIGN: this is platform maintenance running under a leader
   * lock on a cron, not a request. Every query across organizations therefore carries the
   * `@cross-org:` marker that opts it out of the MissingOrgFilter guard (see
   * `assist/guards/missing-org-filter.guard.ts`); `run_artifacts` is a
   * tenant-scoped table, so WITHOUT that marker the guard throws on the very
   * first SELECT in any non-production environment, the scheduler swallows it,
   * and the whole sweep silently no-ops. The per-row DELETEs need no marker —
   * they carry the row's own organizationId, which is both a real org
   * predicate and a defence-in-depth check that we delete what we read.
   */
  async sweepExpired(): Promise<{ deletedCount: number; s3SweepAborted: boolean }> {
    const now = new Date();
    let deletedCount = 0;

    await this.letOldStepTracesExpire();

    // Sweep S3 rows — paginate until fully drained so the daily cron clears ALL
    // expired rows rather than silently stopping at a fixed cap.
    //
    // Deliberate replica read: we read from the read replica then delete via
    // the writer. A small lag window means a row that expired in the last few
    // seconds may be missed until the next cron tick — acceptable for a daily
    // sweep. The important invariant is that we never delete without the S3
    // object removal step, which this loop preserves.
    let s3SweepAborted = false;
    const deadline = Date.now() + this.s3SweepTimeLimitMs;
    // SVC-PERF-004: one cache for the ENTIRE sweep, since the rows of an org are
    // likely to keep hitting the same connector instances.
    const credsCache: S3CredsCache = new Map();
    let round: S3SweepTurnState[] = (await this.organizationsToSweep(now)).map((organizationId) => ({ organizationId, cursor: null, noAnswers: new Map<string, number>(), waiting: new Set<string>() }));
    while (round.length > 0 && !s3SweepAborted) {
      const next: S3SweepTurnState[] = [];
      for (const org of round) {
        if (Date.now() >= deadline) {
          s3SweepAborted = true;
          break;
        }
        const turn = await this.sweepOrganization(org, now, Math.min(deadline, Date.now() + this.s3SweepTurnMs), credsCache);
        deletedCount += turn.deletedCount;
        if (!turn.done) next.push(org);
      }
      round = next;
    }
    if (s3SweepAborted) {
      this.logger.error(`sweep: S3 phase stopped at its time limit with ${deletedCount} row(s) deleted; the next scheduled sweep goes on with the rest.`);
      this.events.emit('artifact.sweep_aborted', { reason: 'time_limit', deletedCount });
    }

    // Sweep SFTP + LOCAL_FS rows past the passive metadata retention window.
    //
    // This phase needs the same keyset cursor as the S3 phase, for a different
    // reason. Its rows are always deleted, so the previous "re-fetch page 1
    // until it comes back short" loop looked safe — but the fetch reads the
    // REPLICA while the deletes go to the WRITER. Until replication catches up,
    // the identical query returns the identical rows, so the loop re-deleted
    // (no-op) and re-emitted artifact.expired for the same rows, spinning until
    // the 4h leader lock expired. The cursor makes progress independent of
    // replication: each page starts strictly after the previous page's last
    // row whether or not the deletes are visible yet.
    const passiveDays = this.passiveRetentionDays();
    const passiveCutoff = new Date(now.getTime() - passiveDays * 24 * 60 * 60 * 1000);
    const PASSIVE_BATCH = 500;

    for (const kind of [DestinationKindENUM.SFTP, DestinationKindENUM.LOCAL_FS]) {
      let passivePageLength: number;
      // Per-kind cursor: each kind is its own ordered scan.
      let passiveCursor: SweepCursor | null = null;
      do {
        const passivePage = await this.fetchSweepPage({
          kind,
          agePredicate: { sql: 'a."createdAt" < :passiveCutoff', params: { passiveCutoff } },
          cursor: passiveCursor,
          take: PASSIVE_BATCH,
        });
        passivePageLength = passivePage.length;

        for (const { row: artifact } of passivePage) {
          await this.artifactWrite.delete({ runArtifactId: artifact.runArtifactId, organizationId: artifact.organizationId });
          this.events.emit('artifact.expired', {
            runArtifactId: artifact.runArtifactId,
            organizationId: artifact.organizationId,
            destinationKind: kind,
          });
          deletedCount++;
        }

        if (passivePage.length > 0) {
          passiveCursor = cursorFromPage(passivePage);
        }
      } while (passivePageLength === PASSIVE_BATCH);
    }

    return { deletedCount, s3SweepAborted };
  }

  /** The step traces of an older svc have no expiry, so nothing would ever delete them. (svc-945-01) */
  private async letOldStepTracesExpire(): Promise<void> {
    await this.artifactWrite.query(
      `/* ${SWEEP_CROSS_ORG_COMMENT} */ UPDATE "run_artifacts" SET "expiresAt" = "createdAt" + $1 * interval '1 day'
       WHERE "expiresAt" IS NULL AND "destinationKind" = 'S3' AND "destinationRef"->>'connectorInstanceId' = $2`,
      [await vertexPayloadRetentionDays(this.settings), PLATFORM_S3_SENTINEL],
    );
  }

  /** Every org with an S3 row that is due, in random order, so that none is always the last when the time does not do for all. */
  private async organizationsToSweep(now: Date): Promise<string[]> {
    const rows = await this.artifactRead
      .createQueryBuilder('a')
      .comment(SWEEP_CROSS_ORG_COMMENT)
      .select('a."organizationId"', 'organizationId')
      .where('a."destinationKind" = :kind', { kind: DestinationKindENUM.S3 })
      .andWhere(S3_ROW_IS_DUE, { expiredBefore: now })
      .groupBy('a."organizationId"')
      .orderBy('RANDOM()')
      .getRawMany<{ organizationId: string }>();
    return rows.map((r) => r.organizationId);
  }

  /** One turn: goes on where the last one of this org ended, until `turnEnds`, but with one row at least. */
  private async sweepOrganization(org: S3SweepTurnState, now: Date, turnEnds: number, credsCache: S3CredsCache): Promise<{ deletedCount: number; done: boolean }> {
    const S3_BATCH = 500;
    let deletedCount = 0;
    for (;;) {
      const page = await this.fetchSweepPage({ kind: DestinationKindENUM.S3, agePredicate: { sql: S3_ROW_IS_DUE, params: { expiredBefore: now } }, organizationId: org.organizationId, cursor: org.cursor, take: S3_BATCH });
      for (const [i, { row, cursorCreatedAt }] of page.entries()) {
        if (await this.sweepS3Row(row, org, credsCache)) deletedCount++;
        org.cursor = { createdAt: cursorCreatedAt, runArtifactId: row.runArtifactId };
        const last = i === page.length - 1 && page.length < S3_BATCH;
        if (!last && Date.now() >= turnEnds) return { deletedCount, done: false };
      }
      if (page.length < S3_BATCH) return { deletedCount, done: true };
    }
  }

  /** Deletes the object and then the row. If that fails, the row waits, or its whole destination. */
  private async sweepS3Row(artifact: RunArtifact, org: S3SweepTurnState, credsCache: S3CredsCache): Promise<boolean> {
    const { runArtifactId, organizationId } = artifact;
    const { connectorInstanceId, endpoint, bucket } = (artifact.destinationRef ?? {}) as S3SweepDestination;
    const destination = JSON.stringify([connectorInstanceId, endpoint, bucket]);
    if (org.waiting.has(destination)) {
      this.events.emit('artifact.sweep_failed', { runArtifactId, organizationId, reason: 'delete_error', error: 'skipped, this S3 destination failed earlier in this sweep' });
      return false;
    }

    let reason: S3ResolutionFailure | 'delete_error' | undefined;
    let error: Error | undefined;
    try {
      const result = await this.signedUrl.deleteObject(organizationId, artifact, credsCache);
      if (result !== 'deleted' && result !== 'not_found') reason = result;
    } catch (err) {
      reason = 'delete_error';
      error = err as Error;
    }

    const noAnswer = error !== undefined && !isAnswerOfS3(error);
    const noAnswers = noAnswer ? (org.noAnswers.get(destination) ?? 0) + 1 : 0;
    org.noAnswers.set(destination, noAnswers);

    if (!reason) {
      // deleted or not_found — both mean the bytes are gone (or never were)
      await this.artifactWrite.delete({ runArtifactId, organizationId });
      this.events.emit('artifact.expired', { runArtifactId, organizationId, destinationKind: DestinationKindENUM.S3 });
      return true;
    }

    this.logger.warn(`sweep: ${reason} for artifact ${runArtifactId}${error ? `: ${error.message}` : ''} — leaving row in place`);
    this.events.emit('artifact.sweep_failed', { runArtifactId, organizationId, reason, ...(error ? { error: error.message } : {}) });
    await this.letSweepRowWait(artifact);
    if (reason === 'creds_failed' || reason === 'connector_gone' || noAnswers >= MAX_NO_ANSWERS_IN_A_ROW) {
      org.waiting.add(destination);
      await this.letSweepDestinationWait(organizationId, { connectorInstanceId, endpoint, bucket });
    }
    return false;
  }

  /** One more failure of this row: it waits, twice as long as the last time. */
  private async letSweepRowWait(artifact: RunArtifact): Promise<void> {
    await this.artifactWrite.query(
      `UPDATE "run_artifacts" SET "sweepAttempts" = "sweepAttempts" + 1, "sweepRetryAt" = now() + $3 * interval '1 millisecond' * power(2, LEAST("sweepAttempts", $4::int))
       WHERE "runArtifactId" = $1 AND "organizationId" = $2`,
      [artifact.runArtifactId, artifact.organizationId, SWEEP_RETRY_MS, MAX_SWEEP_RETRY_DOUBLINGS],
    );
  }

  /**
   * The rows that were not tried wait too, those that expire meanwhile included. It is
   * no failure of theirs, so their time is not doubled: when the destination is due
   * again, they come before the rows that did fail.
   */
  private async letSweepDestinationWait(organizationId: string, { connectorInstanceId, endpoint, bucket }: S3SweepDestination): Promise<void> {
    await this.artifactWrite.query(
      `UPDATE "run_artifacts" SET "sweepRetryAt" = now() + $5 * interval '1 millisecond'
       WHERE "organizationId" = $1 AND "destinationKind" = 'S3' AND "expiresAt" < now() + $5 * interval '1 millisecond'
         AND "destinationRef"->>'connectorInstanceId' IS NOT DISTINCT FROM $2::text AND "destinationRef"->>'endpoint' IS NOT DISTINCT FROM $3::text AND "destinationRef"->>'bucket' IS NOT DISTINCT FROM $4::text
         AND ("sweepRetryAt" IS NULL OR "sweepRetryAt" < now())`,
      [organizationId, connectorInstanceId ?? null, endpoint ?? null, bucket ?? null, SWEEP_RETRY_MS],
    );
  }

  /**
   * Fetch one keyset page of sweep candidates for a destination kind.
   *
   * Query-builder rather than `find()` for two reasons:
   *
   *  1. It is the only way to attach the `@cross-org:` comment that opts the
   *     query out of the MissingOrgFilter guard. `run_artifacts` is
   *     tenant-scoped and this query has no organizationId predicate by design,
   *     so without the marker the guard throws before a single row is read.
   *
   *  2. The cursor tie-break has to be a real SQL row comparison. The previous
   *     `MoreThan(cursor.createdAt)` OR `createdAt = cursor.createdAt AND
   *     runArtifactId > …` form could not work: `createdAt` is `timestamptz`
   *     (microsecond precision) but round-trips through a JS `Date`, which is
   *     millisecond-precision — so the value sent back was almost never equal
   *     to any stored row, the equality arm never matched, and `MoreThan` on
   *     the truncated millisecond re-matched every row in the same millisecond
   *     group. Rows written by one `createBatch()` share a `createdAt` to the
   *     millisecond, so that group could be re-fetched indefinitely. Here the
   *     cursor value is carried as the DB's own `::text` rendering and compared
   *     as `(createdAt, runArtifactId) > (:ts::timestamptz, :id::uuid)`, so no
   *     precision is lost and the tie-break actually fires.
   */
  private async fetchSweepPage(args: { kind: DestinationKindENUM; agePredicate: { sql: string; params: Record<string, unknown> }; organizationId?: string; cursor: SweepCursor | null; take: number }): Promise<SweepPageRow[]> {
    const qb = this.artifactRead
      .createQueryBuilder('a')
      .comment(SWEEP_CROSS_ORG_COMMENT)
      // Exact, driver-independent cursor value for the NEXT page (see above).
      .addSelect('a."createdAt"::text', SWEEP_CURSOR_ALIAS)
      .where('a."destinationKind" = :kind', { kind: args.kind })
      .andWhere(args.agePredicate.sql, args.agePredicate.params)
      .orderBy('a."createdAt"', 'ASC')
      .addOrderBy('a."runArtifactId"', 'ASC')
      .limit(args.take);

    if (args.organizationId) qb.andWhere('a."organizationId" = :organizationId', { organizationId: args.organizationId });
    if (args.cursor) {
      qb.andWhere(`(a."createdAt", a."runArtifactId") > (:cursorCreatedAt::timestamptz, :cursorId::uuid)`, {
        cursorCreatedAt: args.cursor.createdAt,
        cursorId: args.cursor.runArtifactId,
      });
    }

    // No joins, so raw rows are 1:1 with entities and in the same order.
    const { entities, raw } = await qb.getRawAndEntities<Record<string, string>>();
    return entities.map((row, i) => ({ row, cursorCreatedAt: raw[i][SWEEP_CURSOR_ALIAS] }));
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
   * The key of the step trace of a run in the bucket of the platform, or null while there is none.
   * Used by StepTraceFlushService for idempotency — terminal-handler replays
   * must not create duplicate run_artifacts rows.
   *
   * Org-scoped as required (feedback_org-filter-guard-pk-lookup-anti-pattern).
   */
  async findStepTraceKey(organizationId: string, flowRunId: string): Promise<string | null> {
    const row = await this.artifactRead
      .createQueryBuilder('a')
      .select(['a.runArtifactId', 'a.organizationId', 'a.flowRunId', 'a.checksum', 'a.destinationRef'])
      .where('a.organizationId = :organizationId', { organizationId })
      .andWhere('a.flowRunId = :flowRunId', { flowRunId })
      .andWhere('a.vertexId = :vertexId', { vertexId: RUN_SENTINEL_VERTEX_ID })
      .andWhere(`a."metadataJson"->>'kind' = :kind`, { kind: STEP_TRACE_METADATA_KIND })
      .getOne();
    return row && stepTraceKeyOfRow(row);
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
    expiresAt: Date;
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
        // No connector: SignedUrlService uses the credentials of the platform.
        connectorInstanceId: PLATFORM_S3_SENTINEL,
      },
      filename: input.filename,
      mimeType: input.mimeType,
      sizeBytes: String(input.sizeBytes),
      checksum: input.checksum,
      metadataJson: input.metadataJson,
      expiresAt: input.expiresAt,
    };

    // svc-30-F3: the findStepTraceKey check-then-act in StepTraceFlushService is not
    // atomic across replicas.  A concurrent re-process of the same run-finished event
    // (e.g. a startup-reconciler retry after a pod crash) can pass the findStepTraceKey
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
   *    uses (`findStepTraceKey`). A run has at most one step trace, and its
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

  /**
   * runart-2: FAIL-CLOSED on a malformed retention value.
   *
   * This value feeds a DESTRUCTIVE delete sweep (SFTP/LOCAL_FS passive-metadata
   * pruning in {@link sweepExpired}). The previous `Number()` + silent fallback
   * failed OPEN: a typo like `"30 days"` → `NaN` → silently 365, keeping passive
   * metadata far longer than the operator intended (a retention/compliance
   * miss). We reuse `requirePosIntEnv` — the same fail-closed helper that guards
   * the lock/statement timeouts above — so a present-but-malformed value THROWS
   * rather than being quietly ignored. An ABSENT value still falls back to the
   * 365-day default (a deliberate default, not a typo).
   *
   * Timing note: kept as a per-sweep METHOD (evaluated at sweep time) rather
   * than a module-level const. The lock timeouts are module-level because they
   * are boot-time constants; this is read once per cron sweep, and keeping it a
   * method lets the sweep — the destructive operation itself — refuse to run on
   * bad config, and keeps the value test-controllable via `process.env` at call
   * time (a module-level const would read env at import and crash every spec
   * that imports this file if the value were ever malformed).
   */
  private passiveRetentionDays(): number {
    return requirePosIntEnv('ARTIFACT_PASSIVE_METADATA_RETENTION_DAYS', process.env['ARTIFACT_PASSIVE_METADATA_RETENTION_DAYS'], DEFAULT_PASSIVE_RETENTION_DAYS);
  }
}
