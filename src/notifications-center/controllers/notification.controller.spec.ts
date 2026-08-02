import { firstValueFrom, take, toArray } from 'rxjs';
import { NotificationController } from './notification.controller.js';
import { NotificationSseService } from '../services/notificationSse.service.js';
import type { NotificationService } from '../services/notification.service.js';
import type { RequestUser } from '../../auth/decorators/user.decorator.js';
import { FakeFanoutHub } from '../../../test-support/fakeFanoutBus.js';
import { notificationFanoutChannel } from '../../shared/eventing/fanout.constants.js';

const USER_A: RequestUser = { sub: '11111111-1111-1111-1111-111111111111', username: 'user-a', tokenVersion: 1, userPermissions: [], mustChangePassword: false };

/**
 * `producerPod` and the SSE service take separate buses off one hub, so these
 * exercise the real topology: the notification is created on a pod that is NOT
 * the one holding the recipient's `EventSource` (ADR 2026-08-02, P1).
 */
function build() {
  const hub = new FakeFanoutHub();
  const producerPod = hub.bus();
  const sse = new NotificationSseService(hub.bus());
  const controller = new NotificationController({} as NotificationService, sse);
  return { hub, producerPod, sse, controller };
}

describe('NotificationController.stream', () => {
  it('streams SSE events with type inside the data payload', async () => {
    const { producerPod, controller } = build();

    const collect = firstValueFrom(controller.stream(USER_A).pipe(take(1), toArray()));
    await producerPod.publish(notificationFanoutChannel(USER_A.sub), { type: 'notification.created', notification: { notificationId: 'n1' } });

    const [msg] = await collect;
    expect(msg.type).toBe('notification.created');
    const parsed = JSON.parse(msg.data) as { type: string; notification: { notificationId: string } };
    expect(parsed.type).toBe('notification.created');
    expect(parsed.notification.notificationId).toBe('n1');
  });

  it('only delivers events to the subscribed user, not other users', async () => {
    const { producerPod, controller } = build();

    const collect = firstValueFrom(controller.stream(USER_A).pipe(take(1), toArray()));
    await producerPod.publish(notificationFanoutChannel('some-other-user'), { type: 'notification.created', notification: { notificationId: 'not-mine' } });
    await producerPod.publish(notificationFanoutChannel(USER_A.sub), { type: 'notification.created', notification: { notificationId: 'mine' } });

    const [msg] = await collect;
    const parsed = JSON.parse(msg.data) as { notification: { notificationId: string } };
    expect(parsed.notification.notificationId).toBe('mine');
  });

  it('delivers to every open stream for the same user on this pod', async () => {
    const { producerPod, controller } = build();

    const first = firstValueFrom(controller.stream(USER_A).pipe(take(1), toArray()));
    const second = firstValueFrom(controller.stream(USER_A).pipe(take(1), toArray()));
    await producerPod.publish(notificationFanoutChannel(USER_A.sub), { type: 'notification.created', notification: { notificationId: 'n1' } });

    const [[a], [b]] = await Promise.all([first, second]);
    expect(JSON.parse(a.data)).toMatchObject({ notification: { notificationId: 'n1' } });
    expect(JSON.parse(b.data)).toMatchObject({ notification: { notificationId: 'n1' } });
  });

  it('subscribes on first connection and releases the channel when the last one closes', async () => {
    const { hub, producerPod, sse, controller } = build();
    const channel = notificationFanoutChannel(USER_A.sub);
    expect(hub.activeChannels()).toEqual([]);

    const collect = firstValueFrom(controller.stream(USER_A).pipe(take(1), toArray()));
    expect(hub.activeChannels()).toEqual([channel]);
    expect(sse.localConnectionCount(USER_A.sub)).toBe(1);

    await producerPod.publish(channel, { type: 'notification.created', notification: { notificationId: 'n1' } });
    await collect;

    // `take(1)` completed the stream — the per-user Redis subscription must go
    // with it. It used to be kept forever (nothing ever called the old
    // `unsubscribe(userId)`), which is an unbounded subscription leak once the
    // sink is fed from Redis rather than in-process.
    expect(hub.activeChannels()).toEqual([]);
    expect(sse.localConnectionCount(USER_A.sub)).toBe(0);
  });

  it('keeps the channel open while a second stream for the user is still connected', async () => {
    const { hub, producerPod, controller } = build();
    const channel = notificationFanoutChannel(USER_A.sub);

    const closing = firstValueFrom(controller.stream(USER_A).pipe(take(1), toArray()));
    const staying = firstValueFrom(controller.stream(USER_A).pipe(take(2), toArray()));

    await producerPod.publish(channel, { type: 'notification.created', notification: { notificationId: 'n1' } });
    await closing;
    expect(hub.activeChannels()).toEqual([channel]);

    await producerPod.publish(channel, { type: 'notification.created', notification: { notificationId: 'n2' } });
    const msgs = await staying;
    expect(msgs.map((m) => (JSON.parse(m.data) as { notification: { notificationId: string } }).notification.notificationId)).toEqual(['n1', 'n2']);
    expect(hub.activeChannels()).toEqual([]);
  });

  it('re-subscribes when a user reconnects after their last stream closed', async () => {
    const { hub, producerPod, controller } = build();
    const channel = notificationFanoutChannel(USER_A.sub);

    const firstConnection = firstValueFrom(controller.stream(USER_A).pipe(take(1), toArray()));
    await producerPod.publish(channel, { type: 'notification.created', notification: { notificationId: 'n1' } });
    await firstConnection;
    expect(hub.activeChannels()).toEqual([]);

    const reconnect = firstValueFrom(controller.stream(USER_A).pipe(take(1), toArray()));
    await producerPod.publish(channel, { type: 'notification.created', notification: { notificationId: 'n2' } });

    const [msg] = await reconnect;
    expect(JSON.parse(msg.data)).toMatchObject({ notification: { notificationId: 'n2' } });
  });
});
