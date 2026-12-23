import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, LessThan, Repository } from 'typeorm';
import type { QueryDeepPartialEntity } from 'typeorm';
import { FlowRun } from '@kineticflux/shared-dto';
import type { DroppedLlmUsageWireDTO } from '@kineticflux/shared-dto/runs/runEvent.dto';
import type { DroppedLlmUsageRecordDTO, DroppedLlmUsageAggregateRowDTO } from '@kineticflux/shared-dto/runs/droppedLlmUsage.dto';
import type { UnresolvedDroppedUsagePageDTO } from '../dto/unresolvedDroppedUsage.dto.js';
import { DroppedLlmUsageRecord } from '../entities/droppedLlmUsageRecord.entity.js';
import { DroppedUsageSourceENUM } from '../enums/droppedUsageSource.enum.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { withPlatformContext } from '../../platform/helpers/withPlatformContext.js';
import { TokenSvcClientService } from '../../token-svc/services/token-svc-client.service.js';

/**
 * Reasons a TOKEN_SVC_REJECT trace row exists. Free-form `text` on the entity —
 * these constants exist so the writers (consumer ingress, retry processor, the
 * cron/belt) cannot drift apart on the spelling.
 */
export const DROPPED_USAGE_REASON = {
  /** token-svc permanently rejected the submission (e.g. uncatalogued model). */
  UPSTREAM_CATALOG_MISS: 'upstream_catalog_miss',
  /** Crossed the 24h retry window; traced + parked with a replayable body. */
  RETRY_AGE_OUT: 'retry_age_out',
  /**
   * Crossed the 24h retry window on a row that CANNOT be replayed as-is: a
   * multi-record vertex aggregates to no single provider/model, so its stored
   * body carries an empty model that token-svc's pricing lookup rejects, and
   * its tokens are a sum that overlaps the surviving per-record traces.
   * `replayRejection` refuses these — re-billing them means reconstructing the
   * per-record calls from the run's usage, not forwarding this body.
   */
  RETRY_AGE_OUT_UNREPLAYABLE: 'retry_age_out_unreplayable',
  /**
   * token-svc permanently rejected a CONNECTOR api-call submission (e.g. an
   * unknown connectorSlug → 400). Same durable-trace treatment as the LLM
   * lane's UPSTREAM_CATALOG_MISS; the separate spelling is what tells an
   * operator (and `replayRejection`) which token-svc endpoint the stored body
   * belongs to.
   */
  CONNECTOR_UPSTREAM_REJECT: 'connector_upstream_reject',
  /**
   * token-svc did not refuse it: it was away for longer than the retry queue tries. The
   * body is complete and can be replayed. The sweep may bill the same key first and then
   * settles the record.
   */
  RETRY_EXHAUSTED: 'retry_exhausted',
} as const;

/**
 * Fields token-svc's admin-usage endpoint requires before it can price and
 * dedup a submission. An empty `model`/`llm` makes `resolvePriceAt` throw
 * (surfacing as a confusing upstream 400 at the end of a replay round-trip),
 * and a missing `idempotencyKey` would bypass dedup entirely — replaying such
 * a body is how the same tokens get billed twice.
 */
const REPLAY_REQUIRED_BODY_FIELDS = ['orgId', 'llm', 'model', 'occurredAt', 'idempotencyKey'] as const;

/**
 * The same contract for `/v1/admin/connector-usage`. `statusCode` is deliberately
 * absent: it is a number, not a string, so it cannot be checked by the shared
 * non-empty-string test below, and unlike the fields listed here token-svc does
 * not need it to route or dedup the submission.
 */
const CONNECTOR_REPLAY_REQUIRED_BODY_FIELDS = ['orgId', 'connectorSlug', 'method', 'endpoint', 'occurredAt', 'idempotencyKey'] as const;

/**
 * Which token-svc endpoint a stored reject body belongs to.
 *
 * Discriminated on the BODY rather than on `reason` or a new `source` value.
 * The body is already the replay source of truth, so a body that carries a
 * connectorSlug is a connector submission no matter what wrote it — including
 * rows parked before this constant existed. Keying off `source` instead would
 * have meant a new enum member, and the partial unique index that dedups reject
 * rows is defined `WHERE "source" = 'TOKEN_SVC_REJECT'` — a new member would
 * silently fall outside it and let duplicates through, for no gain.
 */
