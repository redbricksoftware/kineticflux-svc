import { validateHandleConnection, ManifestForHandleCheck } from '../handle-compat.js';

const manifests: ManifestForHandleCheck[] = [
  { componentId: 'src.comp', inputs: [], outputs: [{ name: 'out', type: 'DATA' }] },
  { componentId: 'tgt.comp', inputs: [{ name: 'in', type: 'STRING', accepts: 'json' }], outputs: [] },
  { componentId: 's3.put', inputs: [{ name: 'file', type: 'HANDLE', accepts: 'file' }], outputs: [] },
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
});
