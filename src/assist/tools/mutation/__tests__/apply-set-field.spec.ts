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
    {
      componentId: 'core.data-mapper',
      inputs: [
        { name: 'source', type: InputTypeENUM.HANDLE },
        { name: 'config', type: InputTypeENUM.DATA_MAPPER_CONFIG },
      ],
    },
  ],
};

function dmWf(): AssistToolWorkingFlowData {
  return { nodes: [{ id: 'dm1', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'core.data-mapper' } }] as never, edges: [] };
}
const validDataMapperConfig = {
  mode: 'manual',
  source: { kind: 'manual', inferred: { kind: 'object', fields: {}, optional: true } },
  target: { kind: 'manual', inferred: { kind: 'object', fields: {}, optional: true } },
  mappings: [{ id: 'm1', scope: '$', sourcePath: '$.data.order.number', targetPath: '$.order_number', transforms: [] }],
  dynamicFields: [],
  outputMode: 'single',
  errorMode: 'emitEmpty',
  cacheMode: 'byHash',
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

  // DATA_MAPPER_CONFIG validation at set time (self-correction, not a fatal end-of-turn abort).
  it('accepts a valid DataMapperConfigDTO on a data-mapper config field', () => {
    const data = dmWf();
    const out = applySetField(data, components, { vertexId: 'dm1', fieldName: 'config', value: validDataMapperConfig });
    expect(out).toEqual({ applied: true });
    expect((data.nodes[0].data as Record<string, unknown>).config).toBeDefined();
  });
  it('rejects a non-object data-mapper config with a shape hint', () => {
    expect(() => applySetField(dmWf(), components, { vertexId: 'dm1', fieldName: 'config', value: 'nope' })).toThrow(/DataMapperConfigDTO object/i);
  });
  it('rejects a data-mapper config with a bad JSONPath mapping (field-level error)', () => {
    const bad = { ...validDataMapperConfig, mappings: [{ id: 'm1', scope: '$', sourcePath: 'data.order.number', targetPath: '$.order_number', transforms: [] }] };
    expect(() => applySetField(dmWf(), components, { vertexId: 'dm1', fieldName: 'config', value: bad })).toThrow(/not a valid DataMapperConfigDTO[\s\S]*sourcePath/i);
  });
});
