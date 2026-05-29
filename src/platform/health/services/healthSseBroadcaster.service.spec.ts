import { firstValueFrom, take, toArray } from 'rxjs';
import { HealthSseBroadcasterService } from './healthSseBroadcaster.service.js';

describe('HealthSseBroadcasterService', () => {
  it('fans out pushes to all subscribers', async () => {
    const svc = new HealthSseBroadcasterService();
    const stream$ = svc.subject$.pipe(take(2), toArray());
    const collected = firstValueFrom(stream$);
    svc.push({ id: 'a', entityId: 'x', fromStatus: 'up', toStatus: 'down', atTs: 'iso', errorSummary: 'e' });
    svc.push({ id: 'b', entityId: 'y', fromStatus: 'up', toStatus: 'down', atTs: 'iso', errorSummary: 'e' });
    const out = await collected;
    expect(out.map((t) => t.id)).toEqual(['a', 'b']);
  });
});
