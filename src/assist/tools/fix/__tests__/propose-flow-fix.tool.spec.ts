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

  // SVC-SEC-149: the confirmation card is SSE-emitted + persisted verbatim at SUSPEND
  // time, BEFORE the handler (and thus applySetField's secret rejection) ever runs.
  // The card copy must therefore redact secret-shaped values/prose itself.
  it('SVC-SEC-149: confirmationSummary redacts a secret-shaped change value', () => {
    const secret = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz1234567890';
    const s = proposeFlowFixTool.confirmationSummary?.({ rationale: 'set the api key', changes: [{ kind: 'set_field', vertexId: 'v1', fieldName: 'api_key', value: secret }] }, buildCtx());
    expect(s?.detail).not.toContain(secret);
    expect(s?.detail).toContain('[REDACTED]');
  });
  it('shows an ordinary value of a declared input in the card, however random it looks (svc-926-07)', () => {
    const ctx = buildCtx();
    (ctx.services.components as { listManifests: () => unknown }).listManifests = () => [{ componentId: 'http_request', inputs: [{ name: 'spreadsheetId', type: InputTypeENUM.STRING }] }];
    const sheet = '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms';
    const s = proposeFlowFixTool.confirmationSummary?.({ rationale: 'the other sheet', changes: [{ kind: 'set_field', vertexId: 'v1', fieldName: 'spreadsheetId', value: sheet }] }, ctx);
    expect(s?.detail).toContain(sheet);
  });
  it('hides a short value of a plain input that is named like a credential, and shows a reference or an expression in it (runner-202-01)', () => {
    const ctx = buildCtx();
    (ctx.services.components as { listManifests: () => unknown }).listManifests = () => [{ componentId: 'http_request', inputs: ['verifyToken', 'apiKey', 'pageToken', 'projectKey'].map((name) => ({ name, type: InputTypeENUM.STRING })) }];
    const card = (fieldName: string, value: unknown) => proposeFlowFixTool.confirmationSummary?.({ rationale: 'r', changes: [{ kind: 'set_field', vertexId: 'v1', fieldName, value: value as string }] }, ctx)?.detail;
    for (const name of ['verifyToken', 'apiKey']) {
      expect(card(name, 'mytoken1')).toBe(`r — Set ${name} on v1 to "[REDACTED]"`);
      expect(card(name, { variableName: 'KF_VAR_x' })).toContain('{KF_VAR_x}');
      expect(card(name, '{{start.token}}')).toContain('{{start.token}}');
    }
    expect(card('pageToken', 'mytoken1')).toContain('mytoken1');
    expect(card('projectKey', 'PROJ')).toContain('PROJ');
  });
  it('SVC-SEC-149: confirmationSummary scrubs a secret embedded in the free-text rationale', () => {
    const secret = 'xoxb-1234567890-abcdefghijklmnop';
    const s = proposeFlowFixTool.confirmationSummary?.({ rationale: `use token ${secret} for auth`, changes: [{ kind: 'set_field', vertexId: 'v1', fieldName: 'url', value: 'https://x.test' }] }, buildCtx());
    expect(s?.detail).not.toContain(secret);
    expect(s?.detail).toContain('[REDACTED]');
  });
  it('SVC-SEC-149: a { variableName } reference is preserved (not redacted) in the card', () => {
    const s = proposeFlowFixTool.confirmationSummary?.({ rationale: 'wire the secret ref', changes: [{ kind: 'set_field', vertexId: 'v1', fieldName: 'token', value: { variableName: 'KF_VAR_token_abc123' } }] }, buildCtx());
    expect(s?.detail).toContain('{KF_VAR_token_abc123}');
  });
  it('rejects a raw secret-shaped change value (via applySetField)', async () => {
    await expect(proposeFlowFixTool.handler({ rationale: 'x', changes: [{ kind: 'set_field', vertexId: 'v1', fieldName: 'url', value: 'sk_' + 'live_4eC39HqLyjWDarjtT1zdp7dc' }] }, buildCtx())).rejects.toThrow(/secret/i);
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
