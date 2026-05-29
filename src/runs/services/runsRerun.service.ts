import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { FlowRun, RunTriggerENUM } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { RerunRunRequestDTO } from '../dto/rerunRun.dto.js';
import { RunsEnqueueService } from './runsEnqueue.service.js';

@Injectable()
export class RunsRerunService {
  constructor(
    @InjectRepository(FlowRun, 'read')
    private readonly runsReadRepo: Repository<FlowRun>,
    private readonly enqueue: RunsEnqueueService,
  ) {}

  async rerun(organizationId: string, flowRunId: string, body: RerunRunRequestDTO, actorUserId?: string): Promise<FlowRun> {
    const original = await this.runsReadRepo.findOne({
      where: { flowRunId, organizationId },
    });
    if (!original) {
      throw new NotFoundException(`FlowRun not found: ${flowRunId}`);
    }

    return this.enqueue.enqueue({
      organizationId,
      flowId: original.flowId,
      actorUserId,
      inputs: body.inputs ?? original.inputs,
      triggeredBy: RunTriggerENUM.MANUAL_RERUN,
      triggerId: null,
      parentFlowRunId: original.flowRunId,
    });
  }
}
