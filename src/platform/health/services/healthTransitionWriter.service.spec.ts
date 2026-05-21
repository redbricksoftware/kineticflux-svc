// svc/src/platform/health/services/healthTransitionWriter.service.spec.ts
import { Repository } from 'typeorm';
import { PlatformHealthTransition } from '@kineticflux/shared-dto/dist/platform/platformHealthTransition.entity';
import { KFEventEmitterV2 } from '../../../shared/events/ibEventEmitterV2.service';
import { HealthSseBroadcasterService } from './healthSseBroadcaster.service';
import { HealthTransitionWriterService } from './healthTransitionWriter.service';
import type { ComputedTransition } from './healthState.service';

describe('HealthTransitionWriterService', () => {
  let repo: jest.Mocked<Repository<PlatformHealthTransition>>;
  let events: jest.Mocked<KFEventEmitterV2>;
  let sse: jest.Mocked<HealthSseBroadcasterService>;
  let svc: HealthTransitionWriterService;

  beforeEach(() => {
    repo = { save: jest.fn().mockImplementation((x) => Promise.resolve({ ...x, id: 'tx-1', createdAt: new Date() })) } as any;
    events = { emit: jest.fn() } as any;
    sse = { push: jest.fn() } as any;
    svc = new HealthTransitionWriterService(repo, events, sse);
  });

  it('persists, emits, and broadcasts a transition', async () => {
    const t: ComputedTransition = {
      entityId: 'postgres-primary', fromStatus: 'up', toStatus: 'down',
      atTs: new Date('2026-05-21T10:00:20Z'), errorSummary: 'econnrefused',
    };
    await svc.write(t);
    expect(repo.save).toHaveBeenCalledWith(expect.objectContaining({ entityId: 'postgres-primary', fromStatus: 'up', toStatus: 'down', errorSummary: 'econnrefused' }));
    expect(events.emit).toHaveBeenCalledWith('platform.health.transition', expect.objectContaining({ entityId: 'postgres-primary', toStatus: 'down' }));
    expect(sse.push).toHaveBeenCalledWith(expect.objectContaining({ entityId: 'postgres-primary', toStatus: 'down' }));
  });
});
