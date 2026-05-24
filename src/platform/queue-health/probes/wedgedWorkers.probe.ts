// svc/src/platform/queue-health/probes/wedgedWorkers.probe.ts
import { Injectable } from '@nestjs/common';
import type { WorkerRowDTO } from '@kineticflux/shared-dto/dist/health/queueHealth.dto';

@Injectable()
export class WedgedWorkersProbe {
  derive(workers: ReadonlyArray<WorkerRowDTO>): { wedgedCount: number; wedged: WorkerRowDTO[] } {
    const wedged = workers.filter((w) => w.state === 'wedged');
    return { wedgedCount: wedged.length, wedged };
  }
}
