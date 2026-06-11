import { applySetField } from '../apply-set-field.js';
import { InputTypeENUM } from '@kineticflux/shared-dto';
import type { AssistToolWorkingFlowData } from '../../types.js';

function wf(value?: unknown): AssistToolWorkingFlowData {
  return { nodes: [{ id: 'v1', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'http_request', ...(value !== undefined ? { url: value } : {}) } }] as never, edges: [] };
}
const components = {
  listManifests: () => [
    {
      componentId: 'http_request',
      inputs: [
        { name: 'url', type: InputTypeENUM.STRING },
        { name: 'retries', type: InputTypeENUM.INTEGER },
      ],
    },
  ],
};

describe('applySetField', () => {
  it('assigns a reconciled value to the vertex data and returns applied:true', () => {
    const data = wf();
    const out = applySetField(data, components, { vertexId: 'v1', fieldName: 'url', value: 'https://x.test' });
    expect(out).toEqual({ applied: true });
    expect((data.nodes[0].data as Record<string, unknown>).url).toBe('https://x.test');
  });
  it('coerces a string integer per the manifest type', () => {
    const data = wf();
    applySetField(data, components, { vertexId: 'v1', fieldName: 'retries', value: '3' });
    expect((data.nodes[0].data as Record<string, unknown>).retries).toBe(3);
  });
  it('rejects a raw secret-shaped value', () => {
    expect(() => applySetField(wf(), components, { vertexId: 'v1', fieldName: 'url', value: 'sk_live_4eC39HqLyjWDarjtT1zdp7dc' })).toThrow(/secret/i);
  });
  it('rejects an unknown field with the known-inputs hint', () => {
    expect(() => applySetField(wf(), components, { vertexId: 'v1', fieldName: 'nope', value: 'x' })).toThrow(/not a valid input/i);
  });
  it('rejects an unknown vertex', () => {
    expect(() => applySetField(wf(), components, { vertexId: 'ghost', fieldName: 'url', value: 'x' })).toThrow(/vertex not found/i);
  });
});
