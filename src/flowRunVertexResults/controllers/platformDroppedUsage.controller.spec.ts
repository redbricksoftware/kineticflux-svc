import { BadRequestException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PermissionENUM } from '@kineticflux/shared-dto';
import type { DroppedLlmUsageAggregateRowDTO } from '@kineticflux/shared-dto/runs/droppedLlmUsage.dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { PERMISSIONS_KEY } from '../../auth/decorators/permissions.decorator.js';
import { PlatformAdminGuard } from '../../platform/guards/platformAdmin.guard.js';
import { PlatformDroppedUsageController } from './platformDroppedUsage.controller.js';
import { DroppedLlmUsageService } from '../services/droppedLlmUsage.service.js';

describe('PlatformDroppedUsageController', () => {
  const row: DroppedLlmUsageAggregateRowDTO = {
    organizationId: 'org-1',
    flowId: 'flow-1',
    componentType: 'anthropic.chat',
    source: 'RUNNER_DROP',
    droppedCount: 3,
    totalInputTokens: 100,
    totalOutputTokens: 50,
    firstOccurredAt: '2026-07-01T00:00:00.000Z',
    lastOccurredAt: '2026-07-02T00:00:00.000Z',
  };

  it('parses from/to and forwards them (with orgId) to DroppedLlmUsageService.aggregate', async () => {
    const aggregate = jest.fn().mockResolvedValue([row]);
    const ctrl = new PlatformDroppedUsageController({ aggregate } as unknown as DroppedLlmUsageService);

    const result = await ctrl.aggregate('2026-07-01T00:00:00.000Z', '2026-07-08T00:00:00.000Z', 'org-1');

    expect(aggregate).toHaveBeenCalledWith(new Date('2026-07-01T00:00:00.000Z'), new Date('2026-07-08T00:00:00.000Z'), 'org-1', undefined);
    expect(result).toEqual([row]);
  });

  it('omits orgId when not supplied', async () => {
    const aggregate = jest.fn().mockResolvedValue([row]);
    const ctrl = new PlatformDroppedUsageController({ aggregate } as unknown as DroppedLlmUsageService);

    await ctrl.aggregate('2026-07-01T00:00:00.000Z', '2026-07-08T00:00:00.000Z');

    expect(aggregate).toHaveBeenCalledWith(new Date('2026-07-01T00:00:00.000Z'), new Date('2026-07-08T00:00:00.000Z'), undefined, undefined);
  });

  it('400s on an invalid ISO "from" date', () => {
    const aggregate = jest.fn();
    const ctrl = new PlatformDroppedUsageController({ aggregate } as unknown as DroppedLlmUsageService);

    expect(() => ctrl.aggregate('not-a-date', '2026-07-08T00:00:00.000Z')).toThrow(BadRequestException);
    expect(aggregate).not.toHaveBeenCalled();
  });

  it('400s on an invalid ISO "to" date', () => {
    const aggregate = jest.fn();
    const ctrl = new PlatformDroppedUsageController({ aggregate } as unknown as DroppedLlmUsageService);

    expect(() => ctrl.aggregate('2026-07-01T00:00:00.000Z', 'not-a-date')).toThrow(BadRequestException);
    expect(aggregate).not.toHaveBeenCalled();
  });

  // svc-24-F9 idiom (see platformCostUsageRollup.controller.spec.ts): wire the
  // real guards via TestingModule (overridden to pass) to confirm they're
  // actually registered, then assert the static decorator metadata directly
  // so accidental guard/permission removal fails at compile-time-adjacent scope.
  it('registers AccessTokenGuard, PermissionsRESTGuard, and PlatformAdminGuard via TestingModule', async () => {
    const aggregate = jest.fn().mockResolvedValue([row]);

    const mod = await Test.createTestingModule({
      controllers: [PlatformDroppedUsageController],
      providers: [{ provide: DroppedLlmUsageService, useValue: { aggregate } }],
    })
      .overrideGuard(AccessTokenGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PermissionsRESTGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PlatformAdminGuard)
      .useValue({ canActivate: () => true })
      .compile();

    const ctrl = mod.get(PlatformDroppedUsageController);
    const result = await ctrl.aggregate('2026-07-01T00:00:00.000Z', '2026-07-08T00:00:00.000Z');
    expect(result).toEqual([row]);
  });

  it('guard annotations are present on the controller class', () => {
    const guards = (Reflect.getMetadata('__guards__', PlatformDroppedUsageController) ?? []) as unknown[];
    expect(guards).toContain(AccessTokenGuard);
    expect(guards).toContain(PermissionsRESTGuard);
    expect(guards).toContain(PlatformAdminGuard);
  });

  it('requires PLATFORM_ADMIN at the class level', () => {
    const permissions = Reflect.getMetadata(PERMISSIONS_KEY, PlatformDroppedUsageController) as PermissionENUM[] | undefined;
    expect(permissions).toEqual([PermissionENUM.PLATFORM_ADMIN]);
  });

  it('forwards an optional source filter to aggregate', async () => {
    const aggregate = jest.fn().mockResolvedValue([]);
    const ctrl = new PlatformDroppedUsageController({ aggregate } as unknown as DroppedLlmUsageService);
    await ctrl.aggregate('2026-07-01T00:00:00.000Z', '2026-07-08T00:00:00.000Z', 'org-1', 'TOKEN_SVC_REJECT');
    expect(aggregate).toHaveBeenCalledWith(new Date('2026-07-01T00:00:00.000Z'), new Date('2026-07-08T00:00:00.000Z'), 'org-1', 'TOKEN_SVC_REJECT');
  });

  it('400s on an invalid source value', () => {
    const aggregate = jest.fn();
    const ctrl = new PlatformDroppedUsageController({ aggregate } as unknown as DroppedLlmUsageService);
    expect(() => ctrl.aggregate('2026-07-01T00:00:00.000Z', '2026-07-08T00:00:00.000Z', undefined, 'NOPE')).toThrow(BadRequestException);
    expect(aggregate).not.toHaveBeenCalled();
  });

  it('replay forwards the record id to the service', async () => {
    const aggregate = jest.fn();
    const replayRejection = jest.fn().mockResolvedValue({ resolved: true, usageEventId: 'evt-replayed' });
    const ctrl = new PlatformDroppedUsageController({ aggregate, replayRejection } as unknown as DroppedLlmUsageService);
    const out = await ctrl.replay('018f-uuid');
    expect(replayRejection).toHaveBeenCalledWith('018f-uuid');
    expect(out).toEqual({ resolved: true, usageEventId: 'evt-replayed' });
  });
});
