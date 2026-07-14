import { UnprocessableEntityException } from '@nestjs/common';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto/enums/flowRun.enum';
import { FLOW_OUTPUTS_KIND } from '@kineticflux/shared-dto/runs/flowResult';
import type { McpServer } from '@kineticflux/shared-dto/mcp-server/mcpServer.entity';
import type { FlowRun } from '@kineticflux/shared-dto/runs/flowRun.entity';
import { MCP_GET_RUN_RESULT_TOOL } from '@kineticflux/shared-dto/mcp-server/mcpServerFlow.constants';
import type { McpActor } from '../../oauth/oauth.types.js';
import type { ResolvedTool } from './mcpServerToolset.service.js';
import { McpServerDispatchService, NO_FLOW_RETURN_NOTE } from './mcpServerDispatch.service.js';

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
  let toolset: { resolveToolset: jest.Mock };
  let waiter: { waitForTerminal: jest.Mock };
  let enqueue: { enqueue: jest.Mock };
  let audit: { record: jest.Mock };
  let userService: { computeUserPermissions: jest.Mock };
  let membership: { isMember: jest.Mock };
  let runsRead: { findOne: jest.Mock };
  let service: McpServerDispatchService;

  beforeEach(() => {
    toolset = { resolveToolset: jest.fn().mockResolvedValue([makeTool()]) };
    waiter = { waitForTerminal: jest.fn() };
    enqueue = { enqueue: jest.fn().mockResolvedValue(makeRun()) };
    audit = { record: jest.fn() };
    userService = { computeUserPermissions: jest.fn().mockResolvedValue([{ organizationId: ORG, permissions: [PermissionENUM.FLOW_EXECUTE] }]) };
    membership = { isMember: jest.fn().mockResolvedValue(true) };
    runsRead = { findOne: jest.fn() };
    service = new McpServerDispatchService(toolset as never, waiter as never, enqueue as never, audit as never, userService as never, membership, runsRead as never);
  });

  // ---- tools/call: routing ------------------------------------------------

  it('unknown/ineligible tool → -32601, outcome not_found, no enqueue/waiter', async () => {
    const res = await service.dispatchToolCall(makeUserActor(), makeServer(), 'does_not_exist', {});
    expect(res.jsonRpcError?.code).toBe(-32601);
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

  // ---- tools/call: secret-scan gate ---------------------------------------

  it('outbound secret in SUCCEEDED outputs → -32000 {kind:internal, errorId}, payload withheld, outcome internal_error', async () => {
    waiter.waitForTerminal.mockResolvedValue({ state: 'terminal', status: RunStatusENUM.SUCCEEDED, result: { kind: FLOW_OUTPUTS_KIND, outputs: { password: 'hunter2' } }, error: null });
    const res = await service.dispatchToolCall(makeUserActor(), makeServer(), 'greet', {});
    expect(res.jsonRpcError?.code).toBe(-32000);
    expect((res.jsonRpcError?.data as { kind?: string }).kind).toBe('internal');
    expect((res.jsonRpcError?.data as { errorId?: string }).errorId).toEqual(expect.any(String));
    expect(res.content).toBeUndefined();
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'internal_error' }));
  });

  it('internal error (uncaught) → -32000 {kind:internal}, outcome internal_error, audit still emitted', async () => {
    toolset.resolveToolset.mockRejectedValue(new Error('db down'));
    const res = await service.dispatchToolCall(makeUserActor(), makeServer(), 'greet', {});
    expect(res.jsonRpcError?.code).toBe(-32000);
    expect((res.jsonRpcError?.data as { kind?: string }).kind).toBe('internal');
    expect(audit.record).toHaveBeenCalledTimes(1);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'internal_error' }));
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

  it('getRunResult: malformed runId → not_found (-32601), no DB read', async () => {
    const res = await service.getRunResult(makeUserActor(), makeServer(), 'not-a-uuid');
    expect(res.jsonRpcError?.code).toBe(-32601);
    expect(runsRead.findOne).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'not_found', toolName: MCP_GET_RUN_RESULT_TOOL }));
  });

  it('getRunResult: foreign/unknown runId (scoped by org + mcpServerId) → not_found', async () => {
    runsRead.findOne.mockResolvedValue(null);
    const res = await service.getRunResult(makeUserActor(), makeServer(), RUN_ID);
    expect(res.jsonRpcError?.code).toBe(-32601);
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

  it('getRunResult: terminal SUCCEEDED whose outputs contain a secret → withheld internal_error', async () => {
    runsRead.findOne.mockResolvedValue(makeRun({ status: RunStatusENUM.SUCCEEDED, result: { kind: FLOW_OUTPUTS_KIND, outputs: { apiKey: 'sk-live-123' } } }));
    const res = await service.getRunResult(makeUserActor(), makeServer(), RUN_ID);
    expect(res.jsonRpcError?.code).toBe(-32000);
    expect(res.content).toBeUndefined();
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'internal_error' }));
  });

  // ---- audit-in-finally invariant -----------------------------------------

  it('emits exactly one audit event on every dispatch path', async () => {
    waiter.waitForTerminal.mockResolvedValue({ state: 'terminal', status: RunStatusENUM.SUCCEEDED, result: { kind: FLOW_OUTPUTS_KIND, outputs: {} }, error: null });
    await service.dispatchToolCall(makeUserActor(), makeServer(), 'greet', {});
    expect(audit.record).toHaveBeenCalledTimes(1);
  });
});
