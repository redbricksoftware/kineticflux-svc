import { z } from 'zod';
import { Test } from '@nestjs/testing';
import { AssistToolNameENUM, PermissionENUM } from '@kineticflux/shared-dto';
import { AssistToolDefinition } from '../../assist/tools/types.js';
import { McpToolDispatcher, MCP_TOOLS_TOKEN, MCP_TOOL_SERVICES_TOKEN } from './mcp-tool-dispatcher.service.js';
import { McpAuditService } from './mcp-audit.service.js';

const orgA = '00000000-0000-4000-8000-000000000001';
const orgB = '00000000-0000-4000-8000-000000000002';
const flowA = '00000000-0000-4000-8000-000000000010';

function userWith(perms: PermissionENUM[], organizationId: string | null = orgA) {
  return { sub: 'u1', username: 'u1', tokenVersion: 1, userPermissions: [{ organizationId, permissions: perms }] };
}

function reqFor(user: unknown) {
  return { user } as unknown as Parameters<McpToolDispatcher['dispatch']>[0];
}

function fakeAudit() {
  const calls: unknown[] = [];
  return { service: { record: (p: unknown) => calls.push(p) } as unknown as McpAuditService, calls };
}

const okTool = (overrides: Partial<AssistToolDefinition> = {}): AssistToolDefinition => ({
  name: AssistToolNameENUM.LIST_CATEGORIES,
  description: 'desc',
  inputSchema: z.object({}).strict(),
  outputSchema: z.object({ ok: z.boolean() }),
  mcpReadOnly: true,
  mcpPermissions: PermissionENUM.ORGANIZATION_READ,
  mcpExtraInputSchema: z.object({ organizationId: z.string().uuid() }),
  surface: 'flow',
  handler: () => Promise.resolve({ ok: true }),
  ...overrides,
});

const flowTool = (overrides: Partial<AssistToolDefinition> = {}): AssistToolDefinition => ({
  name: AssistToolNameENUM.LIST_USER_VARIABLES,
  description: 'desc',
  inputSchema: z.object({}).strict(),
  outputSchema: z.object({ variables: z.array(z.unknown()) }),
  mcpReadOnly: true,
  mcpPermissions: PermissionENUM.FLOW_READ,
  mcpExtraInputSchema: z.object({ organizationId: z.string().uuid(), flowId: z.string().uuid() }),
  surface: 'flow',
  handler: () => Promise.resolve({ variables: [] }),
  ...overrides,
});

const memberOk = { isMember: () => Promise.resolve(true) };
const memberDeny = { isMember: () => Promise.resolve(false) };
const flowOwnerOk = (orgId: string) => ({ getOwningOrgId: () => Promise.resolve(orgId) });

