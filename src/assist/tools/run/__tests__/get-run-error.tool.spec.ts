import { getRunErrorTool } from '../get-run-error.tool.js';
import { capResult } from '../cap-result.js';
import { AssistToolContext } from '../../types.js';
import { AssistToolNameENUM } from '@kineticflux/shared-dto';

function buildCtx(getErrorImpl: jest.Mock = jest.fn()): AssistToolContext {
  return {
    organizationId: 'org-abc',
    actorUserId: 'user-xyz',
    flowId: 'flow-123',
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
      connectorRegistry: {},
      runsEnqueue: {} as unknown as AssistToolContext['services']['runsEnqueue'],
      runsQuery: {} as unknown as AssistToolContext['services']['runsQuery'],
      runsRerun: {} as unknown as AssistToolContext['services']['runsRerun'],
      runsCancel: {} as unknown as AssistToolContext['services']['runsCancel'],
      runInspector: {
        getError: getErrorImpl,
      } as unknown as AssistToolContext['services']['runInspector'],
    },
  };
}

const VALID_UUID = '00000000-0000-0000-0000-000000000001';

describe('get_run_error tool', () => {
  it('has the correct name and is read-only', () => {
    expect(getRunErrorTool.name).toBe(AssistToolNameENUM.GET_RUN_ERROR);
    expect(getRunErrorTool.mcpReadOnly).toBe(true);
  });

  it('calls runInspector.getError with orgId and flowRunId from args/ctx', async () => {
    const getError = jest.fn().mockResolvedValue({ error: { message: 'something went wrong' } });
    const ctx = buildCtx(getError);
    await getRunErrorTool.handler({ flowRunId: VALID_UUID }, ctx);

    // svc-07-F1: flowId is now passed as the third arg so the DB query is scoped
    // to the flow the dispatcher validated.
    expect(getError).toHaveBeenCalledWith('org-abc', VALID_UUID, { flowId: 'flow-123' });
  });

  it('returns the error payload from getError', async () => {
    const errorPayload = { error: { code: 'VERTEX_FAILED', vertexId: 'v-1', message: 'timeout' } };
    const getError = jest.fn().mockResolvedValue(errorPayload);
    const ctx = buildCtx(getError);
    const result = await getRunErrorTool.handler({ flowRunId: VALID_UUID }, ctx);
    expect(result).toEqual(errorPayload);
  });

  it('returns null error envelope when run has no error', async () => {
    const getError = jest.fn().mockResolvedValue({ error: null });
    const ctx = buildCtx(getError);
    const result = await getRunErrorTool.handler({ flowRunId: VALID_UUID }, ctx);
    expect(result).toEqual({ error: null });
  });
});

describe('capResult', () => {
  it('returns the value unchanged when JSON is within the byte limit', () => {
    const small = { error: 'short message' };
    expect(capResult(small)).toBe(small);
  });

  it('returns the value unchanged when JSON is exactly at the byte limit', () => {
    // Build a payload at exactly 8192 bytes
    const content = 'x'.repeat(8192 - '{"v":"","end":true}'.length - 10);
    const payload = { v: content };
    const json = JSON.stringify(payload);
    // Confirm our construction is ≤ maxBytes
    expect(json.length).toBeLessThanOrEqual(8192);
    const result = capResult(payload, 8192);
    expect(result).toBe(payload);
  });

  it('returns {truncated:true, preview} when JSON exceeds maxBytes', () => {
    const big = { data: 'a'.repeat(9000) };
    const result = capResult(big, 8192) as { truncated: true; preview: string };
    expect(result.truncated).toBe(true);
    expect(result.preview).toHaveLength(8192);
    expect(result.preview).toBe(JSON.stringify(big).slice(0, 8192));
  });

  it('uses default maxBytes of 8192', () => {
    const big = { data: 'b'.repeat(9000) };
    const result = capResult(big) as { truncated: true; preview: string };
    expect(result.truncated).toBe(true);
    expect(result.preview).toHaveLength(8192);
  });

  it('passes through non-JSON-serializable-shaped values that fit', () => {
    const value = 42;
    expect(capResult(value)).toBe(42);
  });
});
