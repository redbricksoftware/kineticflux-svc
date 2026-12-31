import { BadRequestException, MethodNotAllowedException, NotFoundException } from '@nestjs/common';
import { ThrottlerException } from '@nestjs/throttler';
import { testCredentialsTool } from '../mutation/test-credentials.tool.js';
import { AssistToolContext } from '../types.js';
import { AssistToolNameENUM, CredentialTestStatusENUM } from '@kineticflux/shared-dto';

function buildCtx(validateAndRunMock: jest.Mock, orgId = 'org-abc', actorUserId = 'user-1', resolveByVariableNameMock?: jest.Mock): AssistToolContext {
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
      // resolveByVariableName dereferences { variableName } credential refs server-side.
      secretRefs: { resolveByVariableName: resolveByVariableNameMock ?? jest.fn() },
      componentAiMetadata: {},
      connectorInstances: {},
      // After Fix 2, the registry exposes only `validateAndRun` to callers —
      // the shape gate runs inside that single entry point.
      connectorRegistry: { validateAndRun: validateAndRunMock },
      runsEnqueue: {} as unknown as AssistToolContext['services']['runsEnqueue'],
      runsQuery: {} as unknown as AssistToolContext['services']['runsQuery'],
      runsRerun: {} as unknown as AssistToolContext['services']['runsRerun'],
      runsCancel: {} as unknown as AssistToolContext['services']['runsCancel'],
      runInspector: {} as unknown as AssistToolContext['services']['runInspector'],
    },
  };
}

