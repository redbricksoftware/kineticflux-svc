import { setErrorPolicyTool } from '../set-error-policy.tool.js';

const graph = () => ({ nodes: [{ id: 'v1', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'kineticflux.http_request' } }], edges: [] });
const ctx = (workingFlowData: unknown) => ({ workingFlowData, services: {} }) as never;

describe('set_error_policy', () => {
  it('writes errorPolicy onto node.data', async () => {
    const g = graph();
    const out = await setErrorPolicyTool.handler({ vertexId: 'v1', errorPolicy: { retryOnFail: true, maxTries: 4, waitBetweenTriesMs: 2000, onError: 'stop' } }, ctx(g));
    expect(out).toEqual({ applied: true });
    expect((g.nodes[0].data as Record<string, unknown>).errorPolicy).toEqual({ retryOnFail: true, maxTries: 4, waitBetweenTriesMs: 2000, onError: 'stop' });
  });
  it('rejects an unknown vertex', async () => {
    await expect(setErrorPolicyTool.handler({ vertexId: 'nope', errorPolicy: { retryOnFail: true } }, ctx(graph()))).rejects.toThrow(/vertex not found/);
  });
  it('schema rejects out-of-range values and unknown keys', () => {
    // NOTE (deviation from brief): brief used vertexId: 'v1' here, but inputSchema
    // routes vertexId through vertexIdString() (UUID-only, per the tool source above),
    // so a non-UUID id fails these safeParse calls for the WRONG reason and would
    // make the final .toBe(true) assertion incorrectly fail. Using a real UUID keeps
    // each assertion testing exactly what it claims — the errorPolicy sub-schema.
    const vertexId = '11111111-1111-1111-1111-111111111111';
    expect(setErrorPolicyTool.inputSchema.safeParse({ vertexId, errorPolicy: { maxTries: 9 } }).success).toBe(false);
    expect(setErrorPolicyTool.inputSchema.safeParse({ vertexId, errorPolicy: { waitBetweenTriesMs: 99999 } }).success).toBe(false);
    expect(setErrorPolicyTool.inputSchema.safeParse({ vertexId, errorPolicy: { bogus: 1 } }).success).toBe(false);
    expect(setErrorPolicyTool.inputSchema.safeParse({ vertexId, errorPolicy: { retryOnFail: true, maxTries: 3 } }).success).toBe(true);
  });
  it('is flow-surface only (derefs workingFlowData)', () => {
    expect(setErrorPolicyTool.surfaces).toEqual(['flow']);
  });
});
