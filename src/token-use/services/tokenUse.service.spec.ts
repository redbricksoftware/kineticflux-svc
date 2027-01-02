import { Logger } from '@nestjs/common';
import type { LlmUsageWireDTO } from '@kineticflux/shared-dto';
import type { Repository } from 'typeorm';
import type { PricingCacheService } from '../../cost/pricing-cache.service.js';
import { anthropicUsage, openaiResponsesUsage } from '../../assist/llm/usage.js';
import type { UsageRecord } from '../../token-svc/usage/usageRecord.js';
import type { TokenUseCounted, TokenUseDay } from '../entities/tokenUse.entity.js';
import { MAX_ROWS, TokenUseService, useOfStep } from './tokenUse.service.js';

const ORG = '11111111-1111-4111-8111-111111111111';
const price = { inputPerMtok: 2, outputPerMtok: 10, cacheReadPerMtok: 0.1, cacheCreationPerMtok: 2.5 };

function make(rows: unknown[] = []) {
  const write = jest.fn<Promise<unknown>, [string, unknown[]]>().mockResolvedValue([]);
  const read = jest.fn().mockResolvedValue(rows);
  const pricing = { lookup: jest.fn((model: string) => (model === 'claude-sonnet-5-6' ? price : null)) };
  const service = new TokenUseService({ query: write } as unknown as Repository<TokenUseCounted>, { query: read } as unknown as Repository<TokenUseDay>, pricing as unknown as PricingCacheService);
  return { service, write, read, written: () => write.mock.calls.map(([, [org, key, day, uses]]) => ({ org, key, day, uses: JSON.parse(uses as string) as unknown })) };
}

const record = (over: Partial<UsageRecord> = {}): UsageRecord => ({
  orgId: ORG,
  name: 'assist_turn',
  occurredAt: '2026-08-01T23:59:59.999Z',
  llm: 'anthropic',
  model: 'claude-sonnet-5-6',
  inputTokens: '10',
  outputTokens: '20',
  cacheWriteTokens: '30',
  cacheReadTokens: '40',
  idempotencyKey: 'k',
  payer: { source: 'BYO' },
  ...over,
});

afterEach(() => jest.restoreAllMocks());

describe('useOfStep', () => {
  const wire = (over: object) => useOfStep({ provider: 'anthropic', model: 'm', inputTokens: 1, outputTokens: 2, ...over });

  it('takes the four counters, and 0 for those that are left out', () => {
    expect(wire({})).toEqual({ vendor: 'anthropic', model: 'm', inputTokens: '1', outputTokens: '2', cacheReadTokens: '0', cacheWriteTokens: '0' });
    expect(wire({ cacheReadTokens: 3, cacheCreationTokens: 4 })).toMatchObject({ cacheReadTokens: '3', cacheWriteTokens: '4' });
  });

  it.each([[-5], [NaN], [Infinity], ['abc'], [null], [{}]])('counts %p as 0', (bad) => expect(wire({ inputTokens: bad }).inputTokens).toBe('0'));

  it('takes whole numbers only, in the plain form that the database reads', () => {
    expect(wire({ inputTokens: 1.9 }).inputTokens).toBe('1');
    expect(wire({ inputTokens: 1e300 }).inputTokens).toBe('9007199254740991');
  });

  it('never has the model that a tier chose', () => {
    const use = wire({ provider: 'openai', model: 'gpt-6-luna', providerSource: 'KF_TIER', tierKey: 'FOCUS' });
    expect(use).toMatchObject({ vendor: 'kf-tier', model: 'FOCUS' });
    expect(wire({ provider: 'openai', model: 'gpt-6-luna', providerSource: 'KF_TIER' })).toMatchObject({ vendor: 'kf-tier', model: 'unknown' });
  });

  it('says unknown where no model is named, and has one name for a vendor', () => {
    expect(wire({ provider: '', model: undefined })).toMatchObject({ vendor: 'unknown', model: 'unknown' });
    expect(useOfStep(null as unknown as LlmUsageWireDTO)).toMatchObject({ vendor: 'unknown', inputTokens: '0' });
    expect(wire({ provider: 'gemini' }).vendor).toBe('google');
  });

  it('makes names storable and short', () => {
    expect(wire({ model: 'a\0b' }).model).toBe('a\uFFFDb');
    expect(wire({ model: 'x'.repeat(199) + '\u{1F600}' }).model).toBe('x'.repeat(199) + '\uFFFD');
  });
});

