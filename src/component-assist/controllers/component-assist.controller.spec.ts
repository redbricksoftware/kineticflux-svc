import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { ComponentAssistController, StreamComponentAssistDTO } from './component-assist.controller.js';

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
