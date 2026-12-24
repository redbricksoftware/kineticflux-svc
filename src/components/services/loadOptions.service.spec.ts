/**
 * LoadOptionsService unit tests.
 *
 * Uses jest.unstable_mockModule to stub node:dns/promises and undici so the
 * fetchFromConnectorInstance path (which routes through fetchPinned) can resolve 'localhost' without a real DNS
 * lookup and without opening a real network connection.
 */

import { jest as jestEsm } from '@jest/globals';
// Static type-only imports are erased at runtime — safe alongside unstable_mockModule.
import type { ComponentManifestDTO } from '@kineticflux/shared-dto';
import type { ConnectorInstanceInternalService } from '../../connectors/internal/connectorInstanceInternal.service.js';
import type { LoadOptionsServiceOptions } from './loadOptions.service.js';

// ── Mock node:dns/promises ────────────────────────────────────────────────────
// The production ssrfFetch path (no fetchImpl) calls lookup({all:true}).
// We return 127.0.0.1 (v4 loopback) so the allowedHosts check passes.
const dns = { lookup: jest.fn() };
jestEsm.unstable_mockModule('node:dns/promises', () => ({
  lookup: dns.lookup,
  default: { lookup: dns.lookup },
}));

// ── Mock undici Agent ────────────────────────────────────────────────────────
// ssrfFetch creates a pinned Agent; we stub it so no real sockets are opened.
class FakeAgent {
  connect: { lookup: unknown };
  close = jest.fn(() => Promise.resolve(undefined));
  constructor(opts: { connect: { lookup: unknown } }) {
    this.connect = opts.connect;
  }
}
// ssrfFetch's production path fetches via undici's OWN `fetch` (pinnedFetch), NOT
// globalThis.fetch — so the mock must export `fetch` and the Ollama test below stubs
// THIS mock. Declared before the dynamic import so the factory doesn't hit the TDZ.
const undiciFetchMock = jest.fn();
jestEsm.unstable_mockModule('undici', () => ({
  Agent: FakeAgent,
  fetch: undiciFetchMock,
  default: { Agent: FakeAgent, fetch: undiciFetchMock },
}));

// Dynamic imports AFTER mocks are registered (ESM requirement).
const { LoadOptionsService } = await import('./loadOptions.service.js');
const { BadRequestException, NotFoundException } = await import('@nestjs/common');
const { ComponentCategoryENUM, ComponentKindENUM, InputTypeENUM } = await import('@kineticflux/shared-dto');

const llmManifest: ComponentManifestDTO = {
  componentId: 'kineticflux.llm',
  vendor: 'kineticflux',
  name: 'llm',
  displayName: 'Language Model',
  description: '',
  icon: 'Brain',
  category: ComponentCategoryENUM.AGENT,
  kind: ComponentKindENUM.ACTION,
  version: 1,
  changelog: [],
  inputs: [
    {
      type: InputTypeENUM.DROPDOWN,
      name: 'provider',
      displayName: 'Provider',
      options: ['anthropic', 'openai', 'ollama'],
    },
    {
      type: InputTypeENUM.DROPDOWN,
      name: 'model',
      displayName: 'Model',
      options: [],
      loadOptions: {
        source: 'svc',
        allowedHosts: ['localhost', '127.0.0.1'],
        activeWhen: { provider: 'ollama' },
      },
    },
  ],
  outputs: [],
};

class FakeLlmComponentClass {
  static loadOptions = jest.fn((inputName: string, inputs: Record<string, unknown>) => {
    if (inputName !== 'model') return Promise.resolve([]);
    if (inputs.provider !== 'ollama') return Promise.resolve([]);
    return Promise.resolve([{ value: 'llama3.2:latest' }, { value: 'qwen2.5-coder:7b' }]);
  });
}

// Component that exercises fetchFromConnectorInstance
class OllamaAwareLlmClass {
  static loadOptions = jest.fn(async (inputName: string, inputs: Record<string, unknown>, ctx: { fetchFromConnectorInstance?: (id: string, path: string) => Promise<Response | null> }) => {
    if (inputName !== 'model') return [];
    if (inputs.provider !== 'ollama') return [];
    const res = await ctx.fetchFromConnectorInstance?.('conn-abc', '/api/tags');
    if (res && res.ok) {
      const data = (await res.json()) as { models?: Array<{ name: string }> };
      return (data.models ?? []).map((m: { name: string }) => ({ value: m.name }));
    }
    return [{ value: 'fallback-model' }];
  });
}

const componentClassRegistry = new Map<string, typeof FakeLlmComponentClass>([['kineticflux.llm', FakeLlmComponentClass]]);
const manifestsById = new Map<string, ComponentManifestDTO>([['kineticflux.llm', llmManifest]]);
const opts: LoadOptionsServiceOptions = { manifestsById, componentClassRegistry };

