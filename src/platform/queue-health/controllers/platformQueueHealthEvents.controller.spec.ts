import { PlatformQueueHealthEventsController } from './platformQueueHealthEvents.controller.js';
import { QueueHealthSseBroadcasterService } from '../services/queueHealthSseBroadcaster.service.js';
import type { WorkerRowDTO } from '@kineticflux/shared-dto/health/queueHealth.dto';
import { firstValueFrom, take, toArray } from 'rxjs';

describe('PlatformQueueHealthEventsController', () => {
  it('streams broadcaster events with type inside the data payload', async () => {
    const sse = new QueueHealthSseBroadcasterService();
    const c = new PlatformQueueHealthEventsController(sse);
    const collect = firstValueFrom(c.events().pipe(take(1), toArray()));
    sse.push({ type: 'workerOnline', at: '2026', worker: { workerId: 'a' } as unknown as WorkerRowDTO });
    const [msg] = await collect;
    const parsed = JSON.parse(msg.data) as { type: string; worker: { workerId: string } };
    expect(parsed.type).toBe('workerOnline');
    expect(parsed.worker.workerId).toBe('a');
  });
});
