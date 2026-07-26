import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import type { QueryDeepPartialEntity } from 'typeorm';
import { FlowRun } from '@kineticflux/shared-dto';
import type { DroppedLlmUsageWireDTO } from '@kineticflux/shared-dto/runs/runEvent.dto';
import type { DroppedLlmUsageRecordDTO, DroppedLlmUsageAggregateRowDTO } from '@kineticflux/shared-dto/runs/droppedLlmUsage.dto';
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
} as const;

/**
 * Fields token-svc's admin-usage endpoint requires before it can price and
 * dedup a submission. An empty `model`/`llm` makes `resolvePriceAt` throw
 * (surfacing as a confusing upstream 400 at the end of a replay round-trip),
 * and a missing `idempotencyKey` would bypass dedup entirely — replaying such
 * a body is how the same tokens get billed twice.
 */
const REPLAY_REQUIRED_BODY_FIELDS = ['orgId', 'llm', 'model', 'occurredAt', 'idempotencyKey'] as const;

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
    const inserted = (res.raw as unknown[]).length > 0;
    if (inserted) {
      this.logger.warn(`metering-record-rejected org=${input.organizationId} run=${input.flowRunId} reason=${input.reason}`);
      this.events.emit('metering.record_dropped', {
        organizationId: input.organizationId,
        flowRunId: input.flowRunId,
        source: DroppedUsageSourceENUM.TOKEN_SVC_REJECT,
        reason: input.reason,
        count: 1,
      });
    }
    return inserted;
  }

  /**
   * Platform-admin replay: re-submit a TOKEN_SVC_REJECT record to token-svc after
   * the catalog is fixed. On success, stamp resolvedAt + the resulting usage event
   * id and emit metering.record_replayed. Reads/writes run under withPlatformContext
   * (cross-org platform surface — the record is looked up by PK, no org predicate).
   */
  async replayRejection(id: string): Promise<{ resolved: true; usageEventId: string }> {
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
    const missing = REPLAY_REQUIRED_BODY_FIELDS.filter((f) => {
      const v = body[f];
      return typeof v !== 'string' || v.length === 0;
    });
    if (missing.length > 0) {
      throw new UnprocessableEntityException(
        `record ${id} is not replayable as-is: its stored submission body is missing ${missing.join(', ')} (reason=${record.reason}). ` +
          `Rows traced as '${DROPPED_USAGE_REASON.RETRY_AGE_OUT_UNREPLAYABLE}' aggregate several billable calls and carry no single provider/model — ` +
          `re-bill them by submitting the run's per-record usage to token-svc directly, not by replaying this row.`,
      );
    }

    const resp = await this.tokenSvc.recordUsageAdmin(record.submissionBody as never);

    await withPlatformContext({ actorUserId: '__dropped_usage_replay__', actorRole: 'PLATFORM_ADMIN' }, () => this.repo.update({ id }, { resolvedAt: new Date(), resolvedUsageEventId: resp.id }));
    this.events.emit('metering.record_replayed', { id, organizationId: record.organizationId, usageEventId: resp.id });
    return { resolved: true, usageEventId: resp.id };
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
