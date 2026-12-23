import { BadRequestException, ConflictException, InternalServerErrorException, UnprocessableEntityException } from '@nestjs/common';
import { SpanStatusCode } from '@opentelemetry/api';
import type { FindOperator } from 'typeorm';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto/enums/flowRun.enum';
import { FLOW_OUTPUTS_KIND } from '@kineticflux/shared-dto/runs/flowResult';
import type { McpServer } from '@kineticflux/shared-dto/mcp-server/mcpServer.entity';
import type { FlowRun } from '@kineticflux/shared-dto/runs/flowRun.entity';
import { MCP_GET_RUN_RESULT_TOOL, MCP_LIST_FLOWS_TOOL, MCP_LIST_RUNS_TOOL } from '@kineticflux/shared-dto/mcp-server/mcpServerFlow.constants';
import type { McpActor } from '../../oauth/oauth.types.js';
import { PostCommitEnqueueError } from '../../runs/exceptions/postCommitEnqueue.exception.js';
import { MCP_OUTPUT_REDACTION_MARKER } from '../../mcp/shared/outputSecretScan.js';
import { BudgetExceededException } from '../../budget/exceptions/budgetExceeded.exception.js';
import { BudgetGateUnavailableException } from '../../budget/exceptions/budgetGateUnavailable.exception.js';
import type { ResolvedTool } from './mcpServerToolset.service.js';
import { McpServerDispatchService, NO_FLOW_RETURN_NOTE } from './mcpServerDispatch.service.js';

// --- res.content[0].text payload shapes (kf_list_flows / kf_list_runs) --

interface ListFlowsPayloadItem {
  toolName: string;
  description: string;
  inputFields: Array<{ name: string; type: string; required: boolean }>;
}
interface ListRunsPayloadItem {
  runId: string;
  toolName: string;
  status: RunStatusENUM;
  enqueuedAt: string;
  startedAt: string | null;
  finishedAt?: string;
}

// --- fixtures -----------------------------------------------------------

const ORG = '11111111-1111-4111-8111-111111111111';
const SERVER_ID = '22222222-2222-4222-8222-222222222222';
const USER_ID = '33333333-3333-4333-8333-333333333333';
const CLIENT_ID = '44444444-4444-4444-8444-444444444444';
const RUN_ID = '55555555-5555-4555-8555-555555555555';
const FLOW_ID = '66666666-6666-4666-8666-666666666666';

function makeServer(overrides: Partial<McpServer> = {}): McpServer {
  return { mcpServerId: SERVER_ID, organizationId: ORG, syncTimeoutMs: 30000, ...overrides } as McpServer;
}
function makeUserActor(overrides: Partial<McpActor> = {}): McpActor {
  return { kind: 'user', userId: USER_ID, clientId: CLIENT_ID, organizationId: ORG, mcpServerId: SERVER_ID, scopes: [], ...overrides };
}
function makeClientActor(overrides: Partial<McpActor> = {}): McpActor {
  return { kind: 'client', clientId: CLIENT_ID, organizationId: ORG, mcpServerId: SERVER_ID, scopes: [], ...overrides };
}
function makeTool(overrides: Partial<ResolvedTool> = {}): ResolvedTool {
  return { toolName: 'greet', description: 'Greeter', inputSchema: {}, flowId: FLOW_ID, publishedVersionId: 'ver-1', ...overrides };
}
function makeRun(overrides: Partial<FlowRun> = {}): FlowRun {
  return { flowRunId: RUN_ID, ...overrides } as FlowRun;
}

// --- suite --------------------------------------------------------------

