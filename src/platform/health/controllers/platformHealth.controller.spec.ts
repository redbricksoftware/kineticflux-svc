import { Subject, firstValueFrom } from 'rxjs';
import { Test } from '@nestjs/testing';
import { AccessTokenGuard } from '../../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../../auth/guards/permissionsREST.guard.js';
import { PlatformAdminGuard } from '../../guards/platformAdmin.guard.js';
import { HealthSseBroadcasterService } from '../services/healthSseBroadcaster.service.js';
import { PlatformHealthReadService } from '../services/platformHealthRead.service.js';
import { PlatformHealthController } from './platformHealth.controller.js';

describe('PlatformHealthController', () => {
  it('delegates snapshot to the read service', async () => {
    const read = { snapshot: jest.fn().mockResolvedValue({ entities: [], recentTransitions: [] }) };
    const sse = { subject$: { pipe: jest.fn() } };
    const c = new PlatformHealthController(read as unknown as PlatformHealthReadService, sse as unknown as HealthSseBroadcasterService);
    await c.snapshot();
    expect(read.snapshot).toHaveBeenCalled();
  });

  // svc-25-F3: SSE events() Observable mapping — assert the wire shape is
  // { type: 'transition', data: JSON.stringify(transition) }.
  // The SSE pitfall convention (type must live in the data payload, not only
  // the event: line) makes this mapping a silent-breakage risk.
  it('events() maps subject$ emissions to MessageEvents with type and JSON-stringified data', async () => {
    const subject = new Subject<object>();
    const sse = { subject$: subject };
    const read = { snapshot: jest.fn() };
    const c = new PlatformHealthController(read as unknown as PlatformHealthReadService, sse as unknown as HealthSseBroadcasterService);

    const transition = { entityId: 'e1', kind: 'db', from: 'degraded', to: 'healthy', at: '2026-06-01T00:00:00.000Z' };

    // Collect the first emitted value from the Observable returned by events().
    const obs = c.events();
    const messageEventPromise = firstValueFrom(obs);

    // Emit through the subject to trigger the pipe/map.
    subject.next(transition);

    const messageEvent = await messageEventPromise;

    // The type field must be in the MessageEvent object itself — not only on the
    // SSE 'event:' line — so downstream fetch-event-source clients receive it.
    expect(messageEvent.type).toBe('transition');
    // The data field must be a JSON string of the original transition object.
    expect(typeof messageEvent.data).toBe('string');
    expect(JSON.parse(messageEvent.data as string)).toEqual(transition);
  });

  // svc-25-F3: guard wiring via Reflect metadata — confirms the three platform
  // guards are registered at the class level.
  it('registers AccessTokenGuard, PermissionsRESTGuard, and PlatformAdminGuard', async () => {
    const subject = new Subject<object>();
    const sse = { subject$: subject };
    const read = { snapshot: jest.fn().mockResolvedValue({ entities: [], recentTransitions: [] }) };

    const mod = await Test.createTestingModule({
      controllers: [PlatformHealthController],
      providers: [
        { provide: PlatformHealthReadService, useValue: read },
        { provide: HealthSseBroadcasterService, useValue: sse },
      ],
    })
      .overrideGuard(AccessTokenGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PermissionsRESTGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PlatformAdminGuard)
      .useValue({ canActivate: () => true })
      .compile();

    // Confirm the controller resolves correctly from the module (DI wiring OK).
    const ctrl = mod.get(PlatformHealthController);
    await ctrl.snapshot();
    expect(read.snapshot).toHaveBeenCalled();

    // Reflect over guard metadata to confirm all three guards are declared.
    const guards: unknown[] = Reflect.getMetadata('__guards__', PlatformHealthController) ?? [];
    expect(guards).toContain(AccessTokenGuard);
    expect(guards).toContain(PermissionsRESTGuard);
    expect(guards).toContain(PlatformAdminGuard);
  });
});
