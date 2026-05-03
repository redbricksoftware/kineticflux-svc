import { EventEmitter2 } from '@nestjs/event-emitter';
import { IBEventEmitterV2 } from './ibEventEmitterV2.service';

describe('IBEventEmitterV2', () => {
  it('emits the event with the correct name and payload', async () => {
    const emitter = new EventEmitter2();
    const spy = jest.spyOn(emitter, 'emit');
    const sut = new IBEventEmitterV2(emitter);

    await sut.sendMessage('flow.created', { flowId: 'abc' });

    expect(spy).toHaveBeenCalledWith('flow.created', { flowId: 'abc' });
  });

  it('rejects event names not matching <feature>.<action> format', async () => {
    const emitter = new EventEmitter2();
    const sut = new IBEventEmitterV2(emitter);
    await expect(sut.sendMessage('flowcreated', {})).rejects.toThrow(
      /event name must match/,
    );
  });
});
