import { QueueHealthSseBroadcasterService } from './queueHealthSseBroadcaster.service.js';
import type { QueueHealthEventDTO, WorkerRowDTO } from '@kineticflux/shared-dto/health/queueHealth.dto';
import { firstValueFrom } from 'rxjs';
import { take, toArray } from 'rxjs/operators';
import { FakeFanoutHub } from '../../../../test-support/fakeFanoutBus.js';
import { QUEUE_HEALTH_FANOUT_CHANNEL } from '../../../shared/eventing/fanout.constants.js';

const evt = (type: QueueHealthEventDTO['type'], at: string, workerId: string): QueueHealthEventDTO => ({ type, at, worker: { workerId } as unknown as WorkerRowDTO });

describe('QueueHealthSseBroadcasterService', () => {
  it('pushes events arriving on the bus through the subject in order', async () => {
    const hub = new FakeFanoutHub();
    const svc = new QueueHealthSseBroadcasterService(hub.bus());
    svc.onApplicationBootstrap();

    const collect = firstValueFrom(svc.subject$.pipe(take(2), toArray()));
    await hub.bus().publish(QUEUE_HEALTH_FANOUT_CHANNEL, evt('workerOnline', '1', 'a'));
    await hub.bus().publish(QUEUE_HEALTH_FANOUT_CHANNEL, evt('workerOffline', '2', 'b'));

    const arr = await collect;
    expect(arr.map((e) => e.type)).toEqual(['workerOnline', 'workerOffline']);
  });

  // The P3 defect: the poller runs only on the sticky leader, so an admin parked
  // on any other pod saw nothing at all.
  it('delivers an event published on ANOTHER pod (cross-replica)', async () => {
    const hub = new FakeFanoutHub();
    const podA = hub.bus();
    const podB = new QueueHealthSseBroadcasterService(hub.bus());
    podB.onApplicationBootstrap();

    const received = firstValueFrom(podB.subject$.pipe(take(1)));
    await podA.publish(QUEUE_HEALTH_FANOUT_CHANNEL, evt('workerOnline', '1', 'cross'));

    expect((await received).worker?.workerId).toBe('cross');
  });

  // Negative control for the two assertions above.
  it('delivers nothing before onApplicationBootstrap and nothing after shutdown', async () => {
    const hub = new FakeFanoutHub();
    const svc = new QueueHealthSseBroadcasterService(hub.bus());
    const seen: string[] = [];
    svc.subject$.subscribe((e) => seen.push(e.at));

    await hub.bus().publish(QUEUE_HEALTH_FANOUT_CHANNEL, evt('workerOnline', 'before', 'a'));
    expect(seen).toEqual([]);

    svc.onApplicationBootstrap();
    await hub.bus().publish(QUEUE_HEALTH_FANOUT_CHANNEL, evt('workerOnline', 'during', 'a'));
    expect(seen).toEqual(['during']);

    svc.onApplicationShutdown();
    await hub.bus().publish(QUEUE_HEALTH_FANOUT_CHANNEL, evt('workerOnline', 'after', 'a'));
    expect(seen).toEqual(['during']);
  });

  it('releases the channel subscription on shutdown', () => {
    const hub = new FakeFanoutHub();
    const svc = new QueueHealthSseBroadcasterService(hub.bus());
    svc.onApplicationBootstrap();
    expect(hub.activeChannels()).toContain(QUEUE_HEALTH_FANOUT_CHANNEL);

    svc.onApplicationShutdown();
    expect(hub.activeChannels()).not.toContain(QUEUE_HEALTH_FANOUT_CHANNEL);
  });
});
