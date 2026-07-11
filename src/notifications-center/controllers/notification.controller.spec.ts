import { firstValueFrom, take, toArray } from 'rxjs';
import { NotificationController } from './notification.controller.js';
import { NotificationSseService } from '../services/notificationSse.service.js';
import type { NotificationService } from '../services/notification.service.js';
import type { RequestUser } from '../../auth/decorators/user.decorator.js';

const USER_A: RequestUser = { sub: '11111111-1111-1111-1111-111111111111', username: 'user-a', tokenVersion: 1, userPermissions: [], mustChangePassword: false };

describe('NotificationController.stream', () => {
  it('streams SSE events with type inside the data payload', async () => {
    const sse = new NotificationSseService();
    const notifications = {} as NotificationService;
    const controller = new NotificationController(notifications, sse);

    const collect = firstValueFrom(controller.stream(USER_A).pipe(take(1), toArray()));
    sse.emit(USER_A.sub, { type: 'notification.created', notification: { notificationId: 'n1' } });

    const [msg] = await collect;
    expect(msg.type).toBe('notification.created');
    const parsed = JSON.parse(msg.data) as { type: string; notification: { notificationId: string } };
    expect(parsed.type).toBe('notification.created');
    expect(parsed.notification.notificationId).toBe('n1');
  });

  it('only delivers events to the subscribed user, not other users', async () => {
    const sse = new NotificationSseService();
    const notifications = {} as NotificationService;
    const controller = new NotificationController(notifications, sse);

    const collect = firstValueFrom(controller.stream(USER_A).pipe(take(1), toArray()));
    sse.emit('some-other-user', { type: 'notification.created', notification: { notificationId: 'not-mine' } });
    sse.emit(USER_A.sub, { type: 'notification.created', notification: { notificationId: 'mine' } });

    const [msg] = await collect;
    const parsed = JSON.parse(msg.data) as { notification: { notificationId: string } };
    expect(parsed.notification.notificationId).toBe('mine');
  });
});
