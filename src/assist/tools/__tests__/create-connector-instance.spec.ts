import { createConnectorInstanceTool } from '../mutation/create-connector-instance.tool';
import { AssistToolContext } from '../types';
import { AssistToolNameENUM } from '@kineticflux/shared-dto';
import { ConflictException } from '@nestjs/common';

function buildCtx(createMock: jest.Mock, orgId = 'org-abc', actorUserId = 'user-1'): AssistToolContext {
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
      connectorInstances: {
        create: createMock,
      },
    },
  };
}

const CONNECTOR_ID = '018f2b5c-3d12-7e4a-b1f0-000000000001';

describe('create_connector_instance', () => {
  it('has correct name and mcpReadOnly=false', () => {
    expect(createConnectorInstanceTool.name).toBe(AssistToolNameENUM.CREATE_CONNECTOR_INSTANCE);
    expect(createConnectorInstanceTool.mcpReadOnly).toBe(false);
  });

  it('happy path: calls service.create with org from ctx and returns connectorInstanceId + name + vendor', async () => {
    const createMock = jest.fn().mockResolvedValue({
      connectorInstanceId: 'ci-new-1',
      name: 'Prod S3',
      connector: { vendor: 's3' },
    });
    const ctx = buildCtx(createMock, 'org-xyz', 'user-7');
    const result = (await createConnectorInstanceTool.handler(
      {
        connectorId: CONNECTOR_ID,
        name: 'Prod S3',
        credsJson: { accessKeyId: 'AKIA...', secretAccessKey: 'secret...' },
      },
      ctx,
    )) as { connectorInstanceId: string; name: string; vendor: string };
    expect(result.connectorInstanceId).toBe('ci-new-1');
    expect(result.name).toBe('Prod S3');
    expect(result.vendor).toBe('s3');
    expect(createMock).toHaveBeenCalledWith(
      'org-xyz',
      expect.objectContaining({ connectorId: CONNECTOR_ID, name: 'Prod S3' }),
      'user-7',
    );
  });

  it('uses organizationId and actorUserId from ctx, not from args', async () => {
    const createMock = jest.fn().mockResolvedValue({
      connectorInstanceId: 'ci-new-2',
      name: 'My Conn',
      connector: { vendor: 'sftp' },
    });
    const ctx = buildCtx(createMock, 'org-scoped', 'actor-99');
    await createConnectorInstanceTool.handler(
      { connectorId: CONNECTOR_ID, name: 'My Conn' },
      ctx,
    );
    expect(createMock.mock.calls[0][0]).toBe('org-scoped');
    expect(createMock.mock.calls[0][2]).toBe('actor-99');
  });

  it('name-collision returns structured error with code CONNECTOR_INSTANCE_NAME_CONFLICT', async () => {
    const createMock = jest.fn().mockRejectedValue(
      new ConflictException({ code: 'CONNECTOR_INSTANCE_NAME_CONFLICT', message: 'Name already exists' }),
    );
    const ctx = buildCtx(createMock);
    const result = (await createConnectorInstanceTool.handler(
      { connectorId: CONNECTOR_ID, name: 'Existing' },
      ctx,
    )) as { error: boolean; code: string; message: string };
    expect(result.error).toBe(true);
    expect(result.code).toBe('CONNECTOR_INSTANCE_NAME_CONFLICT');
  });

  it('rejects when connectorId is missing (Zod validation)', async () => {
    const createMock = jest.fn();
    const ctx = buildCtx(createMock);
    // Missing connectorId should fail Zod parse
    await expect(
      createConnectorInstanceTool.handler(
        // @ts-expect-error intentionally bad input
        { name: 'No ID' },
        ctx,
      ),
    ).rejects.toThrow();
  });

  it('rejects unknown extra keys (strict mode)', async () => {
    const createMock = jest.fn();
    const ctx = buildCtx(createMock);
    await expect(
      createConnectorInstanceTool.inputSchema.parseAsync({
        connectorId: CONNECTOR_ID,
        name: 'Test',
        unknownKey: 'bad',
      }),
    ).rejects.toThrow();
  });

  it('non-conflict errors are re-thrown', async () => {
    const createMock = jest.fn().mockRejectedValue(new Error('Database down'));
    const ctx = buildCtx(createMock);
    await expect(
      createConnectorInstanceTool.handler(
        { connectorId: CONNECTOR_ID, name: 'Test' },
        ctx,
      ),
    ).rejects.toThrow('Database down');
  });
});
