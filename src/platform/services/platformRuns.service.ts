import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Flow, FlowRun, Organization } from '@kineticflux/shared-dto';
import { RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import { PlatformFailedRunsListDTO, PlatformFailedRunRowDTO } from '../dto/platformRuns.dto.js';
import { PlatformRunDetailDTO } from '../dto/platformRunDetail.dto.js';

type Window = '24h' | '7d' | '30d';

// Parameterized via a lookup table — the values come from a controlled map so
// there is no user-supplied interpolation risk. The INTERVAL keyword does not
// accept bind params in Postgres DDL, so this is the safe pattern.
const INTERVAL: Record<Window, string> = { '24h': '24 hours', '7d': '7 days', '30d': '30 days' };

export interface ListFailedRunsInput {
  limit: number;
  cursor: string | null;
  window: Window;
  organizationId?: string;
}

// ── Pagination cursor helpers ────────────────────────────────────────────────

interface RunsPaginationCursor {
  /** ISO 8601 timestamp */
  t: string;
  /** flowRunId tiebreaker */
  i: string;
}

function isRunsPaginationCursor(v: unknown): v is RunsPaginationCursor {
  return typeof v === 'object' && v !== null && typeof (v as Record<string, unknown>).t === 'string' && typeof (v as Record<string, unknown>).i === 'string';
}

function encodeRunsCursor(startedAt: Date, flowRunId: string): string {
  return Buffer.from(JSON.stringify({ t: startedAt.toISOString(), i: flowRunId })).toString('base64url');
}

function decodeRunsCursor(cursor: string): RunsPaginationCursor | null {
  try {
    const obj: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    return isRunsPaginationCursor(obj) ? obj : null;
  } catch {
    return null;
  }
}

type RawRunRow = Omit<PlatformFailedRunRowDTO, 'startedAt' | 'finishedAt' | 'error'> & {
  // SVC-BUG-214: null for a run that FAILED before a worker claimed it.
  startedAt: Date | null;
  finishedAt: Date | null;
  error: Record<string, unknown> | null;
  // Effective sort/window key = COALESCE(startedAt, enqueuedAt); always set
  // (enqueuedAt is NOT NULL) so it is safe to sort/keyset-paginate on.
  sortAt: Date;
};

type RawDetailRow = {
  flowRunId: string;
  organizationId: string;
  organizationName: string;
  externalOrgId: string | null;
  flowId: string;
  flowName: string;
  flowVersionId: string | null;
  status: RunStatusENUM;
  triggeredBy: RunTriggerENUM;
  enqueuedAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
  attempt: number;
  maxRetries: number;
  totalCostMicros: string;
  unpricedCallCount: number;
  error: Record<string, unknown> | null;
};

@Injectable()
export class PlatformRunsService {
  constructor(@InjectRepository(FlowRun, 'read') private readonly runs: Repository<FlowRun>) {}

  async listFailedRuns(input: ListFailedRunsInput): Promise<PlatformFailedRunsListDTO> {
    // SVC-BUG-214: startedAt is NULL until a worker claims the run, so a bare
    // `startedAt >= NOW()-INTERVAL` predicate (and an ORDER BY startedAt) is
    // NULL-hostile and drops every run that FAILED before being claimed
    // (e.g. stale-QUEUED reconciliation). COALESCE(startedAt, enqueuedAt) is
    // the effective "when did this run last matter" timestamp — always set,
    // since enqueuedAt is NOT NULL.
    //
    // SVC-PERF-057: flow_runs is PARTITION BY RANGE(enqueuedAt); a COALESCE
    // expression is opaque to Postgres's partition pruning, so the extra
    // `r.enqueuedAt >= NOW() - INTERVAL` predicate restores it. Safe to reuse
    // the same interval — runsReconciler auto-fails any run stuck QUEUED past
    // STALE_QUEUED_THRESHOLD_MS (10 minutes), so enqueuedAt and the COALESCE
    // value are never more than ~10 minutes apart, negligible against the
    // smallest window (24h).
    const qb = this.runs
      .createQueryBuilder('r')
      .withDeleted() // before the joins: a run outlives its flow and its organization (svc-088-02)
      .innerJoin(Flow, 'f', 'f.flowId = r.flowId')
      .innerJoin(Organization, 'o', 'o.organizationId = r.organizationId')
      .select('r.flowRunId', 'flowRunId')
      .addSelect('r.organizationId', 'organizationId')
      .addSelect('o.name', 'organizationName')
      .addSelect('o.externalOrgId', 'externalOrgId')
      .addSelect('r.flowId', 'flowId')
      .addSelect('f.name', 'flowName')
      .addSelect(`'FAILED'`, 'status')
      .addSelect('r.startedAt', 'startedAt')
      .addSelect('r.finishedAt', 'finishedAt')
      .addSelect('r.error', 'error')
      .addSelect('COALESCE(r.startedAt, r.enqueuedAt)', 'sortAt')
      .where(`r.status = 'FAILED'`)
      .andWhere('r.standardFields.deletedDate IS NULL')
      .andWhere(`COALESCE(r.startedAt, r.enqueuedAt) >= NOW() - INTERVAL '${INTERVAL[input.window]}'`)
      .andWhere(`r.enqueuedAt >= NOW() - INTERVAL '${INTERVAL[input.window]}'`)
      .orderBy('COALESCE(r.startedAt, r.enqueuedAt)', 'DESC')
      .addOrderBy('r.flowRunId', 'DESC')
      .limit(input.limit + 1);

    if (input.cursor) {
      // Composite (sortAt, flowRunId) keyset cursor prevents silent row
      // skipping/duplication when two rows share the same sortAt millisecond.
      const decoded = decodeRunsCursor(input.cursor);
      if (decoded) {
        qb.andWhere('(COALESCE(r.startedAt, r.enqueuedAt), r."flowRunId") < (:cAt::timestamptz, :cId)', { cAt: decoded.t, cId: decoded.i });
      }
    }
    if (input.organizationId) {
      qb.andWhere('r.organizationId = :oid', { oid: input.organizationId });
    }

    const rows = await qb.getRawMany<RawRunRow>();
    const hasMore = rows.length > input.limit;
    const pageRows = hasMore ? rows.slice(0, input.limit) : rows;
    const items: PlatformFailedRunRowDTO[] = pageRows.map((r) => ({
      flowRunId: r.flowRunId,
      organizationId: r.organizationId,
      organizationName: r.organizationName,
      externalOrgId: r.externalOrgId ?? null,
      flowId: r.flowId,
      flowName: r.flowName,
      status: 'FAILED' as const,
      startedAt: r.startedAt instanceof Date ? r.startedAt.toISOString() : r.startedAt ? new Date(r.startedAt).toISOString() : null,
      finishedAt: r.finishedAt instanceof Date ? r.finishedAt.toISOString() : r.finishedAt ? new Date(r.finishedAt).toISOString() : null,
      error: r.error
        ? {
            type: typeof r.error?.type === 'string' ? r.error.type : null,
            message: typeof r.error?.message === 'string' ? r.error.message : null,
          }
        : null,
    }));

    const last = pageRows[pageRows.length - 1];
    return {
      items,
      nextCursor: hasMore && last ? encodeRunsCursor(last.sortAt instanceof Date ? last.sortAt : new Date(last.sortAt), last.flowRunId) : null,
    };
  }

  // ── Run detail (cross-org) ───────────────────────────────────────────────

  async getRunDetail(flowRunId: string): Promise<PlatformRunDetailDTO> {
    const row = await this.runs
      .createQueryBuilder('r')
      .withDeleted() // before the joins: a run outlives its flow and its organization (svc-088-02)
      .innerJoin(Flow, 'f', 'f.flowId = r.flowId')
      .innerJoin(Organization, 'o', 'o.organizationId = r.organizationId')
      .select('r.flowRunId', 'flowRunId')
      .addSelect('r.organizationId', 'organizationId')
      .addSelect('o.name', 'organizationName')
      .addSelect('o.externalOrgId', 'externalOrgId')
      .addSelect('r.flowId', 'flowId')
      .addSelect('f.name', 'flowName')
      .addSelect('r.flowVersionId', 'flowVersionId')
      .addSelect('r.status', 'status')
      .addSelect('r.triggeredBy', 'triggeredBy')
      .addSelect('r.enqueuedAt', 'enqueuedAt')
      .addSelect('r.startedAt', 'startedAt')
      .addSelect('r.finishedAt', 'finishedAt')
      .addSelect('r.attempt', 'attempt')
      .addSelect('r.maxRetries', 'maxRetries')
      .addSelect('r.totalCostMicros', 'totalCostMicros')
      .addSelect('r.unpricedCallCount', 'unpricedCallCount')
      .addSelect('r.error', 'error')
      .where('r.flowRunId = :flowRunId', { flowRunId })
      .andWhere('r.standardFields.deletedDate IS NULL')
      .getRawOne<RawDetailRow>();

    if (!row) {
      throw new NotFoundException(`Run ${flowRunId} not found.`);
    }

    return {
      flowRunId: row.flowRunId,
      organizationId: row.organizationId,
      organizationName: row.organizationName,
      externalOrgId: row.externalOrgId ?? null,
      flowId: row.flowId,
      flowName: row.flowName,
      flowVersionId: row.flowVersionId ?? null,
      status: row.status,
      triggeredBy: row.triggeredBy,
      enqueuedAt: row.enqueuedAt instanceof Date ? row.enqueuedAt.toISOString() : new Date(row.enqueuedAt).toISOString(),
      startedAt: row.startedAt instanceof Date ? row.startedAt.toISOString() : row.startedAt ? new Date(row.startedAt).toISOString() : null,
      finishedAt: row.finishedAt instanceof Date ? row.finishedAt.toISOString() : row.finishedAt ? new Date(row.finishedAt).toISOString() : null,
      attempt: row.attempt,
      maxRetries: row.maxRetries,
      totalCostMicros: row.totalCostMicros,
      unpricedCallCount: row.unpricedCallCount,
      error: row.error
        ? {
            type: typeof row.error.type === 'string' ? row.error.type : null,
            message: typeof row.error.message === 'string' ? row.error.message : null,
          }
        : null,
    };
  }
}
