import { CommunityTemplateLlmScreen } from './communityTemplateLlmScreen.service.js';

const graph = { nodes: [], edges: [] };
const meta = { name: 'My template', description: null };

function screenWith(resolved: unknown, completeImpl?: jest.Mock) {
  const assistConfig = { resolveForOrg: jest.fn().mockResolvedValue(resolved) };
  const svc = new CommunityTemplateLlmScreen(assistConfig as never);
  if (completeImpl) {
    // Test seam: bypass buildLlmProvider and stub the provider directly.
    // Not `async` (no internal await) — `await this.buildProvider(...)` in the
    // service still resolves this plain object fine; keeps require-await quiet.
    (svc as unknown as { buildProvider: unknown }).buildProvider = () => ({ complete: completeImpl });
  }
  return svc;
}

describe('CommunityTemplateLlmScreen', () => {
  it('returns UNAVAILABLE when assist config is not OK', async () => {
    const svc = screenWith({ status: 'NOT_CONFIGURED', reason: 'platform_key_not_set' });
    const res = await svc.screen(graph, meta, 'org-1');
    expect(res.outcome).toBe('UNAVAILABLE');
    expect(res.findings[0]?.code).toBe('llm_unavailable');
  });

  it('parses a CLEAN verdict', async () => {
    const complete = jest.fn().mockResolvedValue({ text: '{"verdict":"CLEAN","findings":[]}' });
    const svc = screenWith({ status: 'OK', provider: 'ANTHROPIC', modelId: 'm', apiKey: 'k', baseUrl: null }, complete);
    const res = await svc.screen(graph, meta, 'org-1');
    expect(res).toEqual({ outcome: 'CLEAN', findings: [] });
  });

  it('parses a FLAGGED verdict into llm_flag findings', async () => {
    const complete = jest.fn().mockResolvedValue({
      text: '```json\n{"verdict":"FLAGGED","findings":[{"code":"suspicious_intent","detail":"exfiltrates data"}]}\n```',
    });
    const svc = screenWith({ status: 'OK', provider: 'ANTHROPIC', modelId: 'm', apiKey: 'k', baseUrl: null }, complete);
    const res = await svc.screen(graph, meta, 'org-1');
    expect(res.outcome).toBe('FLAGGED');
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- expect.stringContaining() is typed `any` in @types/jest.
    expect(res.findings[0]).toMatchObject({ code: 'llm_flag', detail: expect.stringContaining('exfiltrates') });
  });

  it('unparseable output → FLAGGED llm_unparseable (fail-closed)', async () => {
    const complete = jest.fn().mockResolvedValue({ text: 'looks fine to me!' });
    const svc = screenWith({ status: 'OK', provider: 'ANTHROPIC', modelId: 'm', apiKey: 'k', baseUrl: null }, complete);
    const res = await svc.screen(graph, meta, 'org-1');
    expect(res.outcome).toBe('FLAGGED');
    expect(res.findings[0]?.code).toBe('llm_unparseable');
  });

  it('provider throw → ERROR (fail-closed)', async () => {
    const complete = jest.fn().mockRejectedValue(new Error('boom'));
    const svc = screenWith({ status: 'OK', provider: 'ANTHROPIC', modelId: 'm', apiKey: 'k', baseUrl: null }, complete);
    const res = await svc.screen(graph, meta, 'org-1');
    expect(res.outcome).toBe('ERROR');
  });

  // Fix wave 1, Minor: bound the LLM call so a hung provider can't sit past
  // the 15-min stale-SCANNING reconciler window — the precondition for the
  // orchestrator's success-write durability guard (Important 1) to matter.
  it('hung provider call times out (60s) and aborts → outcome ERROR (fail-closed)', async () => {
    jest.useFakeTimers();
    try {
      const hangingComplete = jest.fn(
        (_req: unknown, signal: AbortSignal) =>
          new Promise<never>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(new Error('aborted')));
          }),
      );
      const svc = screenWith({ status: 'OK', provider: 'ANTHROPIC', modelId: 'm', apiKey: 'k', baseUrl: null }, hangingComplete);
      const resultPromise = svc.screen(graph, meta, 'org-1');
      await jest.advanceTimersByTimeAsync(60_000);
      const res = await resultPromise;
      expect(res.outcome).toBe('ERROR');
    } finally {
      jest.useRealTimers();
    }
  });

  it('clears the timeout timer after a normal completion (no leaked timer)', async () => {
    const clearSpy = jest.spyOn(global, 'clearTimeout');
    const complete = jest.fn().mockResolvedValue({ text: '{"verdict":"CLEAN","findings":[]}' });
    const svc = screenWith({ status: 'OK', provider: 'ANTHROPIC', modelId: 'm', apiKey: 'k', baseUrl: null }, complete);
    await svc.screen(graph, meta, 'org-1');
    expect(clearSpy).toHaveBeenCalled();
    clearSpy.mockRestore();
  });
});
