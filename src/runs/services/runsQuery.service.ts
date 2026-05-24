import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Flow, FlowRun, RunStatusENUM } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { ListRunsQueryDTO } from '../dto/listRuns.dto';
import { FlowFilterOptionDTO } from '../dto/flowFilterOption.dto';

@Injectable()
export class RunsQueryService {
  constructor(
    @InjectRepository(FlowRun, 'read')
    private readonly runsReadRepo: Repository<FlowRun>,
  ) {}

  async get(organizationId: string, flowRunId: string): Promise<FlowRun> {
    const row = await this.runsReadRepo.findOne({
      where: { flowRunId, organizationId },
      relations: ['flowVersion'],
    });
    if (!row) throw new NotFoundException(`FlowRun not found: ${flowRunId}`);

    if (row.flowVersion) {
      (row as any).flowVersionNumber = row.flowVersion.versionNumber;
    }

    return row;
  }

  async list(organizationId: string, q: ListRunsQueryDTO): Promise<FlowRun[]> {
    const qb = this.runsReadRepo.createQueryBuilder('run');
    qb.andWhere('run.organizationId = :orgId', { orgId: organizationId });

    if (q.flowId) {
      qb.andWhere('run.flowId = :flowId', { flowId: q.flowId });
    }
    if (q.status) {
      qb.andWhere('run.status = :status', { status: q.status });
    }
    if (q.exhausted === true && q.status === RunStatusENUM.FAILED) {
      qb.andWhere('run.attempt >= run.maxRetries');
    }
    qb.orderBy('run.enqueuedAt', 'DESC');
    qb.take(q.limit ?? 50);
    qb.skip(q.offset ?? 0);
    return qb.getMany();
  }

  /**
   * Returns distinct flows that have at least one FlowRun for the org.
   * Intentionally does NOT filter flow.deletedAt — the Logs UI needs to
   * surface deleted flows so users can find their historical runs.
   */
  async listFlowFilterOptions(organizationId: string): Promise<FlowFilterOptionDTO[]> {
    const rows = await this.runsReadRepo
      .createQueryBuilder('run')
      .innerJoin(Flow, 'flow', 'flow.flowId = run.flowId')
      .select('flow.flowId', 'flowId')
      .addSelect('flow.name', 'name')
      .addSelect('flow.deletedAt', 'deletedAt')
      .where('run.organizationId = :orgId', { orgId: organizationId })
      .groupBy('flow.flowId')
      .addGroupBy('flow.name')
      .addGroupBy('flow.deletedAt')
      .orderBy('flow.name', 'ASC')
      .getRawMany<{ flowId: string; name: string; deletedAt: Date | null }>();

    return rows.map((r) => ({
      flowId: r.flowId,
      name: r.name,
      deletedAt: r.deletedAt ? new Date(r.deletedAt) : null,
    }));
  }
}
