import { BadRequestException, MethodNotAllowedException } from '@nestjs/common';
import { ThrottlerException } from '@nestjs/throttler';
import { testCredentialsTool } from '../mutation/test-credentials.tool.js';
import { AssistToolContext } from '../types.js';
import { AssistToolNameENUM, CredentialTestStatusENUM } from '@kineticflux/shared-dto';

function buildCtx(validateAndRunMock: jest.Mock, orgId = 'org-abc', actorUserId = 'user-1'): AssistToolContext {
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
    expect(validateAndRun).toHaveBeenCalledWith('adp', { clientId: 'abc', clientSecret: 'shh' });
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
    expect(validateAndRun).toHaveBeenCalledWith('adp', {});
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
    expect(validateAndRun).toHaveBeenCalledWith('sftp', expect.objectContaining({ port: 22 }));
    expect(result.status).toBe(CredentialTestStatusENUM.VERIFIED);
  });
});
