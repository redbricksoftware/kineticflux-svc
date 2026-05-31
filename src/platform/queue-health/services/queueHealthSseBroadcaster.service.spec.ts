import { QueueHealthSseBroadcasterService } from './queueHealthSseBroadcaster.service.js';
import type { WorkerRowDTO } from '@kineticflux/shared-dto/health/queueHealth.dto';
import { firstValueFrom } from 'rxjs';
import { take, toArray } from 'rxjs/operators';

describe('QueueHealthSseBroadcasterService', () => {
  it('pushes events through the subject in order', async () => {
    const svc = new QueueHealthSseBroadcasterService();
    const collect = firstValueFrom(svc.subject$.pipe(take(2), toArray()));
    svc.push({ type: 'workerOnline', at: '1', worker: { workerId: 'a' } as unknown as WorkerRowDTO });
    svc.push({ type: 'workerOffline', at: '2', worker: { workerId: 'b' } as unknown as WorkerRowDTO });
    const arr = await collect;
    expect(arr.map((e) => e.type)).toEqual(['workerOnline', 'workerOffline']);
  });
});
