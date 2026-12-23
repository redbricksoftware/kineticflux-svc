import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { updateConnectorInstanceTool } from '../mutation/update-connector-instance.tool.js';
import { AssistToolContext } from '../types.js';
import { AssistToolNameENUM, ConnectorEnvironmentENUM, CredentialTestStatusENUM } from '@kineticflux/shared-dto';

function buildCtx(updateMock: jest.Mock, orgId = 'org-abc', actorUserId = 'user-1', opts?: { resolveByVariableName?: jest.Mock }): AssistToolContext {
  return {
    organizationId: orgId,
    actorUserId,
    flowId: 'flow-1',
    conversationId: 'conv-1',
    messageId: 'msg-1',
    workingFlowData: { nodes: [], edges: [] },
    emit: jest.fn(),
    maySendSecret: () => Promise.resolve(true),
    services: {
      components: {},
      flows: {},
      templates: {},
      // resolveByVariableName dereferences { variableName } credential refs server-side
      // (default mock echoes the name so assertions can see the substitution happened).
      secretRefs: { resolveByVariableName: opts?.resolveByVariableName ?? jest.fn((_org: string, name: string) => `resolved:${name}`) },
      componentAiMetadata: {},
      connectorInstances: { update: updateMock },
      connectorRegistry: {},
      runsEnqueue: {} as unknown as AssistToolContext['services']['runsEnqueue'],
      runsQuery: {} as unknown as AssistToolContext['services']['runsQuery'],
      runsRerun: {} as unknown as AssistToolContext['services']['runsRerun'],
      runsCancel: {} as unknown as AssistToolContext['services']['runsCancel'],
      runInspector: {} as unknown as AssistToolContext['services']['runInspector'],
    },
  };
}

const INSTANCE_ID = '018f2b5c-3d12-7e4a-b1f0-000000000099';

