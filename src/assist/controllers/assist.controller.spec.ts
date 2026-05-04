import { EventEmitter } from 'events';
import { Test, TestingModule } from '@nestjs/testing';
import { Reflector } from '@nestjs/core';
import { AssistController } from './assist.controller';
import { AssistService } from '../services/assist.service';

/**
 * Unit tests for AssistController focusing on the client-disconnect / SSE sink
 * behaviour of the `messages` handler.
 */
describe('AssistController — messages client-disconnect', () => {
  let controller: AssistController;
  let assistService: jest.Mocked<Pick<AssistService, 'sendUserMessage'>>;

  beforeEach(async () => {
    assistService = {
      sendUserMessage: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [AssistController],
      providers: [
        { provide: AssistService, useValue: assistService },
        Reflector,
      ],
    }).compile();

    controller = module.get(AssistController);
  });

  function makeFakeRes() {
    const written: string[] = [];
    let endCalled = 0;
    return {
      setHeader: jest.fn(),
      flushHeaders: jest.fn(),
      write: (s: string) => { written.push(s); },
      end: () => { endCalled++; },
      get written() { return written; },
      get endCalled() { return endCalled; },
    };
  }

  it('closes the sink when the request emits "close" (client disconnect)', async () => {
    // sendUserMessage never resolves — simulates a slow in-flight Anthropic call
    assistService.sendUserMessage.mockReturnValue(new Promise(() => { /* never */ }));

    const fakeReq = new EventEmitter() as NodeJS.EventEmitter & { on: (event: string, handler: () => void) => void };
    const fakeRes = makeFakeRes();
    const user = { sub: 'user-1', organizationId: 'org-1' } as never;

    // Don't await — the promise never resolves; we just want to check the
    // close side-effect of the req 'close' event.
    const pending = controller.messages(
      'org-id',
      'flow-id',
      { text: 'hi' } as never,
      user,
      fakeReq as never,
      fakeRes as never,
    );

    // Simulate client disconnect
    fakeReq.emit('close');

    // After close, writing to the sink must be a no-op
    // (end should have been called once by sink.close())
    expect(fakeRes.endCalled).toBe(1);

    // Terminate the hanging promise so Jest doesn't leak it
    pending.catch(() => { /* ignore */ });
  });

  it('close() via req "close" is idempotent when dispatch also calls sink.close()', async () => {
    // sendUserMessage resolves immediately (normal completion)
    assistService.sendUserMessage.mockResolvedValue(undefined);

    const fakeReq = new EventEmitter() as NodeJS.EventEmitter & { on: (event: string, handler: () => void) => void };
    const fakeRes = makeFakeRes();
    const user = { sub: 'user-1', organizationId: 'org-1' } as never;

    const pending = controller.messages(
      'org-id',
      'flow-id',
      { text: 'hi' } as never,
      user,
      fakeReq as never,
      fakeRes as never,
    );

    // Fire client-close after the dispatch already ran
    fakeReq.emit('close');
    await pending;

    // res.end() should be called at most once regardless of two close() calls
    expect(fakeRes.endCalled).toBeLessThanOrEqual(1);
  });
});
