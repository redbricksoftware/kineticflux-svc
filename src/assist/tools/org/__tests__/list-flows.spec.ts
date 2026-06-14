import { listFlowsTool } from '../list-flows.tool.js';
import { AssistToolNameENUM, PermissionENUM } from '@kineticflux/shared-dto';
import type { AssistToolContext } from '../../types.js';

function buildCtx(overrides: Partial<AssistToolContext> = {}): AssistToolContext {
  return {
    organizationId: 'org-1',
    actorUserId: 'u-1',
    conversationId: 'c-1',
    messageId: 'm-1',
    emit: jest.fn(),
    services: {
      components: {},
      flows: {},
      templates: {},
      secretRefs: {},
      componentAiMetadata: {},
      connectorInstances: {},
      connectorRegistry: {},
      runsEnqueue: {} as AssistToolContext['services']['runsEnqueue'],
      runsQuery: {} as AssistToolContext['services']['runsQuery'],
      runsRerun: {} as AssistToolContext['services']['runsRerun'],
      runsCancel: {} as AssistToolContext['services']['runsCancel'],
      runInspector: {} as AssistToolContext['services']['runInspector'],
    },
    ...overrides,
  } as never;
}

describe('list_flows org tool', () => {
  it('has the correct name', () => {
    expect(listFlowsTool.name).toBe(AssistToolNameENUM.LIST_FLOWS);
  });

  it('surfaces deep-equals [org]', () => {
    expect(listFlowsTool.surfaces).toEqual(['org']);
  });

  it('requires FLOW_READ permission', () => {
    expect(listFlowsTool.requiredPermissions).toBe(PermissionENUM.FLOW_READ);
  });

  it('has no consequence', () => {
    expect(listFlowsTool.consequence).toBeUndefined();
    expect(listFlowsTool.consequenceFor).toBeUndefined();
  });

  it('calls listForOrg with orgId, limit, cursor and projects to {flows, nextCursor}', async () => {
    const listForOrg = jest.fn().mockResolvedValue({
      items: [
        { flowId: 'f-1', name: 'Flow One', isActive: true },
        { flowId: 'f-2', name: 'Flow Two', isActive: false },
      ],
      nextCursor: 'abc',
    });
    const ctx = buildCtx({ services: { ...buildCtx().services, flows: { listForOrg } } });
    const result = (await listFlowsTool.handler({ limit: 25, cursor: 'tok' }, ctx)) as {
      flows: Array<{ flowId: string; name: string; isActive?: boolean }>;
      nextCursor: string | null;
    };
    expect(listForOrg).toHaveBeenCalledWith('org-1', 25, 'tok');
    expect(result.flows).toEqual([
      { flowId: 'f-1', name: 'Flow One', isActive: true },
      { flowId: 'f-2', name: 'Flow Two', isActive: false },
    ]);
    expect(result.nextCursor).toBe('abc');
  });

  it('passes undefined cursor when not provided', async () => {
    const listForOrg = jest.fn().mockResolvedValue({ items: [], nextCursor: null });
    const ctx = buildCtx({ services: { ...buildCtx().services, flows: { listForOrg } } });
    await listFlowsTool.handler({ limit: 10 }, ctx);
    expect(listForOrg).toHaveBeenCalledWith('org-1', 10, undefined);
  });
});