function isConnectorSubmissionBody(body: Record<string, unknown>): boolean {
  return typeof body['connectorSlug'] === 'string' && body['connectorSlug'].length > 0;
}

/**
 * Can token-svc take the body again? Never the sum of several calls, also when all were of one model and
 * the body names it: some of them may have been billed, or have a record of their own. (svc-053-03)
 */
const isReplayable = (reason: string, body: Record<string, unknown> | null): boolean => reason !== DROPPED_USAGE_REASON.RETRY_AGE_OUT_UNREPLAYABLE && body !== null && missingForReplay(body).length === 0;

/** The fields without which token-svc cannot take the body again. */
function missingForReplay(body: Record<string, unknown>): string[] {
  const required = isConnectorSubmissionBody(body) ? CONNECTOR_REPLAY_REQUIRED_BODY_FIELDS : REPLAY_REQUIRED_BODY_FIELDS;
  return required.filter((f) => typeof body[f] !== 'string' || body[f].length === 0);
}

export interface DroppedUsageRejectionInput {
  organizationId: string;
  flowRunId: string;
  vertexId: string;
  /** The rejected usage idempotencyKey — the reject-row dedup key. */
  idempotencyKey: string;
  /** One of DROPPED_USAGE_REASON. */
  reason: string;
  /** The exact token-svc admin-usage body that was rejected (replay source of truth). */
  submissionBody: Record<string, unknown>;
}

function toInt(v: unknown): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

@Injectable()
export class DroppedLlmUsageService {
  private readonly logger = new Logger(DroppedLlmUsageService.name);

  constructor(
    @InjectRepository(DroppedLlmUsageRecord) private readonly repo: Repository<DroppedLlmUsageRecord>,
    @InjectRepository(DroppedLlmUsageRecord, 'read') private readonly readRepo: Repository<DroppedLlmUsageRecord>,
    @InjectRepository(FlowRun, 'read') private readonly readRuns: Repository<FlowRun>,
    private readonly events: KFEventEmitterV2,
    private readonly tokenSvc: TokenSvcClientService,
  ) {}

  /** Idempotent bulk insert. Returns the number of rows actually inserted. */
  async insertMany(organizationId: string, flowRunId: string, records: DroppedLlmUsageWireDTO[]): Promise<number> {
    if (records.length === 0) return 0;
    const rows = records.map((r) => ({
      organizationId,
      flowRunId,
      vertexId: r.vertexId,
      componentType: r.componentType,
      dropSeq: r.dropSeq,
      reason: r.reason,
      inputTokens: r.inputTokens,
      outputTokens: r.outputTokens,
      cacheCreationTokens: r.cacheCreationTokens ?? 0,
      cacheReadTokens: r.cacheReadTokens ?? 0,
      durationSec: r.durationSec !== undefined ? String(r.durationSec) : null,
      characterCount: r.characterCount ?? null,
      occurredAt: new Date(r.occurredAt),
    }));
    const res = await this.repo
      .createQueryBuilder()
      .insert()
      .into(DroppedLlmUsageRecord)
      .values(rows)
      .orIgnore() // ON CONFLICT DO NOTHING on uq_dropped_llm_usage_run_vertex_seq
      .execute();
    const inserted = res.identifiers.filter(Boolean).length;
    if (inserted > 0) {
      this.logger.warn(`metering-record-dropped org=${organizationId} run=${flowRunId} count=${inserted}`);
      this.events.emit('metering.record_dropped', { organizationId, flowRunId, count: inserted });
    }
    return inserted;
  }

