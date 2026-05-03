import { InjectQueue } from '@nestjs/bullmq';
import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  Flow,
  FlowRun,
  Organization,
  RunPriorityTierENUM,
  RunStatusENUM,
  RunTriggerENUM,
} from '@integrationbuilder/shared-dto';
import { Queue } from 'bullmq';
import { Repository } from 'typeorm';
import { IBEventEmitterV2 } from '../../shared/events/ibEventEmitterV2.service';

export interface EnqueueRunInput {
  organizationId: string;
  flowId: string;
  triggeredBy: RunTriggerENUM;
  actorUserId?: string;
  inputs?: object;
  priorityTier?: RunPriorityTierENUM;
  timeoutSeconds?: number;
  maxRetries?: number;
  parentFlowRunId?: string;
}

const JOB_OPTS = {
  removeOnComplete: { age: 3600 },
  removeOnFail: { age: 86400 },
  attempts: 1,
} as const;

@Injectable()
export class RunsEnqueueService {
  constructor(
    @InjectRepository(FlowRun) private readonly runsRepo: Repository<FlowRun>,
    @InjectRepository(Organization, 'read')
    private readonly orgReadRepo: Repository<Organization>,
    @InjectRepository(Flow, 'read')
    private readonly flowReadRepo: Repository<Flow>,
    @InjectQueue('runs-default') private readonly defaultQueue: Queue,
    @InjectQueue('runs-high') private readonly highQueue: Queue,
    @InjectQueue('runs-low') private readonly lowQueue: Queue,
    private readonly events: IBEventEmitterV2,
  ) {}

  async enqueue(input: EnqueueRunInput): Promise<FlowRun> {
    const org = await this.orgReadRepo.findOne({
      where: { organizationId: input.organizationId },
    });
    if (!org)
      throw new NotFoundException(
        `Organization not found: ${input.organizationId}`,
      );

    const flow = await this.flowReadRepo.findOne({
      where: { flowId: input.flowId, organizationId: input.organizationId },
    });
    if (!flow) throw new NotFoundException(`Flow not found: ${input.flowId}`);

    if (!flow.isActive) {
      throw new ConflictException({
        code: 'FLOW_DISABLED',
        message: `Flow ${input.flowId} is disabled and cannot be run.`,
      });
    }

    const tier = input.priorityTier ?? org.runsPriorityTier;
    const maxRetries = input.maxRetries ?? 3;

    const run = await this.runsRepo.save(
      this.runsRepo.create({
        organizationId: input.organizationId,
        flowId: input.flowId,
        actorUserId: input.actorUserId ?? null,
        parentFlowRunId: input.parentFlowRunId ?? null,
        status: RunStatusENUM.QUEUED,
        triggeredBy: input.triggeredBy,
        priorityTier: tier,
        inputs: input.inputs ?? {},
        flowSnapshot: flow.data, // spec § 9.1 — frozen at enqueue time
        attempt: 1,
        maxRetries,
        autoRetry: true,
        timeoutSeconds: input.timeoutSeconds ?? null,
      }),
    );

    const queue = this.queueForTier(tier);
    await queue.add('run', { flowRunId: run.flowRunId }, JOB_OPTS);

    await this.events.sendMessage('run.enqueued', {
      flowRunId: run.flowRunId,
      organizationId: run.organizationId,
    });

    return run;
  }

  private queueForTier(tier: RunPriorityTierENUM): Queue {
    switch (tier) {
      case RunPriorityTierENUM.HIGH:
        return this.highQueue;
      case RunPriorityTierENUM.LOW:
        return this.lowQueue;
      case RunPriorityTierENUM.DEFAULT:
      default:
        return this.defaultQueue;
    }
  }
}
