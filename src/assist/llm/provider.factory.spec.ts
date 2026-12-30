import { jest as jestEsm } from '@jest/globals';
import { BadRequestException } from '@nestjs/common';
import { AssistProviderENUM } from '@kineticflux/shared-dto';
import type { LlmProvider, LlmCredential } from './types.js';

// ── ESM mocks (mirror fetchPinned.spec split): drive resolveAndValidatePinnedTarget
// + buildPinnedAgent with a controllable DNS resolver + captured undici Agent, and
// stub the LLM SDK constructors so we can assert the pinned `fetch` egress is threaded
// into the SDK on the BYO-baseUrl path. All declared BEFORE the dynamic SUT import.

// node:dns/promises.lookup — models the single-resolution pin (no real network).
const dns = { lookup: jest.fn() };
jestEsm.unstable_mockModule('node:dns/promises', () => ({ lookup: dns.lookup }));

// undici Agent + fetch. Capture every Agent so we can assert the SDK's injected
// `fetch` uses THIS pinned dispatcher (pinnedFetch === undici.fetch).
const agentInstances: Array<{ connect: { lookup: unknown }; close: jest.Mock }> = [];
class FakeAgent {
  connect: { lookup: unknown };
  close = jest.fn(() => Promise.resolve(undefined));
  constructor(opts: { connect: { lookup: unknown } }) {
    this.connect = opts.connect;
    agentInstances.push(this);
  }
}
const undiciFetch = jest.fn((_input?: unknown, _init?: { redirect?: string; dispatcher?: unknown }) => Promise.resolve(new Response('{}')));
jestEsm.unstable_mockModule('undici', () => ({ Agent: FakeAgent, fetch: undiciFetch }));

// Capture the ClientOptions each SDK client is constructed with.
const anthropicCtor = jest.fn();
class FakeAnthropic {
  constructor(opts: unknown) {
    anthropicCtor(opts);
  }
}
jestEsm.unstable_mockModule('@anthropic-ai/sdk', () => ({ default: FakeAnthropic }));
const openaiCtor = jest.fn();
class FakeOpenAI {
  constructor(opts: unknown) {
    openaiCtor(opts);
  }
}
jestEsm.unstable_mockModule('openai', () => ({ default: FakeOpenAI }));

const { ProviderFactory, buildLlmProvider, apiKeyCredential, LLM_CLIENT_MAX_RETRIES, METERED_LLM_MAX_RETRIES } = await import('./provider.factory.js');
const { AnthropicProvider } = await import('./anthropic.provider.js');
const { OpenAiProvider } = await import('./openai.provider.js');
const { SsrfPolicyError } = await import('../../shared/network/fetchPinned.js');

const apiKeyCred = (baseUrl: string | null = null): LlmCredential => ({ kind: 'api_key', apiKey: 'k', baseUrl });

type SdkOpts = { apiKey?: string; baseURL?: string; fetch?: typeof fetch; maxRetries?: number };

/** The last options the mocked Anthropic client was constructed with. */
function lastAnthropicOpts(): SdkOpts {
  const calls = anthropicCtor.mock.calls as unknown as Array<[SdkOpts]>;
  return calls.at(-1)?.[0] ?? {};
}

/** The last options the mocked OpenAI client was constructed with. */
function lastOpenAiOpts(): SdkOpts {
  const calls = openaiCtor.mock.calls as unknown as Array<[SdkOpts]>;
  return calls.at(-1)?.[0] ?? {};
}

beforeEach(() => {
  jest.clearAllMocks();
  agentInstances.length = 0;
});

describe('apiKeyCredential', () => {
  it('builds an api_key credential from key + baseUrl', () => {
    expect(apiKeyCredential('sk', null)).toEqual({ kind: 'api_key', apiKey: 'sk', baseUrl: null });
    expect(apiKeyCredential('sk', 'http://localhost:11434')).toEqual({ kind: 'api_key', apiKey: 'sk', baseUrl: 'http://localhost:11434' });
  });
});

