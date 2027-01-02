import { jest as jestEsm } from '@jest/globals';
import { CATALOG, CATALOG_LOAD_OPTIONS_BY_COMPONENT_ID, CATALOG_MANIFESTS } from './catalog.js';

describe('catalog', () => {
  it('names each step and each kind of account once', () => {
    expect(new Set(CATALOG_MANIFESTS.map((m) => m.componentId)).size).toBe(CATALOG_MANIFESTS.length);
    expect(new Set(CATALOG.credentialSchemas.map((s) => s.vendor)).size).toBe(CATALOG.credentialSchemas.length);
  });

  // Otherwise the editor shows an empty list of models without any error.
  it('has a list of models for exactly the inputs that ask for one', () => {
    const asking = CATALOG_MANIFESTS.filter((m) => m.inputs.some((i) => (i as { loadOptions?: unknown }).loadOptions)).map((m) => m.componentId);
    expect([...CATALOG_LOAD_OPTIONS_BY_COMPONENT_ID.keys()].sort()).toEqual(asking.sort());
    for (const { componentId, inputName, providerInputName, ollamaConnectionInputName } of CATALOG.loadOptions) {
      const names = CATALOG_MANIFESTS.find((m) => m.componentId === componentId)!.inputs.map((i) => i.name);
      expect(names).toEqual(expect.arrayContaining([inputName, providerInputName, ollamaConnectionInputName]));
    }
  });

  it('offers the models of an Ollama server, and its own list when there are none', async () => {
    const ollamaModels = jestEsm.fn(() => Promise.resolve(['own-model']));
    const { providerInputName, ollamaConnectionInputName, inputName, ollamaFallback } = CATALOG.loadOptions.find((e) => e.componentId === 'kineticflux.llm')!;
    const load = CATALOG_LOAD_OPTIONS_BY_COMPONENT_ID.get('kineticflux.llm')!;
    const inputs = { [providerInputName]: 'ollama', [ollamaConnectionInputName]: 'account-1' };
    expect(await load(inputName, inputs, { ollamaModels })).toEqual([{ value: 'own-model', label: 'own-model' }]);
    expect(ollamaModels).toHaveBeenCalledWith('account-1');
    ollamaModels.mockResolvedValueOnce([]);
    expect((await load(inputName, inputs, { ollamaModels })).map((o) => o.value)).toEqual([...ollamaFallback]);
  });
});