describe('update_connector_instance', () => {
  it('has correct name and mcpReadOnly=false', () => {
    expect(updateConnectorInstanceTool.name).toBe(AssistToolNameENUM.UPDATE_CONNECTOR_INSTANCE);
    expect(updateConnectorInstanceTool.mcpReadOnly).toBe(false);
  });

  it('happy path: forwards only defined fields and returns id+name+vendor', async () => {
    const update = jest.fn() as jest.Mock<Promise<unknown>, [string, string, Record<string, unknown>, string]>;
    update.mockResolvedValue({
      connectorInstanceId: INSTANCE_ID,
      name: 'Renamed S3',
      connector: { vendor: 's3' },
    });
    const ctx = buildCtx(update, 'org-xyz', 'user-7');
    const result = (await updateConnectorInstanceTool.handler({ connectorInstanceId: INSTANCE_ID, name: 'Renamed S3' }, ctx)) as { connectorInstanceId: string; name: string; vendor: string };
    expect(result.connectorInstanceId).toBe(INSTANCE_ID);
    expect(result.name).toBe('Renamed S3');
    expect(result.vendor).toBe('s3');
    expect(update).toHaveBeenCalledWith('org-xyz', INSTANCE_ID, { name: 'Renamed S3' }, 'user-7');
    // Ensure undefined keys aren't forwarded
    const forwardedDto = update.mock.calls[0][2];
    expect(forwardedDto).not.toHaveProperty('environment');
    expect(forwardedDto).not.toHaveProperty('credsJson');
    expect(forwardedDto).not.toHaveProperty('lastTestStatus');
    expect(forwardedDto).not.toHaveProperty('lastTestedAt');
  });

  it('says that a new address needs the secret again (D70)', async () => {
    const update = jest.fn().mockRejectedValue(new BadRequestException({ code: 'SECRET_REENTRY_REQUIRED', message: 'Enter its credentials again: password.', requiredFields: ['password'] }));
    const result = await updateConnectorInstanceTool.handler({ connectorInstanceId: INSTANCE_ID, credsJson: { host: 'new.example.com' } }, buildCtx(update));
    expect(result).toEqual({ error: true, code: 'SECRET_REENTRY_REQUIRED', message: 'Enter its credentials again: password.' });
  });

  it('forwards all optional fields when provided', async () => {
    const update = jest.fn().mockResolvedValue({
      connectorInstanceId: INSTANCE_ID,
      name: 'Verified ADP',
      connector: { vendor: 'adp' },
    });
    const ctx = buildCtx(update);
    const lastTestedAt = '2026-05-18T10:00:00.000Z';
    await updateConnectorInstanceTool.handler(
      {
        connectorInstanceId: INSTANCE_ID,
        name: 'Verified ADP',
        environment: ConnectorEnvironmentENUM.SANDBOX,
        credsJson: { clientId: 'abc' },
        lastTestStatus: CredentialTestStatusENUM.VERIFIED,
        lastTestedAt,
      },
      ctx,
    );
    expect(update).toHaveBeenCalledWith(
      'org-abc',
      INSTANCE_ID,
      {
        name: 'Verified ADP',
        environment: ConnectorEnvironmentENUM.SANDBOX,
        credsJson: { clientId: 'abc' },
        lastTestStatus: CredentialTestStatusENUM.VERIFIED,
        lastTestedAt,
      },
      'user-1',
    );
  });

  it('dereferences credsJson { variableName } refs to real values before update (SVC-BUG-187)', async () => {
    const update = jest.fn().mockResolvedValue({ connectorInstanceId: INSTANCE_ID, name: 'Rotated ADP', connector: { vendor: 'adp' } });
    const resolveByVariableName = jest.fn((_org: string, name: string) => `PLAINTEXT(${name})`);
    const ctx = buildCtx(update, 'org-q', 'user-q', { resolveByVariableName });
    await updateConnectorInstanceTool.handler(
      {
        connectorInstanceId: INSTANCE_ID,
        credsJson: {
          clientId: { variableName: 'KF_VAR_client_id_4de92860' },
          certificatePem: { variableName: 'KF_VAR_client_certificate_pem_3ee4da19' },
        },
      },
      ctx,
    );
    expect(resolveByVariableName).toHaveBeenCalledWith('org-q', 'KF_VAR_client_certificate_pem_3ee4da19');
    const forwardedCreds = (update.mock.calls[0] as [string, string, { credsJson: Record<string, unknown> }])[2].credsJson;
    expect(forwardedCreds).toEqual({
      clientId: 'PLAINTEXT(KF_VAR_client_id_4de92860)',
      certificatePem: 'PLAINTEXT(KF_VAR_client_certificate_pem_3ee4da19)',
    });
  });

  it('returns INVALID_FIELDS when a credsJson { variableName } ref cannot be resolved (SVC-BUG-187)', async () => {
    const update = jest.fn();
    const resolveByVariableName = jest.fn().mockRejectedValue(new NotFoundException('SecretRef variable "KF_VAR_missing" not found or inactive'));
    const ctx = buildCtx(update, 'org-q', 'user-q', { resolveByVariableName });
    const result = (await updateConnectorInstanceTool.handler(
      {
        connectorInstanceId: INSTANCE_ID,
        credsJson: { apiKey: { variableName: 'KF_VAR_missing' } },
      },
      ctx,
    )) as { error: boolean; code: string; message: string };
    expect(result.error).toBe(true);
    expect(result.code).toBe('INVALID_FIELDS');
    expect(result.message).toContain('KF_VAR_missing');
    // Must fail closed before reaching the service — the literal "{variableName}"
    // string must never be written to Vault as the "rotated" credential.
    expect(update).not.toHaveBeenCalled();
  });

  it('uses organizationId and actorUserId from ctx, not from args', async () => {
    const update = jest.fn() as jest.Mock<Promise<unknown>, [string, string, Record<string, unknown>, string]>;
    update.mockResolvedValue({ connectorInstanceId: INSTANCE_ID, name: 'X', connector: { vendor: 'sftp' } });
    const ctx = buildCtx(update, 'org-scoped', 'actor-99');
    await updateConnectorInstanceTool.handler({ connectorInstanceId: INSTANCE_ID }, ctx);
    expect(update.mock.calls[0][0]).toBe('org-scoped');
    expect(update.mock.calls[0][3]).toBe('actor-99');
  });

  it('translates ConflictException with code into structured error', async () => {
    const update = jest.fn().mockRejectedValue(new ConflictException({ code: 'CONNECTOR_INSTANCE_NAME_CONFLICT', message: 'A connector instance named "Renamed" already exists in this organization.' }));
    const ctx = buildCtx(update);
    const result = (await updateConnectorInstanceTool.handler({ connectorInstanceId: INSTANCE_ID, name: 'Renamed' }, ctx)) as { error: boolean; code: string; message: string };
    expect(result.error).toBe(true);
    expect(result.code).toBe('CONNECTOR_INSTANCE_NAME_CONFLICT');
    expect(result.message).toContain('Renamed');
  });

  it('translates NotFoundException into NOT_FOUND error', async () => {
    const update = jest.fn().mockRejectedValue(new NotFoundException('missing'));
    const ctx = buildCtx(update);
    const result = (await updateConnectorInstanceTool.handler({ connectorInstanceId: INSTANCE_ID }, ctx)) as { error: boolean; code: string };
    expect(result.error).toBe(true);
    expect(result.code).toBe('NOT_FOUND');
  });

  it('rejects unknown extra keys (strict mode)', async () => {
    await expect(
      updateConnectorInstanceTool.inputSchema.parseAsync({
        connectorInstanceId: INSTANCE_ID,
        weird: true,
      }),
    ).rejects.toThrow();
  });

  it('rejects when connectorInstanceId is not a UUID', async () => {
    await expect(updateConnectorInstanceTool.inputSchema.parseAsync({ connectorInstanceId: 'not-a-uuid' })).rejects.toThrow();
  });

  it('non-conflict, non-notfound errors are re-thrown', async () => {
    const update = jest.fn().mockRejectedValue(new Error('boom'));
    const ctx = buildCtx(update);
    await expect(updateConnectorInstanceTool.handler({ connectorInstanceId: INSTANCE_ID }, ctx)).rejects.toThrow('boom');
  });

  it("refuses a colleague's secret without SECRET_MANAGE (svc-994-01)", async () => {
    const update = jest.fn();
    const ctx = { ...buildCtx(update), maySendSecret: () => Promise.resolve(false) };
    await expect(updateConnectorInstanceTool.handler({ connectorInstanceId: INSTANCE_ID, credsJson: { apiKey: { variableName: 'theirs' } } }, ctx)).resolves.toMatchObject({ error: true, code: 'SECRET_MANAGE_REQUIRED' });
    expect(update).not.toHaveBeenCalled();
  });
});
