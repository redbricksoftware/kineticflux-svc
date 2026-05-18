import { NotFoundException } from '@nestjs/common';
import { getCredentialSchemaTool } from '../catalog/get-credential-schema.tool';
import { AssistToolContext } from '../types';
import { AssistToolNameENUM } from '@kineticflux/shared-dto';

function buildCtx(forVendorMock: jest.Mock, orgId = 'org-abc'): AssistToolContext {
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
      connectorInstances: {},
      credentialSchema: { forVendor: forVendorMock },
      credentialTest: {},
    },
  };
}

const adpSchema = {
  vendor: 'adp',
  testable: true,
  fields: [
    { key: 'clientId', displayName: 'Client ID', type: 'text' as const, required: true },
    { key: 'clientSecret', displayName: 'Client Secret', type: 'password' as const, required: true, info: 'Treat as a password' },
    { key: 'certificatePem', displayName: 'Certificate PEM', type: 'pem' as const, required: true },
  ],
};

describe('get_credential_schema', () => {
  it('has correct name and mcpReadOnly=true', () => {
    expect(getCredentialSchemaTool.name).toBe(AssistToolNameENUM.GET_CREDENTIAL_SCHEMA);
    expect(getCredentialSchemaTool.mcpReadOnly).toBe(true);
  });

  it('returns the schema for a valid vendor', async () => {
    const forVendor = jest.fn().mockReturnValue(adpSchema);
    const ctx = buildCtx(forVendor);
    const result = (await getCredentialSchemaTool.handler({ vendor: 'adp' }, ctx)) as typeof adpSchema;
    expect(forVendor).toHaveBeenCalledWith('adp');
    expect(result.vendor).toBe('adp');
    expect(result.testable).toBe(true);
    expect(result.fields).toHaveLength(3);
    expect(result.fields[1]).toMatchObject({ key: 'clientSecret', type: 'password', required: true });
  });

  it('returns structured UNKNOWN_VENDOR error when service throws NotFoundException', async () => {
    const forVendor = jest.fn().mockImplementation(() => {
      throw new NotFoundException('No credential schema registered for vendor "bogus".');
    });
    const ctx = buildCtx(forVendor);
    const result = (await getCredentialSchemaTool.handler({ vendor: 'bogus' }, ctx)) as { error: boolean; code: string; message: string };
    expect(result.error).toBe(true);
    expect(result.code).toBe('UNKNOWN_VENDOR');
    expect(result.message).toContain('bogus');
  });

  it('rejects unknown extra keys (strict mode)', async () => {
    await expect(
      getCredentialSchemaTool.inputSchema.parseAsync({ vendor: 'adp', surprise: true }),
    ).rejects.toThrow();
  });

  it('rejects when vendor is missing (Zod validation)', async () => {
    await expect(
      getCredentialSchemaTool.inputSchema.parseAsync({}),
    ).rejects.toThrow();
  });

  it('re-throws non-NotFound errors', async () => {
    const forVendor = jest.fn().mockImplementation(() => {
      throw new Error('Database down');
    });
    const ctx = buildCtx(forVendor);
    await expect(getCredentialSchemaTool.handler({ vendor: 'adp' }, ctx)).rejects.toThrow('Database down');
  });
});
