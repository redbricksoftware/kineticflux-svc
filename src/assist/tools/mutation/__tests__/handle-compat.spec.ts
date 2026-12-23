import { InputTypeENUM } from '@kineticflux/shared-dto';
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
  {
    componentId: 'generic.flow_input_trigger',
    inputs: [
      { name: '__inputs', type: 'DATA', noHandle: true },
      { name: '__outputs', type: 'DATA', noHandle: true },
    ],
    outputs: [],
  },
  { componentId: 'core.flow_return', inputs: [{ name: '__fields', type: 'DATA', noHandle: true }], outputs: [] },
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

describe('validateHandleConnection — dynamic typed-I/O handles', () => {
  const inputTrigger = { componentId: 'generic.flow_input_trigger', __inputs: [{ name: 'email' }, { name: 'zip' }] };
  const flowReturn = { componentId: 'core.flow_return', __fields: [{ name: 'rate' }] };

  it('accepts a flow_input_trigger dynamic output (declared __inputs field) → json input', () => {
    expect(() => validateHandleConnection(manifests, 'generic.flow_input_trigger', 'email', 'tgt.comp', 'in', inputTrigger, undefined)).not.toThrow();
  });
  it('accepts a json output → flow_return dynamic input (declared __fields field)', () => {
    expect(() => validateHandleConnection(manifests, 'src.comp', 'out', 'core.flow_return', 'rate', undefined, flowReturn)).not.toThrow();
  });
  it('accepts a flow_input_trigger field → flow_return field (both dynamic, both json)', () => {
    expect(() => validateHandleConnection(manifests, 'generic.flow_input_trigger', 'email', 'core.flow_return', 'rate', inputTrigger, flowReturn)).not.toThrow();
  });
  it('rejects an UNDECLARED flow_input_trigger output, listing the declared fields', () => {
    expect(() => validateHandleConnection(manifests, 'generic.flow_input_trigger', 'bogus', 'tgt.comp', 'in', inputTrigger, undefined)).toThrow(/unknown output handle "bogus".*email, zip/s);
  });
  it('rejects an UNDECLARED flow_return input, listing the declared fields', () => {
    expect(() => validateHandleConnection(manifests, 'src.comp', 'out', 'core.flow_return', 'bogus', undefined, flowReturn)).toThrow(/unknown input handle "bogus".*rate/s);
  });
  it('SECURITY: still rejects a flow_input field wired into a SECRET target input', () => {
    // dynamic source, but the target is a real secret manifest input → must reject (parity w/ validator :727-739)
    expect(() => validateHandleConnection(manifests, 'generic.flow_input_trigger', 'email', 'core.data-mapper', 'apiKey', inputTrigger, undefined)).toThrow(/secret field.*set_field_value/s);
  });
  it.each([InputTypeENUM.CONNECTOR_INSTANCE, InputTypeENUM.JSON_SCHEMA, InputTypeENUM.TABLE])('rejects a flow_input field wired into a %s input, as the save does (svc-929-03)', (type) => {
    const withField: ManifestForHandleCheck[] = [...manifests, { componentId: 'conn.comp', inputs: [{ name: 'connection', type }], outputs: [] }];
    expect(() => validateHandleConnection(withField, 'generic.flow_input_trigger', 'email', 'conn.comp', 'connection', inputTrigger, undefined)).toThrow(/not connectable by an edge.*set_field_value/s);
  });
  it('still rejects a wire into flow_return.__fields (noHandle config input)', () => {
    expect(() => validateHandleConnection(manifests, 'src.comp', 'out', 'core.flow_return', '__fields', undefined, flowReturn)).toThrow(/not connectable by an edge.*set_field_value/s);
  });
  it('SVC-BUG-195: rejects a HANDLE output with no declared handleType, mirroring persist', () => {
    // A HANDLE output whose handleType is undefined → sourceType undefined → persist
    // rejects (HANDLE_TYPE_MISMATCH). Assist must too (parity); the old `sourceType &&`
    // guard leniently accepted. data-mapper's `source` HANDLE input accepts only 'json'.
    const noHandleType: ManifestForHandleCheck[] = [...manifests, { componentId: 'notype.comp', inputs: [], outputs: [{ name: 'out', type: 'HANDLE' }] }];
    expect(() => validateHandleConnection(noHandleType, 'notype.comp', 'out', 'core.data-mapper', 'source')).toThrow(/handle-type mismatch/);
  });
});
