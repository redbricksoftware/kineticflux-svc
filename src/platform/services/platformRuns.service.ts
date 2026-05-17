import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Flow, FlowRun, Organization } from '@kineticflux/shared-dto';
import { PlatformFailedRunsListDTO, PlatformFailedRunRowDTO } from '../dto/platformRuns.dto';

type Window = '24h' | '7d' | '30d';
const INTERVAL: Record<Window, string> = { '24h': '24 hours', '7d': '7 days', '30d': '30 days' };

export interface ListFailedRunsInput {
  limit: number;
  cursor: string | null;
  window: Window;
  organizationId?: string;
}

type RawRunRow = Omit<PlatformFailedRunRowDTO, 'startedAt' | 'finishedAt' | 'error'> & {
  startedAt: Date;
  finishedAt: Date | null;
  error: Record<string, unknown> | null;
};

@Injectable()
export class PlatformRunsService {
  constructor(
    @InjectRepository(FlowRun, 'read') private readonly runs: Repository<FlowRun>,
  ) {}

  async listFailedRuns(input: ListFailedRunsInput): Promise<PlatformFailedRunsListDTO> {
    const qb = this.runs
      .createQueryBuilder('r')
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
      .where(`r.status = 'FAILED'`)
      .andWhere(`r.startedAt >= NOW() - INTERVAL '${INTERVAL[input.window]}'`)
      .orderBy('r.startedAt', 'DESC')
      .limit(input.limit + 1);

    if (input.cursor) {
      qb.andWhere('r.startedAt < :c', { c: new Date(input.cursor) });
    }
    if (input.organizationId) {
      qb.andWhere('r.organizationId = :oid', { oid: input.organizationId });
    }

    const rows = await qb.getRawMany<RawRunRow>();
    const hasMore = rows.length > input.limit;
    const items: PlatformFailedRunRowDTO[] = (hasMore ? rows.slice(0, input.limit) : rows).map((r) => ({
      flowRunId: r.flowRunId,
      organizationId: r.organizationId,
      organizationName: r.organizationName,
      externalOrgId: r.externalOrgId ?? null,
      flowId: r.flowId,
      flowName: r.flowName,
      status: 'FAILED' as const,
      startedAt: r.startedAt instanceof Date ? r.startedAt.toISOString() : new Date(r.startedAt).toISOString(),
      finishedAt: r.finishedAt instanceof Date ? r.finishedAt.toISOString() : r.finishedAt ? new Date(r.finishedAt).toISOString() : null,
      error: r.error
        ? {
            type:    typeof r.error?.type    === 'string' ? r.error.type    as string : null,
            message: typeof r.error?.message === 'string' ? r.error.message as string : null,
          }
        : null,
    }));

    return {
      items,
      nextCursor: hasMore ? items[items.length - 1].startedAt : null,
    };
  }
}
