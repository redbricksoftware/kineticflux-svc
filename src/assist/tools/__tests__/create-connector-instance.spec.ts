import { createConnectorInstanceTool } from '../mutation/create-connector-instance.tool.js';
import { AssistToolContext } from '../types.js';
import { AssistToolNameENUM, ConnectorAuthTypeENUM, ConnectorEnvironmentENUM, CredentialTestStatusENUM } from '@kineticflux/shared-dto';
import { BadRequestException, ConflictException } from '@nestjs/common';

function buildCtx(createMock: jest.Mock, orgId = 'org-abc', actorUserId = 'user-1', opts?: { resolveConnectorIdByVendor?: jest.Mock; resolveByVariableName?: jest.Mock }): AssistToolContext {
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
      connectorInstances: {
        create: createMock,
        resolveConnectorIdByVendor: opts?.resolveConnectorIdByVendor ?? jest.fn(),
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
    // Correct usage: credentials are passed as { variableName } references, not raw secrets.
    // Raw secret-shaped values (e.g. 'AKIA...') are rejected by the handler guard (P0.1).
    const result = (await createConnectorInstanceTool.handler(
      {
        connectorId: CONNECTOR_ID,
        name: 'Prod S3',
        credsJson: { accessKeyId: { variableName: 'KF_VAR_accessKeyId_abc' }, secretAccessKey: { variableName: 'KF_VAR_secretAccessKey_xyz' } },
      },
      ctx,
    )) as { connectorInstanceId: string; name: string; vendor: string };
    expect(result.connectorInstanceId).toBe('ci-new-1');
    expect(result.name).toBe('Prod S3');
    expect(result.vendor).toBe('s3');
    expect(createMock).toHaveBeenCalledWith('org-xyz', expect.objectContaining({ connectorId: CONNECTOR_ID, name: 'Prod S3' }), 'user-7');
  });

  it('uses organizationId and actorUserId from ctx, not from args', async () => {
    const createMock = jest.fn() as jest.Mock<Promise<unknown>, [string, Record<string, unknown>, string]>;
    createMock.mockResolvedValue({
      connectorInstanceId: 'ci-new-2',
      name: 'My Conn',
      connector: { vendor: 'sftp' },
    });
    const ctx = buildCtx(createMock, 'org-scoped', 'actor-99');
    await createConnectorInstanceTool.handler({ connectorId: CONNECTOR_ID, name: 'My Conn' }, ctx);
    expect(createMock.mock.calls[0][0]).toBe('org-scoped');
    expect(createMock.mock.calls[0][2]).toBe('actor-99');
  });

  it('name-collision returns structured error with code CONNECTOR_INSTANCE_NAME_CONFLICT', async () => {
    const createMock = jest.fn().mockRejectedValue(new ConflictException({ code: 'CONNECTOR_INSTANCE_NAME_CONFLICT', message: 'Name already exists' }));
    const ctx = buildCtx(createMock);
    const result = (await createConnectorInstanceTool.handler({ connectorId: CONNECTOR_ID, name: 'Existing' }, ctx)) as { error: boolean; code: string; message: string };
    expect(result.error).toBe(true);
    expect(result.code).toBe('CONNECTOR_INSTANCE_NAME_CONFLICT');
  });

  it('returns CONNECTOR_REF_REQUIRED when neither vendor nor connectorId is given', async () => {
    const createMock = jest.fn();
    const ctx = buildCtx(createMock);
    const result = (await createConnectorInstanceTool.handler({ name: 'No ID' }, ctx)) as { error: boolean; code: string };
    expect(result.error).toBe(true);
    expect(result.code).toBe('CONNECTOR_REF_REQUIRED');
    expect(createMock).not.toHaveBeenCalled();
  });

  it('resolves connectorId from a vendor slug and forwards the real connectorId to create (Bug 3)', async () => {
    const createMock = jest.fn().mockResolvedValue({ connectorInstanceId: 'ci-adp-1', name: 'ADP', connector: { vendor: 'adp' } });
    const resolveConnectorIdByVendor = jest.fn().mockResolvedValue(CONNECTOR_ID);
    const ctx = buildCtx(createMock, 'org-z', 'user-z', { resolveConnectorIdByVendor });
    const result = (await createConnectorInstanceTool.handler({ vendor: 'adp', name: 'ADP' }, ctx)) as { connectorInstanceId: string };
    expect(resolveConnectorIdByVendor).toHaveBeenCalledWith('adp');
    expect(createMock).toHaveBeenCalledWith('org-z', expect.objectContaining({ connectorId: CONNECTOR_ID, name: 'ADP' }), 'user-z');
    // The assist-only `vendor` discriminator is stripped before the service DTO.
    expect((createMock.mock.calls[0] as [string, unknown])[1]).not.toHaveProperty('vendor');
    expect(result.connectorInstanceId).toBe('ci-adp-1');
  });

  it('returns VENDOR_NOT_RESOLVED when the vendor is unknown or ambiguous', async () => {
    const createMock = jest.fn();
    const resolveConnectorIdByVendor = jest.fn().mockResolvedValue(null);
    const ctx = buildCtx(createMock, 'org-abc', 'user-1', { resolveConnectorIdByVendor });
    const result = (await createConnectorInstanceTool.handler({ vendor: 'mystery', name: 'X' }, ctx)) as { error: boolean; code: string };
    expect(result.error).toBe(true);
    expect(result.code).toBe('VENDOR_NOT_RESOLVED');
    expect(createMock).not.toHaveBeenCalled();
  });

  it('dereferences credsJson { variableName } refs to real values before create (Bug 6)', async () => {
    const createMock = jest.fn().mockResolvedValue({ connectorInstanceId: 'ci-adp-2', name: 'ADP', connector: { vendor: 'adp' } });
    const resolveByVariableName = jest.fn((_org: string, name: string) => `PLAINTEXT(${name})`);
    const ctx = buildCtx(createMock, 'org-q', 'user-q', { resolveByVariableName });
    await createConnectorInstanceTool.handler(
      {
        connectorId: CONNECTOR_ID,
        name: 'ADP',
        credsJson: {
          clientId: { variableName: 'KF_VAR_client_id_4de92860' },
          certificatePem: { variableName: 'KF_VAR_client_certificate_pem_3ee4da19' },
        },
      },
      ctx,
    );
    expect(resolveByVariableName).toHaveBeenCalledWith('org-q', 'KF_VAR_client_certificate_pem_3ee4da19');
    const forwardedCreds = (createMock.mock.calls[0] as [string, { credsJson: Record<string, unknown> }])[1].credsJson;
    expect(forwardedCreds).toEqual({
      clientId: 'PLAINTEXT(KF_VAR_client_id_4de92860)',
      certificatePem: 'PLAINTEXT(KF_VAR_client_certificate_pem_3ee4da19)',
    });
  });

  it('rejects unknown extra keys (strict mode)', async () => {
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
    await expect(createConnectorInstanceTool.handler({ connectorId: CONNECTOR_ID, name: 'Test' }, ctx)).rejects.toThrow('Database down');
  });

  it('forwards environment when provided', async () => {
    const createMock = jest.fn().mockResolvedValue({
      connectorInstanceId: 'ci-env-1',
      name: 'Sandbox S3',
      connector: { vendor: 's3' },
    });
    const ctx = buildCtx(createMock);
    await createConnectorInstanceTool.handler(
      {
        connectorId: CONNECTOR_ID,
        name: 'Sandbox S3',
        environment: ConnectorEnvironmentENUM.SANDBOX,
      },
      ctx,
    );
    expect(createMock).toHaveBeenCalledWith(
      'org-abc',
      expect.objectContaining({
        connectorId: CONNECTOR_ID,
        name: 'Sandbox S3',
        environment: ConnectorEnvironmentENUM.SANDBOX,
      }),
      'user-1',
    );
  });

  it('forwards lastTestStatus and lastTestedAt when provided', async () => {
    const createMock = jest.fn().mockResolvedValue({
      connectorInstanceId: 'ci-test-1',
      name: 'Verified S3',
      connector: { vendor: 's3' },
    });
    const ctx = buildCtx(createMock);
    const lastTestedAt = '2026-05-18T10:00:00.000Z';
    await createConnectorInstanceTool.handler(
      {
        connectorId: CONNECTOR_ID,
        name: 'Verified S3',
        lastTestStatus: CredentialTestStatusENUM.VERIFIED,
        lastTestedAt,
      },
      ctx,
    );
    expect(createMock).toHaveBeenCalledWith(
      'org-abc',
      expect.objectContaining({
        connectorId: CONNECTOR_ID,
        name: 'Verified S3',
        lastTestStatus: CredentialTestStatusENUM.VERIFIED,
        lastTestedAt,
      }),
      'user-1',
    );
  });

  it('remains backward compatible when environment/lastTest fields are omitted', async () => {
    const createMock = jest.fn() as jest.Mock<Promise<unknown>, [string, Record<string, unknown>, string]>;
    createMock.mockResolvedValue({
      connectorInstanceId: 'ci-bc-1',
      name: 'Plain S3',
      connector: { vendor: 's3' },
    });
    const ctx = buildCtx(createMock);
    await createConnectorInstanceTool.handler({ connectorId: CONNECTOR_ID, name: 'Plain S3' }, ctx);
    const forwarded = createMock.mock.calls[0][1];
    expect(forwarded).not.toHaveProperty('environment');
    expect(forwarded).not.toHaveProperty('lastTestStatus');
    expect(forwarded).not.toHaveProperty('lastTestedAt');
  });

  it('rejects an unknown environment value (Zod nativeEnum validation)', async () => {
    await expect(
      createConnectorInstanceTool.inputSchema.parseAsync({
        connectorId: CONNECTOR_ID,
        name: 'Bad Env',
        environment: 'STAGING',
      }),
    ).rejects.toThrow();
  });

  // svc-04-F6: the primary security control — deepScanForSecret guard must reject
  // raw secret-shaped values in credsJson and NEVER call service.create.
  it('rejects an AWS access key (AKIA…) in credsJson and does not call service.create', async () => {
    const createMock = jest.fn();
    const ctx = buildCtx(createMock);
    await expect(
      createConnectorInstanceTool.handler(
        {
          connectorId: CONNECTOR_ID,
          name: 'Bad Creds',
          credsJson: { accessKeyId: 'AKIAIOSFODNN7EXAMPLE' },
        },
        ctx,
      ),
    ).rejects.toThrow(/raw secret/i);
    expect(createMock).not.toHaveBeenCalled();
  });

  it('rejects a Stripe live key in credsJson and does not call service.create', async () => {
    const createMock = jest.fn();
    const ctx = buildCtx(createMock);
    await expect(
      createConnectorInstanceTool.handler(
        {
          connectorId: CONNECTOR_ID,
          name: 'Bad Stripe',
          credsJson: { apiKey: 'sk_' + 'live_abcdefghijklmnopqrstuvwxyz0123456789' },
        },
        ctx,
      ),
    ).rejects.toThrow(/raw secret/i);
    expect(createMock).not.toHaveBeenCalled();
  });

  // SVC-SEC-153: metadata rides `...rest` into the DTO and lands in the connector
  // instance's PLAINTEXT metadata column (never Vault). It must be secret-scanned too,
  // symmetric with credsJson — otherwise a confused/prompt-injected model persists a
  // credential unencrypted.
  it('SVC-SEC-153: rejects a raw secret-shaped value in metadata and does not call service.create', async () => {
    const createMock = jest.fn();
    const ctx = buildCtx(createMock);
    await expect(
      createConnectorInstanceTool.handler(
        {
          connectorId: CONNECTOR_ID,
          name: 'Bad Meta',
          metadata: { apiKey: 'sk_' + 'live_abcdefghijklmnopqrstuvwxyz0123456789' },
        },
        ctx,
      ),
    ).rejects.toThrow(/metadata contains a raw secret/i);
    expect(createMock).not.toHaveBeenCalled();
  });

  it('passes the authType on (svc-926-07)', async () => {
    const createMock = jest.fn().mockResolvedValue({ connectorInstanceId: 'ci-1', name: 'n', connector: { vendor: 'monday' } });
    const args = createConnectorInstanceTool.inputSchema.parse({ connectorId: CONNECTOR_ID, name: 'n', authType: ConnectorAuthTypeENUM.API_KEY });
    await createConnectorInstanceTool.handler(args, buildCtx(createMock));
    expect(createMock).toHaveBeenCalledWith('org-abc', expect.objectContaining({ authType: ConnectorAuthTypeENUM.API_KEY }), 'user-1');
  });

  it.each(['AUTHTYPE_REQUIRED', 'AUTHTYPE_NOT_ALLOWED', 'AUTHTYPE_MISMATCH', 'AUTHTYPE_AUTHMODE_MISMATCH'])('tells the model what to do about %s, without what the service said (svc-926-07)', async (code) => {
    const createMock = jest.fn().mockRejectedValue(new BadRequestException({ code, message: 'internal hunter2' }));
    const out = await createConnectorInstanceTool.handler({ connectorId: CONNECTOR_ID, name: 'n' }, buildCtx(createMock));
    expect(out).toEqual({ error: true, code, message: expect.stringContaining('authType') as string });
    expect(JSON.stringify(out)).not.toContain('hunter2');
  });

  it('SVC-SEC-153: allows benign non-secret metadata', async () => {
    const createMock = jest.fn().mockResolvedValue({ connectorInstanceId: 'ci-meta-ok', name: 'Meta OK', connector: { vendor: 's3' } });
    const ctx = buildCtx(createMock);
    await createConnectorInstanceTool.handler({ connectorId: CONNECTOR_ID, name: 'Meta OK', metadata: { region: 'us-east-1', label: 'prod' } }, ctx);
    expect(createMock).toHaveBeenCalledWith('org-abc', expect.objectContaining({ metadata: { region: 'us-east-1', label: 'prod' } }), 'user-1');
  });

  // svc-05-F5: note that cross-org isolation is enforced at the ConnectorInstanceService
  // layer (scoped by organizationId from ctx) and tested at the service layer.
  // The tool-level invariant is that ctx.organizationId is always forwarded to the service.
  it('always forwards ctx.organizationId so service-layer org-scoping applies', async () => {
    const createMock = jest.fn().mockResolvedValue({
      connectorInstanceId: 'ci-org-1',
      name: 'Test',
      connector: { vendor: 's3' },
    });
    const ctx = buildCtx(createMock, 'org-A', 'user-A');
    await createConnectorInstanceTool.handler({ connectorId: CONNECTOR_ID, name: 'Test' }, ctx);
    // The service receives org-A, never an org supplied by the LLM in args.
    expect((createMock.mock.calls[0] as [string])[0]).toBe('org-A');
  });

  it("refuses a colleague's secret without SECRET_MANAGE (svc-994-01)", async () => {
    const create = jest.fn();
    const ctx = { ...buildCtx(create), maySendSecret: () => Promise.resolve(false) };
    await expect(createConnectorInstanceTool.handler({ connectorId: '018f2b5c-3d12-7e4a-b1f0-000000000001', name: 'n', credsJson: { apiKey: { variableName: 'theirs' } } }, ctx)).resolves.toMatchObject({ error: true, code: 'SECRET_MANAGE_REQUIRED' });
    expect(create).not.toHaveBeenCalled();
  });
});