describe('McpServerDispatchService', () => {
  let toolset: { resolveToolset: jest.Mock; reservedNames: jest.Mock };
  let waiter: { waitForTerminal: jest.Mock };
  let enqueue: { enqueue: jest.Mock };
  let audit: { record: jest.Mock };
  let userService: { computeUserPermissions: jest.Mock };
  let membership: { isMember: jest.Mock };
  let runsRead: { findOne: jest.Mock; find: jest.Mock };
  let service: McpServerDispatchService;

  beforeEach(() => {
    toolset = { resolveToolset: jest.fn().mockResolvedValue([makeTool()]), reservedNames: jest.fn().mockResolvedValue(new Map()) };
    waiter = { waitForTerminal: jest.fn() };
    enqueue = { enqueue: jest.fn().mockResolvedValue(makeRun()) };
    audit = { record: jest.fn() };
    userService = { computeUserPermissions: jest.fn().mockResolvedValue([{ organizationId: ORG, permissions: [PermissionENUM.FLOW_EXECUTE] }]) };
    membership = { isMember: jest.fn().mockResolvedValue(true) };
    runsRead = { findOne: jest.fn(), find: jest.fn() };
    service = new McpServerDispatchService(toolset as never, waiter as never, enqueue as never, audit as never, userService as never, membership, runsRead as never);
  });

  // ---- tools/call: routing ------------------------------------------------

  it('unknown/ineligible tool → -32602, outcome not_found, no enqueue/waiter', async () => {
    const res = await service.dispatchToolCall(makeUserActor(), makeServer(), 'does_not_exist', {});
    // -32602 (Invalid params), not -32601 (Method not found): `tools/call` exists,
    // the `name` param names no tool — the MCP TS SDK's own convention.
    expect(res.jsonRpcError?.code).toBe(-32602);
    expect(enqueue.enqueue).not.toHaveBeenCalled();
    expect(waiter.waitForTerminal).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledTimes(1);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'not_found', toolName: 'does_not_exist', mcpServerId: SERVER_ID, organizationId: ORG }));
  });

  // ---- tools/call: authz --------------------------------------------------

  it('user actor lacking FLOW_EXECUTE → -32000 {kind:forbidden}, outcome forbidden, no enqueue', async () => {
    userService.computeUserPermissions.mockResolvedValue([{ organizationId: ORG, permissions: [] }]);
    const res = await service.dispatchToolCall(makeUserActor(), makeServer(), 'greet', {});
    expect(res.jsonRpcError?.code).toBe(-32000);
    expect(res.jsonRpcError?.data).toEqual({ kind: 'forbidden' });
    expect(enqueue.enqueue).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'forbidden', actorKind: 'user', actorId: USER_ID }));
  });

  it('user actor with FLOW_EXECUTE but NOT a member → forbidden', async () => {
    membership.isMember.mockResolvedValue(false);
    const res = await service.dispatchToolCall(makeUserActor(), makeServer(), 'greet', {});
    expect(res.jsonRpcError?.code).toBe(-32000);
    expect(res.jsonRpcError?.data).toEqual({ kind: 'forbidden' });
    expect(enqueue.enqueue).not.toHaveBeenCalled();
  });

  // Authorization must run BEFORE the toolset is resolved: otherwise a
  // de-permissioned caller holding a still-valid access token gets a
  // tool-existence oracle (not-found for a bogus name vs forbidden for a real
  // one) and drives resolveToolset's queries/persistReservations side effects.
  it('de-permissioned user gets the SAME forbidden answer for a real and a bogus tool, with no toolset resolve', async () => {
    userService.computeUserPermissions.mockResolvedValue([{ organizationId: ORG, permissions: [] }]);
    const forReal = await service.dispatchToolCall(makeUserActor(), makeServer(), 'greet', {});
    const forBogus = await service.dispatchToolCall(makeUserActor(), makeServer(), 'does_not_exist', {});
    expect(forBogus).toEqual(forReal);
    expect(forBogus.jsonRpcError).toMatchObject({ code: -32000, data: { kind: 'forbidden' } });
    expect(toolset.resolveToolset).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'forbidden', toolName: 'does_not_exist' }));
  });

  it('non-member user gets forbidden for a bogus tool too (no toolset resolve)', async () => {
    membership.isMember.mockResolvedValue(false);
    const res = await service.dispatchToolCall(makeUserActor(), makeServer(), 'does_not_exist', {});
    expect(res.jsonRpcError).toMatchObject({ code: -32000, data: { kind: 'forbidden' } });
    expect(toolset.resolveToolset).not.toHaveBeenCalled();
  });

  // ---- tools/list authorization (SVC-SEC-055) ----------------------------
  // authorizeReadOnly is the read-only-surface (tools/list) gate: the SAME live
  // denyUserActor re-check tools/call enforces, so the OAuth token can't outlive a
  // permission revocation and let a de-permissioned user enumerate the toolset.
  describe('authorizeReadOnly (SVC-SEC-055)', () => {
    it('user actor with FLOW_EXECUTE + membership → null (authorized)', async () => {
      expect(await service.authorizeReadOnly(makeUserActor(), makeServer())).toBeNull();
    });
    it('user actor lacking FLOW_EXECUTE → jsonRpcError forbidden', async () => {
      userService.computeUserPermissions.mockResolvedValue([{ organizationId: ORG, permissions: [] }]);
      const res = await service.authorizeReadOnly(makeUserActor(), makeServer());
      expect(res?.jsonRpcError).toMatchObject({ code: -32000, data: { kind: 'forbidden' } });
    });
    it('user actor not an active member → forbidden', async () => {
      membership.isMember.mockResolvedValue(false);
      const res = await service.authorizeReadOnly(makeUserActor(), makeServer());
      expect(res?.jsonRpcError?.code).toBe(-32000);
    });
    it('client actor → null (OAuth binding IS its authorization), no permission lookup', async () => {
      const res = await service.authorizeReadOnly(makeClientActor(), makeServer());
      expect(res).toBeNull();
      expect(userService.computeUserPermissions).not.toHaveBeenCalled();
    });
  });

  it('client actor SKIPS the RBAC check and proceeds to enqueue', async () => {
    waiter.waitForTerminal.mockResolvedValue({ state: 'terminal', status: RunStatusENUM.SUCCEEDED, result: { kind: FLOW_OUTPUTS_KIND, outputs: { ok: true } }, error: null });
    const res = await service.dispatchToolCall(makeClientActor(), makeServer(), 'greet', {});
    expect(userService.computeUserPermissions).not.toHaveBeenCalled();
    expect(membership.isMember).not.toHaveBeenCalled();
    expect(enqueue.enqueue).toHaveBeenCalledTimes(1);
    expect(res.isError).toBe(false);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'success', actorKind: 'client', actorId: CLIENT_ID }));
  });

  // ---- tools/call: enqueue integration ------------------------------------

  it('enqueues with flowId, MCP trigger, mcpServerId, and the caller args', async () => {
    waiter.waitForTerminal.mockResolvedValue({ state: 'terminal', status: RunStatusENUM.SUCCEEDED, result: { kind: FLOW_OUTPUTS_KIND, outputs: {} }, error: null });
    await service.dispatchToolCall(makeUserActor(), makeServer(), 'greet', { name: 'Ada' });
    expect(enqueue.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: ORG,
        flowId: FLOW_ID,
        triggeredBy: RunTriggerENUM.MCP,
        mcpServerId: SERVER_ID,
        actorUserId: USER_ID,
        inputs: { name: 'Ada' },
      }),
    );
  });

  it('enqueue 422 FLOW_INPUT_VALIDATION_FAILED → -32602 with field issues, outcome invalid_params, NO waiter call', async () => {
    enqueue.enqueue.mockRejectedValue(new UnprocessableEntityException({ code: 'FLOW_INPUT_VALIDATION_FAILED', message: 'bad', errors: [{ field: 'name', message: 'Required' }] }));
    const res = await service.dispatchToolCall(makeUserActor(), makeServer(), 'greet', {});
    expect(res.jsonRpcError?.code).toBe(-32602);
    expect(res.jsonRpcError?.data).toEqual({ errors: [{ field: 'name', message: 'Required' }] });
    expect(waiter.waitForTerminal).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'invalid_params' }));
  });

  // mcp-2: FLOW_INTERFACE_SCHEMA_ERROR means the FLOW's OWN interface schema is
  // malformed — a server/authoring fault the caller cannot fix by changing
  // arguments. It must NOT be presented as caller `invalid_params` (-32602) with an
  // empty `{ errors: [] }` list (which is what treating its absent `errors` as `[]`
  // used to produce). It maps to an INTERNAL error (-32603, outcome internal_error)
  // and surfaces the schema `detail`, not an empty errors list.
  it('enqueue 422 FLOW_INTERFACE_SCHEMA_ERROR → internal_error (-32603), surfaces detail, NOT -32602/{errors:[]}, NO waiter call', async () => {
    enqueue.enqueue.mockRejectedValue(new UnprocessableEntityException({ code: 'FLOW_INTERFACE_SCHEMA_ERROR', message: 'Flow interface is malformed and cannot validate inputs', detail: 'interface ENUM field has empty enumValues' }));
    const res = await service.dispatchToolCall(makeUserActor(), makeServer(), 'greet', {});
    // NOT the caller-invalid-params answer.
    expect(res.jsonRpcError?.code).not.toBe(-32602);
    expect(res.jsonRpcError?.code).toBe(-32603);
    const data = res.jsonRpcError?.data as { kind?: string; errors?: unknown; detail?: string };
    // Never blame caller input with an empty errors list.
    expect(data.errors).toBeUndefined();
    expect(data.kind).toBe('internal');
    expect(data.detail).toContain('ENUM');
    expect(waiter.waitForTerminal).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'internal_error' }));
  });

  it('a suspended organization is named in the answer, not hidden behind "internal error" (svc-073-03)', async () => {
    enqueue.enqueue.mockRejectedValue(new ConflictException({ code: 'ORG_SUSPENDED', message: 'This organization is suspended' }));
    const res = await service.dispatchToolCall(makeUserActor(), makeServer(), 'greet', {});
    expect(res.jsonRpcError).toBeUndefined();
    expect(res.isError).toBe(true);
    expect(res.content?.[0].text).toContain('This organization is suspended');
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'failed' }));
  });

  it.each([
    ['FLOW_DISABLED', new ConflictException({ code: 'FLOW_DISABLED', message: 'The flow is disabled' }), 'The flow is disabled'],
    ['BUDGET_EXCEEDED', new BudgetExceededException({ code: 'BUDGET_EXCEEDED', message: 'Credit balance exhausted' } as never), 'Credit balance exhausted'],
    ['BUDGET_CHECK_UNAVAILABLE', new BudgetGateUnavailableException('credit_check'), 'Billing service is temporarily unavailable — your credit balance could not be checked. Please try again in a moment.'],
    ['RUN_REFUSED', new BadRequestException('Set that step to BYO'), 'Set that step to BYO'],
  ])('says why no run was started: %s (svc-063-03)', async (code, err, message) => {
    enqueue.enqueue.mockRejectedValue(err);
    const res = await service.dispatchToolCall(makeUserActor(), makeServer(), 'greet', {});
    expect(res).toEqual({ isError: true, content: [{ type: 'text', text: JSON.stringify({ code, message }) }] });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'failed' }));
  });

  it('keeps a failure of svc itself an internal error', async () => {
    enqueue.enqueue.mockRejectedValue(new InternalServerErrorException('relation "x" does not exist'));
    const res = await service.dispatchToolCall(makeUserActor(), makeServer(), 'greet', {});
    expect(res.jsonRpcError).toMatchObject({ code: -32000, message: 'internal error' });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'internal_error' }));
  });

  it('starts the run without automatic retry: the caller waits, and gets a failure at once', async () => {
    waiter.waitForTerminal.mockResolvedValue({ state: 'timeout' });
    await service.dispatchToolCall(makeUserActor(), makeServer(), 'greet', {});
    expect(enqueue.enqueue).toHaveBeenCalledWith(expect.objectContaining({ autoRetry: false }));
  });

  it('waiter is called with (runId, server.organizationId, server.syncTimeoutMs)', async () => {
    waiter.waitForTerminal.mockResolvedValue({ state: 'timeout' });
    await service.dispatchToolCall(makeUserActor(), makeServer({ syncTimeoutMs: 12345 }), 'greet', {});
    expect(waiter.waitForTerminal).toHaveBeenCalledWith(RUN_ID, ORG, 12345);
  });

  // ---- tools/call: result shaping -----------------------------------------

  it('SUCCEEDED with FLOW_OUTPUTS envelope → unwrapped outputs, outcome success, flowRunId on audit', async () => {
    waiter.waitForTerminal.mockResolvedValue({ state: 'terminal', status: RunStatusENUM.SUCCEEDED, result: { kind: FLOW_OUTPUTS_KIND, outputs: { greeting: 'hi Ada' } }, error: null });
    const res = await service.dispatchToolCall(makeUserActor(), makeServer(), 'greet', {});
    expect(res.isError).toBe(false);
    expect(res.content).toEqual([{ type: 'text', text: JSON.stringify({ greeting: 'hi Ada' }) }]);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'success', flowRunId: RUN_ID }));
  });

  it('SUCCEEDED without a FlowReturn envelope → {} plus a note, outcome success', async () => {
    waiter.waitForTerminal.mockResolvedValue({ state: 'terminal', status: RunStatusENUM.SUCCEEDED, result: { outputs: { someVertex: { x: 1 } } }, error: null });
    const res = await service.dispatchToolCall(makeUserActor(), makeServer(), 'greet', {});
    expect(res.isError).toBe(false);
    expect(res.content?.[0]).toEqual({ type: 'text', text: JSON.stringify({}) });
    expect(res.content?.[1]).toEqual({ type: 'text', text: NO_FLOW_RETURN_NOTE });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'success' }));
  });

  it('FAILED → isError, {status, errorType, errorMessage}, outcome failed', async () => {
    waiter.waitForTerminal.mockResolvedValue({ state: 'terminal', status: RunStatusENUM.FAILED, result: null, error: { type: 'ComponentExecutionError', message: 'boom', code: 'X' } });
    const res = await service.dispatchToolCall(makeUserActor(), makeServer(), 'greet', {});
    expect(res.isError).toBe(true);
    expect(JSON.parse(res.content![0].text)).toEqual({ status: RunStatusENUM.FAILED, errorType: 'ComponentExecutionError', errorMessage: 'boom' });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'failed' }));
  });

  it('TIMED_OUT terminal → isError, outcome failed', async () => {
    waiter.waitForTerminal.mockResolvedValue({ state: 'terminal', status: RunStatusENUM.TIMED_OUT, result: null, error: { type: 'Timeout', message: 'too slow' } });
    const res = await service.dispatchToolCall(makeUserActor(), makeServer(), 'greet', {});
    expect(res.isError).toBe(true);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'failed' }));
  });

  it('waiter timeout → {runId, status running, hint}, isError false, outcome running', async () => {
    waiter.waitForTerminal.mockResolvedValue({ state: 'timeout' });
    const res = await service.dispatchToolCall(makeUserActor(), makeServer(), 'greet', {});
    expect(res.isError).toBe(false);
    expect(JSON.parse(res.content![0].text)).toEqual({ runId: RUN_ID, status: 'running', hint: `call ${MCP_GET_RUN_RESULT_TOOL}` });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'running', flowRunId: RUN_ID }));
  });

  it.each([
    ['the queue could not be reached after the run was saved', () => enqueue.enqueue.mockRejectedValue(new PostCommitEnqueueError(RUN_ID, new Error('redis down')))],
    ['the wait for its end failed', () => waiter.waitForTerminal.mockRejectedValue(new Error('db down'))],
  ])('gives the id of the run when %s, so that the caller does not start a second one (svc-063-01)', async (_when, fail) => {
    fail();
    const res = await service.dispatchToolCall(makeUserActor(), makeServer(), 'greet', {});
    expect(res.isError).toBe(false);
    expect(JSON.parse(res.content![0].text)).toEqual({ runId: RUN_ID, status: 'running', hint: `call ${MCP_GET_RUN_RESULT_TOOL}` });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'running', flowRunId: RUN_ID }));
  });

  // ---- tools/call: per-field secret redaction -----------------------------
  // (Behavioral change from the old withhold-all gate: an offending field is
  // now redacted in place and the rest of the payload is still returned, so a
  // single false-positive field no longer makes the whole result unretrievable.)

  it('outbound secret in SUCCEEDED outputs → offending field redacted, rest returned, outcome success', async () => {
    waiter.waitForTerminal.mockResolvedValue({ state: 'terminal', status: RunStatusENUM.SUCCEEDED, result: { kind: FLOW_OUTPUTS_KIND, outputs: { password: 'hunter2', greeting: 'hi Ada' } }, error: null });
    const res = await service.dispatchToolCall(makeUserActor(), makeServer(), 'greet', {});
    expect(res.isError).toBe(false);
    expect(res.jsonRpcError).toBeUndefined();
    expect(JSON.parse(res.content![0].text)).toEqual({ password: MCP_OUTPUT_REDACTION_MARKER, greeting: 'hi Ada' });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'success' }));
  });

  // SVC-SEC-056: redactForbiddenValues catches whole-string-secret leaves + sensitive
  // keys, but a vendor token embedded INSIDE a larger free-text value (spaces defeat the
  // whole-string looksLikeSecret) used to return verbatim to the FLOW_READ MCP client.
  // The dispatch boundary now scrubs residual string leaves with hideInMessage.
  it('SVC-SEC-056: FAILED errorMessage with an embedded secret is scrubbed, surrounding prose preserved', async () => {
    waiter.waitForTerminal.mockResolvedValue({ state: 'terminal', status: RunStatusENUM.FAILED, result: null, error: { type: 'ComponentExecutionError', message: 'auth failed for token xoxb-1234567890-abcdefghijklmnop retry' } });
    const res = await service.dispatchToolCall(makeUserActor(), makeServer(), 'greet', {});
    expect(res.isError).toBe(true);
    const parsed = JSON.parse(res.content![0].text) as { errorMessage: string; errorType: string };
    expect(parsed.errorMessage).not.toContain('xoxb-1234567890-abcdefghijklmnop');
    expect(parsed.errorMessage).toContain('[REDACTED]');
    expect(parsed.errorMessage).toContain('auth failed for token');
    expect(parsed.errorType).toBe('ComponentExecutionError');
  });

  it('takes the password out of an address in an error message (svc-989-02)', async () => {
    waiter.waitForTerminal.mockResolvedValue({ state: 'terminal', status: RunStatusENUM.FAILED, result: null, error: { type: 'Error', message: 'cannot reach postgres://app:Tr0ub4dor@db.internal:5432/crm' } });
    const { text } = (await service.dispatchToolCall(makeUserActor(), makeServer(), 'greet', {})).content![0];
    expect(text).toContain('cannot reach [REDACTED]');
  });

  it('SVC-SEC-056: SUCCEEDED output with a secret embedded in free text under a benign key is scrubbed', async () => {
    waiter.waitForTerminal.mockResolvedValue({
      state: 'terminal',
      status: RunStatusENUM.SUCCEEDED,
      result: { kind: FLOW_OUTPUTS_KIND, outputs: { detail: 'response denied: token sk-ant-api03-abcdefghijklmnopqrstuvwxyz1234567890 rejected' } },
      error: null,
    });
    const res = await service.dispatchToolCall(makeUserActor(), makeServer(), 'greet', {});
    const parsed = JSON.parse(res.content![0].text) as { detail: string };
    expect(parsed.detail).not.toContain('sk-ant-api03');
    expect(parsed.detail).toContain('[REDACTED]');
  });

  it('logs one redaction record per offending field (path + detector, NEVER the value)', async () => {
    const warnSpy = jest.spyOn((service as unknown as { logger: { warn: (m: string) => void } }).logger, 'warn').mockImplementation(() => undefined);
    waiter.waitForTerminal.mockResolvedValue({ state: 'terminal', status: RunStatusENUM.SUCCEEDED, result: { kind: FLOW_OUTPUTS_KIND, outputs: { password: 'hunter2', config: { apiKey: 'super-secret-value' } } }, error: null });
    await service.dispatchToolCall(makeUserActor(), makeServer(), 'greet', {});
    expect(warnSpy).toHaveBeenCalledTimes(2);
    const messages = warnSpy.mock.calls.map((c) => String(c[0]));
    expect(messages).toEqual(expect.arrayContaining([expect.stringContaining("path 'password'"), expect.stringContaining("path 'config.apiKey'")]));
    // Each redaction must carry the SAME errorId as the invocation's single audit
    // event, so a redaction line can be tied back to its `mcp_server.tool.invoked`
    // audit record — the correlation id already used by the internal-error path.
    const auditedErrorId = ((audit.record.mock.calls[0] as unknown[])[0] as { errorId?: string }).errorId;
    expect(typeof auditedErrorId).toBe('string');
    for (const m of messages) {
      expect(m).toContain('detector=');
      expect(m).toContain(`errorId=${auditedErrorId}`);
      expect(m).not.toContain('hunter2');
      expect(m).not.toContain('super-secret-value');
    }
    warnSpy.mockRestore();
  });

  it('internal error (uncaught) → -32000 {kind:internal}, outcome internal_error, audit still emitted', async () => {
    toolset.resolveToolset.mockRejectedValue(new Error('db down'));
    const res = await service.dispatchToolCall(makeUserActor(), makeServer(), 'greet', {});
    expect(res.jsonRpcError?.code).toBe(-32000);
    expect((res.jsonRpcError?.data as { kind?: string }).kind).toBe('internal');
    expect(audit.record).toHaveBeenCalledTimes(1);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'internal_error' }));
  });

  // ---- OTel span outcome ---------------------------------------------------
  // withToolInvocation swallows the throw and answers -32000, so unless the span
  // is explicitly marked the trace shows an "OK" (unset-status) span for a failed
  // invocation and APM can't surface it.

  describe('span error status on the internal-error path', () => {
    interface FakeSpan {
      setAttribute: jest.Mock;
      recordException: jest.Mock;
      setStatus: jest.Mock;
      end: jest.Mock;
    }

    /** Swap the service's no-op OTel tracer for one handing our body a recording double. */
    function installFakeSpan(): FakeSpan {
      const span: FakeSpan = { setAttribute: jest.fn(), recordException: jest.fn(), setStatus: jest.fn(), end: jest.fn() };
      (service as unknown as { tracer: { startActiveSpan: (name: string, fn: (s: FakeSpan) => Promise<unknown>) => Promise<unknown> } }).tracer = {
        startActiveSpan: (_name, fn) => fn(span),
      };
      return span;
    }

    it('uncaught failure → recordException + status ERROR, mcp.outcome still tagged, span still ended', async () => {
      const span = installFakeSpan();
      const boom = new Error('db down');
      toolset.resolveToolset.mockRejectedValue(boom);
      const res = await service.dispatchToolCall(makeClientActor(), makeServer(), 'greet', {});
      expect(res.jsonRpcError?.code).toBe(-32000);
      expect(span.recordException).toHaveBeenCalledWith(boom);
      expect(span.setStatus).toHaveBeenCalledWith(expect.objectContaining({ code: SpanStatusCode.ERROR }));
      expect(span.setAttribute).toHaveBeenCalledWith('mcp.outcome', 'internal_error');
      expect(span.end).toHaveBeenCalledTimes(1);
    });

    it('a non-Error throw is still recorded as an exception', async () => {
      const span = installFakeSpan();
      toolset.resolveToolset.mockRejectedValue('db down');
      await service.dispatchToolCall(makeClientActor(), makeServer(), 'greet', {});
      expect(span.recordException).toHaveBeenCalledWith(expect.objectContaining({ message: 'db down' }));
      expect(span.setStatus).toHaveBeenCalledWith(expect.objectContaining({ code: SpanStatusCode.ERROR }));
    });

    it('success path leaves the span status unset (negative control)', async () => {
      const span = installFakeSpan();
      waiter.waitForTerminal.mockResolvedValue({ state: 'terminal', status: RunStatusENUM.SUCCEEDED, result: { kind: FLOW_OUTPUTS_KIND, outputs: {} }, error: null });
      await service.dispatchToolCall(makeClientActor(), makeServer(), 'greet', {});
      expect(span.recordException).not.toHaveBeenCalled();
      expect(span.setStatus).not.toHaveBeenCalled();
      expect(span.setAttribute).toHaveBeenCalledWith('mcp.outcome', 'success');
    });

    it('a handled denial is not an exception (negative control)', async () => {
      const span = installFakeSpan();
      membership.isMember.mockResolvedValue(false);
      await service.dispatchToolCall(makeUserActor(), makeServer(), 'greet', {});
      expect(span.recordException).not.toHaveBeenCalled();
      expect(span.setStatus).not.toHaveBeenCalled();
      expect(span.setAttribute).toHaveBeenCalledWith('mcp.outcome', 'forbidden');
    });
  });

  // ---- kf_get_run_result --------------------------------------------------

  it('getRunResult: user actor lacking FLOW_EXECUTE → forbidden, no DB read (mirrors dispatch gate)', async () => {
    userService.computeUserPermissions.mockResolvedValue([{ organizationId: ORG, permissions: [] }]);
    const res = await service.getRunResult(makeUserActor(), makeServer(), RUN_ID);
    expect(res.jsonRpcError?.code).toBe(-32000);
    expect(res.jsonRpcError?.data).toEqual({ kind: 'forbidden' });
    expect(runsRead.findOne).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'forbidden', toolName: MCP_GET_RUN_RESULT_TOOL, actorKind: 'user', actorId: USER_ID }));
  });

  it('getRunResult: user actor with FLOW_EXECUTE but NOT a member → forbidden, no DB read', async () => {
    membership.isMember.mockResolvedValue(false);
    const res = await service.getRunResult(makeUserActor(), makeServer(), RUN_ID);
    expect(res.jsonRpcError?.code).toBe(-32000);
    expect(res.jsonRpcError?.data).toEqual({ kind: 'forbidden' });
    expect(runsRead.findOne).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'forbidden' }));
  });

  it('getRunResult: client actor SKIPS the RBAC check and proceeds to the DB read', async () => {
    runsRead.findOne.mockResolvedValue(makeRun({ status: RunStatusENUM.SUCCEEDED, result: { kind: FLOW_OUTPUTS_KIND, outputs: { done: true } } }));
    const res = await service.getRunResult(makeClientActor(), makeServer(), RUN_ID);
    expect(userService.computeUserPermissions).not.toHaveBeenCalled();
    expect(membership.isMember).not.toHaveBeenCalled();
    expect(runsRead.findOne).toHaveBeenCalledTimes(1);
    expect(res.isError).toBe(false);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'success', actorKind: 'client', actorId: CLIENT_ID }));
  });

  it('getRunResult: malformed runId → not_found (-32602), no DB read', async () => {
    const res = await service.getRunResult(makeUserActor(), makeServer(), 'not-a-uuid');
    // -32602 (Invalid params): the tool exists, the `runId` param resolves to nothing.
    expect(res.jsonRpcError?.code).toBe(-32602);
    expect(runsRead.findOne).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'not_found', toolName: MCP_GET_RUN_RESULT_TOOL }));
  });

  it('getRunResult: foreign/unknown runId (scoped by org + mcpServerId) → not_found', async () => {
    runsRead.findOne.mockResolvedValue(null);
    const res = await service.getRunResult(makeUserActor(), makeServer(), RUN_ID);
    expect(res.jsonRpcError?.code).toBe(-32602);
    expect(runsRead.findOne).toHaveBeenCalledWith({
      where: { flowRunId: RUN_ID, organizationId: ORG, mcpServerId: SERVER_ID },
      select: { flowRunId: true, status: true, error: true, result: true },
    });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'not_found' }));
  });

  it('getRunResult: still running → {status}, outcome running', async () => {
    runsRead.findOne.mockResolvedValue(makeRun({ status: RunStatusENUM.RUNNING }));
    const res = await service.getRunResult(makeUserActor(), makeServer(), RUN_ID);
    expect(res.isError).toBe(false);
    expect(JSON.parse(res.content![0].text)).toEqual({ runId: RUN_ID, status: RunStatusENUM.RUNNING });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'running', flowRunId: RUN_ID }));
  });

  it('getRunResult: terminal SUCCEEDED → same shaping as dispatch, outcome success', async () => {
    runsRead.findOne.mockResolvedValue(makeRun({ status: RunStatusENUM.SUCCEEDED, result: { kind: FLOW_OUTPUTS_KIND, outputs: { done: true } } }));
    const res = await service.getRunResult(makeClientActor(), makeServer(), RUN_ID);
    expect(res.isError).toBe(false);
    expect(res.content).toEqual([{ type: 'text', text: JSON.stringify({ done: true }) }]);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'success', toolName: MCP_GET_RUN_RESULT_TOOL }));
  });

  it('getRunResult: terminal FAILED → isError shaping, outcome failed', async () => {
    runsRead.findOne.mockResolvedValue(makeRun({ status: RunStatusENUM.FAILED, error: { type: 'ComponentExecutionError', message: 'nope' } }));
    const res = await service.getRunResult(makeUserActor(), makeServer(), RUN_ID);
    expect(res.isError).toBe(true);
    expect(JSON.parse(res.content![0].text)).toEqual({ status: RunStatusENUM.FAILED, errorType: 'ComponentExecutionError', errorMessage: 'nope' });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'failed' }));
  });

  it('getRunResult: terminal SUCCEEDED whose outputs contain a secret → offending field redacted, rest returned, outcome success', async () => {
    runsRead.findOne.mockResolvedValue(makeRun({ status: RunStatusENUM.SUCCEEDED, result: { kind: FLOW_OUTPUTS_KIND, outputs: { apiKey: 'sk-live-123', done: true } } }));
    const res = await service.getRunResult(makeUserActor(), makeServer(), RUN_ID);
    expect(res.isError).toBe(false);
    expect(JSON.parse(res.content![0].text)).toEqual({ apiKey: MCP_OUTPUT_REDACTION_MARKER, done: true });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'success' }));
  });

  // ---- audit-in-finally invariant -----------------------------------------

  it('emits exactly one audit event on every dispatch path', async () => {
    waiter.waitForTerminal.mockResolvedValue({ state: 'terminal', status: RunStatusENUM.SUCCEEDED, result: { kind: FLOW_OUTPUTS_KIND, outputs: {} }, error: null });
    await service.dispatchToolCall(makeUserActor(), makeServer(), 'greet', {});
    expect(audit.record).toHaveBeenCalledTimes(1);
  });

  // ---- audit invariant: exactly one event WITH errorId, success AND failure ----
  // Every one of the four tools must route through withToolInvocation and emit
  // exactly one audit event carrying an errorId (a per-invocation correlation id),
  // on the success path as well as the uncaught-failure path. Fixes the companion
  // tools' prior drift (they omitted errorId from their audit events entirely).

  describe('audit invariant across all four tools', () => {
    function succeed() {
      waiter.waitForTerminal.mockResolvedValue({ state: 'terminal', status: RunStatusENUM.SUCCEEDED, result: { kind: FLOW_OUTPUTS_KIND, outputs: {} }, error: null });
      runsRead.findOne.mockResolvedValue(makeRun({ status: RunStatusENUM.SUCCEEDED, result: { kind: FLOW_OUTPUTS_KIND, outputs: {} } }));
      runsRead.find.mockResolvedValue([]);
      toolset.resolveToolset.mockResolvedValue([makeTool()]);
    }

    const invocations: Array<{ name: string; run: () => Promise<unknown>; breakIt: () => void }> = [
      {
        name: 'dispatchToolCall',
        run: () => service.dispatchToolCall(makeClientActor(), makeServer(), 'greet', {}),
        breakIt: () => toolset.resolveToolset.mockRejectedValue(new Error('db down')),
      },
      {
        name: 'getRunResult',
        run: () => service.getRunResult(makeClientActor(), makeServer(), RUN_ID),
        breakIt: () => runsRead.findOne.mockRejectedValue(new Error('db down')),
      },
      {
        name: 'listFlows',
        run: () => service.listFlows(makeClientActor(), makeServer()),
        breakIt: () => toolset.resolveToolset.mockRejectedValue(new Error('db down')),
      },
      {
        name: 'listRuns',
        run: () => service.listRuns(makeClientActor(), makeServer(), 60),
        breakIt: () => runsRead.find.mockRejectedValue(new Error('db down')),
      },
    ];

    for (const { name, run, breakIt } of invocations) {
      it(`${name}: SUCCESS path emits exactly one audit event WITH an errorId`, async () => {
        succeed();
        await run();
        expect(audit.record).toHaveBeenCalledTimes(1);
        expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ errorId: expect.any(String) as string }));
      });

      it(`${name}: FAILURE path emits exactly one audit event WITH an errorId, outcome internal_error`, async () => {
        succeed();
        breakIt();
        await run();
        expect(audit.record).toHaveBeenCalledTimes(1);
        expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'internal_error', errorId: expect.any(String) as string }));
      });
    }
  });

  // ---- kf_list_flows -------------------------------------------------------

  describe('listFlows', () => {
    it('returns toolName + description + inputFields for each resolved tool', async () => {
      toolset.resolveToolset.mockResolvedValue([
        {
          toolName: 'get_worker',
          description: 'Fetch a worker',
          inputSchema: {
            type: 'object',
            properties: { aoid: { type: 'string' } },
            required: ['aoid'],
          },
          flowId: FLOW_ID,
          publishedVersionId: 'ver-1',
        },
      ]);
      const res = await service.listFlows(makeUserActor(), makeServer());
      expect(res.isError).toBe(false);
      const payload = JSON.parse(res.content![0].text) as ListFlowsPayloadItem[];
      expect(payload).toEqual([
        {
          toolName: 'get_worker',
          description: 'Fetch a worker',
          inputFields: [{ name: 'aoid', type: 'string', required: true }],
        },
      ]);
    });

    it('gives long names of tools and inputs as tools/list does, not the mark for a secret (svc-063-02)', async () => {
      const toolName = 'sync_salesforce_accounts_q3_2026_to_hubspot_v2';
      const fields = ['employee_time_off_balance_as_of_date', 'api_token'];
      toolset.resolveToolset.mockResolvedValue([makeTool({ toolName, inputSchema: { type: 'object', properties: Object.fromEntries(fields.map((f) => [f, { type: 'string' }])) } })]);
      const [flow] = JSON.parse((await service.listFlows(makeUserActor(), makeServer())).content![0].text) as ListFlowsPayloadItem[];
      expect(flow).toEqual({ toolName, description: 'Greeter', inputFields: fields.map((name) => ({ name, type: 'string', required: false })) });
    });

    it('emits a single audit event with toolName kf_list_flows', async () => {
      await service.listFlows(makeUserActor(), makeServer());
      expect(audit.record).toHaveBeenCalledTimes(1);
      expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ toolName: MCP_LIST_FLOWS_TOOL, outcome: 'success' }));
    });

    it('handles a tool with no properties in inputSchema (empty inputFields)', async () => {
      toolset.resolveToolset.mockResolvedValue([{ toolName: 'ping', description: 'Ping', inputSchema: { type: 'object' }, flowId: FLOW_ID, publishedVersionId: 'ver-1' }]);
      const res = await service.listFlows(makeUserActor(), makeServer());
      const payload = JSON.parse(res.content![0].text) as ListFlowsPayloadItem[];
      expect(payload[0].inputFields).toEqual([]);
    });

    it('user actor: runs denyUserActor check first', async () => {
      userService.computeUserPermissions.mockResolvedValue([{ organizationId: ORG, permissions: [] }]);
      const res = await service.listFlows(makeUserActor(), makeServer());
      expect(res.jsonRpcError?.data).toEqual({ kind: 'forbidden' });
      expect(toolset.resolveToolset).not.toHaveBeenCalled();
    });

    it('client actor: skips RBAC check', async () => {
      const res = await service.listFlows(makeClientActor(), makeServer());
      expect(res.isError).toBe(false);
      expect(toolset.resolveToolset).toHaveBeenCalledTimes(1);
    });

    // mcp-4 (SVC-SEC-056): listFlows must route its payload through scrubEmbeddedSecrets
    // too, not just dispatchToolCall/getRunResult. A secret embedded in a benign free-text
    // leaf (an admin-authored tool DESCRIPTION) survives redactForbiddenValues (not a
    // whole-string secret, `description` not a sensitive key) and would return verbatim to
    // the FLOW_READ MCP client without the residual free-text scrub. Negative control:
    // deleting the scrubEmbeddedSecrets call from listFlows turns this RED.
    it('SVC-SEC-056: an embedded secret in a listFlows description leaf is scrubbed', async () => {
      const EMBEDDED = 'xoxb-1234567890-abcdefghijklmnop';
      toolset.resolveToolset.mockResolvedValue([makeTool({ description: `debug dump exposed token ${EMBEDDED} in the audit log` })]);
      const res = await service.listFlows(makeClientActor(), makeServer());
      const payload = JSON.parse(res.content![0].text) as ListFlowsPayloadItem[];
      expect(payload[0].description).not.toContain(EMBEDDED);
      expect(payload[0].description).toContain('[REDACTED]');
      // surrounding prose preserved (isolated-core scrub, not whole-field withhold)
      expect(payload[0].description).toContain('debug dump exposed token');
    });
  });

  // ---- kf_list_runs --------------------------------------------------------

  describe('listRuns', () => {
    const ENQUEUED_AT = new Date('2026-07-15T12:00:00.000Z');
    const STARTED_AT = new Date('2026-07-15T12:00:01.000Z');
    const FINISHED_AT = new Date('2026-07-15T12:00:03.000Z');

    function makeRunRow(overrides: Partial<FlowRun> = {}): FlowRun {
      return {
        flowRunId: RUN_ID,
        flowId: FLOW_ID,
        status: RunStatusENUM.SUCCEEDED,
        enqueuedAt: ENQUEUED_AT,
        startedAt: STARTED_AT,
        finishedAt: FINISHED_AT,
        ...overrides,
      } as FlowRun;
    }

    beforeEach(() => {
      runsRead.find = jest.fn().mockResolvedValue([makeRunRow()]);
      toolset.resolveToolset.mockResolvedValue([makeTool({ flowId: FLOW_ID, toolName: 'greet' })]);
    });

    it('returns run summary with the REAL startedAt and a separate enqueuedAt field', async () => {
      const res = await service.listRuns(makeUserActor(), makeServer(), 60);
      expect(res.isError).toBe(false);
      const payload = JSON.parse(res.content![0].text) as ListRunsPayloadItem[];
      expect(payload).toEqual([
        {
          runId: RUN_ID,
          toolName: 'greet',
          status: RunStatusENUM.SUCCEEDED,
          enqueuedAt: ENQUEUED_AT.toISOString(),
          startedAt: STARTED_AT.toISOString(),
          finishedAt: FINISHED_AT.toISOString(),
        },
      ]);
    });

    it('gives a long tool name as it is (svc-063-02)', async () => {
      const toolName = 'create_zendesk_ticket_from_slack_message';
      toolset.resolveToolset.mockResolvedValue([makeTool({ flowId: FLOW_ID, toolName })]);
      const [run] = JSON.parse((await service.listRuns(makeUserActor(), makeServer(), 60)).content![0].text) as ListRunsPayloadItem[];
      expect(run.toolName).toBe(toolName);
    });

    it('emits startedAt: null for a QUEUED run that has not started (still reports enqueuedAt)', async () => {
      runsRead.find.mockResolvedValue([makeRunRow({ status: RunStatusENUM.QUEUED, startedAt: null, finishedAt: null })]);
      const res = await service.listRuns(makeUserActor(), makeServer(), 60);
      const payload = JSON.parse(res.content![0].text) as ListRunsPayloadItem[];
      expect(payload[0].startedAt).toBeNull();
      expect(payload[0].enqueuedAt).toBe(ENQUEUED_AT.toISOString());
      expect(payload[0].finishedAt).toBeUndefined();
    });

    it('names the tool of a flow that is off now, and prefers the name of today (svc-989-01)', async () => {
      const today = makeTool();
      toolset.reservedNames.mockResolvedValue(
        new Map([
          ['off-flow-id', 'send_invoice'],
          [today.flowId, 'old_name'],
        ]),
      );
      runsRead.find.mockResolvedValue([makeRunRow({ flowId: 'off-flow-id' }), makeRunRow({ flowId: today.flowId })]);
      const res = await service.listRuns(makeUserActor(), makeServer(), 60);
      const payload = JSON.parse(res.content![0].text) as ListRunsPayloadItem[];
      expect(payload.map((p) => p.toolName)).toEqual(['send_invoice', today.toolName]);
    });

    it('falls back to flowId when run.flowId not in current toolset', async () => {
      runsRead.find.mockResolvedValue([makeRunRow({ flowId: 'detached-flow-id' })]);
      const res = await service.listRuns(makeUserActor(), makeServer(), 60);
      const payload = JSON.parse(res.content![0].text) as ListRunsPayloadItem[];
      expect(payload[0].toolName).toBe('detached-flow-id');
    });

    it('omits finishedAt when run has not finished', async () => {
      runsRead.find.mockResolvedValue([makeRunRow({ finishedAt: null })]);
      const res = await service.listRuns(makeUserActor(), makeServer(), 60);
      const payload = JSON.parse(res.content![0].text) as ListRunsPayloadItem[];
      expect(payload[0].finishedAt).toBeUndefined();
    });

    // Assert the WINDOW that reaches the DB, not merely that `find` ran — the
    // latter passes even with the clamp deleted outright.
    describe('minutesAgo → the enqueuedAt window actually sent to the DB', () => {
      const NOW = new Date('2026-08-01T00:00:00.000Z');

      beforeEach(() => {
        jest.useFakeTimers({ now: NOW });
      });
      afterEach(() => {
        jest.useRealTimers();
      });

      /** The `since` bound inside `where.enqueuedAt: MoreThanOrEqual(since)`. */
      function windowStart(): Date {
        expect(runsRead.find).toHaveBeenCalledTimes(1);
        const call = (runsRead.find.mock.calls[0] as unknown[])[0] as { where: { enqueuedAt: FindOperator<Date> } };
        return call.where.enqueuedAt.value;
      }
      function minutesBeforeNow(minutes: number): Date {
        return new Date(NOW.getTime() - minutes * 60 * 1000);
      }

      it('passes an in-range minutesAgo through verbatim', async () => {
        await service.listRuns(makeUserActor(), makeServer(), 15);
        expect(windowStart()).toEqual(minutesBeforeNow(15));
      });

      it('clamps minutesAgo: < 1 becomes 1', async () => {
        await service.listRuns(makeUserActor(), makeServer(), 0);
        expect(windowStart()).toEqual(minutesBeforeNow(1));
      });

      it('clamps minutesAgo: > 1440 becomes 1440', async () => {
        await service.listRuns(makeUserActor(), makeServer(), 9999);
        expect(windowStart()).toEqual(minutesBeforeNow(1440));
      });

      it('uses default of 60 when minutesAgo is undefined', async () => {
        await service.listRuns(makeUserActor(), makeServer(), undefined);
        expect(windowStart()).toEqual(minutesBeforeNow(60));
      });

      it('NaN falls back to the default instead of producing new Date(NaN)', async () => {
        await service.listRuns(makeUserActor(), makeServer(), Number.NaN);
        expect(windowStart()).toEqual(minutesBeforeNow(60));
      });

      it('Infinity is treated as absent (default), not as the 1440 ceiling', async () => {
        await service.listRuns(makeUserActor(), makeServer(), Number.POSITIVE_INFINITY);
        expect(windowStart()).toEqual(minutesBeforeNow(60));
      });
    });

    it('emits a single audit event with toolName kf_list_runs', async () => {
      await service.listRuns(makeUserActor(), makeServer(), 60);
      expect(audit.record).toHaveBeenCalledTimes(1);
      expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ toolName: MCP_LIST_RUNS_TOOL, outcome: 'success' }));
    });

    it('user actor: runs denyUserActor before querying runs', async () => {
      userService.computeUserPermissions.mockResolvedValue([{ organizationId: ORG, permissions: [] }]);
      const res = await service.listRuns(makeUserActor(), makeServer(), 60);
      expect(res.jsonRpcError?.data).toEqual({ kind: 'forbidden' });
      expect(runsRead.find).not.toHaveBeenCalled();
    });

    it('query is scoped to both organizationId AND mcpServerId', async () => {
      await service.listRuns(makeClientActor(), makeServer(), 60);
      const call = (runsRead.find.mock.calls[0] as unknown[])[0] as { where: { organizationId: string; mcpServerId: string } };
      const where = call.where;
      expect(where.organizationId).toBe(ORG);
      expect(where.mcpServerId).toBe(SERVER_ID);
    });

    // mcp-4 (SVC-SEC-056): listRuns must route its payload through scrubEmbeddedSecrets
    // too. A secret embedded in a run's resolved `toolName` leaf (derived from an
    // admin-authored flow name) survives redactForbiddenValues (`:`-bounded so not a
    // whole-string secret, `toolName` not a sensitive key) and would return verbatim
    // without the residual free-text scrub. Negative control: deleting the
    // scrubEmbeddedSecrets call from listRuns turns this RED.
    it('SVC-SEC-056: an embedded secret in a listRuns toolName leaf is scrubbed', async () => {
      const EMBEDDED = 'xoxb-1234567890-abcdefghijklmnop';
      toolset.resolveToolset.mockResolvedValue([makeTool({ flowId: FLOW_ID, toolName: `deploy:${EMBEDDED}:rotate` })]);
      runsRead.find.mockResolvedValue([makeRunRow({ flowId: FLOW_ID })]);
      const res = await service.listRuns(makeClientActor(), makeServer(), 60);
      const payload = JSON.parse(res.content![0].text) as ListRunsPayloadItem[];
      expect(payload[0].toolName).not.toContain(EMBEDDED);
      expect(payload[0].toolName).toContain('[REDACTED]');
    });
  });
});
