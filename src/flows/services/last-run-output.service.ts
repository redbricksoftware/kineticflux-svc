import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { FlowRun, FlowRunVertexResult, LastRunVertexOutputDTO, RunStatusENUM } from '@kineticflux/shared-dto';

@Injectable()
export class LastRunOutputService {
  constructor(
    @InjectRepository(FlowRun, 'read')
    private readonly readRuns: Repository<FlowRun>,
    @InjectRepository(FlowRunVertexResult, 'read')
    private readonly readResults: Repository<FlowRunVertexResult>,
  ) {}

  async getLastRunOutput(orgId: string, flowId: string, vertexId: string): Promise<LastRunVertexOutputDTO> {
    // Find the most recent SUCCEEDED run for this flow in this org
    const run = await this.readRuns.findOne({
      where: { organizationId: orgId, flowId, status: RunStatusENUM.SUCCEEDED },
      order: { finishedAt: 'DESC' },
      select: { flowRunId: true, finishedAt: true },
    });

    if (!run) {
      return { outputJson: null, runId: null, runEndedAt: null };
    }

    // outputPayload has select:false on the entity — must use QueryBuilder with explicit .select()
    const result = await this.readResults
      .createQueryBuilder('vr')
      .select(['vr.flowRunVertexResultId', 'vr.outputPayload'])
      .where('vr.flowRunId = :flowRunId', { flowRunId: run.flowRunId })
      .andWhere('vr.vertexId = :vertexId', { vertexId })
      .andWhere('vr.organizationId = :orgId', { orgId })
      .getOne();

    if (!result) {
      return { outputJson: null, runId: run.flowRunId, runEndedAt: run.finishedAt?.toISOString() ?? null };
    }

    return {
      outputJson: result.outputPayload ?? null,
      runId: run.flowRunId,
      runEndedAt: run.finishedAt?.toISOString() ?? null,
    };
  }
}
