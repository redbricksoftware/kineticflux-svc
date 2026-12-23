import { listConnectorInstancesTool } from '../catalog/list-connector-instances.tool.js';
import { AssistToolContext } from '../types.js';
import { AssistToolNameENUM } from '@kineticflux/shared-dto';

function makeInstance(
  overrides: Partial<{
    connectorInstanceId: string;
    name: string;
    lastUsedAt: Date | null;
    enabled: boolean;
    connector: { vendor: string; displayName: string };
  }> = {},
): {
  connectorInstanceId: string;
  name: string;
  lastUsedAt: Date | null;
  enabled: boolean;
  connector: { vendor: string; displayName: string };
} {
  return {
    connectorInstanceId: 'ci-1',
    name: 'Prod S3',
    lastUsedAt: new Date('2024-01-15T10:00:00Z'),
    enabled: true,
    connector: { vendor: 's3', displayName: 'AWS S3' },
    ...overrides,
  };
}

function buildCtx(instances: ReturnType<typeof makeInstance>[], orgId = 'org-abc'): AssistToolContext {
  return {
    organizationId: orgId,
    actorUserId: 'user-1',
    flowId: 'flow-1',
    conversationId: 'conv-1',
    messageId: 'msg-1',
    workingFlowData: { nodes: [], edges: [] },
    emit: jest.fn(),
    services: {
      components: {},
      flows: {},
      templates: {},
      secretRefs: {},
      componentAiMetadata: {},
      connectorInstances: {
        listForOrg: jest.fn().mockResolvedValue(instances),
      },
      connectorRegistry: {},
      runsEnqueue: {} as unknown as AssistToolContext['services']['runsEnqueue'],
      runsQuery: {} as unknown as AssistToolContext['services']['runsQuery'],
      runsRerun: {} as unknown as AssistToolContext['services']['runsRerun'],
      runsCancel: {} as unknown as AssistToolContext['services']['runsCancel'],
      runInspector: {} as unknown as AssistToolContext['services']['runInspector'],
    },
  };
}

describe('list_connector_instances', () => {
  it('has correct name and mcpReadOnly=true', () => {
    expect(listConnectorInstancesTool.name).toBe(AssistToolNameENUM.LIST_CONNECTOR_INSTANCES);
    expect(listConnectorInstancesTool.mcpReadOnly).toBe(true);
  });

  it('returns empty instances array when no instances exist for the org', async () => {
    const ctx = buildCtx([]);
    const result = (await listConnectorInstancesTool.handler({}, ctx)) as { instances: unknown[] };
    expect(result.instances).toEqual([]);
    const svc = ctx.services.connectorInstances as { listForOrg: jest.Mock };
    expect(svc.listForOrg).toHaveBeenCalledWith('org-abc');
  });

  it('marks a connection that is switched off, and says not to use it (svc-014-03)', async () => {
    const ctx = buildCtx([makeInstance(), makeInstance({ connectorInstanceId: 'ci-off', enabled: false, lastUsedAt: null })]);
    const { instances } = (await listConnectorInstancesTool.handler({}, ctx)) as { instances: Array<{ connectorInstanceId: string; enabled: boolean }> };
    expect(instances.map((i) => [i.connectorInstanceId, i.enabled])).toEqual([
      ['ci-1', true],
      ['ci-off', false],
    ]);
    expect(listConnectorInstancesTool.description).toContain('`enabled: false`');
  });

  it('returns mapped instance fields without vendor filter', async () => {
    const ctx = buildCtx([makeInstance()]);
    const result = (await listConnectorInstancesTool.handler({}, ctx)) as {
      instances: Array<{ connectorInstanceId: string; name: string; vendor: string; connectorDisplayName: string; lastUsedAt: string | null }>;
    };
    expect(result.instances).toHaveLength(1);
    expect(result.instances[0]).toMatchObject({
      connectorInstanceId: 'ci-1',
      name: 'Prod S3',
      vendor: 's3',
      connectorDisplayName: 'AWS S3',
    });
  });

  it('filters by vendor when vendor arg is provided', async () => {
    const ctx = buildCtx([
      makeInstance({ connectorInstanceId: 'ci-1', name: 'Prod S3', connector: { vendor: 's3', displayName: 'AWS S3' } }),
      makeInstance({ connectorInstanceId: 'ci-2', name: 'Slack', connector: { vendor: 'slack', displayName: 'Slack' } }),
    ]);
    const result = (await listConnectorInstancesTool.handler({ vendor: 's3' }, ctx)) as { instances: Array<{ connectorInstanceId: string }> };
    expect(result.instances).toHaveLength(1);
    expect(result.instances[0].connectorInstanceId).toBe('ci-1');
  });

  it('sorts by lastUsedAt DESC NULLS LAST then name ASC', async () => {
    const instances = [
      makeInstance({ connectorInstanceId: 'ci-null', name: 'B No Usage', lastUsedAt: null, connector: { vendor: 's3', displayName: 'AWS S3' } }),
      makeInstance({ connectorInstanceId: 'ci-old', name: 'Old', lastUsedAt: new Date('2024-01-01T00:00:00Z'), connector: { vendor: 's3', displayName: 'AWS S3' } }),
      makeInstance({ connectorInstanceId: 'ci-new', name: 'New', lastUsedAt: new Date('2024-06-01T00:00:00Z'), connector: { vendor: 's3', displayName: 'AWS S3' } }),
      makeInstance({ connectorInstanceId: 'ci-null2', name: 'A No Usage', lastUsedAt: null, connector: { vendor: 's3', displayName: 'AWS S3' } }),
    ];
    const ctx = buildCtx(instances);
    const result = (await listConnectorInstancesTool.handler({}, ctx)) as { instances: Array<{ connectorInstanceId: string }> };
    const ids = result.instances.map((i) => i.connectorInstanceId);
    // Newest first, then nulls sorted alphabetically by name
    expect(ids[0]).toBe('ci-new');
    expect(ids[1]).toBe('ci-old');
    // A No Usage before B No Usage (name ASC for nulls)
    expect(ids[2]).toBe('ci-null2');
    expect(ids[3]).toBe('ci-null');
  });

  it('uses organizationId from ctx, not from args', async () => {
    const ctx = buildCtx([], 'org-xyz');
    await listConnectorInstancesTool.handler({}, ctx);
    const svc = ctx.services.connectorInstances as { listForOrg: jest.Mock };
    expect(svc.listForOrg).toHaveBeenCalledWith('org-xyz');
  });
});