// ─── Ollama connector instance mock ─────────────────────────────────────────

function makeOllamaMockSvc(baseUrl: string) {
  return {
    resolveCredentialsEnvelope: jest.fn().mockResolvedValue({
      authType: 'OLLAMA_CONNECTION',
      creds: { baseUrl },
    }),
  };
}

describe('LoadOptionsService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // Default: dns.lookup returns 127.0.0.1 for any hostname (loopback, in allowedHosts)
    dns.lookup.mockResolvedValue([{ address: '127.0.0.1', family: 4 }]);
  });

  it('resolves a real componentId (kineticflux.llm) and invokes loadOptions when activeWhen matches', async () => {
    const svc = new LoadOptionsService(opts);
    const out = await svc.invoke('org-1', 'kineticflux.llm', 'model', { provider: 'ollama', baseUrl: 'http://localhost:11434' });
    expect(out.options).toEqual([{ value: 'llama3.2:latest' }, { value: 'qwen2.5-coder:7b' }]);
    expect(FakeLlmComponentClass.loadOptions).toHaveBeenCalledWith('model', { provider: 'ollama', baseUrl: 'http://localhost:11434' }, expect.objectContaining({ organizationId: 'org-1', fetch: expect.any(Function) as () => unknown }));
  });

  it('throws a 4xx BadRequestException (activeWhen mismatch), not a 500', async () => {
    const svc = new LoadOptionsService(opts);
    await expect(svc.invoke('org-1', 'kineticflux.llm', 'model', { provider: 'anthropic' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.invoke('org-1', 'kineticflux.llm', 'model', { provider: 'anthropic' })).rejects.toThrow(/activeWhen/i);
  });

  it('throws a 4xx BadRequestException when the named input is not declared loadable', async () => {
    const svc = new LoadOptionsService(opts);
    await expect(svc.invoke('org-1', 'kineticflux.llm', 'provider', { provider: 'ollama' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.invoke('org-1', 'kineticflux.llm', 'provider', { provider: 'ollama' })).rejects.toThrow(/not loadable/i);
  });

  it('throws a 4xx NotFoundException (not a 500) when the componentId is unknown', async () => {
    const svc = new LoadOptionsService(opts);
    await expect(svc.invoke('org-1', 'core.does-not-exist', 'model', { provider: 'ollama' })).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.invoke('org-1', 'core.does-not-exist', 'model', { provider: 'ollama' })).rejects.toThrow(/unknown component/i);
  });

  it('strips secret-keyed values from error messages (regex match)', async () => {
    class ThrowingComponent {
      static loadOptions = (_n: string, inputs: Record<string, unknown>): Promise<never> => {
        return Promise.reject(new Error(`bad inputs: ${JSON.stringify(inputs)}`));
      };
    }
    const localOpts: LoadOptionsServiceOptions = {
      manifestsById: new Map<string, ComponentManifestDTO>([['kineticflux.llm', llmManifest]]),
      componentClassRegistry: new Map([['kineticflux.llm', ThrowingComponent]]),
    };
    const svc = new LoadOptionsService(localOpts);
    try {
      await svc.invoke('org-1', 'kineticflux.llm', 'model', { provider: 'ollama', apiKey: 'sk-shouldnotleak' });
      throw new Error('should have thrown');
    } catch (e) {
      expect((e as Error).message).not.toContain('sk-shouldnotleak');
      expect((e as Error).message).toContain('<redacted>');
      expect((e as Error).message).toContain('apiKey');
    }
  });

  it('strips manifest-declared secret values even when the key name does not match the regex (svc-10-F4)', async () => {
    // 'apiBase' does NOT match SECRET_KEY_REGEX, but the manifest declares it as
    // type=SECRET (the shared-dto way to mark an input as secret). It should be redacted.
    const manifestWithSecret: ComponentManifestDTO = {
      ...llmManifest,
      componentId: 'kineticflux.llm-secret',
      name: 'llm-secret',
      inputs: [
        ...llmManifest.inputs,
        {
          type: InputTypeENUM.SECRET,
          name: 'apiBase',
          displayName: 'API Base URL',
        },
      ],
    };

    class ThrowingComponent2 {
      static loadOptions = (_n: string, inputs: Record<string, unknown>): Promise<never> => {
        return Promise.reject(new Error(`bad inputs: ${JSON.stringify(inputs)}`));
      };
    }
    const localOpts: LoadOptionsServiceOptions = {
      manifestsById: new Map<string, ComponentManifestDTO>([['kineticflux.llm-secret', manifestWithSecret]]),
      componentClassRegistry: new Map([['kineticflux.llm-secret', ThrowingComponent2]]),
    };
    const svc = new LoadOptionsService(localOpts);
    try {
      await svc.invoke('org-1', 'kineticflux.llm-secret', 'model', { provider: 'ollama', apiBase: 'https://secret-internal-host.internal' });
      throw new Error('should have thrown');
    } catch (e) {
      expect((e as Error).message).not.toContain('secret-internal-host.internal');
      expect((e as Error).message).toContain('<redacted>');
    }
  });

  it('strips nested secret values inside an object input (svc-10-F4)', async () => {
    class ThrowingComponent3 {
      static loadOptions = (_n: string, inputs: Record<string, unknown>): Promise<never> => {
        // Error includes both the outer inputs and the nested token value so the
        // test can verify the nested leaf string is scrubbed.
        return Promise.reject(new Error(`token=${JSON.stringify(inputs.token)}`));
      };
    }
    const localOpts: LoadOptionsServiceOptions = {
      manifestsById: new Map<string, ComponentManifestDTO>([['kineticflux.llm', llmManifest]]),
      componentClassRegistry: new Map([['kineticflux.llm', ThrowingComponent3]]),
    };
    const svc = new LoadOptionsService(localOpts);
    // 'token' matches SECRET_KEY_REGEX; the value is a nested object containing a leaf string.
    try {
      await svc.invoke('org-1', 'kineticflux.llm', 'model', { provider: 'ollama', token: { access: 'nested-secret-value' } });
      throw new Error('should have thrown');
    } catch (e) {
      expect((e as Error).message).not.toContain('nested-secret-value');
      expect((e as Error).message).toContain('<redacted>');
    }
  });

  it('lets a resolver only read: a request other than a GET, or with a body, is not sent (svc-979-01)', async () => {
    const send = (init?: object) => {
      const loadOptions = async (_n: string, _i: unknown, ctx: { fetch: (url: string, init?: object) => Promise<Response> }) => {
        await ctx.fetch('http://localhost:11434/x', init);
        return [];
      };
      const service = new LoadOptionsService({ ...opts, componentClassRegistry: new Map([['kineticflux.llm', { loadOptions }]]) });
      return service.invoke('org-1', 'kineticflux.llm', 'model', { provider: 'ollama' });
    };

    for (const init of [{ method: 'POST' }, { method: 'DELETE' }, { body: 'x' }]) await expect(send(init)).rejects.toThrow(/only GET/);
    expect(undiciFetchMock).not.toHaveBeenCalled();

    undiciFetchMock.mockImplementation(() => Promise.resolve(new Response('{}')));
    await send();
    await send({ method: 'GET', headers: { accept: 'application/json' } });
    expect(undiciFetchMock).toHaveBeenCalledTimes(2);
    expect(undiciFetchMock).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ method: 'GET', headers: { accept: 'application/json' } }));
  });

  // ─── fetchFromConnectorInstance path ──────────────────────────────────────

  describe('fetchFromConnectorInstance (Ollama connector-instance-aware loadOptions)', () => {
    it('passes fetchFromConnectorInstance to the component loadOptions context when the service is injected', async () => {
      const mockSvc = makeOllamaMockSvc('http://localhost:11434');
      const ollamaManifest: ComponentManifestDTO = {
        ...llmManifest,
        componentId: 'kineticflux.llm-ollama',
        name: 'llm-ollama',
        inputs: [...llmManifest.inputs],
      };
      const localOpts: LoadOptionsServiceOptions = {
        manifestsById: new Map<string, ComponentManifestDTO>([['kineticflux.llm-ollama', ollamaManifest]]),
        componentClassRegistry: new Map([['kineticflux.llm-ollama', OllamaAwareLlmClass]]),
        connectorInstanceInternalService: mockSvc as unknown as ConnectorInstanceInternalService,
      };
      const svc = new LoadOptionsService(localOpts);

      // dns.lookup already returns 127.0.0.1 from beforeEach (allowedHosts includes it).
      // Stub undici's fetch (what the pinned Agent path actually calls) to return the
      // mock Ollama payload. FakeAgent stubs the Agent; undiciFetchMock is the fetch.
      const mockTagsPayload = { models: [{ name: 'llama3.2:latest' }, { name: 'qwen2.5-coder:7b' }] };
      const mockResponse = new Response(JSON.stringify(mockTagsPayload), { status: 200 });
      undiciFetchMock.mockResolvedValueOnce(mockResponse);

      const out = await svc.invoke('org-1', 'kineticflux.llm-ollama', 'model', { provider: 'ollama' });
      expect(OllamaAwareLlmClass.loadOptions).toHaveBeenCalledWith('model', { provider: 'ollama' }, expect.objectContaining({ fetchFromConnectorInstance: expect.any(Function) as () => unknown }));
      // The component got models from the mock Ollama response
      expect(out.options.map((o) => o.value)).toEqual(['llama3.2:latest', 'qwen2.5-coder:7b']);
      // Of the organization, and only if it is an Ollama one: another kind would refresh its token (svc-979-01).
      expect(mockSvc.resolveCredentialsEnvelope).toHaveBeenCalledWith('conn-abc', 'org-1', 'OLLAMA_CONNECTION');
    });

    // svc-024-01: in production every server was refused, for want of a list of hosts.
    describe('in production', () => {
      const saved = process.env.NODE_ENV;
      beforeEach(() => {
        process.env.NODE_ENV = 'production';
      });
      afterEach(() => {
        process.env.NODE_ENV = saved;
      });
      const models = async (baseUrl: string, address: string): Promise<string[]> => {
        dns.lookup.mockResolvedValue([{ address, family: 4 }]);
        undiciFetchMock.mockClear();
        undiciFetchMock.mockResolvedValue(new Response(JSON.stringify({ models: [{ name: 'llama3.2:latest' }] }), { status: 200 }));
        const svc = new LoadOptionsService({
          manifestsById: new Map([['kineticflux.llm', llmManifest]]),
          componentClassRegistry: new Map([['kineticflux.llm', OllamaAwareLlmClass]]),
          connectorInstanceInternalService: makeOllamaMockSvc(baseUrl) as unknown as ConnectorInstanceInternalService,
        });
        return (await svc.invoke('org-1', 'kineticflux.llm', 'model', { provider: 'ollama' })).options.map((o) => o.value);
      };

      it('lists the models of a public server of the customer', async () => {
        expect(await models('https://ollama.example.com', '93.184.216.34')).toEqual(['llama3.2:latest']);
        expect(undiciFetchMock).toHaveBeenCalledWith('https://ollama.example.com/api/tags', expect.objectContaining({ method: 'GET' }));
      });

      it.each([
        ['http://localhost:11434', '127.0.0.1'],
        ['http://internal.example.com', '10.0.0.5'],
        ['http://169.254.169.254', '169.254.169.254'],
      ])('asks nothing of %s', async (baseUrl, address) => {
        expect(await models(baseUrl, address)).not.toContain('llama3.2:latest');
        expect(undiciFetchMock).not.toHaveBeenCalled();
      });
    });

    it('returns undefined fetchFromConnectorInstance when no connectorInstanceInternalService is injected', async () => {
      const capturedCtx: Record<string, unknown> = {};
      class CtxCapturingClass {
        static loadOptions = jest.fn((_n: string, _i: Record<string, unknown>, ctx: Record<string, unknown>) => {
          Object.assign(capturedCtx, ctx);
          return Promise.resolve([{ value: 'dummy' }]);
        });
      }
      const localOpts: LoadOptionsServiceOptions = {
        manifestsById: new Map<string, ComponentManifestDTO>([['kineticflux.llm', llmManifest]]),
        componentClassRegistry: new Map([['kineticflux.llm', CtxCapturingClass]]),
        // no connectorInstanceInternalService
      };
      const svc = new LoadOptionsService(localOpts);
      await svc.invoke('org-1', 'kineticflux.llm', 'model', { provider: 'ollama' });
      expect(capturedCtx.fetchFromConnectorInstance).toBeUndefined();
    });

    it('buildFetchFromConnectorInstance returns null when resolveCredentialsEnvelope throws', async () => {
      const mockSvc = {
        resolveCredentialsEnvelope: jest.fn().mockRejectedValue(new Error('not found')),
      };

      class CtxCapturingClass {
        static loadOptions = jest.fn(async (_n: string, _i: Record<string, unknown>, ctx: { fetchFromConnectorInstance?: (id: string, path: string) => Promise<Response | null> }) => {
          const result = await ctx.fetchFromConnectorInstance?.('conn-missing', '/api/tags');
          return result ? [{ value: 'ok' }] : [{ value: 'null-returned' }];
        });
      }
      const localOpts: LoadOptionsServiceOptions = {
        manifestsById: new Map<string, ComponentManifestDTO>([['kineticflux.llm', llmManifest]]),
        componentClassRegistry: new Map([['kineticflux.llm', CtxCapturingClass]]),
        connectorInstanceInternalService: mockSvc as unknown as ConnectorInstanceInternalService,
      };
      const svc = new LoadOptionsService(localOpts);
      const out = await svc.invoke('org-1', 'kineticflux.llm', 'model', { provider: 'ollama' });
      expect(out.options[0].value).toBe('null-returned');
    });
  });
});
