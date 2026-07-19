import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { FlowRun, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import { In, Repository } from 'typeorm';
import { RunsEnqueueService } from './runsEnqueue.service.js';
import { PayloadOffloadService } from '../../payloadOffload/services/payloadOffload.service.js';

const TERMINAL_STATUSES = [RunStatusENUM.FAILED, RunStatusENUM.TIMED_OUT, RunStatusENUM.CANCELLED];

@Injectable()
export class RunsBulkRerunService {
  private readonly log = new Logger(RunsBulkRerunService.name);

  constructor(
    @InjectRepository(FlowRun, 'read')
    private readonly runsReadRepo: Repository<FlowRun>,
    private readonly enqueue: RunsEnqueueService,
    private readonly payloadOffload: PayloadOffloadService,
  ) {}

  async rerunBulk(organizationId: string, flowRunIds: string[], actorUserId?: string): Promise<{ accepted: string[]; rejected: Array<{ flowRunId: string; reason: string }> }> {
    // svc-32-F3: de-duplicate the caller-supplied ids before any processing so
    // a duplicate not-found id is only rejected once (not once per occurrence).
    // The In() find already de-dupes on the DB side (SQL IN de-dupes), but the
    // not-found loop iterated the raw array, producing duplicate rejected entries.
    const uniqueFlowRunIds = [...new Set(flowRunIds)];

    const runs = await this.runsReadRepo.find({
      where: { flowRunId: In(uniqueFlowRunIds), organizationId },
      select: {
        flowRunId: true,
        flowId: true,
        inputs: true,
        status: true,
        rootFlowRunId: true,
        timeoutSeconds: true,
        priorityTier: true,
        autoRetry: true,
        maxRetries: true,
      },
    });

    const foundIds = new Set(runs.map((r) => r.flowRunId));
    const accepted: string[] = [];
    const rejected: Array<{ flowRunId: string; reason: string }> = [];

    for (const id of uniqueFlowRunIds) {
      if (!foundIds.has(id)) {
        rejected.push({ flowRunId: id, reason: 'not found in organization' });
      }
    }

    for (const run of runs) {
      if (!TERMINAL_STATUSES.includes(run.status)) {
        rejected.push({ flowRunId: run.flowRunId, reason: `cannot rerun status=${run.status}` });
        continue;
      }
      try {
        // SVC-BUG-015: rehydrate offloaded inputs (a `{ $ref, sizeBytes }` marker) before
        // re-enqueue so a callable flow's interface validation doesn't reject the marker.
        const inputs = await this.payloadOffload.rehydrate(organizationId, run.inputs);
        const newRun = await this.enqueue.enqueue({
          organizationId,
          flowId: run.flowId,
          actorUserId,
          inputs,
          triggeredBy: RunTriggerENUM.MANUAL_RERUN,
          parentFlowRunId: run.flowRunId,
          // rerun-ux D4: stamp/propagate the chain root + carry the original
          // run's knobs, same as the single-run rerun path (runsRerun.service.ts).
          rootFlowRunId: run.rootFlowRunId ?? run.flowRunId,
          timeoutSeconds: run.timeoutSeconds ?? undefined,
          priorityTier: run.priorityTier,
          autoRetry: run.autoRetry,
          maxRetries: run.maxRetries,
        });
        accepted.push(newRun.flowRunId);
      } catch (err) {
        rejected.push({ flowRunId: run.flowRunId, reason: (err as Error).message });
      }
    }

    this.log.log(`rerunBulk org=${organizationId} accepted=${accepted.length} rejected=${rejected.length}`);
    return { accepted, rejected };
  }

  async rerunFailed(organizationId: string, flowId: string, since: Date, until: Date, actorUserId?: string): Promise<{ accepted: string[]; rejected: Array<{ flowRunId: string; reason: string }> }> {
    const runs = await this.runsReadRepo
      .createQueryBuilder('r')
      .where('r.organizationId = :organizationId', { organizationId })
      .andWhere('r.flowId = :flowId', { flowId })
      .andWhere('r.status IN (:...statuses)', { statuses: TERMINAL_STATUSES })
      .andWhere('r.enqueuedAt >= :since', { since })
      .andWhere('r.enqueuedAt <= :until', { until })
      .select(['r.flowRunId', 'r.flowId', 'r.inputs', 'r.status'])
      .take(500)
      .getMany();

    const ids = runs.map((r) => r.flowRunId);
    return this.rerunBulk(organizationId, ids, actorUserId);
  }
}
