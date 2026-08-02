import { firstValueFrom, take, toArray } from 'rxjs';
import type { HealthTransitionDTO } from '@kineticflux/shared-dto/platform/healthTransition.dto';
import { FakeFanoutHub } from '../../../../test-support/fakeFanoutBus.js';
import { HEALTH_TRANSITIONS_FANOUT_CHANNEL } from '../../../shared/eventing/fanout.constants.js';
import { HealthSseBroadcasterService } from './healthSseBroadcaster.service.js';

const transition = (id: string): HealthTransitionDTO => ({ id, entityId: 'x', fromStatus: 'up', toStatus: 'down', atTs: 'iso', errorSummary: 'e' });

describe('HealthSseBroadcasterService', () => {
  it('fans transitions arriving on the bus out to all local subscribers, in order', async () => {
    const hub = new FakeFanoutHub();
    const svc = new HealthSseBroadcasterService(hub.bus());
    svc.onApplicationBootstrap();

    const collected = firstValueFrom(svc.subject$.pipe(take(2), toArray()));

    await hub.bus().publish(HEALTH_TRANSITIONS_FANOUT_CHANNEL, transition('a'));
    await hub.bus().publish(HEALTH_TRANSITIONS_FANOUT_CHANNEL, transition('b'));

    const out = await collected;
    expect(out.map((t) => t.id)).toEqual(['a', 'b']);
  });

  // The property the ADR is about: producer on pod A, EventSource on pod B.
  // Before the conversion the writer called pod A's Subject directly, so this
  // delivered nothing at all.
  it('delivers a transition published on ANOTHER pod (cross-replica)', async () => {
    const hub = new FakeFanoutHub();
    const podA = hub.bus();
    const podB = new HealthSseBroadcasterService(hub.bus());
    podB.onApplicationBootstrap();

    const received = firstValueFrom(podB.subject$.pipe(take(1)));
    await podA.publish(HEALTH_TRANSITIONS_FANOUT_CHANNEL, transition('cross'));

    expect((await received).id).toBe('cross');
  });

  // Negative control: without the bootstrap subscription nothing arrives, so the
  // assertions above are exercising the subscription rather than some incidental
  // shared object.
  it('delivers nothing before onApplicationBootstrap and nothing after shutdown', async () => {
    const hub = new FakeFanoutHub();
    const svc = new HealthSseBroadcasterService(hub.bus());
    const seen: string[] = [];
    svc.subject$.subscribe((t) => seen.push(t.id));

    await hub.bus().publish(HEALTH_TRANSITIONS_FANOUT_CHANNEL, transition('before'));
    expect(seen).toEqual([]);

    svc.onApplicationBootstrap();
    await hub.bus().publish(HEALTH_TRANSITIONS_FANOUT_CHANNEL, transition('during'));
    expect(seen).toEqual(['during']);

    svc.onApplicationShutdown();
    await hub.bus().publish(HEALTH_TRANSITIONS_FANOUT_CHANNEL, transition('after'));
    expect(seen).toEqual(['during']);
  });

  it('releases the channel subscription on shutdown', () => {
    const hub = new FakeFanoutHub();
    const svc = new HealthSseBroadcasterService(hub.bus());
    svc.onApplicationBootstrap();
    expect(hub.activeChannels()).toContain(HEALTH_TRANSITIONS_FANOUT_CHANNEL);

    svc.onApplicationShutdown();
    expect(hub.activeChannels()).not.toContain(HEALTH_TRANSITIONS_FANOUT_CHANNEL);
  });

  it('subscribes once even if bootstrap runs twice', async () => {
    const hub = new FakeFanoutHub();
    const svc = new HealthSseBroadcasterService(hub.bus());
    svc.onApplicationBootstrap();
    svc.onApplicationBootstrap();

    const seen: string[] = [];
    svc.subject$.subscribe((t) => seen.push(t.id));
    await hub.bus().publish(HEALTH_TRANSITIONS_FANOUT_CHANNEL, transition('once'));

    expect(seen).toEqual(['once']);
  });
});
