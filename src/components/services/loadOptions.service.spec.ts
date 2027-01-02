import { BadRequestException, NotFoundException } from '@nestjs/common';
import { type ComponentManifestDTO, InputTypeENUM } from '@kineticflux/shared-dto';
import { LoadOptionsService } from './loadOptions.service.js';

const manifest = {
  componentId: 'kineticflux.llm',
  inputs: [
    { name: 'provider', type: InputTypeENUM.DROPDOWN },
    { name: 'prompt', type: InputTypeENUM.STRING },
    { name: 'model', type: InputTypeENUM.DROPDOWN, loadOptions: { activeWhen: { provider: 'ollama' } } },
  ],
} as unknown as ComponentManifestDTO;

function build() {
  const resolveCredentialsEnvelope = jest.fn().mockResolvedValue({ authType: 'OLLAMA_CONNECTION', creds: { baseUrl: 'https://ollama.example.com' } });
  const ollamaModels = jest.fn().mockResolvedValue(['llama3.2:latest']);
  const service = new LoadOptionsService({
    manifestsById: new Map([
      ['kineticflux.llm', manifest],
      ['core.forgotten', { ...manifest, componentId: 'core.forgotten' }],
    ]),
    loadersById: new Map([['kineticflux.llm', async (_input, inputs, ctx) => (await ctx.ollamaModels(inputs['connection'] as string)).map((m) => ({ value: m, label: m }))]]),
    connections: { resolveCredentialsEnvelope },
    probeClient: { ollamaModels },
  });
  return { service, resolveCredentialsEnvelope, ollamaModels };
}

const INPUTS = { provider: 'ollama', connection: 'conn-1' };

describe('LoadOptionsService', () => {
  it('has the runner ask the server of a connection of this organization', async () => {
    const { service, resolveCredentialsEnvelope, ollamaModels } = build();
    expect(await service.invoke('org-1', 'kineticflux.llm', 'model', INPUTS)).toEqual({ options: [{ value: 'llama3.2:latest', label: 'llama3.2:latest' }] });
    // Only an Ollama one: another kind would refresh its token (svc-979-01).
    expect(resolveCredentialsEnvelope).toHaveBeenCalledWith('conn-1', 'org-1', 'OLLAMA_CONNECTION');
    expect(ollamaModels).toHaveBeenCalledWith('https://ollama.example.com', 'org-1');
  });

  it('gives no models when the connection or the server cannot be used', async () => {
    const { service, resolveCredentialsEnvelope, ollamaModels } = build();
    ollamaModels.mockRejectedValueOnce(new Error('Unable to reach Ollama'));
    expect(await service.invoke('org-1', 'kineticflux.llm', 'model', INPUTS)).toEqual({ options: [] });
    resolveCredentialsEnvelope.mockRejectedValueOnce(new NotFoundException());
    expect(await service.invoke('org-1', 'kineticflux.llm', 'model', INPUTS)).toEqual({ options: [] });
    expect(ollamaModels).toHaveBeenCalledTimes(1);
  });

  it('refuses what has no list', async () => {
    const { service } = build();
    await expect(service.invoke('org-1', 'core.nope', 'model', INPUTS)).rejects.toThrow(NotFoundException);
    await expect(service.invoke('org-1', 'kineticflux.llm', 'nope', INPUTS)).rejects.toThrow(NotFoundException);
    await expect(service.invoke('org-1', 'kineticflux.llm', 'prompt', INPUTS)).rejects.toThrow(/not a dropdown/);
    await expect(service.invoke('org-1', 'kineticflux.llm', 'provider', INPUTS)).rejects.toThrow(/not loadable/);
    await expect(service.invoke('org-1', 'kineticflux.llm', 'model', { provider: 'openai' })).rejects.toThrow(BadRequestException);
    await expect(service.invoke('org-1', 'core.forgotten', 'model', INPUTS)).rejects.toThrow(/No loadOptions in the catalog/);
  });
});
