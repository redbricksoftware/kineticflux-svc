import { PlatformQueueHealthEventsController } from './platformQueueHealthEvents.controller.js';
import { QueueHealthSseBroadcasterService } from '../services/queueHealthSseBroadcaster.service.js';
import type { WorkerRowDTO } from '@kineticflux/shared-dto/health/queueHealth.dto';
import { firstValueFrom, take, toArray } from 'rxjs';
import { FakeFanoutHub } from '../../../../test-support/fakeFanoutBus.js';
import { QUEUE_HEALTH_FANOUT_CHANNEL } from '../../../shared/eventing/fanout.constants.js';

describe('PlatformQueueHealthEventsController', () => {
  it('streams broadcaster events with type inside the data payload', async () => {
    const hub = new FakeFanoutHub();
    const sse = new QueueHealthSseBroadcasterService(hub.bus());
    sse.onApplicationBootstrap();
    const c = new PlatformQueueHealthEventsController(sse);

    const collect = firstValueFrom(c.events().pipe(take(1), toArray()));
    // The frame arrives from the leader pod over the fan-out channel rather than
    // from a direct in-process push; the controller's mapping is unchanged.
    await hub.bus().publish(QUEUE_HEALTH_FANOUT_CHANNEL, { type: 'workerOnline', at: '2026', worker: { workerId: 'a' } as unknown as WorkerRowDTO });

    const [msg] = await collect;
    const parsed = JSON.parse(msg.data) as { type: string; worker: { workerId: string } };
    expect(parsed.type).toBe('workerOnline');
    expect(parsed.worker.workerId).toBe('a');
  });
});
