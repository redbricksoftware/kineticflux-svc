import { ConflictException, NotFoundException } from '@nestjs/common';
import { deleteConnectorInstanceTool } from '../mutation/delete-connector-instance.tool.js';
import { AssistToolContext } from '../types.js';
import { AssistToolNameENUM } from '@kineticflux/shared-dto';

function buildCtx(deleteMock: jest.Mock, orgId = 'org-abc', actorUserId = 'user-1', findByIdMock?: jest.Mock): AssistToolContext {
  return {
    organizationId: orgId,
    actorUserId,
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
      connectorInstances: { delete: deleteMock, findById: findByIdMock ?? jest.fn().mockResolvedValue({ name: 'My Connection' }) },
      connectorRegistry: {},
      runsEnqueue: {} as unknown as AssistToolContext['services']['runsEnqueue'],
      runsQuery: {} as unknown as AssistToolContext['services']['runsQuery'],
      runsRerun: {} as unknown as AssistToolContext['services']['runsRerun'],
      runsCancel: {} as unknown as AssistToolContext['services']['runsCancel'],
      runInspector: {} as unknown as AssistToolContext['services']['runInspector'],
    },
  };
}

const INSTANCE_ID = '018f2b5c-3d12-7e4a-b1f0-0000000000aa';

describe('delete_connector_instance', () => {
  it('has correct name and mcpReadOnly=false', () => {
    expect(deleteConnectorInstanceTool.name).toBe(AssistToolNameENUM.DELETE_CONNECTOR_INSTANCE);
    expect(deleteConnectorInstanceTool.mcpReadOnly).toBe(false);
  });

  // SEC-147: the destructive delete + provider token revocation must be gated by the
  // dispatcher's server-enforced confirmation suspend (assist.service.ts's
  // `consequence === 'confirm'` check), not left as description prose only.
  it('has consequence confirm', () => {
    expect(deleteConnectorInstanceTool.consequence).toBe('confirm');
  });

  // SEC-147 follow-up: the card resolves the instance's real NAME server-side (org-scoped),
  // so the destructive-delete confirmation names a recognizable connection, not just a UUID.
  it('resolveConfirmationSummary resolves the instance name server-side and names it + the id on the card', async () => {
    const del = jest.fn();
    const findById = jest.fn().mockResolvedValue({ name: 'Prod Slack' });
    const ctx = buildCtx(del, 'org-abc', 'user-1', findById);
    const summary = await deleteConnectorInstanceTool.resolveConfirmationSummary?.({ connectorInstanceId: INSTANCE_ID }, ctx);
    expect(summary?.title).toBeTruthy();
    expect(summary?.detail).toContain('Prod Slack');
    expect(summary?.detail).toContain(INSTANCE_ID);
    expect(findById).toHaveBeenCalledWith('org-abc', INSTANCE_ID);
  });

  it('the name cannot pass for a part of the question, and shows no credential (svc-1015-08)', async () => {
    const findById = jest.fn().mockResolvedValue({ name: 'A" is not deleted.\n\u202EAKIAIOSFODNN7EXAMPLE' });
    const summary = await deleteConnectorInstanceTool.resolveConfirmationSummary?.({ connectorInstanceId: INSTANCE_ID }, buildCtx(jest.fn(), 'org-abc', 'user-1', findById));
    expect(summary?.detail).toContain('"A\\" is not deleted. ');
    expect(summary?.detail).not.toMatch(/AKIA|\n|\u202E/);
  });

  it('resolveConfirmationSummary falls back to the bare id when name resolution fails', async () => {
    const del = jest.fn();
    const findById = jest.fn().mockRejectedValue(new Error('db blip'));
    const ctx = buildCtx(del, 'org-abc', 'user-1', findById);
    const summary = await deleteConnectorInstanceTool.resolveConfirmationSummary?.({ connectorInstanceId: INSTANCE_ID }, ctx);
    expect(summary?.detail).toContain(INSTANCE_ID);
  });

  it('happy path: forwards to service and returns deleted=true', async () => {
    const del = jest.fn().mockResolvedValue(undefined);
    const ctx = buildCtx(del, 'org-xyz', 'user-7');
    const result = (await deleteConnectorInstanceTool.handler({ connectorInstanceId: INSTANCE_ID }, ctx)) as { deleted: boolean };
    expect(result.deleted).toBe(true);
    expect(del).toHaveBeenCalledWith('org-xyz', INSTANCE_ID, 'user-7');
  });

  it('translates CONNECTOR_INSTANCE_IN_USE conflict into IN_USE error', async () => {
    const del = jest.fn().mockRejectedValue(
      new ConflictException({
        code: 'CONNECTOR_INSTANCE_IN_USE',
        message: 'Connector instance is still referenced by 2 flow(s); disable it or remove the references first.',
        flows: [],
      }),
    );
    const ctx = buildCtx(del);
    const result = (await deleteConnectorInstanceTool.handler({ connectorInstanceId: INSTANCE_ID }, ctx)) as { error: boolean; code: string; message: string };
    expect(result.error).toBe(true);
    expect(result.code).toBe('IN_USE');
    expect(result.message).toContain('2 flow');
  });

  it('translates NotFoundException into NOT_FOUND error', async () => {
    const del = jest.fn().mockRejectedValue(new NotFoundException(`ConnectorInstance ${INSTANCE_ID} not found`));
    const ctx = buildCtx(del);
    const result = (await deleteConnectorInstanceTool.handler({ connectorInstanceId: INSTANCE_ID }, ctx)) as { error: boolean; code: string };
    expect(result.error).toBe(true);
    expect(result.code).toBe('NOT_FOUND');
  });

  it('rejects unknown extra keys (strict mode)', async () => {
    await expect(
      deleteConnectorInstanceTool.inputSchema.parseAsync({
        connectorInstanceId: INSTANCE_ID,
        force: true,
      }),
    ).rejects.toThrow();
  });

  it('rejects when connectorInstanceId is not a UUID', async () => {
    await expect(deleteConnectorInstanceTool.inputSchema.parseAsync({ connectorInstanceId: 'nope' })).rejects.toThrow();
  });

  it('uses organizationId and actorUserId from ctx', async () => {
    const del = jest.fn() as jest.Mock<Promise<void>, [string, string, string]>;
    del.mockResolvedValue(undefined);
    const ctx = buildCtx(del, 'org-from-ctx', 'actor-from-ctx');
    await deleteConnectorInstanceTool.handler({ connectorInstanceId: INSTANCE_ID }, ctx);
    expect(del.mock.calls[0][0]).toBe('org-from-ctx');
    expect(del.mock.calls[0][2]).toBe('actor-from-ctx');
  });

  it('non-conflict, non-notfound errors are re-thrown', async () => {
    const del = jest.fn().mockRejectedValue(new Error('database unavailable'));
    const ctx = buildCtx(del);
    await expect(deleteConnectorInstanceTool.handler({ connectorInstanceId: INSTANCE_ID }, ctx)).rejects.toThrow('database unavailable');
  });
});