describe('TokenUseService', () => {
  it('counts a call of svc with the key and the day of its record', async () => {
    const { service, written } = make();
    await service.countOwnCall(record());
    expect(written()).toEqual([{ org: ORG, key: 'k', day: '2026-08-01', uses: [{ vendor: 'anthropic', model: 'claude-sonnet-5-6', inputTokens: '10', outputTokens: '20', cacheReadTokens: '40', cacheWriteTokens: '30' }] }]);
  });

  it('has each token once, whichever way the vendor reports its cache', async () => {
    // Both are a prompt of 1000 tokens, 600 of them from the cache. OpenAI counts those in the input, too.
    const openai = openaiResponsesUsage({ input_tokens: 1000, output_tokens: 50, input_tokens_details: { cached_tokens: 600 }, output_tokens_details: { reasoning_tokens: 30 } });
    const anthropic = anthropicUsage({ input_tokens: 400, output_tokens: 50, cache_read_input_tokens: 600 });
    for (const u of [openai, anthropic]) {
      const { service, written } = make();
      await service.countOwnCall(record({ inputTokens: String(u.inputTokens), outputTokens: String(u.outputTokens), cacheReadTokens: String(u.cacheReadTokens), cacheWriteTokens: String(u.cacheCreationTokens) }));
      expect(written()[0].uses).toEqual([expect.objectContaining({ inputTokens: '400', cacheReadTokens: '600', cacheWriteTokens: '0', outputTokens: '50' })]);
    }
  });

  it('writes nothing for speech, which has no tokens', async () => {
    const { service, write } = make();
    await service.count(ORG, 'k', '2026-08-01T00:00:00Z', [useOfStep({ provider: 'deepgram', model: 'nova', inputTokens: 0, outputTokens: 0, durationSec: 12 })]);
    expect(write).not.toHaveBeenCalled();
  });

  it.each([['not a time'], [undefined], ['2999-01-01T00:00:00Z'], [9e15], ['-000001-01-01T00:00:00Z']])('takes today for the time %p', async (at) => {
    jest.useFakeTimers({ now: new Date('2026-09-09T10:00:00Z') });
    try {
      const { service, written } = make();
      await service.count(ORG, 'k', at, [useOfStep({ provider: 'p', model: 'm', inputTokens: 1, outputTokens: 0 })]);
      expect(written()[0].day).toBe('2026-09-09');
    } finally {
      jest.useRealTimers();
    }
  });

  it('a step rejects while the database is away, a call of svc only logs what is missing', async () => {
    const { service, write } = make();
    write.mockRejectedValue(new Error('no database'));
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    await expect(service.count(ORG, 'k', null, [useOfStep({ provider: 'p', model: 'm', inputTokens: 1, outputTokens: 0 })])).rejects.toThrow('no database');
    await expect(service.countOwnCall(record())).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/key=k at=2026-08-01T23:59:59.999Z .*"cacheReadTokens":"40".*no database/));
  });

  it('a call of svc does not wait for a database that hangs', async () => {
    jest.useFakeTimers();
    try {
      const { service, write } = make();
      write.mockReturnValue(new Promise(() => undefined));
      let over = false;
      const counting = service.countOwnCall(record()).then(() => (over = true));
      await jest.advanceTimersByTimeAsync(1_900);
      expect(over).toBe(false);
      await jest.advanceTimersByTimeAsync(200);
      await counting;
      expect(over).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  const row = (over: object = {}) => ({ day: '2026-08-01', vendor: 'anthropic', model: 'claude-sonnet-5-6', inputTokens: '1000000', outputTokens: '100000', cacheReadTokens: '1000000', cacheWriteTokens: '200000', calls: '3', ...over });

  it('adds up beyond what a number can hold, and estimates only what has a price', async () => {
    const big = '9007199254740993';
    const { service } = make([row(), row({ model: 'mine', inputTokens: big }), row({ vendor: 'kf-tier', model: 'claude-sonnet-5-6' })]);
    const { totals, rows } = await service.read(ORG, '2026-08-01', '2026-08-02');
    expect(totals).toEqual({ inputTokens: '9007199256740993', outputTokens: '300000', cacheReadTokens: '3000000', cacheWriteTokens: '600000', calls: '9' });
    // 2 + 1 + 0.1 + 0.5 dollars
    expect(rows.map((r) => r.estimatedCostMicros)).toEqual(['3600000', null, null]);
  });

  it('refuses a period with more rows than one answer has', async () => {
    const { service } = make(Array.from({ length: MAX_ROWS + 1 }, () => row()));
    await expect(service.read(ORG, '2026-01-01', '2026-12-31')).rejects.toMatchObject({ status: 422 });
  });
});
