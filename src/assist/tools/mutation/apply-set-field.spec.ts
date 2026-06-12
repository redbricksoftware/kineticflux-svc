import { InputTypeENUM } from '@kineticflux/shared-dto';
import { fixRebindsConnectorInstance, fixTargetsSecretField } from './apply-set-field.js';
import type { AssistToolWorkingFlowData } from '../types.js';

// LOW-1: fixRebindsConnectorInstance — does a propose_flow_fix touch a
// CONNECTOR_INSTANCE input (→ excluded from autonomous auto-apply)?

const node = (id: string, componentId: string) => ({ id, type: 'component', position: { x: 0, y: 0 }, data: { componentId } });

function flow(nodes: ReturnType<typeof node>[]): AssistToolWorkingFlowData {
  return { nodes, edges: [] };
}

const components = {
  listManifests: () => [
    {
      componentId: 'slack.post_message',
      displayName: 'Slack: Post Message',
      inputs: [
        { name: 'connection', type: InputTypeENUM.CONNECTOR_INSTANCE },
        { name: 'channel', type: InputTypeENUM.STRING },
      ],
      outputs: [],
    },
  ],
};

const fix = (changes: Array<{ kind: string; vertexId: string; fieldName: string; value: unknown }>) => ({ rationale: 'fix', changes });

describe('fixRebindsConnectorInstance (LOW-1)', () => {
  const wf = flow([node('v1', 'slack.post_message')]);

  it('returns true when a change targets a CONNECTOR_INSTANCE input', () => {
    expect(fixRebindsConnectorInstance(fix([{ kind: 'set_field', vertexId: 'v1', fieldName: 'connection', value: 'uuid-abc' }]), wf, components)).toBe(true);
  });

  it('returns false when changes only target non-connector inputs', () => {
    expect(fixRebindsConnectorInstance(fix([{ kind: 'set_field', vertexId: 'v1', fieldName: 'channel', value: '#general' }]), wf, components)).toBe(false);
  });

  it('returns true when ANY change in the batch is a connector rebind (mixed)', () => {
    expect(
      fixRebindsConnectorInstance(
        fix([
          { kind: 'set_field', vertexId: 'v1', fieldName: 'channel', value: '#general' },
          { kind: 'set_field', vertexId: 'v1', fieldName: 'connection', value: 'uuid-abc' },
        ]),
        wf,
        components,
      ),
    ).toBe(true);
  });

  it('returns false (fail-safe) for an unknown vertex', () => {
    expect(fixRebindsConnectorInstance(fix([{ kind: 'set_field', vertexId: 'nope', fieldName: 'connection', value: 'x' }]), wf, components)).toBe(false);
  });

  it('returns false (fail-safe) for an unknown field on a known component', () => {
    expect(fixRebindsConnectorInstance(fix([{ kind: 'set_field', vertexId: 'v1', fieldName: 'ghost', value: 'x' }]), wf, components)).toBe(false);
  });

  it('returns false (fail-safe) when the component has no manifest', () => {
    const wfUnknown = flow([node('v2', 'mystery.component')]);
    expect(fixRebindsConnectorInstance(fix([{ kind: 'set_field', vertexId: 'v2', fieldName: 'connection', value: 'x' }]), wfUnknown, components)).toBe(false);
  });

  it('returns false for empty / malformed args', () => {
    expect(fixRebindsConnectorInstance({ rationale: 'x', changes: [] }, wf, components)).toBe(false);
    expect(fixRebindsConnectorInstance({}, wf, components)).toBe(false);
    expect(fixRebindsConnectorInstance(null, wf, components)).toBe(false);
    expect(fixRebindsConnectorInstance(fix([{ kind: 'set_field', vertexId: 'v1', fieldName: '', value: 'x' }]), wf, components)).toBe(false);
  });

  it('returns false (fail-safe) when the components service throws on listManifests', () => {
    const throwing = {
      listManifests: () => {
        throw new Error('not available');
      },
    };
    expect(fixRebindsConnectorInstance(fix([{ kind: 'set_field', vertexId: 'v1', fieldName: 'connection', value: 'x' }]), wf, throwing)).toBe(false);
  });
});

