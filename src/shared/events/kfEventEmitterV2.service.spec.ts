import { EventEmitter2 } from '@nestjs/event-emitter';
import type { EventName, TwoPartEventName } from './eventNames.js';
import { KFEventEmitterV2 } from './kfEventEmitterV2.service.js';

describe('KFEventEmitterV2', () => {
  it('emits the event with the correct name and payload', async () => {
    const emitter = new EventEmitter2();
    const spy = jest.spyOn(emitter, 'emit');
    const sut = new KFEventEmitterV2(emitter);

    await sut.sendMessage('flow.created', { flowId: 'abc' });

    expect(spy).toHaveBeenCalledWith('flow.created', { flowId: 'abc' });
  });

  it('sendAndWait resolves when the listeners have done their work, and checks the name', async () => {
    const emitter = new EventEmitter2();
    let done = false;
    const listener = () => new Promise<void>((resolve) => setTimeout(resolve, 20)).then(() => (done = true));
    emitter.on('run.cancelled', listener as () => void);
    const sut = new KFEventEmitterV2(emitter);
    await sut.sendAndWait('run.cancelled', {});
    expect(done).toBe(true);
    await expect(sut.sendAndWait('nope' as TwoPartEventName, {})).rejects.toThrow(/event name must match/);
  });

  it('rejects event names not matching <feature>.<action> format', async () => {
    const emitter = new EventEmitter2();
    const sut = new KFEventEmitterV2(emitter);
    await expect(sut.sendMessage('flowcreated' as TwoPartEventName, {})).rejects.toThrow(/event name must match/);
  });

  it('accepts snake_case action segments', async () => {
    const emitter = new EventEmitter2();
    const sut = new KFEventEmitterV2(emitter);
    await expect(sut.sendMessage('template.platform_ingested_from_org', {})).resolves.toBeUndefined();
  });

  it('still rejects leading/trailing/double underscores in the action segment', async () => {
    const emitter = new EventEmitter2();
    const sut = new KFEventEmitterV2(emitter);
    await expect(sut.sendMessage('template._leading' as TwoPartEventName, {})).rejects.toThrow(/event name must match/);
    await expect(sut.sendMessage('template.trailing_' as TwoPartEventName, {})).rejects.toThrow(/event name must match/);
    await expect(sut.sendMessage('template.double__under' as TwoPartEventName, {})).rejects.toThrow(/event name must match/);
  });

  // svc-33-F6: emit() uses the permissive regex; verify it now rejects the same
  // trailing/double-underscore shapes that sendMessage() rejects.
  describe('emit()', () => {
    it('accepts valid two-segment names', () => {
      const emitter = new EventEmitter2();
      const sut = new KFEventEmitterV2(emitter);
      expect(() => sut.emit('flow.created', {})).not.toThrow();
    });

    it('accepts valid three-segment names', () => {
      const emitter = new EventEmitter2();
      const sut = new KFEventEmitterV2(emitter);
      expect(() => sut.emit('mcp_server.tool.invoked', {})).not.toThrow();
    });

    it('accepts snake_case segments', () => {
      const emitter = new EventEmitter2();
      const sut = new KFEventEmitterV2(emitter);
      expect(() => sut.emit('run.timed_out', {})).not.toThrow();
    });

    it('rejects trailing underscore in any segment', () => {
      const emitter = new EventEmitter2();
      const sut = new KFEventEmitterV2(emitter);
      expect(() => sut.emit('feature.trailing_' as EventName, {})).toThrow(/event name must match/);
      expect(() => sut.emit('trailing_.action' as EventName, {})).toThrow(/event name must match/);
    });

    it('rejects double underscores', () => {
      const emitter = new EventEmitter2();
      const sut = new KFEventEmitterV2(emitter);
      expect(() => sut.emit('feature.double__under' as EventName, {})).toThrow(/event name must match/);
    });

    it('rejects leading underscore', () => {
      const emitter = new EventEmitter2();
      const sut = new KFEventEmitterV2(emitter);
      expect(() => sut.emit('feature._leading' as EventName, {})).toThrow(/event name must match/);
    });

    it('rejects names without a dot separator', () => {
      const emitter = new EventEmitter2();
      const sut = new KFEventEmitterV2(emitter);
      expect(() => sut.emit('nocreated' as EventName, {})).toThrow(/event name must match/);
    });
  });
});