describe('McpToolDispatcher', () => {
  // Boot invariant
  it('boot-time invariant: mcpReadOnly:true without mcpPermissions throws on module init', async () => {
    const broken = okTool({ mcpPermissions: undefined });
    const m = await Test.createTestingModule({
      providers: [
        McpToolDispatcher,
        { provide: McpAuditService, useValue: fakeAudit().service },
        { provide: MCP_TOOLS_TOKEN, useValue: [broken] },
        { provide: MCP_TOOL_SERVICES_TOKEN, useValue: {} },
        { provide: 'MembershipService', useValue: memberOk },
        { provide: 'FlowsService', useValue: flowOwnerOk(orgA) },
      ],
    }).compile();
    expect(() => m.get(McpToolDispatcher).validateRegistry()).toThrow(/mcpReadOnly.*missing mcpPermissions/);
  });

  it('boot-time invariant: mcpReadOnly:true without mcpExtraInputSchema throws', async () => {
    const broken = okTool({ mcpExtraInputSchema: undefined });
    const m = await Test.createTestingModule({
      providers: [
        McpToolDispatcher,
        { provide: McpAuditService, useValue: fakeAudit().service },
        { provide: MCP_TOOLS_TOKEN, useValue: [broken] },
        { provide: MCP_TOOL_SERVICES_TOKEN, useValue: {} },
        { provide: 'MembershipService', useValue: memberOk },
        { provide: 'FlowsService', useValue: flowOwnerOk(orgA) },
      ],
    }).compile();
    expect(() => m.get(McpToolDispatcher).validateRegistry()).toThrow(/mcpExtraInputSchema/);
  });

  // listForMcp
  it('listForMcp returns only mcpReadOnly: true tools', async () => {
    const audit = fakeAudit();
    const writeTool: AssistToolDefinition = okTool({ name: AssistToolNameENUM.ADD_NODE, mcpReadOnly: false, mcpPermissions: undefined, mcpExtraInputSchema: undefined });
    const m = await Test.createTestingModule({
      providers: [
        McpToolDispatcher,
        { provide: McpAuditService, useValue: audit.service },
        { provide: MCP_TOOLS_TOKEN, useValue: [okTool(), writeTool] },
        { provide: MCP_TOOL_SERVICES_TOKEN, useValue: {} },
        { provide: 'MembershipService', useValue: memberOk },
        { provide: 'FlowsService', useValue: flowOwnerOk(orgA) },
      ],
    }).compile();
    const d = m.get(McpToolDispatcher);
    const list = d.listForMcp();
    expect(list.map((t) => t.name)).toEqual([AssistToolNameENUM.LIST_CATEGORIES]);
  });

  it('listForMcp advertises real properties incl. organizationId (not additionalProperties:true)', async () => {
    const audit = fakeAudit();
    const m = await Test.createTestingModule({
      providers: [
        McpToolDispatcher,
        { provide: McpAuditService, useValue: audit.service },
        { provide: MCP_TOOLS_TOKEN, useValue: [okTool(), flowTool()] },
        { provide: MCP_TOOL_SERVICES_TOKEN, useValue: {} },
        { provide: 'MembershipService', useValue: memberOk },
        { provide: 'FlowsService', useValue: flowOwnerOk(orgA) },
      ],
    }).compile();
    const d = m.get(McpToolDispatcher);
    const list = d.listForMcp();

    const cat = list.find((t) => t.name === String(AssistToolNameENUM.LIST_CATEGORIES))!;
    expect(cat.inputSchema.type).toBe('object');
    // Real property is surfaced (not the old flattened/open-ended stub)
    const catProps = cat.inputSchema.properties as Record<string, { type?: string; format?: string }>;
    expect(catProps).toHaveProperty('organizationId');
    expect(catProps.organizationId.type).toBe('string');
    expect(cat.inputSchema.required).toContain('organizationId');
    // Must NOT advertise an open-ended object that hides required args
    expect(cat.inputSchema.additionalProperties).not.toBe(true);
    // Flat single-object schema, not an allOf intersection
    expect(cat.inputSchema).not.toHaveProperty('allOf');

    const flow = list.find((t) => t.name === String(AssistToolNameENUM.LIST_USER_VARIABLES))!;
    const flowProps = flow.inputSchema.properties as Record<string, unknown>;
    expect(flowProps).toHaveProperty('organizationId');
    expect(flowProps).toHaveProperty('flowId');
    expect(flow.inputSchema.required).toEqual(expect.arrayContaining(['organizationId', 'flowId']));
  });

  it('unknown tool name → MethodNotFound', async () => {
    const audit = fakeAudit();
    const m = await Test.createTestingModule({
      providers: [
        McpToolDispatcher,
        { provide: McpAuditService, useValue: audit.service },
        { provide: MCP_TOOLS_TOKEN, useValue: [okTool()] },
        { provide: MCP_TOOL_SERVICES_TOKEN, useValue: {} },
        { provide: 'MembershipService', useValue: memberOk },
        { provide: 'FlowsService', useValue: flowOwnerOk(orgA) },
      ],
    }).compile();
    const d = m.get(McpToolDispatcher);
    const res = await d.dispatch(reqFor(userWith([PermissionENUM.ORGANIZATION_READ])), { name: 'nonexistent', arguments: { organizationId: orgA } });
    expect(res.isError).toBe(true);
    expect(res.error?.code).toBe(-32601);
    expect(audit.calls[0]).toMatchObject({ outcome: 'not_found' });
  });

  it('mcpReadOnly:false tool name → MethodNotFound (NOT Forbidden)', async () => {
    const audit = fakeAudit();
    const writeTool = okTool({ name: AssistToolNameENUM.ADD_NODE, mcpReadOnly: false, mcpPermissions: undefined, mcpExtraInputSchema: undefined });
    const m = await Test.createTestingModule({
      providers: [
        McpToolDispatcher,
        { provide: McpAuditService, useValue: audit.service },
        { provide: MCP_TOOLS_TOKEN, useValue: [okTool(), writeTool] },
        { provide: MCP_TOOL_SERVICES_TOKEN, useValue: {} },
        { provide: 'MembershipService', useValue: memberOk },
        { provide: 'FlowsService', useValue: flowOwnerOk(orgA) },
      ],
    }).compile();
    const d = m.get(McpToolDispatcher);
    const res = await d.dispatch(reqFor(userWith([PermissionENUM.ORGANIZATION_READ])), { name: AssistToolNameENUM.ADD_NODE, arguments: { organizationId: orgA } });
    expect(res.error?.code).toBe(-32601);
  });

  it('input missing organizationId → InvalidParams', async () => {
    const audit = fakeAudit();
    const m = await Test.createTestingModule({
      providers: [
        McpToolDispatcher,
        { provide: McpAuditService, useValue: audit.service },
        { provide: MCP_TOOLS_TOKEN, useValue: [okTool()] },
        { provide: MCP_TOOL_SERVICES_TOKEN, useValue: {} },
        { provide: 'MembershipService', useValue: memberOk },
        { provide: 'FlowsService', useValue: flowOwnerOk(orgA) },
      ],
    }).compile();
    const d = m.get(McpToolDispatcher);
    const res = await d.dispatch(reqFor(userWith([PermissionENUM.ORGANIZATION_READ])), { name: AssistToolNameENUM.LIST_CATEGORIES, arguments: {} });
    expect(res.error?.code).toBe(-32602);
    expect(audit.calls[0]).toMatchObject({ outcome: 'invalid_params', organizationId: null });
  });

  it('user lacking ORGANIZATION_READ → ServerError(forbidden)', async () => {
    const audit = fakeAudit();
    const m = await Test.createTestingModule({
      providers: [
        McpToolDispatcher,
        { provide: McpAuditService, useValue: audit.service },
        { provide: MCP_TOOLS_TOKEN, useValue: [okTool()] },
        { provide: MCP_TOOL_SERVICES_TOKEN, useValue: {} },
        { provide: 'MembershipService', useValue: memberOk },
        { provide: 'FlowsService', useValue: flowOwnerOk(orgA) },
      ],
    }).compile();
    const d = m.get(McpToolDispatcher);
    const res = await d.dispatch(reqFor(userWith([])), { name: AssistToolNameENUM.LIST_CATEGORIES, arguments: { organizationId: orgA } });
    expect(res.error?.code).toBe(-32000);
    expect(res.error?.data).toMatchObject({ kind: 'forbidden' });
    expect(audit.calls[0]).toMatchObject({ outcome: 'forbidden' });
  });

  it('not a member of organizationId → ServerError(forbidden)', async () => {
    const audit = fakeAudit();
    const m = await Test.createTestingModule({
      providers: [
        McpToolDispatcher,
        { provide: McpAuditService, useValue: audit.service },
        { provide: MCP_TOOLS_TOKEN, useValue: [okTool()] },
        { provide: MCP_TOOL_SERVICES_TOKEN, useValue: {} },
        { provide: 'MembershipService', useValue: memberDeny },
        { provide: 'FlowsService', useValue: flowOwnerOk(orgA) },
      ],
    }).compile();
    const d = m.get(McpToolDispatcher);
    const res = await d.dispatch(reqFor(userWith([PermissionENUM.ORGANIZATION_READ])), { name: AssistToolNameENUM.LIST_CATEGORIES, arguments: { organizationId: orgA } });
    expect(res.error?.code).toBe(-32000);
    expect(res.error?.data).toMatchObject({ kind: 'forbidden' });
  });

  it('flowId belonging to a different org → ServerError(forbidden)', async () => {
    const audit = fakeAudit();
    const m = await Test.createTestingModule({
      providers: [
        McpToolDispatcher,
        { provide: McpAuditService, useValue: audit.service },
        { provide: MCP_TOOLS_TOKEN, useValue: [flowTool()] },
        { provide: MCP_TOOL_SERVICES_TOKEN, useValue: {} },
        { provide: 'MembershipService', useValue: memberOk },
        { provide: 'FlowsService', useValue: { getOwningOrgId: () => Promise.resolve(orgB) } },
      ],
    }).compile();
    const d = m.get(McpToolDispatcher);
    const res = await d.dispatch(reqFor(userWith([PermissionENUM.FLOW_READ])), { name: AssistToolNameENUM.LIST_USER_VARIABLES, arguments: { organizationId: orgA, flowId: flowA } });
    expect(res.error?.code).toBe(-32000);
    expect(res.error?.data).toMatchObject({ kind: 'forbidden' });
  });

  it('handler exception → ServerError(internal) with errorId; message scrubbed', async () => {
    const audit = fakeAudit();
    const throwingTool = okTool({
      handler: () => Promise.reject(new Error('boom — secret config: 42')),
    });
    const m = await Test.createTestingModule({
      providers: [
        McpToolDispatcher,
        { provide: McpAuditService, useValue: audit.service },
        { provide: MCP_TOOLS_TOKEN, useValue: [throwingTool] },
        { provide: MCP_TOOL_SERVICES_TOKEN, useValue: {} },
        { provide: 'MembershipService', useValue: memberOk },
        { provide: 'FlowsService', useValue: flowOwnerOk(orgA) },
      ],
    }).compile();
    const d = m.get(McpToolDispatcher);
    const res = await d.dispatch(reqFor(userWith([PermissionENUM.ORGANIZATION_READ])), { name: AssistToolNameENUM.LIST_CATEGORIES, arguments: { organizationId: orgA } });
    expect(res.error?.code).toBe(-32000);
    expect(res.error?.message).toBe('internal error');
    expect(JSON.stringify(res.error)).not.toContain('boom');
    expect((res.error?.data as { errorId?: string }).errorId).toMatch(/^[0-9a-f-]{36}$/);
    expect(audit.calls[0]).toMatchObject({ outcome: 'internal_error' });
    expect((audit.calls[0] as { errorId?: string }).errorId).toBeDefined();
  });

  it('successful dispatch returns content: [{ type: text, text: JSON }]', async () => {
    const audit = fakeAudit();
    const m = await Test.createTestingModule({
      providers: [
        McpToolDispatcher,
        { provide: McpAuditService, useValue: audit.service },
        { provide: MCP_TOOLS_TOKEN, useValue: [okTool()] },
        { provide: MCP_TOOL_SERVICES_TOKEN, useValue: {} },
        { provide: 'MembershipService', useValue: memberOk },
        { provide: 'FlowsService', useValue: flowOwnerOk(orgA) },
      ],
    }).compile();
    const d = m.get(McpToolDispatcher);
    const res = await d.dispatch(reqFor(userWith([PermissionENUM.ORGANIZATION_READ])), { name: AssistToolNameENUM.LIST_CATEGORIES, arguments: { organizationId: orgA } });
    expect(res.isError).toBe(false);
    expect(res.content?.[0]).toEqual({ type: 'text', text: JSON.stringify({ ok: true }) });
    expect(audit.calls[0]).toMatchObject({ outcome: 'success', organizationId: orgA, toolName: AssistToolNameENUM.LIST_CATEGORIES });
  });

  it('handler output with circular reference does not loop forever', async () => {
    const audit = fakeAudit();
    type Cyc = Record<string, unknown> & { ok: boolean; self?: Cyc };
    const cyc: Cyc = { ok: true };
    cyc.self = cyc;
    const cyclicTool = okTool({ handler: () => Promise.resolve(cyc) });
    const m = await Test.createTestingModule({
      providers: [
        McpToolDispatcher,
        { provide: McpAuditService, useValue: audit.service },
        { provide: MCP_TOOLS_TOKEN, useValue: [cyclicTool] },
        { provide: MCP_TOOL_SERVICES_TOKEN, useValue: {} },
        { provide: 'MembershipService', useValue: memberOk },
        { provide: 'FlowsService', useValue: flowOwnerOk(orgA) },
      ],
    }).compile();
    const d = m.get(McpToolDispatcher);
    // The handler returns a circular object. The scanner must NOT loop forever.
    // We do not assert success vs internal_error here — JSON.stringify will throw
    // on the cycle, which is correctly handled by the catch block as internal_error.
    // The point of the test is the scan completes (does not time out).
    const res = await d.dispatch(reqFor(userWith([PermissionENUM.ORGANIZATION_READ])), { name: AssistToolNameENUM.LIST_CATEGORIES, arguments: { organizationId: orgA } });
    // Either path is acceptable; what matters is that we reached a response.
    expect(res).toBeDefined();
  });

  it('output containing a "value" key triggers an assertion error (defensive)', async () => {
    const audit = fakeAudit();
    const leakyTool = okTool({ handler: () => Promise.resolve({ variables: [{ name: 'x', value: 'leak' }] }) });
    const m = await Test.createTestingModule({
      providers: [
        McpToolDispatcher,
        { provide: McpAuditService, useValue: audit.service },
        { provide: MCP_TOOLS_TOKEN, useValue: [leakyTool] },
        { provide: MCP_TOOL_SERVICES_TOKEN, useValue: {} },
        { provide: 'MembershipService', useValue: memberOk },
        { provide: 'FlowsService', useValue: flowOwnerOk(orgA) },
      ],
    }).compile();
    const d = m.get(McpToolDispatcher);
    const res = await d.dispatch(reqFor(userWith([PermissionENUM.ORGANIZATION_READ])), { name: AssistToolNameENUM.LIST_CATEGORIES, arguments: { organizationId: orgA } });
    expect(res.error?.code).toBe(-32000);
    expect(audit.calls[0]).toMatchObject({ outcome: 'internal_error' });
  });

  it('output containing a nested "password" key → internal_error (forbidden key extension)', async () => {
    const audit = fakeAudit();
    const leakyTool = okTool({ handler: () => Promise.resolve({ user: { name: 'alice', password: 'p@ssw0rd' } }) });
    const m = await Test.createTestingModule({
      providers: [
        McpToolDispatcher,
        { provide: McpAuditService, useValue: audit.service },
        { provide: MCP_TOOLS_TOKEN, useValue: [leakyTool] },
        { provide: MCP_TOOL_SERVICES_TOKEN, useValue: {} },
        { provide: 'MembershipService', useValue: memberOk },
        { provide: 'FlowsService', useValue: flowOwnerOk(orgA) },
      ],
    }).compile();
    const d = m.get(McpToolDispatcher);
    const res = await d.dispatch(reqFor(userWith([PermissionENUM.ORGANIZATION_READ])), { name: AssistToolNameENUM.LIST_CATEGORIES, arguments: { organizationId: orgA } });
    expect(res.error?.code).toBe(-32000);
    expect(res.error?.data).toMatchObject({ kind: 'internal' });
    expect(audit.calls[0]).toMatchObject({ outcome: 'internal_error' });
  });

  it('output containing a nested "token" key → internal_error (forbidden key extension)', async () => {
    const audit = fakeAudit();
    const leakyTool = okTool({ handler: () => Promise.resolve({ user: { name: 'alice', token: 'tok_abc123' } }) });
    const m = await Test.createTestingModule({
      providers: [
        McpToolDispatcher,
        { provide: McpAuditService, useValue: audit.service },
        { provide: MCP_TOOLS_TOKEN, useValue: [leakyTool] },
        { provide: MCP_TOOL_SERVICES_TOKEN, useValue: {} },
        { provide: 'MembershipService', useValue: memberOk },
        { provide: 'FlowsService', useValue: flowOwnerOk(orgA) },
      ],
    }).compile();
    const d = m.get(McpToolDispatcher);
    const res = await d.dispatch(reqFor(userWith([PermissionENUM.ORGANIZATION_READ])), { name: AssistToolNameENUM.LIST_CATEGORIES, arguments: { organizationId: orgA } });
    expect(res.error?.code).toBe(-32000);
    expect(res.error?.data).toMatchObject({ kind: 'internal' });
    expect(audit.calls[0]).toMatchObject({ outcome: 'internal_error' });
  });

  // ASMISC-10: secret-SHAPED string value under a NON-sensitive key name.
  it('output with a secret-shaped value under a non-sensitive key → internal_error', async () => {
    const audit = fakeAudit();
    // `result` is not a sensitive key, but the value is a Slack-token shape that
    // looksLikeSecret matches — the value-level scan must now block it.
    const leakyTool = okTool({ handler: () => Promise.resolve({ result: 'xoxb-1234567890-abcdefghijklmnop' }) });
    const m = await Test.createTestingModule({
      providers: [
        McpToolDispatcher,
        { provide: McpAuditService, useValue: audit.service },
        { provide: MCP_TOOLS_TOKEN, useValue: [leakyTool] },
        { provide: MCP_TOOL_SERVICES_TOKEN, useValue: {} },
        { provide: 'MembershipService', useValue: memberOk },
        { provide: 'FlowsService', useValue: flowOwnerOk(orgA) },
      ],
    }).compile();
    const d = m.get(McpToolDispatcher);
    const res = await d.dispatch(reqFor(userWith([PermissionENUM.ORGANIZATION_READ])), { name: AssistToolNameENUM.LIST_CATEGORIES, arguments: { organizationId: orgA } });
    expect(res.error?.code).toBe(-32000);
    expect(res.error?.data).toMatchObject({ kind: 'internal' });
    expect(audit.calls[0]).toMatchObject({ outcome: 'internal_error' });
  });

  // ASMISC-10 negative: a benign string value under a non-sensitive key passes.
  it('output with an ordinary value under a non-sensitive key → success (no false positive)', async () => {
    const audit = fakeAudit();
    const okHandlerTool = okTool({ handler: () => Promise.resolve({ result: 'general-channel' }) });
    const m = await Test.createTestingModule({
      providers: [
        McpToolDispatcher,
        { provide: McpAuditService, useValue: audit.service },
        { provide: MCP_TOOLS_TOKEN, useValue: [okHandlerTool] },
        { provide: MCP_TOOL_SERVICES_TOKEN, useValue: {} },
        { provide: 'MembershipService', useValue: memberOk },
        { provide: 'FlowsService', useValue: flowOwnerOk(orgA) },
      ],
    }).compile();
    const d = m.get(McpToolDispatcher);
    const res = await d.dispatch(reqFor(userWith([PermissionENUM.ORGANIZATION_READ])), { name: AssistToolNameENUM.LIST_CATEGORIES, arguments: { organizationId: orgA } });
    expect(res.isError).toBe(false);
    expect(audit.calls[0]).toMatchObject({ outcome: 'success' });
  });
});