  /**
   * Persist a durable record for a billing submission token-svc PERMANENTLY
   * rejected (e.g. an uncatalogued model → 400). Idempotent on the usage
   * idempotencyKey via the uq_dropped_llm_usage_reject_idem partial index.
   * Scalar token columns are derived from `submissionBody` so the JSONB stays the
   * single source of truth for replay. Returns true iff a NEW row was inserted.
   *
   * Hosts CONNECTOR rejections too, on the same `TOKEN_SVC_REJECT` source and
   * with no schema change: a connector body carries no token counts, so the
   * derived scalars land at 0/null, and `occurredAt` + `idempotencyKey` — the
   * only two columns the reject lane actually reads back — are present on both
   * body shapes. `reason` (CONNECTOR_UPSTREAM_REJECT) and the body's own
   * `connectorSlug` are what distinguish the lanes; see `replayRejection`.
   */
  async insertRejection(input: DroppedUsageRejectionInput): Promise<boolean> {
    const b = input.submissionBody;
    // Narrowed to the primitives a usage submission actually carries, so the
    // String() below stringifies a scalar rather than Object's default form.
    const durationSecRaw = b['durationSec'] as string | number | null | undefined;
    // Entity-typed partial; cast to QueryDeepPartialEntity at the repo boundary
    // below (TypeORM maps jsonb columns recursively and rejects the bare
    // Record<string, unknown> field type otherwise) — same pattern as
    // flowRunVertexResult.service.ts's payloadFields cast.
    const values: Partial<DroppedLlmUsageRecord> = {
      organizationId: input.organizationId,
      flowRunId: input.flowRunId,
      vertexId: input.vertexId,
      componentType: null,
      dropSeq: null,
      source: DroppedUsageSourceENUM.TOKEN_SVC_REJECT,
      reason: input.reason,
      idempotencyKey: input.idempotencyKey,
      submissionBody: b,
      inputTokens: toInt(b['inputTokens']),
      outputTokens: toInt(b['outputTokens']),
      cacheCreationTokens: toInt(b['cacheWriteTokens']),
      cacheReadTokens: toInt(b['cacheReadTokens']),
      durationSec: durationSecRaw != null ? String(durationSecRaw) : null,
      characterCount: b['characterCount'] != null ? toInt(b['characterCount']) : null,
      occurredAt: new Date(String(b['occurredAt'])),
    };
    const res = await this.repo
      .createQueryBuilder()
      .insert()
      .into(DroppedLlmUsageRecord)
      .values(values as QueryDeepPartialEntity<DroppedLlmUsageRecord>)
      .orIgnore() // ON CONFLICT DO NOTHING on uq_dropped_llm_usage_reject_idem
      .returning('id')
      .execute();
    const [record] = res.raw as Array<{ id: string }>;
    if (record) {
      this.logger.warn(`metering-record-rejected id=${record.id} org=${input.organizationId} run=${input.flowRunId} reason=${input.reason}`);
      this.events.emit('metering.record_dropped', {
        // What the replay asks for.
        id: record.id,
        organizationId: input.organizationId,
        flowRunId: input.flowRunId,
        source: DroppedUsageSourceENUM.TOKEN_SVC_REJECT,
        reason: input.reason,
        count: 1,
      });
    }
    return record !== undefined;
  }

  /**
   * Read-replica: the submissions of all organizations, or of one, that token-svc did not take
   * and that nobody settled since, newest first. (svc-053-03)
   */
  async listUnresolved(limit: number, before?: string, organizationId?: string): Promise<UnresolvedDroppedUsagePageDTO> {
    const rows = await withPlatformContext({ actorUserId: '__dropped_usage_list__', actorRole: 'PLATFORM_ADMIN' }, () =>
      this.readRepo.find({
        where: { source: DroppedUsageSourceENUM.TOKEN_SVC_REJECT, resolvedAt: IsNull(), ...(before && { id: LessThan(before) }), ...(organizationId && { organizationId }) },
        // A uuidv7, so by the time it was written.
        order: { id: 'DESC' },
        take: limit + 1,
      }),
    );
    const items = rows.slice(0, limit).map((r) => ({
      id: r.id,
      organizationId: r.organizationId,
      flowRunId: r.flowRunId,
      vertexId: r.vertexId,
      reason: r.reason,
      replayable: isReplayable(r.reason, r.submissionBody),
      missingFields: r.submissionBody ? missingForReplay(r.submissionBody) : ['submissionBody'],
      idempotencyKey: r.idempotencyKey,
      model: typeof r.submissionBody?.model === 'string' && r.submissionBody.model ? r.submissionBody.model : null,
      connectorSlug: typeof r.submissionBody?.connectorSlug === 'string' ? r.submissionBody.connectorSlug : null,
      inputTokens: r.inputTokens,
      outputTokens: r.outputTokens,
      cacheCreationTokens: r.cacheCreationTokens,
      cacheReadTokens: r.cacheReadTokens,
      occurredAt: r.occurredAt.toISOString(),
      createdAt: r.createdAt.toISOString(),
    }));
    return { items, nextCursor: rows.length > limit ? items[items.length - 1].id : null };
  }

