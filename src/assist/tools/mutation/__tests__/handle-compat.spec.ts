import { validateHandleConnection, ManifestForHandleCheck } from '../handle-compat.js';

const manifests: ManifestForHandleCheck[] = [
  { componentId: 'src.comp', inputs: [], outputs: [{ name: 'out', type: 'DATA' }] },
  { componentId: 'tgt.comp', inputs: [{ name: 'in', type: 'STRING', accepts: 'json' }], outputs: [] },
  { componentId: 's3.put', inputs: [{ name: 'file', type: 'HANDLE', accepts: 'file' }], outputs: [] },
  {
    componentId: 'core.data-mapper',
    inputs: [
      { name: 'source', type: 'HANDLE', accepts: 'json' },
      { name: 'config', type: 'DATA_MAPPER_CONFIG' },
      { name: 'apiKey', type: 'SECRET' },
    ],
    outputs: [{ name: 'result', type: 'HANDLE', handleType: 'json' }],
  },
];

describe('validateHandleConnection', () => {
  it('passes a compatible json→json connection', () => {
    expect(() => validateHandleConnection(manifests, 'src.comp', 'out', 'tgt.comp', 'in')).not.toThrow();
  });
  it('rejects an unknown output handle with the valid list', () => {
    expect(() => validateHandleConnection(manifests, 'src.comp', 'nope', 'tgt.comp', 'in')).toThrow(/unknown output handle "nope".*Valid output handles: \[out\]/);
  });
  it('rejects an unknown input handle with the valid list', () => {
    expect(() => validateHandleConnection(manifests, 'src.comp', 'out', 'tgt.comp', 'nope')).toThrow(/unknown input handle "nope".*Valid input handles: \[in\]/);
  });
  it('rejects a json→file mismatch with the create_file bridge hint', () => {
    expect(() => validateHandleConnection(manifests, 'src.comp', 'out', 's3.put', 'file')).toThrow(/kineticflux\.create_file/);
  });
  it('is lenient when a manifest is missing (no throw)', () => {
    expect(() => validateHandleConnection(manifests, 'unknown.comp', 'out', 'tgt.comp', 'in')).not.toThrow();
  });

  // Regression: the assist must NOT accept a wire into a non-wirable field-type
  // input (DATA_MAPPER_CONFIG), which the final persist validator rejects as
  // HANDLE_TYPE_MISMATCH — that divergence aborted a whole build with no chance
  // for the model to self-correct, and crashed the editor page.
  it('rejects a wire into a DATA_MAPPER_CONFIG input with a set_field_value hint', () => {
    expect(() => validateHandleConnection(manifests, 'src.comp', 'out', 'core.data-mapper', 'config')).toThrow(/not connectable by an edge.*set_field_value/s);
  });
  it('rejects a wire into a SECRET input with a set_field_value hint', () => {
    expect(() => validateHandleConnection(manifests, 'src.comp', 'out', 'core.data-mapper', 'apiKey')).toThrow(/secret field.*set_field_value/s);
  });
  it('passes a json wire into the data-mapper source HANDLE input', () => {
    expect(() => validateHandleConnection(manifests, 'src.comp', 'out', 'core.data-mapper', 'source')).not.toThrow();
  });

  // W5 scalar⊂json: schema-derived scalar outputs stay wirable into
  // json-accepting HANDLE inputs (and gain INTEGER/BOOLEAN wirability).
  it('passes a number wire into a json-accepting HANDLE input (scalar⊂json)', () => {
    const withNumber: ManifestForHandleCheck[] = [...manifests, { componentId: 'num.comp', inputs: [], outputs: [{ name: 'count', type: 'DATA', handleType: 'number' }] }];
    expect(() => validateHandleConnection(withNumber, 'num.comp', 'count', 'core.data-mapper', 'source')).not.toThrow();
  });
  it('still rejects a runtime-handle wire into a json-accepting input (file ⊄ json)', () => {
    const withFile: ManifestForHandleCheck[] = [...manifests, { componentId: 'file.comp', inputs: [], outputs: [{ name: 'file', type: 'HANDLE', handleType: 'file' }] }];
    expect(() => validateHandleConnection(withFile, 'file.comp', 'file', 'core.data-mapper', 'source')).toThrow(/handle-type mismatch/);
  });
});
