import { addTriggerTool } from './add-trigger.tool.js';
import { AssistToolContext } from '../types.js';
import { AssistToolNameENUM, PermissionENUM } from '@kineticflux/shared-dto';

// FLOWIO-TYPES review: add_trigger must resolve+return the placed trigger's
// aiSystemPromptNotes the same way add_node does (ASSIST-NOTES-1 pattern), so
// resolveForComponent is injectable per-test — defaults to null notes for every
// componentId when a test doesn't care.
function buildCtx(resolveForComponent?: (id: string) => Promise<{ aiSummary: string | null; aiSystemPromptNotes: string | null }>): AssistToolContext {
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
          { componentId: 'stripe.stripe_events_trigger', displayName: 'Stripe', inputs: [], outputs: [] },
          { componentId: 'github.github_webhook_trigger', displayName: 'GitHub', inputs: [], outputs: [] },
          { componentId: 'generic.manual_trigger', displayName: 'Manual', inputs: [], outputs: [] },
          { componentId: 'generic.schedule_trigger', displayName: 'Schedule', inputs: [], outputs: [] },
          { componentId: 'generic.flow_input_trigger', displayName: 'Flow Input', inputs: [], outputs: [] },
          { componentId: 'kineticflux.http_request', displayName: 'HTTP', inputs: [], outputs: [] },
        ],
      },
      componentAiMetadata: {
        resolveForComponent: resolveForComponent ?? ((_id: string) => Promise.resolve({ aiSummary: null, aiSystemPromptNotes: null })),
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

  it.each([
    ['generic.webhook_trigger', false],
    ['github.github_webhook_trigger', false],
    ['stripe.stripe_events_trigger', true],
  ])('says who makes the signing secret of %s (svc-017-01)', async (componentId, byVendor) => {
    const { credentialsHint } = (await addTriggerTool.handler({ componentId }, buildCtx())) as { credentialsHint: string };
    expect(credentialsHint.includes("vendor's signing secret")).toBe(byVendor);
    expect(credentialsHint.includes('signing key are generated')).toBe(!byVendor);
    expect(credentialsHint).toMatch(/Never ask the user to paste a secret into the chat/);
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

  it.each([
    ['minutes', 90, false],
    ['minutes', 59, false],
    ['minutes', 30, true],
    ['hourly', 24, false],
    ['hourly', 23, false],
    ['hourly', 12, true],
  ])('takes only an interval that the save can compile: %s/%d → %s (svc-017-02)', (frequency, interval, ok) => {
    expect(addTriggerTool.inputSchema.safeParse({ componentId: 'generic.schedule_trigger', schedule: { frequency, interval } }).success).toBe(ok);
  });

  // FLOWIO-TYPES review: the system prompt tells the model to call add_trigger with
  // generic.flow_input_trigger directly for callable flows, so the trigger's own
  // aiSystemPromptNotes (which carries the "Field type vocabulary" block — runner
  // 4c020550) must ride back on the SAME call, mirroring add_node's ASSIST-NOTES-1
  // pattern. Before this, add_trigger's result shape had no aiSystemPromptNotes
  // field at all, so the model never received it on this path.
  it('FLOWIO-TYPES review: returns the DB-merged aiSystemPromptNotes for generic.flow_input_trigger, including the field type vocabulary', async () => {
    const NOTES = '**Field type vocabulary:** each declared input/output `type` must be one of STRING, NUMBER, BOOLEAN, OBJECT, ARRAY, ENUM (canonical, preferred).';
    const ctx = buildCtx((id) => Promise.resolve({ aiSummary: null, aiSystemPromptNotes: id === 'generic.flow_input_trigger' ? NOTES : null }));
    const out = (await addTriggerTool.handler({ componentId: 'generic.flow_input_trigger' }, ctx)) as { vertexId: string; aiSystemPromptNotes: string | null };
    expect(out.vertexId).toBeTruthy();
    expect(out.aiSystemPromptNotes).toBe(NOTES);
    expect(out.aiSystemPromptNotes).toMatch(/Field type vocabulary/);
  });

  it('FLOWIO-TYPES review: also carries aiSystemPromptNotes for a webhook trigger (every trigger componentId, not just flow_input_trigger)', async () => {
    const NOTES = 'Webhook-specific setup notes.';
    const ctx = buildCtx((id) => Promise.resolve({ aiSummary: null, aiSystemPromptNotes: id === 'generic.webhook_trigger' ? NOTES : null }));
    const out = (await addTriggerTool.handler({ componentId: 'generic.webhook_trigger' }, ctx)) as { aiSystemPromptNotes: string | null };
    expect(out.aiSystemPromptNotes).toBe(NOTES);
  });

  it('FLOWIO-TYPES review: also carries aiSystemPromptNotes alongside credentialsHint + scheduleEcho for a schedule trigger', async () => {
    const NOTES = 'Schedule-specific setup notes.';
    const ctx = buildCtx((id) => Promise.resolve({ aiSummary: null, aiSystemPromptNotes: id === 'generic.schedule_trigger' ? NOTES : null }));
    const out = (await addTriggerTool.handler({ componentId: 'generic.schedule_trigger', schedule: { frequency: 'daily', atTime: '09:00' } }, ctx)) as {
      aiSystemPromptNotes: string | null;
      credentialsHint: string;
      scheduleEcho?: string;
    };
    expect(out.aiSystemPromptNotes).toBe(NOTES);
    expect(out.credentialsHint).toMatch(/publish/i);
    expect(out.scheduleEcho).toMatch(/daily/i);
  });

  it('returns aiSystemPromptNotes null when the placed trigger component has no notes', async () => {
    const ctx = buildCtx();
    const out = (await addTriggerTool.handler({ componentId: 'generic.manual_trigger' }, ctx)) as { aiSystemPromptNotes: string | null };
    expect(out.aiSystemPromptNotes).toBeNull();
  });

  // The node placement is the contract; the notes read is auxiliary (same
  // invariant as add_node's ASSIST-NOTES-1 test) — a transient metadata-resolution
  // failure must NOT reject after the trigger node was already pushed.
  it('still returns the vertexId (notes null) when notes resolution fails', async () => {
    const ctx = buildCtx(() => Promise.reject(new Error('replica down')));
    const out = (await addTriggerTool.handler({ componentId: 'generic.webhook_trigger' }, ctx)) as { vertexId: string; aiSystemPromptNotes: string | null };
    expect(out.vertexId).toBeTruthy();
    expect(out.aiSystemPromptNotes).toBeNull();
    expect(ctx.workingFlowData!.nodes).toHaveLength(1);
  });
});