describe('ProviderFactory', () => {
  it('builds an AnthropicProvider for ANTHROPIC (no baseUrl → no pin, no DNS)', async () => {
    const f = new ProviderFactory();
    const p = await f.forResolvedConfig({ provider: AssistProviderENUM.ANTHROPIC, credential: apiKeyCred() });
    expect(p).toBeInstanceOf(AnthropicProvider);
    // First-party host: no baseUrl → the SDK gets NO baseURL, and we never resolve/pin anything.
    // Its fetch is the ordinary one, only with a limit for the answer.
    expect(dns.lookup).not.toHaveBeenCalled();
    expect(typeof lastAnthropicOpts().fetch).toBe('function');
    expect(agentInstances).toHaveLength(0);
    expect(lastAnthropicOpts().baseURL).toBeUndefined();
  });

  it('builds an OpenAiProvider for OPENAI (no baseUrl → no pin)', async () => {
    const f = new ProviderFactory();
    const p = await f.forResolvedConfig({ provider: AssistProviderENUM.OPENAI, credential: apiKeyCred() });
    expect(p).toBeInstanceOf(OpenAiProvider);
    expect(typeof lastOpenAiOpts().fetch).toBe('function');
    expect(agentInstances).toHaveLength(0);
  });

  it('throws BadRequestException for a not-yet-supported provider (BEDROCK, Phase 3)', async () => {
    const f = new ProviderFactory();
    await expect(f.forResolvedConfig({ provider: 'BEDROCK' as AssistProviderENUM, credential: apiKeyCred() })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('returns the injected test override when set', async () => {
    const f = new ProviderFactory();
    const fake = {} as LlmProvider;
    f.setOverrideForTest(fake);
    const p = await f.forResolvedConfig({ provider: AssistProviderENUM.ANTHROPIC, credential: apiKeyCred() });
    expect(p).toBe(fake);
  });
});

describe('buildLlmProvider: the size of an answer', () => {
  const tooLarge = () => Promise.resolve(new Response(new Uint8Array(9 * 1024 * 1024)));

  it.each([
    [AssistProviderENUM.ANTHROPIC, null, lastAnthropicOpts],
    [AssistProviderENUM.OPENAI, null, lastOpenAiOpts],
    [AssistProviderENUM.OLLAMA, 'https://93.184.216.34', lastAnthropicOpts],
    [AssistProviderENUM.OPENAI, 'https://93.184.216.34', lastOpenAiOpts],
  ])('has a limit for %s at %s', async (provider, baseUrl, lastOpts) => {
    const ordinary = jest.spyOn(globalThis, 'fetch').mockImplementation(tooLarge);
    undiciFetch.mockImplementationOnce(tooLarge);
    dns.lookup.mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }]);
    try {
      await buildLlmProvider({ provider, credential: apiKeyCred(baseUrl) });
      const answer = await lastOpts().fetch!('https://93.184.216.34/v1');
      await expect(answer.arrayBuffer()).rejects.toThrow('more than 8 MB');
    } finally {
      ordinary.mockRestore();
      undiciFetch.mockReset().mockImplementation(() => Promise.resolve(new Response('{}')));
      dns.lookup.mockReset();
    }
  });
});

