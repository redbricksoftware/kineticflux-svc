import { LoadOptionsService, LoadOptionsServiceOptions } from './loadOptions.service';
import type { ComponentManifestDTO } from '@kineticflux/shared-dto';

const llmManifest: ComponentManifestDTO = {
  componentId: 'kineticflux.llm',
  vendor: 'kineticflux',
  name: 'llm',
  displayName: 'Language Model',
  description: '',
  icon: 'Brain',
  category: 'AGENT' as never,
  kind: 'ACTION' as never,
  version: 1,
  inputs: [
    {
      type: 'DROPDOWN' as never,
      name: 'provider',
      displayName: 'Provider',
      options: ['anthropic', 'openai', 'ollama'],
    },
    {
      type: 'DROPDOWN' as never,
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
  static loadOptions = jest.fn(async (inputName: string, inputs: Record<string, unknown>) => {
    if (inputName !== 'model') return [];
    if (inputs.provider !== 'ollama') return [];
    return [{ value: 'llama3.2:latest' }, { value: 'qwen2.5-coder:7b' }];
  });
}

const componentClassRegistry = new Map<string, typeof FakeLlmComponentClass>([
  ['kineticflux.llm', FakeLlmComponentClass],
]);

const manifestsByName = new Map<string, ComponentManifestDTO>([
  ['llm', llmManifest],
]);

const opts: LoadOptionsServiceOptions = {
  manifestsByName,
  componentClassRegistry,
};

describe('LoadOptionsService', () => {
  it('invokes the component class loadOptions when activeWhen matches', async () => {
    const svc = new LoadOptionsService(opts);
    const out = await svc.invoke('org-1', 'llm', 'model', { provider: 'ollama', baseUrl: 'http://localhost:11434' });
    expect(out.options).toEqual([{ value: 'llama3.2:latest' }, { value: 'qwen2.5-coder:7b' }]);
    expect(FakeLlmComponentClass.loadOptions).toHaveBeenCalledWith(
      'model',
      { provider: 'ollama', baseUrl: 'http://localhost:11434' },
      expect.objectContaining({ organizationId: 'org-1', fetch: expect.any(Function) }),
    );
  });

  it('throws ACTIVE_WHEN_MISMATCH when activeWhen does not match the snapshot', async () => {
    const svc = new LoadOptionsService(opts);
    await expect(
      svc.invoke('org-1', 'llm', 'model', { provider: 'anthropic' }),
    ).rejects.toThrow(/activeWhen/i);
  });

  it('throws when the named input is not declared loadable', async () => {
    const svc = new LoadOptionsService(opts);
    await expect(
      svc.invoke('org-1', 'llm', 'provider', { provider: 'ollama' }),
    ).rejects.toThrow(/not loadable/i);
  });

  it('throws when the component is unknown', async () => {
    const svc = new LoadOptionsService(opts);
    await expect(
      svc.invoke('org-1', 'unknown', 'model', { provider: 'ollama' }),
    ).rejects.toThrow(/unknown component/i);
  });

  it('strips secret-keyed values from error messages', async () => {
    class ThrowingComponent {
      static loadOptions = async (_n: string, inputs: Record<string, unknown>) => {
        throw new Error(`bad inputs: ${JSON.stringify(inputs)}`);
      };
    }
    const localOpts: LoadOptionsServiceOptions = {
      manifestsByName: new Map([['llm', llmManifest]]),
      componentClassRegistry: new Map([['kineticflux.llm', ThrowingComponent as never]]),
    };
    const svc = new LoadOptionsService(localOpts);
    try {
      await svc.invoke('org-1', 'llm', 'model', { provider: 'ollama', apiKey: 'sk-shouldnotleak' });
      throw new Error('should have thrown');
    } catch (e) {
      expect((e as Error).message).not.toContain('sk-shouldnotleak');
      expect((e as Error).message).toContain('<redacted>');
      expect((e as Error).message).toContain('apiKey');
    }
  });
});
