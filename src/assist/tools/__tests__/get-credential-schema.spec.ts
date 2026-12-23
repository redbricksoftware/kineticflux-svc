import { NotFoundException } from '@nestjs/common';
import { getCredentialSchemaTool } from '../catalog/get-credential-schema.tool.js';
import { AssistToolContext } from '../types.js';
import { AssistToolNameENUM } from '@kineticflux/shared-dto';

function buildCtx(getSchemaMock: jest.Mock, orgId = 'org-abc'): AssistToolContext {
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
      connectorInstances: { authTypeChoicesByVendor: jest.fn().mockResolvedValue([]) },
      connectorRegistry: { getSchema: getSchemaMock },
      runsEnqueue: {} as unknown as AssistToolContext['services']['runsEnqueue'],
      runsQuery: {} as unknown as AssistToolContext['services']['runsQuery'],
      runsRerun: {} as unknown as AssistToolContext['services']['runsRerun'],
      runsCancel: {} as unknown as AssistToolContext['services']['runsCancel'],
      runInspector: {} as unknown as AssistToolContext['services']['runInspector'],
    },
  };
}

const adpSchema = {
  vendor: 'adp',
  testable: true,
  helpUrl: '/manual/credentials/adp.html',
  fields: [
    { key: 'clientId', displayName: 'Client ID', type: 'text' as const, required: true },
    { key: 'clientSecret', displayName: 'Client Secret', type: 'password' as const, required: true, info: 'Treat as a password' },
    { key: 'certificatePem', displayName: 'Certificate PEM', type: 'pem' as const, required: true },
  ],
};

// SFTP-shaped schema: a select field with options plus a conditionally-required
// sibling field (requiredWhen), per the CredentialFieldDTO doc-comment example.
const sftpSchema = {
  vendor: 'sftp',
  testable: true,
  fields: [
    { key: 'host', displayName: 'Host', type: 'text' as const, required: true },
    {
      key: 'authMode',
      displayName: 'Auth Mode',
      type: 'select' as const,
      required: true,
      options: [
        { value: 'password', label: 'Password' },
        { value: 'ssh_key', label: 'SSH Private Key' },
      ],
    },
    {
      key: 'password',
      displayName: 'Password',
      type: 'password' as const,
      required: false,
      requiredWhen: { fieldKey: 'authMode', equals: 'password' },
    },
    {
      key: 'privateKey',
      displayName: 'Private Key (PEM)',
      type: 'pem' as const,
      required: false,
      requiredWhen: { fieldKey: 'authMode', equals: ['ssh_key', 'ssh_key_with_passphrase'] },
      accept: ['.pem', '.key'],
    },
  ],
};

describe('get_credential_schema', () => {
  it('has correct name and mcpReadOnly=true', () => {
    expect(getCredentialSchemaTool.name).toBe(AssistToolNameENUM.GET_CREDENTIAL_SCHEMA);
    expect(getCredentialSchemaTool.mcpReadOnly).toBe(true);
  });

  it('returns the schema for a valid vendor', async () => {
    const getSchema = jest.fn().mockReturnValue(adpSchema);
    const ctx = buildCtx(getSchema);
    const result = (await getCredentialSchemaTool.handler({ vendor: 'adp' }, ctx)) as typeof adpSchema;
    expect(getSchema).toHaveBeenCalledWith('adp');
    expect(result.vendor).toBe('adp');
    expect(result.testable).toBe(true);
    expect(result.fields).toHaveLength(3);
    expect(result.fields[1]).toMatchObject({ key: 'clientSecret', type: 'password', required: true });
  });

  it('returns structured UNKNOWN_VENDOR error when registry throws NotFoundException', async () => {
    const getSchema = jest.fn().mockImplementation(() => {
      throw new NotFoundException('No credential schema registered for vendor "bogus".');
    });
    const ctx = buildCtx(getSchema);
    const result = (await getCredentialSchemaTool.handler({ vendor: 'bogus' }, ctx)) as { error: boolean; code: string; message: string };
    expect(result.error).toBe(true);
    expect(result.code).toBe('UNKNOWN_VENDOR');
    expect(result.message).toContain('bogus');
  });

  it('forwards the schema-level helpUrl to the model', async () => {
    const getSchema = jest.fn().mockReturnValue(adpSchema);
    const ctx = buildCtx(getSchema);
    const result = (await getCredentialSchemaTool.handler({ vendor: 'adp' }, ctx)) as { helpUrl?: string };
    expect(result.helpUrl).toBe('/manual/credentials/adp.html');
  });

  it('rejects unknown extra keys (strict mode)', async () => {
    await expect(getCredentialSchemaTool.inputSchema.parseAsync({ vendor: 'adp', surprise: true })).rejects.toThrow();
  });

  it('rejects when vendor is missing (Zod validation)', async () => {
    await expect(getCredentialSchemaTool.inputSchema.parseAsync({})).rejects.toThrow();
  });

  it('passes through select-field options and conditional requiredWhen (SVC-BUG-199)', async () => {
    const getSchema = jest.fn().mockReturnValue(sftpSchema);
    const ctx = buildCtx(getSchema);
    const result = (await getCredentialSchemaTool.handler({ vendor: 'sftp' }, ctx)) as typeof sftpSchema;

    const authMode = result.fields.find((f) => f.key === 'authMode');
    expect(authMode?.options).toEqual([
      { value: 'password', label: 'Password' },
      { value: 'ssh_key', label: 'SSH Private Key' },
    ]);

    const password = result.fields.find((f) => f.key === 'password');
    expect(password?.requiredWhen).toEqual({ fieldKey: 'authMode', equals: 'password' });

    const privateKey = result.fields.find((f) => f.key === 'privateKey');
    expect(privateKey?.requiredWhen).toEqual({ fieldKey: 'authMode', equals: ['ssh_key', 'ssh_key_with_passphrase'] });

    // Zod structured-output contract: the tool's declared outputSchema must accept
    // the options/requiredWhen shapes, not just the handler's raw return value.
    expect(() => getCredentialSchemaTool.outputSchema?.parse(result)).not.toThrow();
  });

  it('names the ways to sign in when there is more than one (svc-926-07)', async () => {
    const ctx = buildCtx(jest.fn().mockReturnValue(adpSchema));
    expect(await getCredentialSchemaTool.handler({ vendor: 'adp' }, ctx)).not.toHaveProperty('authTypes');
    const authTypeChoicesByVendor = jest.fn().mockResolvedValue(['API_KEY', 'OAUTH2']);
    ctx.services.connectorInstances = { authTypeChoicesByVendor };
    const out = await getCredentialSchemaTool.handler({ vendor: 'adp' }, ctx);
    expect(authTypeChoicesByVendor).toHaveBeenCalledWith('adp');
    expect(getCredentialSchemaTool.outputSchema?.parse(out)).toMatchObject({ authTypes: ['API_KEY', 'OAUTH2'] });
  });

  it('re-throws non-NotFound errors', async () => {
    const getSchema = jest.fn().mockImplementation(() => {
      throw new Error('Database down');
    });
    const ctx = buildCtx(getSchema);
    await expect(getCredentialSchemaTool.handler({ vendor: 'adp' }, ctx)).rejects.toThrow('Database down');
  });
});
