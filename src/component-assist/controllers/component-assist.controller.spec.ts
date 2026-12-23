import { EventEmitter } from 'node:events';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { ComponentAssistController, StreamComponentAssistDTO } from './component-assist.controller.js';

const response = () => Object.assign(new EventEmitter(), { destroyed: false, headersSent: false, setHeader: jest.fn(), write: jest.fn(), end: jest.fn() });

// ──────────────────────────────────────────────────────────────────────────────
// Throttle metadata — sec H1 (unbounded LLM spend gate)
// ──────────────────────────────────────────────────────────────────────────────
describe('ComponentAssistController — throttle metadata', () => {
  it('declares a 20/min/IP throttle on the stream handler', () => {
    // @nestjs/throttler stores per-named-throttler metadata under
    // `THROTTLER:LIMIT${name}` and `THROTTLER:TTL${name}` keys on the handler.
    const handler = (ComponentAssistController.prototype as unknown as Record<string, unknown>)['stream'] as object;
    const limit = Reflect.getMetadata('THROTTLER:LIMITdefault', handler) as number;
    const ttl = Reflect.getMetadata('THROTTLER:TTLdefault', handler) as number;
    expect(limit).toBe(20);
    expect(ttl).toBe(60_000);
  });
});

describe('ComponentAssistController — a client that goes away (svc-926-07)', () => {
  it('the close of the response ends the request to the model', async () => {
    const res = response();
    let closed: () => void = () => undefined;
    const stream$ = jest.fn((_org: string, _flow: string, _vertex: string, _prompt: string, sink: { close: () => void }) => {
      const close = sink.close;
      return new Promise<void>((resolve) => {
        sink.close = () => {
          close();
          resolve();
        };
        closed = resolve;
      });
    });
    let ended = false;
    const running = new ComponentAssistController({ stream$ } as never).stream('o', 'f', { vertexId: 'v', userPrompt: 'p' }, res as never).then(() => (ended = true));
    await new Promise((resolve) => setImmediate(resolve));
    expect(ended).toBe(false);
    res.emit('close');
    await new Promise((resolve) => setImmediate(resolve));
    const endedByClose = ended;
    closed();
    await running;
    expect(endedByClose).toBe(true);
  });

  it('nothing is asked for a client that left before', async () => {
    const stream$ = jest.fn();
    await new ComponentAssistController({ stream$ } as never).stream('o', 'f', { vertexId: 'v', userPrompt: 'p' }, Object.assign(response(), { destroyed: true }) as never);
    expect(stream$).not.toHaveBeenCalled();
  });
});

// ──────────────────────────────────────────────────────────────────────────────
// StreamComponentAssistDTO — @MaxLength(4000) on userPrompt — sec H2
// ──────────────────────────────────────────────────────────────────────────────
describe('StreamComponentAssistDTO — @MaxLength(4000) on userPrompt', () => {
  it('rejects a userPrompt longer than 4000 characters', async () => {
    const instance = plainToInstance(StreamComponentAssistDTO, {
      vertexId: '00000000-0000-0000-0000-000000000001',
      userPrompt: 'a'.repeat(4001),
    });
    const errors = await validate(instance);
    const promptError = errors.find((e) => e.property === 'userPrompt');
    expect(promptError).toBeDefined();
    expect(promptError?.constraints).toHaveProperty('maxLength');
  });

  it('accepts a userPrompt of exactly 4000 characters', async () => {
    const instance = plainToInstance(StreamComponentAssistDTO, {
      vertexId: '00000000-0000-0000-0000-000000000001',
      userPrompt: 'a'.repeat(4000),
    });
    const errors = await validate(instance);
    const promptError = errors.find((e) => e.property === 'userPrompt');
    expect(promptError).toBeUndefined();
  });

  it('accepts a short userPrompt', async () => {
    const instance = plainToInstance(StreamComponentAssistDTO, {
      vertexId: '00000000-0000-0000-0000-000000000001',
      userPrompt: 'Set the channel to #engineering.',
    });
    const errors = await validate(instance);
    const promptError = errors.find((e) => e.property === 'userPrompt');
    expect(promptError).toBeUndefined();
  });
});

describe('StreamComponentAssistDTO — the settings that the canvas has', () => {
  const errorsOf = (settings?: unknown) => validate(plainToInstance(StreamComponentAssistDTO, { vertexId: '0198b2a4-7c1e-7abc-8def-0123456789ab', userPrompt: 'p', settings }), { whitelist: true, forbidNonWhitelisted: true });

  it.each([[{ url: 'https://a.example', headers: { a: [1] } }], [undefined]])('takes %j', async (settings) => {
    expect(await errorsOf(settings)).toEqual([]);
  });

  it.each([['text'], [[1]], [3]])('refuses %j', async (settings) => {
    expect(await errorsOf(settings)).toHaveLength(1);
  });

  it('hands them to the service', async () => {
    const stream$ = jest.fn().mockResolvedValue(undefined);
    await new ComponentAssistController({ stream$ } as never).stream('o', 'f', { vertexId: 'v', userPrompt: 'p', settings: { url: 'u' } }, response() as never);
    expect(stream$).toHaveBeenCalledWith('o', 'f', 'v', 'p', expect.anything(), { url: 'u' });
  });
});
