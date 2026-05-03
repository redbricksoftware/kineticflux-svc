import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { FlowRun, RunStatusENUM } from '@integrationbuilder/shared-dto';
import { Repository } from 'typeorm';
import { ListRunsQueryDTO } from '../dto/listRuns.dto';

@Injectable()
export class RunsQueryService {
  constructor(
    @InjectRepository(FlowRun, 'read')
    private readonly runsReadRepo: Repository<FlowRun>,
  ) {}

  async get(organizationId: string, flowRunId: string): Promise<FlowRun> {
    const row = await this.runsReadRepo.findOne({
      where: { flowRunId, organizationId },
    });
    if (!row) throw new NotFoundException(`FlowRun not found: ${flowRunId}`);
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
}
