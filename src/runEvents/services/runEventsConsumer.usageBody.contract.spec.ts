/**
 * Wire-contract guard for the svc → token-svc usage POST body.
 *
 * `RunEventsConsumerService.resolveUsage` builds a plain `usageBody` object and
 * POSTs it to token-svc's admin usage endpoint, which validates it against
 * `PostAdminUsageDTO` under `{ whitelist, forbidNonWhitelisted }`. If svc adds a
 * field the DTO doesn't declare (or drops a required one), the POST 422s at
 * runtime and usage silently fails to bill. This test pins the body shape —
 * including the non-token `durationSec` / `characterCount` fields added for
 * STT/TTS — against the shared DTO so drift fails at build time, not in prod.
 *
 * Mirrors the artifact wire-contract guard (M20) and the meta memory:
 * the /internal + run-event boundaries need contract tests validating the wire
 * body against the shared DTO.
 */
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { PostAdminUsageDTO } from '../../token-svc/dto/index.js';

const VALIDATION_OPTS = { whitelist: true, forbidNonWhitelisted: true };

/** The exact shape resolveUsage builds (token-only record). */
function tokenUsageBody(overrides: Record<string, unknown> = {}) {
  return {
    orgId: '00000000-0000-4000-8000-000000000000',
    name: 'flow-run:v-abc',
    occurredAt: '2026-06-05T00:00:00.000Z',
    llm: 'anthropic',
    model: 'claude-sonnet-4-6',
    inputTokens: '100',
    outputTokens: '200',
    cacheWriteTokens: '0',
    cacheReadTokens: '0',
    idempotencyKey: 'fr-1:v-abc:123',
    metadata: { flowRunId: 'fr-1', vertexId: 'v-abc' },
    ...overrides,
  };
}

describe('svc → token-svc usageBody ⟷ PostAdminUsageDTO contract', () => {
  it('validates a token-only usage body', () => {
    const dto = plainToInstance(PostAdminUsageDTO, tokenUsageBody());
    expect(validateSync(dto, VALIDATION_OPTS)).toHaveLength(0);
  });

  it('validates an STT body carrying durationSec', () => {
    const dto = plainToInstance(PostAdminUsageDTO, tokenUsageBody({ inputTokens: '0', outputTokens: '0', model: 'whisper-1', llm: 'openai', durationSec: '600' }));
    expect(validateSync(dto, VALIDATION_OPTS)).toHaveLength(0);
  });

  it('validates a decimal durationSec (fractional audio seconds)', () => {
    const dto = plainToInstance(PostAdminUsageDTO, tokenUsageBody({ inputTokens: '0', outputTokens: '0', model: 'whisper-1', llm: 'openai', durationSec: '12.5' }));
    expect(validateSync(dto, VALIDATION_OPTS)).toHaveLength(0);
  });

  it('validates a TTS body carrying characterCount', () => {
    const dto = plainToInstance(PostAdminUsageDTO, tokenUsageBody({ inputTokens: '0', outputTokens: '0', model: 'tts-1', llm: 'openai', characterCount: '2000' }));
    expect(validateSync(dto, VALIDATION_OPTS)).toHaveLength(0);
  });

  it('rejects an unknown top-level property (forbidNonWhitelisted)', () => {
    const dto = plainToInstance(PostAdminUsageDTO, tokenUsageBody({ injected: 'evil' }));
    expect(validateSync(dto, VALIDATION_OPTS).length).toBeGreaterThan(0);
  });

  it('rejects a non-numeric characterCount', () => {
    const dto = plainToInstance(PostAdminUsageDTO, tokenUsageBody({ characterCount: 'not-a-number' }));
    expect(validateSync(dto, VALIDATION_OPTS).length).toBeGreaterThan(0);
  });

  // Task 15 — actual-served providerSource/tierKey/tierVersion forwarded from
  // the runner's LlmUsageWireDTO onto the token-svc admin usage POST body.
  it('validates a KF_TIER body carrying providerSource/tierKey/tierVersion', () => {
    const dto = plainToInstance(PostAdminUsageDTO, tokenUsageBody({ providerSource: 'KF_TIER', tierKey: 'FOCUS', tierVersion: '1.0' }));
    expect(validateSync(dto, VALIDATION_OPTS)).toHaveLength(0);
  });

  it('validates a BYO body carrying only the defaulted providerSource', () => {
    const dto = plainToInstance(PostAdminUsageDTO, tokenUsageBody({ providerSource: 'BYO' }));
    expect(validateSync(dto, VALIDATION_OPTS)).toHaveLength(0);
  });

  it('rejects an unknown providerSource value', () => {
    const dto = plainToInstance(PostAdminUsageDTO, tokenUsageBody({ providerSource: 'NOT_A_SOURCE' }));
    expect(validateSync(dto, VALIDATION_OPTS).length).toBeGreaterThan(0);
  });

  it('rejects an unknown tierKey value', () => {
    const dto = plainToInstance(PostAdminUsageDTO, tokenUsageBody({ providerSource: 'KF_TIER', tierKey: 'NOT_A_TIER' }));
    expect(validateSync(dto, VALIDATION_OPTS).length).toBeGreaterThan(0);
  });
});
