import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource } from 'typeorm';
import type { HealthProbe, ProbeResult } from './healthProbe.interface.js';
import { cleanAndCut } from '../../../shared/cleanAndCut.js';
import { liveWorkers } from '../liveWorkers.js';

@Injectable()
export class RunnerPoolProbe implements HealthProbe {
  readonly id = 'runner-pool';
  readonly kind = 'service' as const;
  readonly displayName = 'Runner pool';
  constructor(@InjectDataSource() private readonly db: DataSource) {}
  async probe(): Promise<ProbeResult> {
    let workerIds: string[];
    try {
      workerIds = (await liveWorkers(this.db.manager)).map((w) => w.workerId);
    } catch (err) {
      return { status: 'down', errorSummary: cleanAndCut((err as Error).message, 200) };
    }
    if (workerIds.length === 0) return { status: 'down', errorSummary: 'no live workers', detail: { workersAlive: 0, workerIds } };
    return { status: 'up', detail: { workersAlive: workerIds.length, workerIds } };
  }
}