  /** Settles the open record of a submission that was billed in another way since. */
  async resolveBilled(organizationId: string, idempotencyKey: string, usageEventId: string | null): Promise<void> {
    await this.repo.update({ organizationId, idempotencyKey, source: DroppedUsageSourceENUM.TOKEN_SVC_REJECT, resolvedAt: IsNull() }, { resolvedAt: new Date(), resolvedUsageEventId: usageEventId });
  }

  /**
   * Platform-admin replay: re-submit a TOKEN_SVC_REJECT record to token-svc after
   * the catalog is fixed. On success, stamp resolvedAt + the resulting usage event
   * id and emit metering.record_replayed. Reads/writes run under withPlatformContext
   * (cross-org platform surface — the record is looked up by PK, no org predicate).
   *
   * Handles both reject lanes. An LLM body goes back to `/v1/admin/usage`; a
   * connector body (see `isConnectorSubmissionBody`) goes back to
   * `/v1/admin/connector-usage`, which is why each has its own required-field
   * list — a connector body has no `llm`/`model` and would fail the LLM contract
   * on every field it does not carry.
   *
   * `usageEventId` is nullable because EITHER lane may accept the submission
   * without minting an event: the connector lane answers `{ skipped: true }`
   * with no id, and the LLM lane answers an explicit `id: null` — both when
   * metering is off. That still resolves the record: the submission was
   * accepted and there is nothing left to replay.
   */
  async replayRejection(id: string): Promise<{ resolved: true; usageEventId: string | null }> {
    const record = await withPlatformContext({ actorUserId: '__dropped_usage_replay__', actorRole: 'PLATFORM_ADMIN' }, () => this.repo.findOne({ where: { id } }));
    if (!record) throw new NotFoundException('dropped usage record not found');
    if (record.source !== DroppedUsageSourceENUM.TOKEN_SVC_REJECT) throw new BadRequestException('only TOKEN_SVC_REJECT records are replayable');
    if (record.resolvedAt) throw new ConflictException('record already resolved');
    if (!record.submissionBody) throw new BadRequestException('record has no stored submission body to replay');

    // ROULETTE-2B-FU(b): validate BEFORE the round-trip. The 24h age-out belt
    // traces every unbilled row for durability, including rows whose stored
    // body it could not reconstruct faithfully (a multi-record vertex has no
    // single provider/model — see DROPPED_USAGE_REASON.RETRY_AGE_OUT_UNREPLAYABLE).
    // Forwarding one of those produced a confusing upstream 400 from token-svc's
    // price lookup; fail here with the actual reason and the remedy instead.
    const body = record.submissionBody;
    const isConnector = isConnectorSubmissionBody(body);
    const missing = missingForReplay(body);
    if (!isReplayable(record.reason, body)) {
      const why = missing.length > 0 ? `is missing ${missing.join(', ')}` : 'is the sum of several calls';
      throw new UnprocessableEntityException(
        `record ${id} is not replayable as-is: its stored submission body ${why} (reason=${record.reason}). ` +
          `Rows traced as '${DROPPED_USAGE_REASON.RETRY_AGE_OUT_UNREPLAYABLE}' aggregate several billable calls, some of which may have been billed — ` +
          `re-bill them by submitting the run's per-record usage to token-svc directly, not by replaying this row.`,
      );
    }

    // Only the connector arm coalesces: its `id` is OPTIONAL (absent on
    // `{ skipped: true }`), while the LLM arm's is already `string | null`
    // because token-svc sends an explicit null there. Same outcome, different
    // wire spelling — not an oversight in either arm.
    const usageEventId = isConnector ? ((await this.tokenSvc.recordConnectorUsageAdmin(body as never)).id ?? null) : (await this.tokenSvc.recordUsageAdmin(body as never)).id;

    await withPlatformContext({ actorUserId: '__dropped_usage_replay__', actorRole: 'PLATFORM_ADMIN' }, () => this.repo.update({ id }, { resolvedAt: new Date(), resolvedUsageEventId: usageEventId }));
    this.events.emit('metering.record_replayed', { id, organizationId: record.organizationId, usageEventId });
    return { resolved: true, usageEventId };
  }

