import { BadRequestException, NotFoundException } from '@nestjs/common';
import { LoadOptionsService, LoadOptionsServiceOptions } from './loadOptions.service.js';
import { ComponentCategoryENUM, ComponentKindENUM, InputTypeENUM } from '@kineticflux/shared-dto';
import type { ComponentManifestDTO } from '@kineticflux/shared-dto';
import type { ConnectorInstanceInternalService } from '../../connectors/internal/connectorInstanceInternal.service.js';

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

// Keyed by componentId (matches the production wiring + the controller route param).
const manifestsById = new Map<string, ComponentManifestDTO>([['kineticflux.llm', llmManifest]]);

const opts: LoadOptionsServiceOptions = {
  manifestsById,
  componentClassRegistry,
};

// ─── Ollama connector instance mock ─────────────────────────────────────────

function makeOllamaMockSvc(baseUrl: string): Partial<ConnectorInstanceInternalService> {
  return {
    resolveCredentialsEnvelope: jest.fn().mockResolvedValue({
      authType: 'OLLAMA_CONNECTION',
      creds: { baseUrl },
    }),
  };
}

describe('LoadOptionsService', () => {
  beforeEach(() => {
    FakeLlmComponentClass.loadOptions.mockClear();
    OllamaAwareLlmClass.loadOptions.mockClear();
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

  it('strips secret-keyed values from error messages', async () => {
    class ThrowingComponent {
      static loadOptions = (_n: string, inputs: Record<string, unknown>): Promise<never> => {
        return Promise.reject(new Error(`bad inputs: ${JSON.stringify(inputs)}`));
      };
    }
    const localOpts: LoadOptionsServiceOptions = {
      manifestsById: new Map([['kineticflux.llm', llmManifest]]),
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
        manifestsById: new Map([['kineticflux.llm-ollama', ollamaManifest]]),
        componentClassRegistry: new Map([['kineticflux.llm-ollama', OllamaAwareLlmClass]]),
        connectorInstanceInternalService: mockSvc as ConnectorInstanceInternalService,
      };
      const svc = new LoadOptionsService(localOpts);

      // Intercept ssrfFetch by having the component class consume fetchFromConnectorInstance
      // directly — but we need a real HTTP response. Stub out the internal fetch via jest.spyOn
      // on global fetch to return our mock Ollama payload.
      const mockTagsPayload = { models: [{ name: 'llama3.2:latest' }, { name: 'qwen2.5-coder:7b' }] };
      const mockResponse = new Response(JSON.stringify(mockTagsPayload), { status: 200 });
      jest.spyOn(global, 'fetch').mockResolvedValueOnce(mockResponse);

      const out = await svc.invoke('org-1', 'kineticflux.llm-ollama', 'model', { provider: 'ollama' });
      expect(OllamaAwareLlmClass.loadOptions).toHaveBeenCalledWith('model', { provider: 'ollama' }, expect.objectContaining({ fetchFromConnectorInstance: expect.any(Function) as () => unknown }));
      // The component got models from the mock Ollama response
      expect(out.options.map((o) => o.value)).toEqual(['llama3.2:latest', 'qwen2.5-coder:7b']);

      jest.spyOn(global, 'fetch').mockRestore();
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
        manifestsById: new Map([['kineticflux.llm', llmManifest]]),
        componentClassRegistry: new Map([['kineticflux.llm', CtxCapturingClass]]),
        // no connectorInstanceInternalService
      };
      const svc = new LoadOptionsService(localOpts);
      await svc.invoke('org-1', 'kineticflux.llm', 'model', { provider: 'ollama' });
      expect(capturedCtx.fetchFromConnectorInstance).toBeUndefined();
    });

    it('buildFetchFromConnectorInstance returns null when the resolved instance is not OLLAMA_CONNECTION', async () => {
      const mockSvc = {
        resolveCredentialsEnvelope: jest.fn().mockResolvedValue({
          authType: 'API_KEY',
          creds: { apiKey: 'sk-somekey' },
        }),
      } as unknown as ConnectorInstanceInternalService;

      const capturedCtx: { fetchFromConnectorInstance?: (id: string, path: string) => Promise<Response | null> } = {};
      class CtxCapturingClass {
        static loadOptions = jest.fn(async (_n: string, _i: Record<string, unknown>, ctx: typeof capturedCtx) => {
          Object.assign(capturedCtx, ctx);
          const result = await ctx.fetchFromConnectorInstance?.('conn-abc', '/api/tags');
          return result ? [{ value: 'ok' }] : [{ value: 'null-returned' }];
        });
      }
      const localOpts: LoadOptionsServiceOptions = {
        manifestsById: new Map([['kineticflux.llm', llmManifest]]),
        componentClassRegistry: new Map([['kineticflux.llm', CtxCapturingClass]]),
        connectorInstanceInternalService: mockSvc,
      };
      const svc = new LoadOptionsService(localOpts);
      const out = await svc.invoke('org-1', 'kineticflux.llm', 'model', { provider: 'ollama' });
      // fetchFromConnectorInstance returned null because authType was API_KEY
      expect(out.options[0].value).toBe('null-returned');
    });

    it('buildFetchFromConnectorInstance returns null when resolveCredentialsEnvelope throws', async () => {
      const mockSvc = {
        resolveCredentialsEnvelope: jest.fn().mockRejectedValue(new Error('not found')),
      } as unknown as ConnectorInstanceInternalService;

      class CtxCapturingClass {
        static loadOptions = jest.fn(async (_n: string, _i: Record<string, unknown>, ctx: { fetchFromConnectorInstance?: (id: string, path: string) => Promise<Response | null> }) => {
          const result = await ctx.fetchFromConnectorInstance?.('conn-missing', '/api/tags');
          return result ? [{ value: 'ok' }] : [{ value: 'null-returned' }];
        });
      }
      const localOpts: LoadOptionsServiceOptions = {
        manifestsById: new Map([['kineticflux.llm', llmManifest]]),
        componentClassRegistry: new Map([['kineticflux.llm', CtxCapturingClass]]),
        connectorInstanceInternalService: mockSvc,
      };
      const svc = new LoadOptionsService(localOpts);
      const out = await svc.invoke('org-1', 'kineticflux.llm', 'model', { provider: 'ollama' });
      expect(out.options[0].value).toBe('null-returned');
    });
  });
});
