import { Test } from '@nestjs/testing';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { PlatformEventLogListener } from './platformEventLog.listener.js';
import { PlatformEventLogService, type RecordInput } from './platformEventLog.service.js';

// EventEmitter2 binds `this.event` (string or wildcard segments) on the raw listener.
type RawListener = (this: { event: string | string[] }, payload: unknown) => void;

describe('PlatformEventLogListener', () => {
  let listener: PlatformEventLogListener;
  let svc: { record: jest.Mock<Promise<void>, [RecordInput]> };

  beforeEach(async () => {
    svc = { record: (jest.fn() as jest.Mock<Promise<void>, [RecordInput]>).mockResolvedValue(undefined) };
    const mod = await Test.createTestingModule({
      providers: [
        PlatformEventLogListener,
        { provide: PlatformEventLogService, useValue: svc },
        // Provide a no-op EventEmitter2 so the constructor can store the raw listener
        // without actually subscribing to a live emitter in unit tests.
        { provide: EventEmitter2, useValue: { on: jest.fn(), off: jest.fn() } },
      ],
    }).compile();
    listener = mod.get(PlatformEventLogListener);
  });

  afterEach(() => jest.clearAllMocks());

  it('records non-internal events', async () => {
    await listener.handlePayload({ flow: { organizationId: '00000000-0000-0000-0000-000000000001' } }, 'flow.created');
    expect(svc.record).toHaveBeenCalledTimes(1);
    const call = svc.record.mock.calls[0][0];
    expect(call.eventName).toBe('flow.created');
    expect(call.organizationId).toBe('00000000-0000-0000-0000-000000000001');
  });

  it('rejects platform.eventLog.* (recursion guard)', async () => {
    await listener.handlePayload({ x: 1 }, 'platform.eventLog.written');
    expect(svc.record).not.toHaveBeenCalled();
  });

  it('accepts dot-joined event name (two-segment form)', async () => {
    await listener.handlePayload({ x: 1 }, 'run.completed');
    expect(svc.record).toHaveBeenCalledTimes(1);
    expect(svc.record.mock.calls[0][0].eventName).toBe('run.completed');
  });

  it('captures occurredAt at listener time (not from payload)', async () => {
    const before = Date.now();
    await listener.handlePayload({}, 'demo.event');
    const after = Date.now();
    const occurredAt = svc.record.mock.calls[0][0].occurredAt;
    expect(occurredAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(occurredAt.getTime()).toBeLessThanOrEqual(after);
  });

  it('_rawListener reads this.event from EventEmitter2 context and routes to handlePayload', async () => {
    // Simulate what EventEmitter2 does: call the raw listener with `this.event` set.
    const handlePayloadSpy = jest.spyOn(listener, 'handlePayload').mockResolvedValue(undefined);
    const rawListener = (listener as unknown as { _rawListener: RawListener })._rawListener;
    const ee2Context = { event: 'flow.created' };
    rawListener.call(ee2Context, { flow: { organizationId: 'o1' } });
    // Allow the async path to flush (handlePayload is called async in the listener).
    await new Promise((r) => setImmediate(r));
    expect(handlePayloadSpy).toHaveBeenCalledWith({ flow: { organizationId: 'o1' } }, 'flow.created');
    handlePayloadSpy.mockRestore();
  });

  it('_rawListener joins array-form event name from EventEmitter2 wildcard context', async () => {
    const handlePayloadSpy = jest.spyOn(listener, 'handlePayload').mockResolvedValue(undefined);
    const rawListener = (listener as unknown as { _rawListener: RawListener })._rawListener;
    const ee2Context = { event: ['run', 'completed'] };
    rawListener.call(ee2Context, { x: 1 });
    await new Promise((r) => setImmediate(r));
    expect(handlePayloadSpy).toHaveBeenCalledWith({ x: 1 }, 'run.completed');
    handlePayloadSpy.mockRestore();
  });
});
