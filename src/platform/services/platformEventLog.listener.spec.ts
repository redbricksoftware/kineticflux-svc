import { Test } from '@nestjs/testing';
import { PlatformEventLogListener } from './platformEventLog.listener';
import { PlatformEventLogService } from './platformEventLog.service';

describe('PlatformEventLogListener', () => {
  let listener: PlatformEventLogListener;
  let svc: { record: jest.Mock };

  beforeEach(async () => {
    svc = { record: jest.fn().mockResolvedValue(undefined) };
    const mod = await Test.createTestingModule({
      providers: [PlatformEventLogListener, { provide: PlatformEventLogService, useValue: svc }],
    }).compile();
    listener = mod.get(PlatformEventLogListener);
  });

  it('records non-internal events', async () => {
    await listener.onAnyEvent({ flow: { organizationId: '00000000-0000-0000-0000-000000000001' } }, 'flow.created');
    expect(svc.record).toHaveBeenCalledTimes(1);
    const call = svc.record.mock.calls[0][0];
    expect(call.eventName).toBe('flow.created');
    expect(call.organizationId).toBe('00000000-0000-0000-0000-000000000001');
  });

  it('rejects platform.eventLog.* (recursion guard)', async () => {
    await listener.onAnyEvent({ x: 1 }, 'platform.eventLog.written');
    expect(svc.record).not.toHaveBeenCalled();
  });

  it('accepts array-form event name from eventemitter2 wildcard mode', async () => {
    await listener.onAnyEvent({ x: 1 }, ['run', 'completed']);
    expect(svc.record).toHaveBeenCalledTimes(1);
    expect(svc.record.mock.calls[0][0].eventName).toBe('run.completed');
  });

  it('captures occurredAt at listener time (not from payload)', async () => {
    const before = Date.now();
    await listener.onAnyEvent({}, 'demo.event');
    const after = Date.now();
    const occurredAt = svc.record.mock.calls[0][0].occurredAt as Date;
    expect(occurredAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(occurredAt.getTime()).toBeLessThanOrEqual(after);
  });
});
