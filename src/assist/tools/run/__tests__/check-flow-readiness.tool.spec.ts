import { AssistToolNameENUM, InputTypeENUM, PermissionENUM, type ValidationError } from '@kineticflux/shared-dto';
import { checkFlowReadinessTool } from '../check-flow-readiness.tool.js';
import type { AssistToolContext } from '../../types.js';

const manifests = [
  { componentId: 'generic.webhook_trigger', displayName: 'Webhook', inputs: [] },
  { componentId: 'slack.post', displayName: 'Slack: Post', inputs: [{ name: 'text', type: InputTypeENUM.STRING, required: true, displayName: 'Text' }] },
];

function ctx(nodes: unknown[], errors: ValidationError[]): AssistToolContext {
  return {
    organizationId: 'org-1',
    actorUserId: 'u1',
    flowId: 'f1',
    conversationId: 'c1',
    messageId: 'm1',
    workingFlowData: { nodes: nodes as never, edges: [] },
    emit: () => {},
    services: {
      components: { listManifests: () => manifests },
      flows: { collectReadiness: jest.fn().mockResolvedValue(errors) },
    } as never,
  };
}

describe('check_flow_readiness tool', () => {
  it('has read-only metadata (FLOW_READ, mcpReadOnly:false, no consequence)', () => {
    expect(checkFlowReadinessTool.name).toBe(AssistToolNameENUM.CHECK_FLOW_READINESS);
    expect(checkFlowReadinessTool.surfaces).toContain('flow');
    expect(checkFlowReadinessTool.mcpReadOnly).toBe(false);
    expect(checkFlowReadinessTool.requiredPermissions).toBe(PermissionENUM.FLOW_READ);
    expect(checkFlowReadinessTool.consequence).toBeUndefined();
  });

  it('returns the readiness report and does not mutate the working flow', async () => {
    const nodes = [{ id: 't', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'generic.webhook_trigger' } }];
    const c = ctx(nodes, []);
    const before = JSON.stringify(c.workingFlowData);
    const out = (await checkFlowReadinessTool.handler({}, c)) as { ready: boolean; issues: unknown[]; setupNeeded: unknown[] };
    expect(out.ready).toBe(true);
    expect(JSON.stringify(c.workingFlowData)).toBe(before);
  });

  it('surfaces a missing required field from collectReadiness as a setupNeeded item', async () => {
    const nodes = [
      { id: 't', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'generic.webhook_trigger' } },
      { id: 's', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'slack.post' } },
    ];
    const c = ctx(nodes, [{ code: 'MISSING_REQUIRED_INPUT', nodeId: 's', inputName: 'text' }]);
    const out = (await checkFlowReadinessTool.handler({}, c)) as { ready: boolean; setupNeeded: Array<{ vertexId: string; missingFields: Array<{ name: string }> }> };
    expect(out.ready).toBe(false);
    expect(out.setupNeeded).toEqual([expect.objectContaining({ vertexId: 's', missingFields: [{ name: 'text', label: 'Text' }] })]);
  });
});
