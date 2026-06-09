import { InputTypeENUM } from '@kineticflux/shared-dto';
import { fixRebindsConnectorInstance } from './apply-set-field.js';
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
