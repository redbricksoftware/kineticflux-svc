// svc/src/platform/queue-health/probes/liveWorkers.probe.ts
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Flow, FlowRun, RUN_QUEUE_BY_TIER } from '@kineticflux/shared-dto';
import type { WorkerRowDTO, WorkerLivenessStateValue } from '@kineticflux/shared-dto/health/queueHealth.dto';
import { liveWorkers } from '../../health/liveWorkers.js';
import { withPlatformContext } from '../../helpers/withPlatformContext.js';

type CurrentJobRow = {
  workerId: string;
  flowRunId: string;
  flowName: string;
  startedAt: Date;
  heartbeatAt: Date | null;
};

@Injectable()
export class LiveWorkersProbe {
  constructor(
    @InjectRepository(FlowRun, 'read') private readonly runs: Repository<FlowRun>,
    private readonly wedgeThresholdSeconds: number,
  ) {}

  async probe(): Promise<WorkerRowDTO[]> {
    const workers = (await liveWorkers(this.runs.manager)).map(({ workerId, tiers, version, startedAt }) => ({
      workerId,
      queue: tiers.map((tier) => RUN_QUEUE_BY_TIER[tier]).join(', '),
      version: version ?? 'unknown',
      startedAt: startedAt.toISOString(),
    }));

    const workerIds = workers.map((w) => w.workerId);
    const currentJobs = await this.fetchCurrentJobs(workerIds);
    const now = Date.now();
    const wedgeCutoffMs = this.wedgeThresholdSeconds * 1000;

    return workers.map((w): WorkerRowDTO => {
      const job = currentJobs.find((r) => r.workerId === w.workerId) ?? null;
      let state: WorkerLivenessStateValue = 'idle';
      let currentJob: WorkerRowDTO['currentJob'] = null;
      if (job) {
        const lastBeat = job.heartbeatAt ? job.heartbeatAt.getTime() : job.startedAt.getTime();
        const isWedged = now - lastBeat > wedgeCutoffMs;
        state = isWedged ? 'wedged' : 'online';
        currentJob = { flowRunId: job.flowRunId, flowName: job.flowName, runningForMs: now - job.startedAt.getTime() };
      }
      return { ...w, state, currentJob };
    });
  }

  private async fetchCurrentJobs(workerIds: string[]): Promise<CurrentJobRow[]> {
    if (workerIds.length === 0) return [];
    return withPlatformContext({ actorUserId: '__queue_health__', actorRole: 'PLATFORM_ADMIN' }, async () => {
      return this.runs
        .createQueryBuilder('r')
        .innerJoin(Flow, 'f', 'f.flowId = r.flowId')
        .select('r.workerId', 'workerId')
        .addSelect('r.flowRunId', 'flowRunId')
        .addSelect('f.name', 'flowName')
        .addSelect('r.startedAt', 'startedAt')
        .addSelect('r.heartbeatAt', 'heartbeatAt')
        .where(`r.status = 'RUNNING'`)
        .andWhere('r.workerId IN (:...workerIds)', { workerIds })
        .getRawMany<CurrentJobRow>();
    });
  }
}
