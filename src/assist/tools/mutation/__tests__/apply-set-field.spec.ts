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
        { name: 'apiKey', type: InputTypeENUM.SECRET },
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

  // SVC-BUG-188: a SECRET field must reject a bare non-UUID string (a typo/raw
  // credential) instead of persisting it as a dangling secretRefId that later
  // 22P02s at validateSecretBindings (and wedges the Assist draft).
  it('SVC-BUG-188 — rejects a non-UUID bare string on a SECRET field and does NOT persist it', () => {
    const data = wf();
    // 'hunter2' is low-entropy → passes looksLikeSecret, so it reaches the SECRET branch.
    expect(() => applySetField(data, components, { vertexId: 'v1', fieldName: 'apiKey', value: 'hunter2' })).toThrow(/secretRefId \(UUID\)/i);
    expect((data.nodes[0].data as Record<string, unknown>).apiKey).toBeUndefined();
  });
  it('SVC-BUG-188 — accepts a valid secretRefId (UUID) on a SECRET field', () => {
    const data = wf();
    const out = applySetField(data, components, { vertexId: 'v1', fieldName: 'apiKey', value: '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b' });
    expect(out).toEqual({ applied: true });
    expect((data.nodes[0].data as Record<string, unknown>).apiKey).toBe('0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b');
  });
  it('SVC-BUG-188 — still rejects a bare KF_VAR_ name with the wrap-it hint', () => {
    expect(() => applySetField(wf(), components, { vertexId: 'v1', fieldName: 'apiKey', value: 'KF_VAR_my_key_abc123' })).toThrow(/wrap it as/i);
  });
  it('SVC-BUG-188 — accepts a { variableName } reference on a SECRET field (VarRef path intact)', () => {
    const data = wf();
    const out = applySetField(data, components, { vertexId: 'v1', fieldName: 'apiKey', value: { variableName: 'KF_VAR_my_key_abc123' } });
    expect(out).toEqual({ applied: true });
    expect((data.nodes[0].data as Record<string, unknown>).apiKey).toEqual({ variableName: 'KF_VAR_my_key_abc123' });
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
