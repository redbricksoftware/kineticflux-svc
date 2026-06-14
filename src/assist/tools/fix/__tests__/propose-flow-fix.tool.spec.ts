import { proposeFlowFixTool } from '../propose-flow-fix.tool.js';
import { AssistToolContext } from '../../types.js';
import { AssistToolNameENUM, InputTypeENUM, PermissionENUM } from '@kineticflux/shared-dto';

function buildCtx(): AssistToolContext {
  return {
    organizationId: 'org',
    actorUserId: 'u',
    flowId: 'f',
    conversationId: 'c',
    messageId: 'm',
    workingFlowData: { nodes: [{ id: 'v1', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'http_request' } }] as never, edges: [] },
    emit: jest.fn(),
    services: {
      components: { listManifests: () => [{ componentId: 'http_request', inputs: [{ name: 'url', type: InputTypeENUM.STRING }] }] },
      flows: {},
      templates: {},
      secretRefs: {},
      componentAiMetadata: {},
      connectorInstances: {},
      connectorRegistry: {},
      runsEnqueue: {} as never,
      runsQuery: {} as never,
      runsRerun: {} as never,
      runsCancel: {} as never,
      runInspector: {} as never,
    },
  };
}

describe('propose_flow_fix tool', () => {
  it('is FLOW_EDIT, consequence:confirm, not on the MCP read surface', () => {
    expect(proposeFlowFixTool.name).toBe(AssistToolNameENUM.PROPOSE_FLOW_FIX);
    expect(proposeFlowFixTool.requiredPermissions).toBe(PermissionENUM.FLOW_EDIT);
    expect(proposeFlowFixTool.consequence).toBe('confirm');
    expect(proposeFlowFixTool.mcpReadOnly).toBe(false);
  });
  it('applies each set_field change and returns the count', async () => {
    const ctx = buildCtx();
    const out = (await proposeFlowFixTool.handler({ rationale: 'missing url', changes: [{ kind: 'set_field', vertexId: 'v1', fieldName: 'url', value: 'https://x.test' }] }, ctx)) as { applied: number };
    expect(out).toEqual({ applied: 1 });
    expect((ctx.workingFlowData!.nodes[0].data as Record<string, unknown>).url).toBe('https://x.test');
  });
  it('confirmationSummary renders rationale + each change', () => {
    const s = proposeFlowFixTool.confirmationSummary?.({ rationale: 'missing url', changes: [{ kind: 'set_field', vertexId: 'v1', fieldName: 'url', value: 'https://x.test' }] }, buildCtx());
    expect(s?.title).toMatch(/1 fix/);
    expect(s?.detail).toMatch(/missing url/);
    expect(s?.detail).toMatch(/url/);
  });
  it('rejects a raw secret-shaped change value (via applySetField)', async () => {
    await expect(proposeFlowFixTool.handler({ rationale: 'x', changes: [{ kind: 'set_field', vertexId: 'v1', fieldName: 'url', value: 'sk_live_4eC39HqLyjWDarjtT1zdp7dc' }] }, buildCtx())).rejects.toThrow(/secret/i);
  });
  it('parses input schema: rejects empty changes array', () => {
    expect(proposeFlowFixTool.inputSchema.safeParse({ rationale: 'x', changes: [] }).success).toBe(false);
  });
  it('applies atomically: a mid-batch failure leaves NO change applied (SEV-M)', async () => {
    const ctx = buildCtx();
    await expect(
      proposeFlowFixTool.handler(
        {
          rationale: 'two changes, second is invalid',
          changes: [
            { kind: 'set_field', vertexId: 'v1', fieldName: 'url', value: 'https://applied-first.test' },
            { kind: 'set_field', vertexId: 'v1', fieldName: 'not_a_field', value: 'boom' },
          ],
        },
        ctx,
      ),
    ).rejects.toThrow(/not a valid input/i);
    // The first (valid) change must NOT have landed on the working flow.
    expect((ctx.workingFlowData!.nodes[0].data as Record<string, unknown>).url).toBeUndefined();
  });
});