describe('test_credentials', () => {
  it('has correct name and mcpReadOnly=false', () => {
    expect(testCredentialsTool.name).toBe(AssistToolNameENUM.TEST_CREDENTIALS);
    expect(testCredentialsTool.mcpReadOnly).toBe(false);
  });

  it('forwards vendor + fields to the service and returns VERIFIED result', async () => {
    const validateAndRun = jest.fn().mockResolvedValue({ status: CredentialTestStatusENUM.VERIFIED, durationMs: 312 });
    const ctx = buildCtx(validateAndRun);
    const result = (await testCredentialsTool.handler({ vendor: 'adp', fields: { clientId: 'abc', clientSecret: 'shh' } }, ctx)) as { status: CredentialTestStatusENUM; durationMs: number };
    expect(validateAndRun).toHaveBeenCalledWith('adp', { clientId: 'abc', clientSecret: 'shh' }, 'org-abc');
    expect(result.status).toBe(CredentialTestStatusENUM.VERIFIED);
    expect(result.durationMs).toBe(312);
  });

  it('propagates FAILED result with reason', async () => {
    const validateAndRun = jest.fn().mockResolvedValue({ status: CredentialTestStatusENUM.FAILED, durationMs: 91, reason: 'HTTP 401: invalid client' });
    const ctx = buildCtx(validateAndRun);
    const result = (await testCredentialsTool.handler({ vendor: 'adp', fields: { clientId: 'abc' } }, ctx)) as { status: CredentialTestStatusENUM; reason: string };
    expect(result.status).toBe(CredentialTestStatusENUM.FAILED);
    expect(result.reason).toBe('HTTP 401: invalid client');
  });

  it('translates ThrottlerException into RATE_LIMITED error', async () => {
    const validateAndRun = jest.fn().mockRejectedValue(new ThrottlerException());
    const ctx = buildCtx(validateAndRun);
    const result = (await testCredentialsTool.handler({ vendor: 'adp', fields: { clientId: 'abc' } }, ctx)) as { error: boolean; code: string; message: string };
    expect(result.error).toBe(true);
    expect(result.code).toBe('RATE_LIMITED');
  });

  it('translates MethodNotAllowedException into VENDOR_NOT_TESTABLE error', async () => {
    const validateAndRun = jest.fn().mockRejectedValue(new MethodNotAllowedException('No test adapter for "exotic".'));
    const ctx = buildCtx(validateAndRun);
    const result = (await testCredentialsTool.handler({ vendor: 'exotic', fields: { token: 'tk' } }, ctx)) as { error: boolean; code: string };
    expect(result.error).toBe(true);
    expect(result.code).toBe('VENDOR_NOT_TESTABLE');
  });

  it('rejects unknown extra keys (strict mode)', async () => {
    await expect(testCredentialsTool.inputSchema.parseAsync({ vendor: 'adp', fields: {}, sneaky: 'x' })).rejects.toThrow();
  });

  it('non-rate-limit / non-method-not-allowed errors are re-thrown', async () => {
    const validateAndRun = jest.fn().mockRejectedValue(new Error('Network exploded'));
    const ctx = buildCtx(validateAndRun);
    await expect(testCredentialsTool.handler({ vendor: 'adp', fields: {} }, ctx)).rejects.toThrow('Network exploded');
  });

  it('translates BadRequestException from the registry shape gate into an INVALID_FIELDS error result', async () => {
    // After Fix 2, the shape gate runs INSIDE registry.validateAndRun — the
    // tool no longer makes a separate validate call. A BadRequest from the
    // single entry point is mapped to INVALID_FIELDS exactly as before.
    const validateAndRun = jest.fn().mockRejectedValue(new BadRequestException('Missing required field "clientId"'));
    const ctx = buildCtx(validateAndRun);
    const result = (await testCredentialsTool.handler({ vendor: 'adp', fields: {} }, ctx)) as { error: boolean; code: string; message: string };
    expect(validateAndRun).toHaveBeenCalledWith('adp', {}, 'org-abc');
    expect(result.error).toBe(true);
    expect(result.code).toBe('INVALID_FIELDS');
    expect(result.message).toMatch(/clientId/);
  });

  it('accepts an SFTP-style payload with numeric port and forwards it to the registry', async () => {
    const validateAndRun = jest.fn().mockResolvedValue({ status: CredentialTestStatusENUM.VERIFIED, durationMs: 42 });
    const ctx = buildCtx(validateAndRun);
    // Parse via the input schema first to ensure the widened type is accepted.
    const parsed = await testCredentialsTool.inputSchema.parseAsync({
      vendor: 'sftp',
      fields: { host: 'sftp.example.com', port: 22, username: 'svc', authMode: 'password', password: 'p' },
    });
    const result = (await testCredentialsTool.handler(parsed, ctx)) as { status: CredentialTestStatusENUM };
    expect(validateAndRun).toHaveBeenCalledWith('sftp', expect.objectContaining({ port: 22 }), 'org-abc');
    expect(result.status).toBe(CredentialTestStatusENUM.VERIFIED);
  });

  // svc-05-F4: the reason string must be scrubbed before returning to the model/SSE.
  // A vendor error body can echo submitted credential values.
  it('scrubs a secret-shaped value from the vendor reason string (svc-05-F4 / svc-06-F4)', async () => {
    // A vendor adapter that echoes the submitted token in its error message.
    const validateAndRun = jest.fn().mockResolvedValue({
      status: CredentialTestStatusENUM.FAILED,
      durationMs: 55,
      reason: 'HTTP 401: invalid token AKIAIOSFODNN7EXAMPLE — please check credentials',
    });
    const ctx = buildCtx(validateAndRun);
    const result = (await testCredentialsTool.handler({ vendor: 'aws', fields: { accessKeyId: 'AKIAIOSFODNN7EXAMPLE' } }, ctx)) as {
      status: CredentialTestStatusENUM;
      reason: string;
    };
    expect(result.status).toBe(CredentialTestStatusENUM.FAILED);
    // The raw AKIA key must not appear in the returned reason.
    expect(result.reason).not.toContain('AKIAIOSFODNN7EXAMPLE');
  });

  it('passes a safe vendor reason through unchanged', async () => {
    const validateAndRun = jest.fn().mockResolvedValue({
      status: CredentialTestStatusENUM.FAILED,
      durationMs: 30,
      reason: 'HTTP 401: invalid credentials — please verify your client ID',
    });
    const ctx = buildCtx(validateAndRun);
    const result = (await testCredentialsTool.handler({ vendor: 'adp', fields: { clientId: 'abc' } }, ctx)) as { reason: string };
    // Non-secret reason should pass through intact.
    expect(result.reason).toContain('invalid credentials');
  });

  it('returns no reason field when vendor returns no reason', async () => {
    const validateAndRun = jest.fn().mockResolvedValue({ status: CredentialTestStatusENUM.VERIFIED, durationMs: 10 });
    const ctx = buildCtx(validateAndRun);
    const result = (await testCredentialsTool.handler({ vendor: 'adp', fields: { clientId: 'abc' } }, ctx)) as Record<string, unknown>;
    expect(result).not.toHaveProperty('reason');
  });

  // Bug 1: the model only ever holds { variableName } references for collected secrets —
  // the input schema must accept them and the handler must dereference them server-side
  // before the vendor probe (the old schema rejected the object shape as "Invalid input").
  it('accepts { variableName } refs and forwards the RESOLVED real values to the registry', async () => {
    const validateAndRun = jest.fn().mockResolvedValue({ status: CredentialTestStatusENUM.VERIFIED, durationMs: 77 });
    const resolveByVariableName = jest.fn((_org: string, name: string) => {
      const map: Record<string, string> = {
        KF_VAR_client_id_4de92860: 'real-client-id',
        KF_VAR_client_secret_83b0c155: 'real-client-secret',
      };
      return map[name];
    });
    const ctx = buildCtx(validateAndRun, 'org-xyz', 'user-7', resolveByVariableName);
    const parsed = await testCredentialsTool.inputSchema.parseAsync({
      vendor: 'adp',
      fields: {
        clientId: { variableName: 'KF_VAR_client_id_4de92860' },
        clientSecret: { variableName: 'KF_VAR_client_secret_83b0c155' },
      },
    });
    const result = (await testCredentialsTool.handler(parsed, ctx)) as { status: CredentialTestStatusENUM };
    expect(resolveByVariableName).toHaveBeenCalledWith('org-xyz', 'KF_VAR_client_id_4de92860');
    expect(validateAndRun).toHaveBeenCalledWith('adp', { clientId: 'real-client-id', clientSecret: 'real-client-secret' }, 'org-xyz');
    expect(result.status).toBe(CredentialTestStatusENUM.VERIFIED);
  });

  it('mixes a numeric non-secret field with a { variableName } ref', async () => {
    const validateAndRun = jest.fn().mockResolvedValue({ status: CredentialTestStatusENUM.VERIFIED, durationMs: 12 });
    const resolveByVariableName = jest.fn().mockResolvedValue('s3krit');
    const ctx = buildCtx(validateAndRun, 'org-abc', 'user-1', resolveByVariableName);
    const parsed = await testCredentialsTool.inputSchema.parseAsync({
      vendor: 'sftp',
      fields: { host: 'sftp.example.com', port: 22, password: { variableName: 'KF_VAR_password_xyz' } },
    });
    await testCredentialsTool.handler(parsed, ctx);
    expect(validateAndRun).toHaveBeenCalledWith('sftp', { host: 'sftp.example.com', port: 22, password: 's3krit' }, 'org-abc');
  });

  it('maps a missing referenced variable (NotFoundException) to CREDENTIAL_REF_NOT_FOUND', async () => {
    const validateAndRun = jest.fn();
    const resolveByVariableName = jest.fn().mockRejectedValue(new NotFoundException('SecretRef variable "KF_VAR_x" not found or inactive'));
    const ctx = buildCtx(validateAndRun, 'org-abc', 'user-1', resolveByVariableName);
    const result = (await testCredentialsTool.handler({ vendor: 'adp', fields: { clientId: { variableName: 'KF_VAR_x' } } }, ctx)) as { error: boolean; code: string };
    expect(result.error).toBe(true);
    expect(result.code).toBe('CREDENTIAL_REF_NOT_FOUND');
    expect(validateAndRun).not.toHaveBeenCalled();
  });

  it("refuses a colleague's secret without SECRET_MANAGE (svc-994-01)", async () => {
    const validateAndRun = jest.fn();
    const ctx = { ...buildCtx(validateAndRun), maySendSecret: () => Promise.resolve(false) };
    await expect(testCredentialsTool.handler({ vendor: 'adp', fields: { clientId: { variableName: 'theirs' } } }, ctx)).resolves.toMatchObject({ error: true, code: 'SECRET_MANAGE_REQUIRED' });
    expect(validateAndRun).not.toHaveBeenCalled();
  });
});
