import { FlowNode, InputTypeENUM } from '@kineticflux/shared-dto';
import { buildSetupChecklist } from '../setup-checklist.js';

const components = {
  listManifests: () => [
    {
      componentId: 'slack.post',
      displayName: 'Slack: Post Message',
      inputs: [
        { name: 'connection', type: InputTypeENUM.CONNECTOR_INSTANCE, vendor: 'slack', required: true, displayName: 'Slack connection' },
        { name: 'channel', type: InputTypeENUM.STRING, required: true, displayName: 'Channel' },
      ],
    },
    {
      componentId: 'http.get',
      displayName: 'HTTP GET',
      inputs: [
        { name: 'apiKey', type: InputTypeENUM.SECRET, required: true, displayName: 'API Key' },
        { name: 'token', type: InputTypeENUM.SECRET, required: false, displayName: 'Optional token' },
      ],
    },
  ],
};

function node(id: string, componentId: string, extra: Record<string, unknown> = {}): FlowNode {
  return { id, type: 'component', position: { x: 0, y: 0 }, data: { componentId, ...extra } };
}

describe('buildSetupChecklist', () => {
  it('flags an unset required connector binding with its vendor', () => {
    const out = buildSetupChecklist({ nodes: [node('n1', 'slack.post', { channel: '#general' })], edges: [] }, components);
    expect(out).toEqual([{ vertexId: 'n1', componentId: 'slack.post', displayName: 'Slack: Post Message', missingSecrets: [], missingConnector: { vendor: 'slack' } }]);
  });
  it('flags an unset required secret but not an optional one', () => {
    const out = buildSetupChecklist({ nodes: [node('n2', 'http.get')], edges: [] }, components);
    expect(out).toEqual([{ vertexId: 'n2', componentId: 'http.get', displayName: 'HTTP GET', missingSecrets: [{ name: 'apiKey', label: 'API Key' }] }]);
  });
  it('omits a node whose required secret/connector is already set', () => {
    const out = buildSetupChecklist({ nodes: [node('n3', 'http.get', { apiKey: { variableName: 'KF_VAR_x' } })], edges: [] }, components);
    expect(out).toEqual([]);
  });
  it('skips nodes with no manifest', () => {
    expect(buildSetupChecklist({ nodes: [node('n4', 'ghost.comp')], edges: [] }, components)).toEqual([]);
  });
});