  /** Read-replica: dropped records for one run, org-scoped (404 if run not in org). */
  async findByRunId(organizationId: string, flowRunId: string): Promise<DroppedLlmUsageRecordDTO[]> {
    const owns = await this.readRuns.findOne({ where: { flowRunId, organizationId }, select: { flowRunId: true } });
    if (!owns) throw new NotFoundException('flow run not found');
    const rows = await this.readRepo.find({ where: { flowRunId, organizationId, source: DroppedUsageSourceENUM.RUNNER_DROP }, order: { occurredAt: 'ASC' } });
    return rows.map(toRecordDTO);
  }

  /** Read-replica: cross-org aggregate for the platform-admin view. */
  async aggregate(from: Date, to: Date, organizationId?: string, source?: DroppedUsageSourceENUM): Promise<DroppedLlmUsageAggregateRowDTO[]> {
    const qb = this.readRepo
      .createQueryBuilder('d')
      .leftJoin(FlowRun, 'fr', 'fr.flowRunId = d.flowRunId')
      .select('d.organizationId', 'organizationId')
      .addSelect('fr.flowId', 'flowId')
      .addSelect('d.componentType', 'componentType')
      .addSelect('d.source', 'source')
      .addSelect('COUNT(*)', 'droppedCount')
      .addSelect('COALESCE(SUM(d.inputTokens),0)', 'totalInputTokens')
      .addSelect('COALESCE(SUM(d.outputTokens),0)', 'totalOutputTokens')
      .addSelect('MIN(d.occurredAt)', 'firstOccurredAt')
      .addSelect('MAX(d.occurredAt)', 'lastOccurredAt')
      .where('d.occurredAt >= :from AND d.occurredAt <= :to', { from, to })
      .groupBy('d.organizationId')
      .addGroupBy('fr.flowId')
      .addGroupBy('d.componentType')
      .addGroupBy('d.source')
      .orderBy('"droppedCount"', 'DESC');
    if (organizationId) qb.andWhere('d.organizationId = :organizationId', { organizationId });
    if (source) qb.andWhere('d.source = :source', { source });
    // Cross-org path (organizationId omitted) has no organizationId predicate
    // on the joined tenant-scoped FlowRun table by design — this IS the
    // platform-admin rollup. withPlatformContext exempts it from the dev/CI
    // missing-org-filter guard, mirroring costUsageSnapshot.service.ts.
    const raw = await withPlatformContext({ actorUserId: '__dropped_usage_rollup__', actorRole: 'PLATFORM_ADMIN' }, () => qb.getRawMany<Record<string, string>>());
    return raw.map((r) => ({
      organizationId: r.organizationId,
      flowId: r.flowId ?? null,
      componentType: r.componentType ?? null,
      source: r.source as 'RUNNER_DROP' | 'TOKEN_SVC_REJECT',
      droppedCount: Number(r.droppedCount),
      totalInputTokens: Number(r.totalInputTokens),
      totalOutputTokens: Number(r.totalOutputTokens),
      firstOccurredAt: new Date(r.firstOccurredAt).toISOString(),
      lastOccurredAt: new Date(r.lastOccurredAt).toISOString(),
    }));
  }
}

function toRecordDTO(r: DroppedLlmUsageRecord): DroppedLlmUsageRecordDTO {
  // componentType/dropSeq are nullable on the entity (TOKEN_SVC_REJECT rows carry
  // neither), but findByRunId only ever renders RUNNER_DROP rows, which always
  // populate both. A null here means data corruption — fail loudly rather than
  // render garbage into the per-run inspector DTO.
  if (r.componentType === null || r.dropSeq === null) {
    throw new Error(`RUNNER_DROP invariant violated: dropped_llm_usage_record ${r.id} has null componentType/dropSeq`);
  }
  return {
    id: r.id,
    organizationId: r.organizationId,
    flowRunId: r.flowRunId,
    vertexId: r.vertexId,
    componentType: r.componentType,
    dropSeq: r.dropSeq,
    reason: r.reason,
    inputTokens: r.inputTokens,
    outputTokens: r.outputTokens,
    cacheCreationTokens: r.cacheCreationTokens,
    cacheReadTokens: r.cacheReadTokens,
    durationSec: r.durationSec !== null ? Number(r.durationSec) : null,
    characterCount: r.characterCount,
    occurredAt: r.occurredAt.toISOString(),
    createdAt: r.createdAt.toISOString(),
  };
}
