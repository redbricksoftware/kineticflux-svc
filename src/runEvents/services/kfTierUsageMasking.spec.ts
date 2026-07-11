import { KF_TIER_MASKED_IDENTITY, maskKfTierUsageIdentity } from './kfTierUsageMasking.js';

/**
 * SEC-B-01 (security review, Flux B Task 21). Direct unit coverage of the
 * pure masking function shared by StreamToPubSubBridge.poll() and
 * RunEventsService.pipeStream() — the two run-event read/stream surfaces
 * that carry usage[] to org users outside the TIER_MODEL_DISCLOSE gate.
 */
describe('maskKfTierUsageIdentity', () => {
  it('masks provider/model on a KF_TIER usage record and preserves everything else', () => {
    const payload = JSON.stringify({
      type: 'vertex-built',
      runId: 'run-1',
      usage: [
        {
          inputTokens: 100,
          outputTokens: 50,
          provider: 'anthropic',
          model: 'claude-sonnet-4-6',
          providerSource: 'KF_TIER',
          tierKey: 'FOCUS',
          tierVersion: '1.0.0',
        },
      ],
    });

    const out = JSON.parse(maskKfTierUsageIdentity(payload)) as { usage: Array<Record<string, unknown>> };

    expect(out.usage[0]['provider']).toBe(KF_TIER_MASKED_IDENTITY);
    expect(out.usage[0]['model']).toBe(KF_TIER_MASKED_IDENTITY);
    expect(out.usage[0]['providerSource']).toBe('KF_TIER');
    expect(out.usage[0]['tierKey']).toBe('FOCUS');
    expect(out.usage[0]['tierVersion']).toBe('1.0.0');
    expect(out.usage[0]['inputTokens']).toBe(100);
    expect(out.usage[0]['outputTokens']).toBe(50);
  });

  it('leaves a BYO record (providerSource absent) byte-identical', () => {
    const payload = JSON.stringify({ type: 'vertex-built', runId: 'run-1', usage: [{ inputTokens: 1, outputTokens: 1, provider: 'openai', model: 'gpt-5' }] });
    expect(maskKfTierUsageIdentity(payload)).toBe(payload);
  });

  it('leaves a BYO record with providerSource explicitly BYO byte-identical', () => {
    const payload = JSON.stringify({ type: 'vertex-built', runId: 'run-1', usage: [{ inputTokens: 1, outputTokens: 1, provider: 'openai', model: 'gpt-5', providerSource: 'BYO' }] });
    expect(maskKfTierUsageIdentity(payload)).toBe(payload);
  });

  it('masks only the KF_TIER entries in a mixed usage[] array', () => {
    const payload = JSON.stringify({
      type: 'vertex-built',
      runId: 'run-1',
      usage: [
        { inputTokens: 1, outputTokens: 1, provider: 'openai', model: 'gpt-5', providerSource: 'BYO' },
        { inputTokens: 2, outputTokens: 2, provider: 'anthropic', model: 'claude-sonnet-4-6', providerSource: 'KF_TIER', tierKey: 'FOCUS', tierVersion: '1.0.0' },
      ],
    });

    const out = JSON.parse(maskKfTierUsageIdentity(payload)) as { usage: Array<Record<string, unknown>> };

    expect(out.usage[0]['provider']).toBe('openai');
    expect(out.usage[1]['provider']).toBe(KF_TIER_MASKED_IDENTITY);
  });

  it('returns the original string unchanged when usage is absent', () => {
    const payload = JSON.stringify({ type: 'vertex-started', runId: 'run-1', vertexId: 'v1' });
    expect(maskKfTierUsageIdentity(payload)).toBe(payload);
  });

  it('returns the original string unchanged when usage is an empty array', () => {
    const payload = JSON.stringify({ type: 'vertex-built', runId: 'run-1', usage: [] });
    expect(maskKfTierUsageIdentity(payload)).toBe(payload);
  });

  it('is safe against unparseable JSON — returns the input unchanged', () => {
    const notJson = '{not-valid-json';
    expect(maskKfTierUsageIdentity(notJson)).toBe(notJson);
  });

  it('is safe against a null entry in usage[]', () => {
    const payload = JSON.stringify({ type: 'vertex-built', runId: 'run-1', usage: [null] });
    expect(() => maskKfTierUsageIdentity(payload)).not.toThrow();
  });
});
