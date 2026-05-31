import { Test } from '@nestjs/testing';
import { BadRequestException } from '@nestjs/common';
import { InternalRunnerGuard } from '../../artifacts/guards/internal-runner.guard.js';
import { InternalPlatformEventController } from './internalPlatformEvent.controller.js';
import { PlatformEventLogService } from '../services/platformEventLog.service.js';

describe('InternalPlatformEventController', () => {
  let ctrl: InternalPlatformEventController;
  let svc: { record: jest.Mock<Promise<void>, [{ eventName: string }]> };

  beforeEach(async () => {
    const record = jest.fn<Promise<void>, [{ eventName: string }]>();
    record.mockResolvedValue(undefined);
    svc = { record };
    const mod = await Test.createTestingModule({
      controllers: [InternalPlatformEventController],
      providers: [{ provide: PlatformEventLogService, useValue: svc }],
    })
      .overrideGuard(InternalRunnerGuard)
      .useValue({ canActivate: () => true })
      .compile();
    ctrl = mod.get(InternalPlatformEventController);
  });

  it('accepts a valid body and records the event', async () => {
    const now = new Date().toISOString();
    await ctrl.ingest({
      eventName: 'token.budget.exceeded',
      organizationId: '00000000-0000-0000-0000-000000000001',
      actorUserId: null,
      payload: { orgId: '00000000-0000-0000-0000-000000000001', amountCents: 12345 },
      occurredAt: now,
    });
    expect(svc.record).toHaveBeenCalled();
    expect(svc.record.mock.calls[0][0].eventName).toBe('token.budget.exceeded');
  });

  it('rejects clock skew > 5 minutes', async () => {
    const future = new Date(Date.now() + 10 * 60_000).toISOString();
    await expect(
      ctrl.ingest({
        eventName: 'token.budget.exceeded',
        payload: {},
        occurredAt: future,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects platform.eventLog.* (recursion guard)', async () => {
    await expect(
      ctrl.ingest({
        eventName: 'platform.eventLog.written',
        payload: {},
        occurredAt: new Date().toISOString(),
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
