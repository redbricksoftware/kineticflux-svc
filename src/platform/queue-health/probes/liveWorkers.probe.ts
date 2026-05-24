// svc/src/platform/queue-health/probes/liveWorkers.probe.ts
import { Inject, Injectable } from '@nestjs/common';
import type Redis from 'ioredis';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Flow, FlowRun } from '@kineticflux/shared-dto';
import type { ProcessHeartbeatPayload } from '@kineticflux/shared-dto/dist/health/processHeartbeat.dto';
import type { WorkerRowDTO, WorkerLivenessStateValue } from '@kineticflux/shared-dto/dist/health/queueHealth.dto';
import { HEALTH_REDIS_TOKEN } from '../../health/healthRedis.provider';
import { withPlatformContext } from '../../helpers/withPlatformContext';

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
    @Inject(HEALTH_REDIS_TOKEN) private readonly redis: Redis,
    @InjectRepository(FlowRun, 'read') private readonly runs: Repository<FlowRun>,
    private readonly wedgeThresholdSeconds: number,
  ) {}

  async probe(): Promise<WorkerRowDTO[]> {
    const keys = await this.scanKeys();
    if (keys.length === 0) return [];

    const payloads = await this.redis.mget(...keys);
    const workers = keys.map((key, i) => {
      const workerId = key.replace('kf:health:worker:', '');
      const raw = payloads[i];
      const parsed: Partial<ProcessHeartbeatPayload> = raw ? safeJson(raw) : {};
      return {
        workerId,
        queue: parsed.queue ?? null,
        version: parsed.version ?? 'unknown',
        startedAt: parsed.startedAt ?? new Date(0).toISOString(),
      };
    });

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

  private async scanKeys(): Promise<string[]> {
    const out: string[] = [];
    let cursor = '0';
    do {
      const [next, keys] = await this.redis.scan(cursor, 'MATCH', 'kf:health:worker:*', 'COUNT', 100);
      cursor = next;
      out.push(...keys);
    } while (cursor !== '0');
    return out;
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

function safeJson(s: string): Partial<ProcessHeartbeatPayload> {
  try {
    return JSON.parse(s) as Partial<ProcessHeartbeatPayload>;
  } catch {
    return {};
  }
}
