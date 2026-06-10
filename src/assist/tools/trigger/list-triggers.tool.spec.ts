import { listTriggersTool } from './list-triggers.tool.js';
import { AssistToolContext } from '../types.js';
import { AssistToolNameENUM, PermissionENUM } from '@kineticflux/shared-dto';

function ctxWith(manifests: unknown[]): AssistToolContext {
  return {
    organizationId: 'org',
    actorUserId: 'u',
    flowId: 'f',
    conversationId: 'c',
    messageId: 'm',
    workingFlowData: { nodes: [], edges: [] },
    emit: jest.fn(),
    services: { components: { listManifests: () => manifests } } as never,
  };
}

const MANIFESTS = [
  {
    componentId: 'generic.webhook_trigger',
    displayName: 'Webhook',
    aiSummary: 'Receive HTTP calls',
    inputs: [{ name: 'endpoint', readOnly: true }, { name: 'apiKey', readOnly: true }, { name: 'requireSignature' }, { name: 'samplePayload' }],
    outputs: [],
  },
  { componentId: 'generic.manual_trigger', displayName: 'Manual', inputs: [], outputs: [] },
  { componentId: 'kineticflux.http_request', displayName: 'HTTP Request', inputs: [{ name: 'url' }], outputs: [] },
];

describe('list_triggers tool', () => {
  it('is FLOW_READ + read-only', () => {
    expect(listTriggersTool.name).toBe(AssistToolNameENUM.LIST_TRIGGERS);
    expect(listTriggersTool.requiredPermissions).toBe(PermissionENUM.FLOW_READ);
    expect(listTriggersTool.mcpReadOnly).toBe(true);
  });
  it('returns only supported trigger components, excludes non-triggers', async () => {
    const out = (await listTriggersTool.handler({}, ctxWith(MANIFESTS))) as { triggers: Array<{ componentId: string; kind: string; configurableFields: string[] }> };
    const ids = out.triggers.map((t) => t.componentId).sort();
    expect(ids).toEqual(['generic.manual_trigger', 'generic.webhook_trigger']);
  });
  it('reports kind and configurableFields (readOnly inputs excluded)', async () => {
    const out = (await listTriggersTool.handler({}, ctxWith(MANIFESTS))) as { triggers: Array<{ componentId: string; kind: string; configurableFields: string[] }> };
    const webhook = out.triggers.find((t) => t.componentId === 'generic.webhook_trigger')!;
    expect(webhook.kind).toBe('WEBHOOK');
    expect(webhook.configurableFields.sort()).toEqual(['requireSignature', 'samplePayload']);
  });
  it('includes schedule trigger when present in manifests', async () => {
    const out = (await listTriggersTool.handler({}, ctxWith([{ componentId: 'generic.schedule_trigger', displayName: 'Schedule', inputs: [], outputs: [] }]))) as { triggers: Array<{ componentId: string; kind: string }> };
    expect(out.triggers).toHaveLength(1);
    expect(out.triggers[0].componentId).toBe('generic.schedule_trigger');
    expect(out.triggers[0].kind).toBe('SCHEDULE');
  });
  it('excludes queue/polling triggers (absent from catalog) naturally', async () => {
    const out = (await listTriggersTool.handler({}, ctxWith([{ componentId: 'generic.queue_trigger', displayName: 'Queue', inputs: [], outputs: [] }]))) as { triggers: unknown[] };
    expect(out.triggers).toHaveLength(0);
  });
});
