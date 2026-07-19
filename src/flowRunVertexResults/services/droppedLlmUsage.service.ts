import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { FlowRun } from '@kineticflux/shared-dto';
import type { DroppedLlmUsageWireDTO } from '@kineticflux/shared-dto/runs/runEvent.dto';
import type { DroppedLlmUsageRecordDTO, DroppedLlmUsageAggregateRowDTO } from '@kineticflux/shared-dto/runs/droppedLlmUsage.dto';
import { DroppedLlmUsageRecord } from '../entities/droppedLlmUsageRecord.entity.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { withPlatformContext } from '../../platform/helpers/withPlatformContext.js';

@Injectable()
export class DroppedLlmUsageService {
  private readonly logger = new Logger(DroppedLlmUsageService.name);

  constructor(
    @InjectRepository(DroppedLlmUsageRecord) private readonly repo: Repository<DroppedLlmUsageRecord>,
    @InjectRepository(DroppedLlmUsageRecord, 'read') private readonly readRepo: Repository<DroppedLlmUsageRecord>,
    @InjectRepository(FlowRun, 'read') private readonly readRuns: Repository<FlowRun>,
    private readonly events: KFEventEmitterV2,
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

  /** Read-replica: dropped records for one run, org-scoped (404 if run not in org). */
  async findByRunId(organizationId: string, flowRunId: string): Promise<DroppedLlmUsageRecordDTO[]> {
    const owns = await this.readRuns.findOne({ where: { flowRunId, organizationId }, select: { flowRunId: true } });
    if (!owns) throw new NotFoundException('flow run not found');
    const rows = await this.readRepo.find({ where: { flowRunId, organizationId }, order: { occurredAt: 'ASC' } });
    return rows.map(toRecordDTO);
  }

  /** Read-replica: cross-org aggregate for the platform-admin view. */
  async aggregate(from: Date, to: Date, organizationId?: string): Promise<DroppedLlmUsageAggregateRowDTO[]> {
    const qb = this.readRepo
      .createQueryBuilder('d')
      .leftJoin(FlowRun, 'fr', 'fr.flowRunId = d.flowRunId')
      .select('d.organizationId', 'organizationId')
      .addSelect('fr.flowId', 'flowId')
      .addSelect('d.componentType', 'componentType')
      .addSelect('COUNT(*)', 'droppedCount')
      .addSelect('COALESCE(SUM(d.inputTokens),0)', 'totalInputTokens')
      .addSelect('COALESCE(SUM(d.outputTokens),0)', 'totalOutputTokens')
      .addSelect('MIN(d.occurredAt)', 'firstOccurredAt')
      .addSelect('MAX(d.occurredAt)', 'lastOccurredAt')
      .where('d.occurredAt >= :from AND d.occurredAt <= :to', { from, to })
      .groupBy('d.organizationId')
      .addGroupBy('fr.flowId')
      .addGroupBy('d.componentType')
      .orderBy('"droppedCount"', 'DESC');
    if (organizationId) qb.andWhere('d.organizationId = :organizationId', { organizationId });
    // Cross-org path (organizationId omitted) has no organizationId predicate
    // on the joined tenant-scoped FlowRun table by design — this IS the
    // platform-admin rollup. withPlatformContext exempts it from the dev/CI
    // missing-org-filter guard, mirroring costUsageSnapshot.service.ts.
    const raw = await withPlatformContext({ actorUserId: '__dropped_usage_rollup__', actorRole: 'PLATFORM_ADMIN' }, () => qb.getRawMany<Record<string, string>>());
    return raw.map((r) => ({
      organizationId: r.organizationId,
      flowId: r.flowId ?? null,
      componentType: r.componentType,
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