describe('buildLlmProvider — BYO Ollama baseUrl pinning (SVC-SEC-048)', () => {
  it('resolves+validates+pins a public BYO baseUrl ONCE and threads a pinned fetch + baseURL into the SDK', async () => {
    dns.lookup.mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }]);

    const p = await buildLlmProvider({ provider: AssistProviderENUM.OLLAMA, credential: apiKeyCred('http://ollama.example.com:11434') });
    expect(p).toBeInstanceOf(AnthropicProvider);

    // Single resolution (the property that closes the rebinding TOCTOU) + exactly one
    // pinned Agent built from the validated addresses.
    expect(dns.lookup).toHaveBeenCalledTimes(1);
    expect(agentInstances).toHaveLength(1);

    // The SDK is constructed WITH the BYO baseURL and a custom pinned `fetch`.
    expect(lastAnthropicOpts().baseURL).toBe('http://ollama.example.com:11434');
    expect(typeof lastAnthropicOpts().fetch).toBe('function');
  });

  it('the injected fetch pins egress to the validated Agent (dispatcher = pinned Agent) and forbids redirects (SVC-SEC-048 redirect vector)', async () => {
    dns.lookup.mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }]);
    await buildLlmProvider({ provider: AssistProviderENUM.OLLAMA, credential: apiKeyCred('http://ollama.example.com:11434') });

    const injectedFetch = lastAnthropicOpts().fetch;
    expect(injectedFetch).toBeDefined();
    await injectedFetch?.('http://ollama.example.com:11434/api/foo');

    // Egress went through undici's fetch with the pinned Agent as the dispatcher —
    // the SDK can never re-resolve to a different (private) IP.
    expect(undiciFetch).toHaveBeenCalledTimes(1);
    const [, init] = undiciFetch.mock.calls[0] as unknown as [unknown, { dispatcher?: unknown; redirect?: string }];
    expect(init.dispatcher).toBe(agentInstances[0]);
    // redirect:'error' closes the redirect-vector SSRF: the pinned Agent's
    // connect.lookup only intercepts HOSTNAMES, so undici's default redirect:'follow'
    // would send a `302 → http://169.254.169.254/…` (IP literal in Location) straight
    // PAST the pin. Forcing 'error' makes undici reject any 3xx instead. If this line
    // regresses, the fix is gone.
    expect(init.redirect).toBe('error');
  });

  it('rejects a redirecting BYO endpoint — redirect:error makes undici throw on a 3xx instead of following past the pin', async () => {
    dns.lookup.mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }]);
    await buildLlmProvider({ provider: AssistProviderENUM.OLLAMA, credential: apiKeyCred('http://ollama.example.com:11434') });
    const injectedFetch = lastAnthropicOpts().fetch;

    // Model a BYO server that answers 302 → http://169.254.169.254/ (metadata). This
    // mirrors undici's real contract: with redirect:'error' it throws a TypeError on a
    // 3xx; with the default redirect:'follow' it would FOLLOW the Location — and the
    // hostname-only pin does NOT cover a literal-IP Location, so the follow would reach
    // the private target. If the fix regresses, init.redirect is undefined → the
    // else-branch resolves → this expectation FAILS.
    undiciFetch.mockImplementationOnce((_input?: unknown, init?: { redirect?: string }) => (init?.redirect === 'error' ? Promise.reject(new TypeError('unexpected redirect')) : Promise.resolve({ ok: true } as unknown as Response)));

    await expect(injectedFetch?.('http://ollama.example.com:11434/api/foo')).rejects.toBeInstanceOf(TypeError);
  });

  it('rejects a BYO baseUrl that resolves to a blocked IP (169.254.169.254) in a deployed env — never constructs the SDK', async () => {
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      dns.lookup.mockResolvedValueOnce([{ address: '169.254.169.254', family: 4 }]);
      await expect(buildLlmProvider({ provider: AssistProviderENUM.OLLAMA, credential: apiKeyCred('http://rebind.example.com:11434') })).rejects.toBeInstanceOf(SsrfPolicyError);
      expect(anthropicCtor).not.toHaveBeenCalled();
    } finally {
      process.env.NODE_ENV = prev;
    }
  });

  it('rejects a BYO baseUrl in a deployed env when ANY resolved address is blocked (mixed-record rebinding)', async () => {
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      dns.lookup.mockResolvedValueOnce([
        { address: '93.184.216.34', family: 4 },
        { address: '169.254.169.254', family: 4 },
      ]);
      await expect(buildLlmProvider({ provider: AssistProviderENUM.OLLAMA, credential: apiKeyCred('http://mixed.example.com:11434') })).rejects.toBeInstanceOf(SsrfPolicyError);
    } finally {
      process.env.NODE_ENV = prev;
    }
  });

  it('preserves the dev/local-Ollama carve-out: localhost still resolves, pins, and builds a working client (NODE_ENV=test)', async () => {
    // In a non-deployed env allowPrivateTargets is honored: the loopback host is not
    // rejected, but we STILL resolve once + pin (rebinding stays closed).
    dns.lookup.mockResolvedValueOnce([{ address: '127.0.0.1', family: 4 }]);

    const p = await buildLlmProvider({ provider: AssistProviderENUM.OLLAMA, credential: apiKeyCred('http://localhost:11434') });
    expect(p).toBeInstanceOf(AnthropicProvider);
    expect(agentInstances).toHaveLength(1);
    expect(lastAnthropicOpts().baseURL).toBe('http://localhost:11434');
    expect(typeof lastAnthropicOpts().fetch).toBe('function');
  });

  it('rejects a private/loopback BYO baseUrl in a DEPLOYED env (carve-out inert in prod/staging)', async () => {
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      // Literal loopback IP: rejected without any DNS lookup in a deployed env.
      await expect(buildLlmProvider({ provider: AssistProviderENUM.OLLAMA, credential: apiKeyCred('http://127.0.0.1:11434') })).rejects.toBeInstanceOf(SsrfPolicyError);
      expect(anthropicCtor).not.toHaveBeenCalled();
      expect(dns.lookup).not.toHaveBeenCalled();
    } finally {
      process.env.NODE_ENV = prev;
    }
  });
});

/**
 * RES-SVC-15. Both SDKs default `maxRetries` to 2 AND apply `timeout` per
 * attempt, so the adapters' advertised per-call constants (90s stream, 60s
 * complete, 120s diagnosis) were silently a third of the real worst case.
 * Pinning the cap is what makes those numbers mean what they say.
 */
