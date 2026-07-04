import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { FlowRun, RunTriggerENUM } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { RerunRunRequestDTO } from '../dto/rerunRun.dto.js';
import { RunsEnqueueService } from './runsEnqueue.service.js';
import { PayloadOffloadService } from '../../payloadOffload/services/payloadOffload.service.js';

@Injectable()
export class RunsRerunService {
  constructor(
    @InjectRepository(FlowRun, 'read')
    private readonly runsReadRepo: Repository<FlowRun>,
    private readonly enqueue: RunsEnqueueService,
    private readonly payloadOffload: PayloadOffloadService,
  ) {}

  async rerun(organizationId: string, flowRunId: string, body: RerunRunRequestDTO, actorUserId?: string): Promise<FlowRun> {
    const original = await this.runsReadRepo.findOne({
      where: { flowRunId, organizationId },
    });
    if (!original) {
      throw new NotFoundException(`FlowRun not found: ${flowRunId}`);
    }

    // SVC-BUG-015: when the original run's inputs were offloaded to S3, original.inputs
    // is a `{ $ref, sizeBytes }` marker. Rehydrate it before re-enqueue so a callable
    // flow's interface validation sees the real inputs instead of the marker (which would
    // otherwise fail with a spurious 422 FLOW_INPUT_VALIDATION_FAILED).
    const inputs = body.inputs ?? (await this.payloadOffload.rehydrate(organizationId, original.inputs));

    return this.enqueue.enqueue({
      organizationId,
      flowId: original.flowId,
      actorUserId,
      inputs,
      triggeredBy: RunTriggerENUM.MANUAL_RERUN,
      triggerId: null,
      parentFlowRunId: original.flowRunId,
    });
  }
}
