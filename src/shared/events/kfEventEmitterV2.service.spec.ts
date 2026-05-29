import { EventEmitter2 } from '@nestjs/event-emitter';
import { KFEventEmitterV2 } from './kfEventEmitterV2.service.js';

describe('KFEventEmitterV2', () => {
  it('emits the event with the correct name and payload', async () => {
    const emitter = new EventEmitter2();
    const spy = jest.spyOn(emitter, 'emit');
    const sut = new KFEventEmitterV2(emitter);

    await sut.sendMessage('flow.created', { flowId: 'abc' });

    expect(spy).toHaveBeenCalledWith('flow.created', { flowId: 'abc' });
  });

  it('rejects event names not matching <feature>.<action> format', async () => {
    const emitter = new EventEmitter2();
    const sut = new KFEventEmitterV2(emitter);
    await expect(sut.sendMessage('flowcreated', {})).rejects.toThrow(/event name must match/);
  });

  it('accepts snake_case action segments', async () => {
    const emitter = new EventEmitter2();
    const sut = new KFEventEmitterV2(emitter);
    await expect(sut.sendMessage('template.platform_ingested_from_org', {})).resolves.toBeUndefined();
  });

  it('still rejects leading/trailing/double underscores in the action segment', async () => {
    const emitter = new EventEmitter2();
    const sut = new KFEventEmitterV2(emitter);
    await expect(sut.sendMessage('template._leading', {})).rejects.toThrow(/event name must match/);
    await expect(sut.sendMessage('template.trailing_', {})).rejects.toThrow(/event name must match/);
    await expect(sut.sendMessage('template.double__under', {})).rejects.toThrow(/event name must match/);
  });
});
