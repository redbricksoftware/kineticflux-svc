import { getVertexOutputTool } from '../get-vertex-output.tool.js';
import { AssistToolContext } from '../../types.js';
import { AssistToolNameENUM, PermissionENUM } from '@kineticflux/shared-dto';

const VALID_RUN_UUID = '00000000-0000-0000-0000-000000000003';
const VALID_VERTEX_ID = 'vertex-abc';

function buildCtx(getVertexOutputImpl: jest.Mock = jest.fn()): AssistToolContext {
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
        getVertexOutput: getVertexOutputImpl,
      } as unknown as AssistToolContext['services']['runInspector'],
    },
  };
}

describe('get_vertex_output tool', () => {
  it('has the correct name and is read-only', () => {
    expect(getVertexOutputTool.name).toBe(AssistToolNameENUM.GET_VERTEX_OUTPUT);
    expect(getVertexOutputTool.mcpReadOnly).toBe(true);
  });

  it('requires FLOW_READ permission', () => {
    expect(getVertexOutputTool.requiredPermissions).toBe(PermissionENUM.FLOW_READ);
  });

  it('has no consequence', () => {
    expect(getVertexOutputTool.consequence).toBeUndefined();
    const tool = getVertexOutputTool as unknown as { consequenceFor?: unknown };
    expect(tool.consequenceFor).toBeUndefined();
  });

  it('calls runInspector.getVertexOutput with orgId, flowRunId, and vertexId', async () => {
    const getVertexOutput = jest.fn().mockResolvedValue({ output: { body: 'hello' } });
    const ctx = buildCtx(getVertexOutput);
    await getVertexOutputTool.handler({ flowRunId: VALID_RUN_UUID, vertexId: VALID_VERTEX_ID }, ctx);
    // svc-07-F1: flowId is now passed as opts to scope the query to the declared flow.
    expect(getVertexOutput).toHaveBeenCalledWith('org-abc', VALID_RUN_UUID, VALID_VERTEX_ID, { flowId: 'flow-123' });
  });

  it('hides a credential in a JSON text, also when the output is cut afterwards (svc-955-02)', async () => {
    for (const rest of ['', 'x '.repeat(9_000)]) {
      const ctx = buildCtx(jest.fn().mockResolvedValue({ output: { body: `{"access_token":"hunter2","city":"Bern"}`, rest } }));
      const text = JSON.stringify(await getVertexOutputTool.handler({ flowRunId: VALID_RUN_UUID, vertexId: VALID_VERTEX_ID }, ctx));
      expect(text).not.toContain('hunter2');
      expect(text).toContain('Bern');
    }
  });

  it('returns the output from getVertexOutput when within size limit', async () => {
    const outputPayload = { output: { result: 'some data', count: 42 } };
    const getVertexOutput = jest.fn().mockResolvedValue(outputPayload);
    const ctx = buildCtx(getVertexOutput);
    const result = await getVertexOutputTool.handler({ flowRunId: VALID_RUN_UUID, vertexId: VALID_VERTEX_ID }, ctx);
    expect(result).toEqual(outputPayload);
  });

  it('returns truncated envelope when output exceeds 8192 bytes', async () => {
    const bigOutput = { output: { data: 'x'.repeat(9000) } };
    const getVertexOutput = jest.fn().mockResolvedValue(bigOutput);
    const ctx = buildCtx(getVertexOutput);
    const result = (await getVertexOutputTool.handler({ flowRunId: VALID_RUN_UUID, vertexId: VALID_VERTEX_ID }, ctx)) as { truncated: true; preview: string };
    expect(result.truncated).toBe(true);
    expect(result.preview).toHaveLength(8192);
  });

  it('returns null output envelope when vertex has no output', async () => {
    const getVertexOutput = jest.fn().mockResolvedValue({ output: null });
    const ctx = buildCtx(getVertexOutput);
    const result = await getVertexOutputTool.handler({ flowRunId: VALID_RUN_UUID, vertexId: VALID_VERTEX_ID }, ctx);
    expect(result).toEqual({ output: null });
  });

  // SVC-SEC-148: runInspector.getVertexOutput returns the raw persisted run output with
  // no scrubbing. The facade must redact BEFORE capping — otherwise a >8 KB output is
  // flattened to { truncated, preview } and the embedded secret survives into the preview
  // (and thence browser SSE + the conversation DB).
  it('SVC-SEC-148: redacts a secret-shaped value under a sensitive key within the size limit', async () => {
    const secret = 'xoxb-1234567890-abcdefghijklmnop';
    const getVertexOutput = jest.fn().mockResolvedValue({ output: { token: secret, ok: 'fine' } });
    const ctx = buildCtx(getVertexOutput);
    const result = (await getVertexOutputTool.handler({ flowRunId: VALID_RUN_UUID, vertexId: VALID_VERTEX_ID }, ctx)) as { output: { token: string; ok: string } };
    expect(result.output.token).toBe('[REDACTED]');
    expect(result.output.ok).toBe('fine');
  });

  it('SVC-SEC-148: redacts the secret BEFORE capping a >8 KB output so the preview never carries the raw secret', async () => {
    const secret = `sk-ant-api03-${'a'.repeat(40)}`;
    const bigOutput = { output: { apiKey: secret, filler: 'x'.repeat(9000) } };
    const getVertexOutput = jest.fn().mockResolvedValue(bigOutput);
    const ctx = buildCtx(getVertexOutput);
    const result = (await getVertexOutputTool.handler({ flowRunId: VALID_RUN_UUID, vertexId: VALID_VERTEX_ID }, ctx)) as { truncated: true; preview: string };
    expect(result.truncated).toBe(true);
    expect(result.preview).not.toContain(secret);
    expect(result.preview).toContain('[REDACTED]');
  });
});
