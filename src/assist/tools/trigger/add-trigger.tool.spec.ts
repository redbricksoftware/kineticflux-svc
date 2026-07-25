import { addTriggerTool } from './add-trigger.tool.js';
import { AssistToolContext } from '../types.js';
import { AssistToolNameENUM, PermissionENUM } from '@kineticflux/shared-dto';

function buildCtx(): AssistToolContext {
  return {
    organizationId: 'org',
    actorUserId: 'u',
    flowId: 'f',
    conversationId: 'c',
    messageId: 'm',
    workingFlowData: { nodes: [], edges: [] },
    emit: jest.fn(),
    services: {
      components: {
        listManifests: () => [
          { componentId: 'generic.webhook_trigger', displayName: 'Webhook', inputs: [], outputs: [] },
          { componentId: 'generic.manual_trigger', displayName: 'Manual', inputs: [], outputs: [] },
          { componentId: 'generic.schedule_trigger', displayName: 'Schedule', inputs: [], outputs: [] },
          { componentId: 'kineticflux.http_request', displayName: 'HTTP', inputs: [], outputs: [] },
        ],
      },
    } as never,
  };
}

describe('add_trigger tool', () => {
  it('is FLOW_EDIT, not confirm-gated, mutating', () => {
    expect(addTriggerTool.name).toBe(AssistToolNameENUM.ADD_TRIGGER);
    expect(addTriggerTool.requiredPermissions).toBe(PermissionENUM.FLOW_EDIT);
    expect(addTriggerTool.consequence).toBeUndefined();
    expect(addTriggerTool.mcpReadOnly).toBe(false);
  });
  it('appends a webhook trigger node with requireSignature:true by default (svc-07-F5 safer default) and returns a credentials hint', async () => {
    const ctx = buildCtx();
    const out = (await addTriggerTool.handler({ componentId: 'generic.webhook_trigger' }, ctx)) as { vertexId: string; credentialsHint: string };
    expect(ctx.workingFlowData!.nodes).toHaveLength(1);
    const node = ctx.workingFlowData!.nodes[0];
    expect(node.id).toBe(out.vertexId);
    expect(node.type).toBe('component');
    // svc-07-F5: Assist-created webhooks default to requireSignature:true (signed body).
    // This is intentionally DIFFERENT from the manual-editor platform default (false).
    expect(node.data).toMatchObject({ componentId: 'generic.webhook_trigger', requireSignature: true });
    expect(out.credentialsHint).toMatch(/Trigger settings panel/i);
    expect(out.credentialsHint).not.toMatch(/sk_|secret-value|[0-9a-f]{32}/i);
  });

  it('honors explicit requireSignature:false (opt-out of signed body)', async () => {
    const ctx = buildCtx();
    await addTriggerTool.handler({ componentId: 'generic.webhook_trigger', requireSignature: false }, ctx);
    expect((ctx.workingFlowData!.nodes[0].data as Record<string, unknown>).requireSignature).toBe(false);
  });
  it('honors requireSignature:true', async () => {
    const ctx = buildCtx();
    await addTriggerTool.handler({ componentId: 'generic.webhook_trigger', requireSignature: true }, ctx);
    expect((ctx.workingFlowData!.nodes[0].data as Record<string, unknown>).requireSignature).toBe(true);
  });
  it('does not set requireSignature on a non-webhook trigger', async () => {
    const ctx = buildCtx();
    await addTriggerTool.handler({ componentId: 'generic.manual_trigger' }, ctx);
    expect((ctx.workingFlowData!.nodes[0].data as Record<string, unknown>).requireSignature).toBeUndefined();
  });
  it('rejects a non-trigger componentId', async () => {
    await expect(addTriggerTool.handler({ componentId: 'kineticflux.http_request' }, buildCtx())).rejects.toThrow(/not a trigger/i);
  });
  it('rejects an unsupported/unknown trigger kind', async () => {
    await expect(addTriggerTool.handler({ componentId: 'generic.queue_trigger' }, buildCtx())).rejects.toThrow(/not a trigger|not supported/i);
  });
  it('defaults position when omitted', async () => {
    const ctx = buildCtx();
    await addTriggerTool.handler({ componentId: 'generic.webhook_trigger' }, ctx);
    expect(ctx.workingFlowData!.nodes[0].position).toEqual({ x: 80, y: 80 });
  });
  it('adds a structured schedule trigger with flat data + publish hint + echo', async () => {
    const ctx = buildCtx();
    const out = (await addTriggerTool.handler({ componentId: 'generic.schedule_trigger', schedule: { frequency: 'weekly', atTime: '09:00', daysOfWeek: ['MON', 'TUE', 'WED', 'THU', 'FRI'], timezone: 'America/New_York' } }, ctx)) as {
      vertexId: string;
      credentialsHint: string;
      scheduleEcho?: string;
    };
    expect(ctx.workingFlowData!.nodes).toHaveLength(1);
    const data = ctx.workingFlowData!.nodes[0].data as Record<string, unknown>;
    // FLAT schedule fields = the component's declared inputs only. NO `mode`
    // key — it is not a declared input (would trip UNKNOWN_INPUT on save) and
    // TriggerSyncService defaults absent mode to 'structured'.
    expect(data).toMatchObject({ componentId: 'generic.schedule_trigger', frequency: 'weekly', atTime: '09:00', timezone: 'America/New_York' });
    expect(data.mode).toBeUndefined();
    expect(data.daysOfWeek).toEqual(['MON', 'TUE', 'WED', 'THU', 'FRI']);
    expect(out.credentialsHint).toMatch(/publish/i);
    expect(out.credentialsHint).not.toMatch(/sk_|secret-value|[0-9a-f]{32}/i);
    expect(out.scheduleEcho).toMatch(/weekly/i);
    expect(out.scheduleEcho).toMatch(/America\/New_York/);
  });
  it('rejects a schedule trigger with no schedule object', async () => {
    await expect(addTriggerTool.handler({ componentId: 'generic.schedule_trigger' }, buildCtx())).rejects.toThrow(/schedule/i);
  });

  // SVC-BUG-200: configs that passed the OLD loose zod but died silently at flow save (the tool
  // reported success + a false scheduleEcho) are now rejected at parse time so the model sees a
  // real error instead of telling the user a schedule is live when the flow will never fire.
  it('SVC-BUG-200: rejects an out-of-range atTime like "99:99" at parse time', () => {
    expect(addTriggerTool.inputSchema.safeParse({ componentId: 'generic.schedule_trigger', schedule: { frequency: 'daily', atTime: '99:99' } }).success).toBe(false);
  });
  it('SVC-BUG-200: accepts a valid 24h atTime "23:59"', () => {
    expect(addTriggerTool.inputSchema.safeParse({ componentId: 'generic.schedule_trigger', schedule: { frequency: 'daily', atTime: '23:59' } }).success).toBe(true);
  });
  it('SVC-BUG-200: rejects a non-IANA timezone at parse time', () => {
    expect(addTriggerTool.inputSchema.safeParse({ componentId: 'generic.schedule_trigger', schedule: { frequency: 'daily', timezone: 'Not/AZone' } }).success).toBe(false);
  });
  it('SVC-BUG-200: accepts a valid IANA timezone', () => {
    expect(addTriggerTool.inputSchema.safeParse({ componentId: 'generic.schedule_trigger', schedule: { frequency: 'daily', timezone: 'America/New_York' } }).success).toBe(true);
  });
});