describe('LLM SDK client retry cap (RES-SVC-15)', () => {
  it('pins maxRetries on the Anthropic client — with and without a BYO baseUrl', async () => {
    await buildLlmProvider({ provider: AssistProviderENUM.ANTHROPIC, credential: apiKeyCred(null) });
    expect(lastAnthropicOpts().maxRetries).toBe(LLM_CLIENT_MAX_RETRIES);

    dns.lookup.mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }]);
    await buildLlmProvider({ provider: AssistProviderENUM.ANTHROPIC, credential: apiKeyCred('https://llm.example.com') });
    const pinned = lastAnthropicOpts();
    expect(pinned.maxRetries).toBe(LLM_CLIENT_MAX_RETRIES);
    // The pin must survive alongside the retry cap — neither option displaces the other.
    expect(typeof pinned.fetch).toBe('function');
  });

  it('pins maxRetries on the OpenAI client', async () => {
    await buildLlmProvider({ provider: AssistProviderENUM.OPENAI, credential: apiKeyCred(null) });
    expect(lastOpenAiOpts().maxRetries).toBe(LLM_CLIENT_MAX_RETRIES);
  });

  it('caps retries at a finite, small number — the point is a computable worst case', () => {
    expect(Number.isInteger(LLM_CLIENT_MAX_RETRIES)).toBe(true);
    expect(LLM_CLIENT_MAX_RETRIES).toBeLessThan(2); // strictly tighter than the SDK default
    expect(LLM_CLIENT_MAX_RETRIES).toBeGreaterThanOrEqual(0);
  });
});

/**
 * Metered/billed callers pass a per-call maxRetries override so an SDK auto-retry
 * (which fires AFTER the request may already have reached the provider) can't
 * double-GENERATE on the provider's bill — svc meters the org once via
 * idempotency, so a retry over-pays the upstream provider and undercounts svc's
 * own cost metric. Every current buildLlmProvider consumer is such a call.
 */
describe('per-call maxRetries override (metered LLM calls)', () => {
  it('METERED_LLM_MAX_RETRIES is exactly 0 — the SDK auto-retry is fully off for billed calls', () => {
    expect(METERED_LLM_MAX_RETRIES).toBe(0);
  });

  it('threads maxRetries:0 into the Anthropic client when a caller overrides it', async () => {
    await buildLlmProvider({ provider: AssistProviderENUM.ANTHROPIC, credential: apiKeyCred(null) }, { maxRetries: METERED_LLM_MAX_RETRIES });
    expect(lastAnthropicOpts().maxRetries).toBe(0);
  });

  it('threads maxRetries:0 into the OpenAI client when a caller overrides it', async () => {
    await buildLlmProvider({ provider: AssistProviderENUM.OPENAI, credential: apiKeyCred(null) }, { maxRetries: METERED_LLM_MAX_RETRIES });
    expect(lastOpenAiOpts().maxRetries).toBe(0);
  });

  it('the override survives the BYO-baseUrl pinned path — maxRetries:0 AND the pinned fetch both reach the SDK', async () => {
    dns.lookup.mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }]);
    await buildLlmProvider({ provider: AssistProviderENUM.ANTHROPIC, credential: apiKeyCred('https://llm.example.com') }, { maxRetries: METERED_LLM_MAX_RETRIES });
    const pinned = lastAnthropicOpts();
    expect(pinned.maxRetries).toBe(0);
    expect(typeof pinned.fetch).toBe('function');
    expect(pinned.baseURL).toBe('https://llm.example.com');
  });

  it('omitting the override keeps the non-metered default — the two paths are distinct', async () => {
    await buildLlmProvider({ provider: AssistProviderENUM.ANTHROPIC, credential: apiKeyCred(null) });
    expect(lastAnthropicOpts().maxRetries).toBe(LLM_CLIENT_MAX_RETRIES);
    expect(lastAnthropicOpts().maxRetries).not.toBe(METERED_LLM_MAX_RETRIES);

    await buildLlmProvider({ provider: AssistProviderENUM.ANTHROPIC, credential: apiKeyCred(null) }, { maxRetries: METERED_LLM_MAX_RETRIES });
    expect(lastAnthropicOpts().maxRetries).toBe(0);
  });

  it('ProviderFactory.forResolvedConfig forwards the override to the SDK client', async () => {
    const f = new ProviderFactory();
    await f.forResolvedConfig({ provider: AssistProviderENUM.OPENAI, credential: apiKeyCred(null) }, { maxRetries: METERED_LLM_MAX_RETRIES });
    expect(lastOpenAiOpts().maxRetries).toBe(0);
  });
});
