import { FlowNode, InputTypeENUM, type ValidationError } from '@kineticflux/shared-dto';
import { buildReadinessReport } from '../readiness-report.js';

const components = {
  listManifests: () => [
    { componentId: 'generic.webhook_trigger', displayName: 'Webhook', inputs: [] },
    { componentId: 'core.flow_return', displayName: 'Return', inputs: [{ name: '__fields', type: InputTypeENUM.DATA, noHandle: true }] },
    {
      componentId: 'slack.post',
      displayName: 'Slack: Post',
      inputs: [
        { name: 'connection', type: InputTypeENUM.CONNECTOR_INSTANCE, vendor: 'slack', required: true, displayName: 'Slack connection' },
        { name: 'channel', type: InputTypeENUM.STRING, required: true, displayName: 'Channel' },
        { name: 'text', type: InputTypeENUM.STRING, required: true, displayName: 'Message text' },
      ],
    },
  ],
};

function node(id: string, componentId: string, extra: Record<string, unknown> = {}): FlowNode {
  return { id, type: 'component', position: { x: 0, y: 0 }, data: { componentId, ...extra } };
}

describe('buildReadinessReport', () => {
  it('is ready when there is one trigger, no setup, no issues', () => {
    const nodes = [node('t', 'generic.webhook_trigger')];
    const r = buildReadinessReport({ nodes, edges: [] }, components, []);
    expect(r.ready).toBe(true);
    expect(r.setupNeeded).toEqual([]);
    expect(r.issues).toEqual([]);
    expect(r.summary).toMatch(/ready/i);
  });

  it('flags NO_TRIGGER on an empty flow', () => {
    const r = buildReadinessReport({ nodes: [], edges: [] }, components, []);
    expect(r.ready).toBe(false);
    const anyString: unknown = expect.any(String);
    expect(r.issues).toEqual([{ bucket: 'runnability', code: 'NO_TRIGGER', detail: anyString }]);
  });

  it('flags MULTIPLE_TRIGGERS when there are two triggers', () => {
    const nodes = [node('t1', 'generic.webhook_trigger'), node('t2', 'generic.webhook_trigger')];
    const r = buildReadinessReport({ nodes, edges: [] }, components, []);
    const anyString: unknown = expect.any(String);
    expect(r.issues).toContainEqual({ bucket: 'runnability', code: 'MULTIPLE_TRIGGERS', detail: anyString });
  });

  it('merges missing secrets/connector and a missing required field into one per-vertex setup item', () => {
    const nodes = [node('t', 'generic.webhook_trigger'), node('s', 'slack.post', { channel: '#general' })];
    const errors: ValidationError[] = [{ code: 'MISSING_REQUIRED_INPUT', nodeId: 's', inputName: 'text' }];
    const r = buildReadinessReport({ nodes, edges: [] }, components, errors);
    expect(r.setupNeeded).toEqual([
      {
        vertexId: 's',
        componentId: 'slack.post',
        displayName: 'Slack: Post',
        missingSecrets: [],
        missingConnector: { vendor: 'slack' },
        missingFields: [{ name: 'text', label: 'Message text' }],
      },
    ]);
    expect(r.ready).toBe(false);
  });

  it('buckets config errors (invalid enum, template, inactive secret)', () => {
    const nodes = [node('t', 'generic.webhook_trigger'), node('s', 'slack.post', { channel: 'x', text: 'y', connection: 'c' })];
    const errors: ValidationError[] = [
      { code: 'INVALID_ENUM_VALUE', nodeId: 's', inputName: 'channel', value: 'x', allowed: ['#a', '#b'] },
      { code: 'TEMPLATE_UNKNOWN_NODE_REF', nodeId: 's', inputName: 'text', referencedNodeId: 'ghost' },
      { code: 'SECRET_REF_INACTIVE', nodeId: 's', inputName: 'token', secretRefId: 'sr1' },
    ];
    const r = buildReadinessReport({ nodes, edges: [] }, components, errors);
    const config = r.issues.filter((i) => i.bucket === 'config').map((i) => i.code);
    expect(config).toEqual(['INVALID_ENUM_VALUE', 'TEMPLATE_UNKNOWN_NODE_REF', 'SECRET_REF_INACTIVE']);
    const enumIssue = r.issues.find((i) => i.code === 'INVALID_ENUM_VALUE')!;
    expect(enumIssue.vertexId).toBe('s');
    expect(enumIssue.displayName).toBe('Slack: Post');
    expect(enumIssue.field).toBe('channel');
    expect(enumIssue.detail).toContain('#a');
  });

  it('buckets structural errors as graph, tolerating edge-scoped codes with no nodeId', () => {
    const nodes = [node('t', 'generic.webhook_trigger')];
    const errors: ValidationError[] = [
      { code: 'CYCLE_DETECTED', nodeIds: ['a', 'b'] },
      { code: 'UNKNOWN_OUTPUT_HANDLE', edgeId: 'e1', sourceNodeId: 'a', sourceHandle: 'nope' },
    ];
    const r = buildReadinessReport({ nodes, edges: [] }, components, errors);
    const graph = r.issues.filter((i) => i.bucket === 'graph').map((i) => i.code);
    expect(graph).toEqual(['CYCLE_DETECTED', 'UNKNOWN_OUTPUT_HANDLE']);
    expect(r.issues.find((i) => i.code === 'CYCLE_DETECTED')!.vertexId).toBeUndefined();
  });

  it('routes an unmapped future code to the graph bucket', () => {
    const nodes = [node('t', 'generic.webhook_trigger')];
    const errors = [{ code: 'SOME_FUTURE_CODE', nodeId: 't' }] as unknown as ValidationError[];
    const r = buildReadinessReport({ nodes, edges: [] }, components, errors);
    expect(r.issues.find((i) => i.code === 'SOME_FUTURE_CODE')!.bucket).toBe('graph');
    expect(r.ready).toBe(false);
  });

  it('flags a flow_return with no inbound edge', () => {
    const graph = {
      nodes: [
        { id: 't', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'generic.webhook_trigger' } },
        { id: 'r', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'core.flow_return' } },
      ],
      edges: [],
    } as never;
    const report = buildReadinessReport(graph, components, []);
    expect(report.issues.some((i) => i.code === 'FLOW_RETURN_NOT_WIRED' && i.vertexId === 'r')).toBe(true);
    expect(report.ready).toBe(false);
  });
  it('does not flag a flow_return that has an inbound edge', () => {
    const graph = {
      nodes: [
        { id: 't', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'generic.webhook_trigger' } },
        { id: 'r', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'core.flow_return' } },
      ],
      edges: [{ id: 'e', source: 't', sourceHandle: 'body', target: 'r', targetHandle: 'x' }],
    } as never;
    const report = buildReadinessReport(graph, components, []);
    expect(report.issues.some((i) => i.code === 'FLOW_RETURN_NOT_WIRED')).toBe(false);
  });
});