// svc-05-F2 (follow-up): fixTargetsSecretField — fail-CLOSED on unresolvable
// targets; fail-open only when field IS found and is NOT secret-typed.

const secretComponents = {
  listManifests: () => [
    {
      componentId: 'slack.post_message',
      displayName: 'Slack: Post Message',
      inputs: [
        { name: 'connection', type: InputTypeENUM.CONNECTOR_INSTANCE },
        { name: 'apiKey', type: InputTypeENUM.SECRET },
        { name: 'certFile', type: InputTypeENUM.SECRET_FILE },
        { name: 'channel', type: InputTypeENUM.STRING },
      ],
      outputs: [],
    },
  ],
};

describe('fixTargetsSecretField (svc-05-F2)', () => {
  const wf = flow([node('v1', 'slack.post_message')]);

  // ── happy path: known non-secret field → false (auto-apply proceeds) ──
  it('(b) returns false for a known non-secret field (auto-apply unaffected)', () => {
    expect(fixTargetsSecretField(fix([{ kind: 'set_field', vertexId: 'v1', fieldName: 'channel', value: '#general' }]), wf, secretComponents)).toBe(false);
  });

  it('returns false for a CONNECTOR_INSTANCE field (not secret-typed)', () => {
    expect(fixTargetsSecretField(fix([{ kind: 'set_field', vertexId: 'v1', fieldName: 'connection', value: 'uuid-abc' }]), wf, secretComponents)).toBe(false);
  });

  // ── secret fields → true ──
  it('returns true when the change targets a SECRET input', () => {
    expect(fixTargetsSecretField(fix([{ kind: 'set_field', vertexId: 'v1', fieldName: 'apiKey', value: 'raw-secret' }]), wf, secretComponents)).toBe(true);
  });

  it('returns true when the change targets a SECRET_FILE input', () => {
    expect(fixTargetsSecretField(fix([{ kind: 'set_field', vertexId: 'v1', fieldName: 'certFile', value: 'raw-cert' }]), wf, secretComponents)).toBe(true);
  });

  it('returns true when ANY change in a mixed batch targets a secret field', () => {
    expect(
      fixTargetsSecretField(
        fix([
          { kind: 'set_field', vertexId: 'v1', fieldName: 'channel', value: '#general' },
          { kind: 'set_field', vertexId: 'v1', fieldName: 'apiKey', value: 'raw-secret' },
        ]),
        wf,
        secretComponents,
      ),
    ).toBe(true);
  });

  // ── fail-CLOSED cases: unresolvable target → true (blocks auto-apply) ──
  it('(a) returns true (fail-closed) for an unknown vertex', () => {
    expect(fixTargetsSecretField(fix([{ kind: 'set_field', vertexId: 'unknown-vertex', fieldName: 'apiKey', value: 'x' }]), wf, secretComponents)).toBe(true);
  });

  it('(a) returns true (fail-closed) when component has no manifest', () => {
    const wfUnknown = flow([node('v2', 'mystery.component')]);
    expect(fixTargetsSecretField(fix([{ kind: 'set_field', vertexId: 'v2', fieldName: 'apiKey', value: 'x' }]), wfUnknown, secretComponents)).toBe(true);
  });

  it('returns true (fail-closed) when listManifests throws', () => {
    const throwing = {
      listManifests: () => {
        throw new Error('not available');
      },
    };
    expect(fixTargetsSecretField(fix([{ kind: 'set_field', vertexId: 'v1', fieldName: 'apiKey', value: 'x' }]), wf, throwing)).toBe(true);
  });

  // ── unknown field on known component: applySetField will reject anyway → false ──
  it('returns false for an unknown field on a known component (applySetField will reject)', () => {
    expect(fixTargetsSecretField(fix([{ kind: 'set_field', vertexId: 'v1', fieldName: 'ghost-field', value: 'x' }]), wf, secretComponents)).toBe(false);
  });

  // ── empty / malformed args → false ──
  it('returns false for empty changes array', () => {
    expect(fixTargetsSecretField({ rationale: 'x', changes: [] }, wf, secretComponents)).toBe(false);
  });

  it('returns false for null args', () => {
    expect(fixTargetsSecretField(null, wf, secretComponents)).toBe(false);
  });
});
