import { z } from 'zod';
import { Test } from '@nestjs/testing';
import { AssistToolNameENUM, PermissionENUM } from '@kineticflux/shared-dto';
import { AssistToolDefinition } from '../../assist/tools/types.js';
import { type McpCallResult, McpToolDispatcher, MCP_TOOLS_TOKEN, MCP_TOOL_SERVICES_TOKEN } from './mcp-tool-dispatcher.service.js';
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
  requiredPermissions: PermissionENUM.ORGANIZATION_READ,
  mcpExtraInputSchema: z.object({ organizationId: z.string().uuid() }),
  surfaces: ['flow'],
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
  requiredPermissions: PermissionENUM.FLOW_READ,
  mcpExtraInputSchema: z.object({ organizationId: z.string().uuid(), flowId: z.string().uuid() }),
  surfaces: ['flow'],
  handler: () => Promise.resolve({ variables: [] }),
  ...overrides,
});

const memberOk = { isMember: () => Promise.resolve(true) };
const memberDeny = { isMember: () => Promise.resolve(false) };
const flowOwnerOk = (orgId: string) => ({ getOwningOrgId: () => Promise.resolve(orgId) });

/** The rest of the result arrives (svc-065-02), without the secret. */
function expectWithheld(res: McpCallResult, secret: string): void {
  expect(res.isError).toBe(false);
  const text = res.content![0].text;
  expect(text).toMatch(/\[(?:REDACTED|withheld: [^\]]*)\]/);
  expect(JSON.stringify(JSON.parse(text))).not.toContain(JSON.stringify(secret).slice(1, -1));
}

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

  it.each([
    ['membership', { isMember: () => Promise.reject(new Error('connect ECONNREFUSED db.internal:5432')) }, flowOwnerOk(orgA)],
    ['flow', memberOk, { getOwningOrgId: () => Promise.reject(new Error('connect ECONNREFUSED db.internal:5432')) }],
  ])('the %s check fails → internal error with errorId, no word of the cause, and audited', async (_check, membership, flows) => {
    const audit = fakeAudit();
    const handler = jest.fn(() => Promise.resolve({ variables: [] }));
    const m = await Test.createTestingModule({
      providers: [
        McpToolDispatcher,
        { provide: McpAuditService, useValue: audit.service },
        { provide: MCP_TOOLS_TOKEN, useValue: [flowTool({ handler })] },
        { provide: MCP_TOOL_SERVICES_TOKEN, useValue: {} },
        { provide: 'MembershipService', useValue: membership },
        { provide: 'FlowsService', useValue: flows },
      ],
    }).compile();
    const res = await m.get(McpToolDispatcher).dispatch(reqFor(userWith([PermissionENUM.FLOW_READ])), { name: AssistToolNameENUM.LIST_USER_VARIABLES, arguments: { organizationId: orgA, flowId: flowA } });
    const { errorId } = res.error?.data as { errorId?: string };
    expect(errorId).toMatch(/^[0-9a-f-]{36}$/);
    expect(JSON.stringify(res)).not.toContain('ECONNREFUSED');
    expect(audit.calls).toEqual([expect.objectContaining({ outcome: 'internal_error', errorId })]);
    expect(handler).not.toHaveBeenCalled();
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

  it('a successful handler whose payload contains `error` is isError:false with the error JSON in content (never conflated)', async () => {
    const audit = fakeAudit();
    const errorPayloadTool = okTool({
      outputSchema: z.object({ error: z.object({ code: z.string(), message: z.string() }) }),
      handler: () => Promise.resolve({ error: { code: 'ENGINE_VERTEX_FAILED', message: 'boom' } }),
    });
    const m = await Test.createTestingModule({
      providers: [
        McpToolDispatcher,
        { provide: McpAuditService, useValue: audit.service },
        { provide: MCP_TOOLS_TOKEN, useValue: [errorPayloadTool] },
        { provide: MCP_TOOL_SERVICES_TOKEN, useValue: {} },
        { provide: 'MembershipService', useValue: memberOk },
        { provide: 'FlowsService', useValue: flowOwnerOk(orgA) },
      ],
    }).compile();
    const d = m.get(McpToolDispatcher);
    const res = await d.dispatch(reqFor(userWith([PermissionENUM.ORGANIZATION_READ])), { name: AssistToolNameENUM.LIST_CATEGORIES, arguments: { organizationId: orgA } });
    expect(res.isError).toBe(false); // success — NOT a failure, even though the payload has `error`
    expect(res.content?.[0]).toEqual({ type: 'text', text: JSON.stringify({ error: { code: 'ENGINE_VERTEX_FAILED', message: 'boom' } }) });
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

  it('output containing a "value" key → withheld (defensive)', async () => {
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
    expectWithheld(res, 'leak');
    expect(audit.calls[0]).toMatchObject({ outcome: 'success' });
  });

  it('output containing a nested "password" key → withheld (forbidden key extension)', async () => {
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
    expectWithheld(res, 'p@ssw0rd');
    expect(audit.calls[0]).toMatchObject({ outcome: 'success' });
  });

  it('output containing a nested "token" key → withheld (forbidden key extension)', async () => {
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
    expectWithheld(res, 'tok_abc123');
    expect(audit.calls[0]).toMatchObject({ outcome: 'success' });
  });

  // ASMISC-10: secret-SHAPED string value under a NON-sensitive key name.
  it('output with a secret-shaped value under a non-sensitive key → withheld', async () => {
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
    expectWithheld(res, 'xoxb-1234567890-abcdefghijklmnop');
    expect(audit.calls[0]).toMatchObject({ outcome: 'success' });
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

  // H47 / svc-20-F1: schema/descriptor output with property named `key` or `fieldKey`
  // must NOT be blocked by the MCP output gate. These are field-identifier strings
  // (e.g. "apiKey", "spaceId"), not secret values.

  it('H47(a): get_credential_schema-shaped output with field descriptor key names is NOT blocked', async () => {
    // Representative output of get_credential_schema — each field object has a `key`
    // property that holds the field identifier (e.g. "apiKey", "spaceId"), NOT a secret.
    const credentialSchemaOutput = {
      vendor: 'contentful',
      testable: true,
      fields: [
        { key: 'apiKey', displayName: 'API Key', type: 'text', required: true },
        { key: 'spaceId', displayName: 'Space ID', type: 'text', required: true },
        { key: 'environment', displayName: 'Environment', type: 'text', required: false },
      ],
    };
    const audit = fakeAudit();
    const schemaTool = okTool({ handler: () => Promise.resolve(credentialSchemaOutput) });
    const m = await Test.createTestingModule({
      providers: [
        McpToolDispatcher,
        { provide: McpAuditService, useValue: audit.service },
        { provide: MCP_TOOLS_TOKEN, useValue: [schemaTool] },
        { provide: MCP_TOOL_SERVICES_TOKEN, useValue: {} },
        { provide: 'MembershipService', useValue: memberOk },
        { provide: 'FlowsService', useValue: flowOwnerOk(orgA) },
      ],
    }).compile();
    const d = m.get(McpToolDispatcher);
    const res = await d.dispatch(reqFor(userWith([PermissionENUM.ORGANIZATION_READ])), { name: AssistToolNameENUM.LIST_CATEGORIES, arguments: { organizationId: orgA } });
    expect(res.isError).toBe(false);
    expect(res.content?.[0]).toMatchObject({ type: 'text' });
    expect(audit.calls[0]).toMatchObject({ outcome: 'success' });
  });

  it('H47(a): get_component_schema-shaped output with inputs/outputs containing key fields is NOT blocked', async () => {
    // Representative output of get_component_schema — inputs/outputs from component manifests
    // carry a `key` property (the input/output field name identifier).
    const componentSchemaOutput = {
      componentId: 'http_request',
      displayName: 'HTTP Request',
      category: 'HTTP',
      inputs: [
        { key: 'url', displayName: 'URL', type: 'string', required: true },
        { key: 'method', displayName: 'Method', type: 'string', required: true },
        { key: 'headers', displayName: 'Headers', type: 'object', required: false },
        { key: 'apiKey', displayName: 'API Key header value', type: 'string', required: false },
      ],
      outputs: [
        { key: 'response', displayName: 'Response', type: 'object' },
        { key: 'statusCode', displayName: 'Status Code', type: 'number' },
      ],
      aiSummary: 'Makes an HTTP request',
      aiSystemPromptNotes: null,
    };
    const audit = fakeAudit();
    const schemaTool = okTool({ handler: () => Promise.resolve(componentSchemaOutput) });
    const m = await Test.createTestingModule({
      providers: [
        McpToolDispatcher,
        { provide: McpAuditService, useValue: audit.service },
        { provide: MCP_TOOLS_TOKEN, useValue: [schemaTool] },
        { provide: MCP_TOOL_SERVICES_TOKEN, useValue: {} },
        { provide: 'MembershipService', useValue: memberOk },
        { provide: 'FlowsService', useValue: flowOwnerOk(orgA) },
      ],
    }).compile();
    const d = m.get(McpToolDispatcher);
    const res = await d.dispatch(reqFor(userWith([PermissionENUM.ORGANIZATION_READ])), { name: AssistToolNameENUM.LIST_CATEGORIES, arguments: { organizationId: orgA } });
    expect(res.isError).toBe(false);
    expect(res.content?.[0]).toMatchObject({ type: 'text' });
    expect(audit.calls[0]).toMatchObject({ outcome: 'success' });
  });

  it('H47(a): field descriptor with fieldKey property (requiredWhen shape) is NOT blocked', async () => {
    // Connector credential schema with requiredWhen.fieldKey — this is a field REFERENCE
    // (which other field's value controls conditional requirement), not a secret.
    const schemaWithFieldKey = {
      vendor: 'sftp',
      testable: true,
      fields: [
        { key: 'host', displayName: 'Host', type: 'text', required: true },
        { key: 'authMode', displayName: 'Auth Mode', type: 'select', required: true },
        {
          key: 'privateKey',
          displayName: 'Private Key (PEM)',
          type: 'pem',
          required: false,
          requiredWhen: { fieldKey: 'authMode', equals: 'key' },
        },
      ],
    };
    const audit = fakeAudit();
    const schemaTool = okTool({ handler: () => Promise.resolve(schemaWithFieldKey) });
    const m = await Test.createTestingModule({
      providers: [
        McpToolDispatcher,
        { provide: McpAuditService, useValue: audit.service },
        { provide: MCP_TOOLS_TOKEN, useValue: [schemaTool] },
        { provide: MCP_TOOL_SERVICES_TOKEN, useValue: {} },
        { provide: 'MembershipService', useValue: memberOk },
        { provide: 'FlowsService', useValue: flowOwnerOk(orgA) },
      ],
    }).compile();
    const d = m.get(McpToolDispatcher);
    const res = await d.dispatch(reqFor(userWith([PermissionENUM.ORGANIZATION_READ])), { name: AssistToolNameENUM.LIST_CATEGORIES, arguments: { organizationId: orgA } });
    expect(res.isError).toBe(false);
    expect(res.content?.[0]).toMatchObject({ type: 'text' });
    expect(audit.calls[0]).toMatchObject({ outcome: 'success' });
  });

  // H47(b): GUARD tests — real secret VALUES must still be blocked even after the fix.
  // These must remain green after the fix to prove the gate was not weakened.

  it('H47(b) guard: output with a key literally named "secret" carrying a real-looking value → withheld (key-name block)', async () => {
    // The key NAME is "secret" — a member of FORBIDDEN_OUTPUT_KEYS.
    const audit = fakeAudit();
    const leakyTool = okTool({ handler: () => Promise.resolve({ secret: 'not-a-pattern-but-named-secret' }) });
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
    expectWithheld(res, 'not-a-pattern-but-named-secret');
    expect(audit.calls[0]).toMatchObject({ outcome: 'success' });
  });

  it('H47(b) guard: output with a key named "apiKey" carrying any value → withheld (key-name block)', async () => {
    // `apiKey` is in FORBIDDEN_OUTPUT_KEYS — this must remain blocked regardless of value.
    const audit = fakeAudit();
    const leakyTool = okTool({ handler: () => Promise.resolve({ apiKey: 'some-api-key-value-here' }) });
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
    expectWithheld(res, 'some-api-key-value-here');
    expect(audit.calls[0]).toMatchObject({ outcome: 'success' });
  });

  it('H47(b) guard: output with a field named "key" but containing a Stripe secret-key-shaped value → withheld (value-pattern block)', async () => {
    // The key NAME is `key` (now allowed by the fix) BUT the VALUE is a real Stripe
    // secret key pattern. The value-level looksLikeSecret scan must still catch it.
    const audit = fakeAudit();
    const leakyTool = okTool({ handler: () => Promise.resolve({ fields: [{ key: 'sk_' + 'live_abcdefghijklmnopqrstuvwx', displayName: 'should not matter' }] }) });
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
    expectWithheld(res, 'sk_' + 'live_abcdefghijklmnopqrstuvwx');
    expect(audit.calls[0]).toMatchObject({ outcome: 'success' });
  });

  it('H47(b) guard: output with a field named "key" but containing a Slack-token-shaped value → withheld (value-pattern block)', async () => {
    const audit = fakeAudit();
    const leakyTool = okTool({ handler: () => Promise.resolve({ data: { key: 'xoxb-1234567890-abcdefghijklmnop' } }) });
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
    expectWithheld(res, 'xoxb-1234567890-abcdefghijklmnop');
    expect(audit.calls[0]).toMatchObject({ outcome: 'success' });
  });

  it('H47(b) guard: output with a "token" key → still withheld (FORBIDDEN_OUTPUT_KEYS)', async () => {
    // `token` is in FORBIDDEN_OUTPUT_KEYS — must stay blocked.
    const audit = fakeAudit();
    const leakyTool = okTool({ handler: () => Promise.resolve({ token: 'some-token-value' }) });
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
    expectWithheld(res, 'some-token-value');
    expect(audit.calls[0]).toMatchObject({ outcome: 'success' });
  });

  it('H47(b) guard: output with "accessToken" key → still withheld (FORBIDDEN_OUTPUT_KEYS)', async () => {
    const audit = fakeAudit();
    const leakyTool = okTool({ handler: () => Promise.resolve({ accessToken: 'some-access-token' }) });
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
    expectWithheld(res, 'some-access-token');
    expect(audit.calls[0]).toMatchObject({ outcome: 'success' });
  });

  // W2.12 regression guard tests — these were RED at ddc0536 because removing
  // isSensitiveKey entirely left credential key NAMES that are NOT in
  // FORBIDDEN_OUTPUT_KEYS and whose VALUES looksLikeSecret does NOT match
  // (opaque/PEM tokens have no prefix pattern).
  // They must be GREEN after Option A (DESCRIPTOR_KEY_EXEMPTIONS surgical fix).

  it('W2.12 regression: refreshToken with opaque value → withheld (isSensitiveKey key-name block)', async () => {
    // `refreshToken` is not in FORBIDDEN_OUTPUT_KEYS and its value '1//04...' has
    // no prefix pattern that looksLikeSecret catches — only isSensitiveKey('refreshToken')
    // (segments: ['refresh','token']) blocks it. Regression introduced by ddc0536.
    const audit = fakeAudit();
    const leakyTool = okTool({ handler: () => Promise.resolve({ refreshToken: '1//04opaque-refresh-token-value' }) });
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
    expectWithheld(res, '1//04opaque-refresh-token-value');
    expect(audit.calls[0]).toMatchObject({ outcome: 'success' });
  });

  it('W2.12 regression: clientSecret with opaque value → withheld (isSensitiveKey key-name block)', async () => {
    // `clientSecret` segments: ['client','secret']. Value is opaque — looksLikeSecret misses it.
    const audit = fakeAudit();
    const leakyTool = okTool({ handler: () => Promise.resolve({ clientSecret: 'opaque-client-secret-not-a-pattern' }) });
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
    expectWithheld(res, 'opaque-client-secret-not-a-pattern');
    expect(audit.calls[0]).toMatchObject({ outcome: 'success' });
  });

  it('W2.12 regression: private_key (snake) with PEM block → withheld (isSensitiveKey key-name block)', async () => {
    // `private_key` segments: ['private','key']. PEM blocks have no prefix — looksLikeSecret misses them.
    // Scenario: get_vertex_output from an SSH keygen component returning a generated key pair.
    const audit = fakeAudit();
    const leakyTool = okTool({
      handler: () =>
        Promise.resolve({
          private_key: '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA0Z3VS5JJcds3xHn/ygWep4PAtesNFoiTNpBxBLMoG7oMGcWL\n-----END RSA PRIVATE KEY-----',
        }),
    });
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
    expectWithheld(res, '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA0Z3VS5JJcds3xHn/ygWep4PAtesNFoiTNpBxBLMoG7oMGcWL\n-----END RSA PRIVATE KEY-----');
    expect(audit.calls[0]).toMatchObject({ outcome: 'success' });
  });

  it('W2.12 regression: access_token (snake) with opaque Google OAuth value → withheld (isSensitiveKey key-name block)', async () => {
    // camelCase `accessToken` is in FORBIDDEN_OUTPUT_KEYS but snake `access_token` is NOT.
    // `access_token` segments: ['access','token']. Value 'ya29.A0...' looksLikeSecret = false
    // (no prefix pattern). Regression scenario: get_vertex_output from an HTTP Request
    // component hitting an OAuth token endpoint returns { access_token: 'ya29...', ... }.
    const audit = fakeAudit();
    const leakyTool = okTool({ handler: () => Promise.resolve({ access_token: 'ya29.A0opaque-google-oauth-token-no-pattern' }) });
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
    expectWithheld(res, 'ya29.A0opaque-google-oauth-token-no-pattern');
    expect(audit.calls[0]).toMatchObject({ outcome: 'success' });
  });
});
