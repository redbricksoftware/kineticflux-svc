import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger, UnprocessableEntityException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { isUUID } from 'class-validator';
import { trace } from '@opentelemetry/api';
import { MoreThanOrEqual, Repository } from 'typeorm';
import { FLOW_OUTPUTS_KIND, PermissionENUM, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import { FlowRun } from '@kineticflux/shared-dto/runs/flowRun.entity';
import type { McpServer } from '@kineticflux/shared-dto/mcp-server/mcpServer.entity';
import { MCP_GET_RUN_RESULT_TOOL, MCP_LIST_FLOWS_TOOL, MCP_LIST_RUNS_TOOL } from '@kineticflux/shared-dto/mcp-server/mcpServerFlow.constants';
import { evaluateUserPermissions } from '../../auth/services/permission-evaluator.js';
import { UserService } from '../../auth/services/user.service.js';
import { RunsEnqueueService } from '../../runs/services/runsEnqueue.service.js';
import { deepScanForbiddenKeys } from '../../mcp/shared/outputSecretScan.js';
import type { McpActor } from '../../oauth/oauth.types.js';
import { McpServerToolsetService } from './mcpServerToolset.service.js';
import { RunTerminalWaiter, type TerminalOutcome } from './runTerminalWaiter.service.js';
import { McpServerAuditService } from './mcpServerAudit.service.js';
import type { McpToolOutcome } from '../events/mcpServer.events.js';

/**
 * Note attached when a SUCCEEDED run produced no `FlowReturn`-typed outputs. A
 * run without a `FlowReturn` terminator writes a per-vertex output map rather
 * than the `{ kind: FLOW_OUTPUTS }` envelope — there are no typed flow outputs
 * to hand back, so the tool result is `{}` plus this explanatory note.
 */
export const NO_FLOW_RETURN_NOTE = 'This flow completed successfully but has no FlowReturn (typed output) step, so it produced no tool outputs.';

/** Statuses that end a run's lifecycle. Mirrors RunTerminalWaiter's set. */
const TERMINAL_STATUSES: ReadonlySet<RunStatusENUM> = new Set<RunStatusENUM>([RunStatusENUM.SUCCEEDED, RunStatusENUM.FAILED, RunStatusENUM.TIMED_OUT, RunStatusENUM.CANCELLED]);

/**
 * Result of a virtual-MCP-server tool invocation, shaped for the Task 8/9
 * `tools/call` transport bridge. Exactly one of `content` (a normal tool
 * result, possibly `isError`) OR `jsonRpcError` (a JSON-RPC protocol error) is
 * populated per call.
 */
export interface McpCallResult {
  content?: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
  jsonRpcError?: { code: number; message: string; data?: unknown };
}

/** Membership check contract — matches the 'MembershipService' token the Assist MCP dispatcher injects. */
interface MembershipServiceLike {
  isMember(userId: string, organizationId: string): Promise<boolean>;
}

/** Internal outcome of the terminal-result shaper — the McpCallResult plus the audit disposition. */
interface ShapedTerminal {
  mcpResult: McpCallResult;
  outcome: McpToolOutcome;
  errorId?: string;
}

/**
 * Program D — the `tools/call` dispatcher for virtual MCP servers (flow-as-tool)
 * plus the `kf_get_run_result` companion polling tool.
 *
 * For a `tools/call` it: resolves `toolName -> flowId` through the SAME
 * `McpServerToolsetService.resolveToolset` that `tools/list` uses (no drift),
 * authorizes the actor (a USER actor needs FLOW_EXECUTE + active org
 * membership; a CLIENT actor's OAuth binding is itself the authorization, so it
 * skips the RBAC check), enqueues a run (attributed to this server via the
 * additive `mcpServerId` enqueue param, `triggeredBy = MCP`), then blocks on the
 * hybrid `RunTerminalWaiter` up to the server's `syncTimeoutMs`. It shapes the
 * terminal outcome into an MCP tool result, or — on wait timeout — returns the
 * run id for the client to poll via `kf_get_run_result`.
 *
 * Two cross-cutting invariants (both stronger than the Assist MCP dispatcher):
 *  - EVERY outbound payload (success outputs, failure-shaped errors,
 *    `kf_get_run_result` bodies) is run through `deepScanForbiddenKeys`; any hit
 *    withholds the payload and returns an opaque `internal_error`.
 *  - EXACTLY ONE audit event fires per invocation, emitted from a `finally` so
 *    no branch — including an uncaught throw — can skip it. NO inputs/outputs
 *    are ever recorded.
 */
@Injectable()
export class McpServerDispatchService {
  private readonly logger = new Logger(McpServerDispatchService.name);
  private readonly tracer = trace.getTracer('kf-mcp-servers');

  constructor(
    private readonly toolset: McpServerToolsetService,
    private readonly waiter: RunTerminalWaiter,
    private readonly enqueue: RunsEnqueueService,
    private readonly audit: McpServerAuditService,
    private readonly userService: UserService,
    @Inject('MembershipService') private readonly membership: MembershipServiceLike,
    @InjectRepository(FlowRun, 'read') private readonly runsRead: Repository<FlowRun>,
  ) {}

  /**
   * Handle a `tools/call`: resolve → authorize → enqueue → wait → shape.
   * Wrapped in an OTel child span; audit emitted in `finally` on every path.
   */
  async dispatchToolCall(actor: McpActor, server: McpServer, toolName: string, args: unknown): Promise<McpCallResult> {
    return this.tracer.startActiveSpan(`mcp-server.tool.${toolName}`, async (span) => {
      const started = Date.now();
      let outcome: McpToolOutcome = 'internal_error';
      let flowRunId: string | undefined;
      let errorId: string | undefined;
      try {
        // Resolve toolName -> flow through the SAME derivation tools/list uses.
        const tools = await this.toolset.resolveToolset(server);
        const tool = tools.find((t) => t.toolName === toolName);
        if (!tool) {
          outcome = 'not_found';
          return this.rpc(-32601, `unknown tool: ${toolName}`);
        }

        // Authorize. USER actor: FLOW_EXECUTE + active org membership. CLIENT
        // actor: the OAuth client<->server binding IS the authorization — skip.
        if (actor.kind === 'user') {
          const denied = await this.denyUserActor(actor, server);
          if (denied) {
            outcome = 'forbidden';
            return denied;
          }
        }

        // Enqueue. A flow-interface validation failure surfaces as a 422 with
        // NO run row created — map it straight to -32602 and return WITHOUT
        // waiting (there is nothing to wait on).
        let run: FlowRun;
        try {
          run = await this.enqueue.enqueue({
            organizationId: server.organizationId,
            flowId: tool.flowId,
            triggeredBy: RunTriggerENUM.MCP,
            actorUserId: actor.userId,
            inputs: args ?? {},
            mcpServerId: server.mcpServerId,
          });
        } catch (err) {
          const issues = extractInputValidationIssues(err);
          if (issues) {
            outcome = 'invalid_params';
            return this.rpc(-32602, 'flow input validation failed', { errors: issues });
          }
          throw err;
        }
        flowRunId = run.flowRunId;

        // Block until terminal, or until the server's per-call sync budget.
        const res = await this.waiter.waitForTerminal(run.flowRunId, server.organizationId, server.syncTimeoutMs);
        if (res.state === 'timeout') {
          outcome = 'running';
          return { isError: false, content: [{ type: 'text' as const, text: JSON.stringify({ runId: run.flowRunId, status: 'running', hint: `call ${MCP_GET_RUN_RESULT_TOOL}` }) }] };
        }

        const shaped = this.shapeTerminal(res.status, res.result, res.error);
        outcome = shaped.outcome;
        errorId = shaped.errorId;
        return shaped.mcpResult;
      } catch (err) {
        errorId = randomUUID();
        this.logger.error(`mcp-server tool dispatch failed. errorId=${errorId}`, err instanceof Error ? err.stack : String(err));
        outcome = 'internal_error';
        return this.rpc(-32000, 'internal error', { kind: 'internal', errorId });
      } finally {
        span.setAttribute('mcp.outcome', outcome);
        span.end();
        this.audit.record({
          organizationId: server.organizationId,
          mcpServerId: server.mcpServerId,
          toolName,
          actorKind: actor.kind,
          actorId: actor.userId ?? actor.clientId,
          flowRunId,
          outcome,
          durationMs: Date.now() - started,
          errorId,
        });
      }
    });
  }

  /**
   * Handle `kf_get_run_result(runId)`: a non-blocking poll for a previously
   * dispatched run. Authorizes the actor with the SAME live check
   * `dispatchToolCall` uses (see `denyUserActor`) before touching the DB, so the
   * two entry points never diverge. The run is loaded scoped by BOTH
   * `organizationId` AND `mcpServerId`, so a run belonging to another server (or
   * another org, or a non-MCP run) is indistinguishable from a non-existent one
   * — a uniform not-found, never a cross-tenant/cross-server leak.
   */
  async getRunResult(actor: McpActor, server: McpServer, runId: string): Promise<McpCallResult> {
    return this.tracer.startActiveSpan(`mcp-server.tool.${MCP_GET_RUN_RESULT_TOOL}`, async (span) => {
      const started = Date.now();
      let outcome: McpToolOutcome = 'internal_error';
      let flowRunId: string | undefined;
      let errorId: string | undefined;
      try {
        // Authorize identically to dispatchToolCall: a USER actor needs
        // FLOW_EXECUTE + active org membership, re-checked live against the DB
        // (the MCP OAuth access token carries no RBAC info and can outlive a
        // permission revocation/org removal by up to its ~1h lifetime). A CLIENT
        // actor's OAuth client<->server binding is itself the authorization, so
        // it skips this — matching dispatch's client branch exactly. Without
        // this, a de-permissioned/removed user could still poll run results here
        // even though `dispatchToolCall` would refuse them.
        if (actor.kind === 'user') {
          const denied = await this.denyUserActor(actor, server);
          if (denied) {
            outcome = 'forbidden';
            return denied;
          }
        }

        // Validate the id BEFORE touching the DB: a malformed value both avoids a
        // Postgres uuid cast error and is returned as the SAME opaque not-found
        // as a foreign id (never reveal whether an id exists).
        if (!isUUID(runId)) {
          outcome = 'not_found';
          return this.rpc(-32601, 'run not found');
        }

        const row = await this.runsRead.findOne({
          where: { flowRunId: runId, organizationId: server.organizationId, mcpServerId: server.mcpServerId },
          select: { flowRunId: true, status: true, error: true, result: true },
        });
        if (!row) {
          outcome = 'not_found';
          return this.rpc(-32601, 'run not found');
        }
        flowRunId = row.flowRunId;

        if (!TERMINAL_STATUSES.has(row.status)) {
          outcome = 'running';
          return { isError: false, content: [{ type: 'text' as const, text: JSON.stringify({ runId, status: row.status }) }] };
        }

        const shaped = this.shapeTerminal(row.status, row.result, row.error);
        outcome = shaped.outcome;
        errorId = shaped.errorId;
        return shaped.mcpResult;
      } catch (err) {
        errorId = randomUUID();
        this.logger.error(`kf_get_run_result failed. errorId=${errorId}`, err instanceof Error ? err.stack : String(err));
        outcome = 'internal_error';
        return this.rpc(-32000, 'internal error', { kind: 'internal', errorId });
      } finally {
        span.setAttribute('mcp.outcome', outcome);
        span.end();
        this.audit.record({
          organizationId: server.organizationId,
          mcpServerId: server.mcpServerId,
          toolName: MCP_GET_RUN_RESULT_TOOL,
          actorKind: actor.kind,
          actorId: actor.userId ?? actor.clientId,
          flowRunId,
          outcome,
          durationMs: Date.now() - started,
          errorId,
        });
      }
    });
  }

  /**
   * Handle `kf_list_flows`: returns the current toolset as a flat agent-readable
   * array — a complement to `tools/list` (which returns raw JSON Schema) for
   * agents that want prose summaries of available tools and their input shapes.
   */
  async listFlows(actor: McpActor, server: McpServer): Promise<McpCallResult> {
    return this.tracer.startActiveSpan(`mcp-server.tool.${MCP_LIST_FLOWS_TOOL}`, async (span) => {
      const started = Date.now();
      let outcome: McpToolOutcome = 'internal_error';
      try {
        if (actor.kind === 'user') {
          const denied = await this.denyUserActor(actor, server);
          if (denied) { outcome = 'forbidden'; return denied; }
        }

        const tools = await this.toolset.resolveToolset(server);
        const payload = tools.map((t) => ({
          toolName: t.toolName,
          description: t.description,
          inputFields: Object.entries(t.inputSchema?.properties ?? {}).map(([name, prop]) => ({
            name,
            type: (prop as Record<string, unknown>).type as string,
            required: (t.inputSchema?.required ?? []).includes(name),
          })),
        }));

        outcome = 'success';
        const scanned = deepScanForbiddenKeys(payload);
        if (scanned) {
          outcome = 'internal_error';
          const errorId = randomUUID();
          this.logger.error(`kf_list_flows: forbidden key in payload. errorId=${errorId}`);
          return this.rpc(-32000, 'internal error', { kind: 'internal', errorId });
        }
        return { isError: false, content: [{ type: 'text' as const, text: JSON.stringify(payload) }] };
      } catch (err) {
        const errorId = randomUUID();
        this.logger.error(`kf_list_flows failed. errorId=${errorId}`, err instanceof Error ? err.stack : String(err));
        outcome = 'internal_error';
        return this.rpc(-32000, 'internal error', { kind: 'internal', errorId });
      } finally {
        span.setAttribute('mcp.outcome', outcome);
        span.end();
        this.audit.record({
          organizationId: server.organizationId,
          mcpServerId: server.mcpServerId,
          toolName: MCP_LIST_FLOWS_TOOL,
          actorKind: actor.kind,
          actorId: actor.userId ?? actor.clientId,
          outcome,
          durationMs: Date.now() - started,
        });
      }
    });
  }

  /**
   * Handle `kf_list_runs`: returns the 50 most recent runs on this server
   * within the specified time window, newest-first.
   */
  async listRuns(actor: McpActor, server: McpServer, minutesAgo: number | undefined): Promise<McpCallResult> {
    return this.tracer.startActiveSpan(`mcp-server.tool.${MCP_LIST_RUNS_TOOL}`, async (span) => {
      const started = Date.now();
      let outcome: McpToolOutcome = 'internal_error';
      try {
        if (actor.kind === 'user') {
          const denied = await this.denyUserActor(actor, server);
          if (denied) { outcome = 'forbidden'; return denied; }
        }

        const clampedMinutes = Math.min(Math.max(Math.round(minutesAgo ?? 60), 1), 1440);
        const since = new Date(Date.now() - clampedMinutes * 60 * 1000);

        const rows = await this.runsRead.find({
          where: {
            organizationId: server.organizationId,
            mcpServerId: server.mcpServerId,
            enqueuedAt: MoreThanOrEqual(since),
          },
          select: { flowRunId: true, flowId: true, status: true, enqueuedAt: true, startedAt: true, finishedAt: true },
          order: { enqueuedAt: 'DESC' },
          take: 50,
        });

        // Resolve flowId → toolName via the current toolset; fall back to flowId
        // for runs from flows that were detached since the run executed.
        const tools = await this.toolset.resolveToolset(server);
        const toolByFlowId = new Map(tools.map((t) => [t.flowId, t.toolName]));

        const payload = rows.map((r) => {
          const entry: Record<string, unknown> = {
            runId: r.flowRunId,
            toolName: toolByFlowId.get(r.flowId) ?? r.flowId,
            status: r.status,
            startedAt: r.enqueuedAt.toISOString(),
          };
          if (r.finishedAt) entry.finishedAt = r.finishedAt.toISOString();
          return entry;
        });

        outcome = 'success';
        const scanned = deepScanForbiddenKeys(payload);
        if (scanned) {
          outcome = 'internal_error';
          const errorId = randomUUID();
          this.logger.error(`kf_list_runs: forbidden key in payload. errorId=${errorId}`);
          return this.rpc(-32000, 'internal error', { kind: 'internal', errorId });
        }
        return { isError: false, content: [{ type: 'text' as const, text: JSON.stringify(payload) }] };
      } catch (err) {
        const errorId = randomUUID();
        this.logger.error(`kf_list_runs failed. errorId=${errorId}`, err instanceof Error ? err.stack : String(err));
        outcome = 'internal_error';
        return this.rpc(-32000, 'internal error', { kind: 'internal', errorId });
      } finally {
        span.setAttribute('mcp.outcome', outcome);
        span.end();
        this.audit.record({
          organizationId: server.organizationId,
          mcpServerId: server.mcpServerId,
          toolName: MCP_LIST_RUNS_TOOL,
          actorKind: actor.kind,
          actorId: actor.userId ?? actor.clientId,
          outcome,
          durationMs: Date.now() - started,
        });
      }
    });
  }

  /**
   * lacks FLOW_EXECUTE in this org OR is not an active member; `null` when
   * authorized. The MCP OAuth access token carries only scopes (not the RBAC
   * permission set), so the user's effective permissions are re-derived from
   * the DB via `UserService.computeUserPermissions` and evaluated with the same
   * pure `evaluateUserPermissions` the REST guard and Assist dispatcher use.
   */
  private async denyUserActor(actor: McpActor, server: McpServer): Promise<McpCallResult | null> {
    const userId = actor.userId;
    if (!userId) return this.rpc(-32000, 'forbidden', { kind: 'forbidden' });
    const userPermissions = await this.userService.computeUserPermissions(userId);
    const hasPerm = evaluateUserPermissions({ sub: userId, userPermissions }, server.organizationId, { requireAll: [PermissionENUM.FLOW_EXECUTE] });
    if (!hasPerm) return this.rpc(-32000, 'forbidden', { kind: 'forbidden' });
    const isMember = await this.membership.isMember(userId, server.organizationId);
    if (!isMember) return this.rpc(-32000, 'forbidden', { kind: 'forbidden' });
    return null;
  }

  /**
   * Shape a terminal run outcome into an MCP tool result, secret-scanning the
   * outbound payload on every branch:
   *  - SUCCEEDED → unwrap the `{ kind: FLOW_OUTPUTS, outputs }` envelope; a run
   *    without that envelope (no FlowReturn) yields `{}` + a note.
   *  - FAILED/TIMED_OUT/CANCELLED → a redacted `{ status, errorType,
   *    errorMessage }`, flagged `isError`.
   * A forbidden-key hit on either branch withholds the payload and returns an
   * opaque internal_error.
   */
  private shapeTerminal(status: RunStatusENUM, result: unknown, error: unknown): ShapedTerminal {
    if (status === RunStatusENUM.SUCCEEDED) {
      const envelope = asFlowOutputs(result);
      const outputs: Record<string, unknown> = envelope?.outputs ?? {};
      const leaked = deepScanForbiddenKeys(outputs);
      if (leaked) return this.withheld(leaked);
      const content: Array<{ type: 'text'; text: string }> = [{ type: 'text', text: JSON.stringify(outputs) }];
      if (!envelope) content.push({ type: 'text', text: NO_FLOW_RETURN_NOTE });
      return { mcpResult: { isError: false, content }, outcome: 'success' };
    }

    // FAILED / TIMED_OUT / CANCELLED — redact to type + message only.
    const shapedError = {
      status,
      errorType: readErrorField(error, 'type', 'errorType'),
      errorMessage: readErrorField(error, 'message', 'errorMessage'),
    };
    const leaked = deepScanForbiddenKeys(shapedError);
    if (leaked) return this.withheld(leaked);
    return { mcpResult: { isError: true, content: [{ type: 'text', text: JSON.stringify(shapedError) }] }, outcome: 'failed' };
  }

  /** Common path when an outbound-secret scan trips: log + withhold + opaque error. */
  private withheld(leakedKey: string): ShapedTerminal {
    const errorId = randomUUID();
    this.logger.error(`mcp-server tool output contained forbidden key '${leakedKey}'; payload withheld. errorId=${errorId}`);
    return { mcpResult: this.rpc(-32000, 'internal error', { kind: 'internal', errorId }), outcome: 'internal_error', errorId };
  }

  private rpc(code: number, message: string, data?: unknown): McpCallResult {
    return { isError: true, jsonRpcError: data === undefined ? { code, message } : { code, message, data } };
  }
}

/** Narrow a raw `FlowRun.result` to the typed `{ kind: FLOW_OUTPUTS, outputs }` envelope, or null. */
function asFlowOutputs(result: unknown): { outputs: Record<string, unknown> } | null {
  if (result !== null && typeof result === 'object' && (result as { kind?: unknown }).kind === FLOW_OUTPUTS_KIND) {
    const outputs = (result as { outputs?: unknown }).outputs;
    return { outputs: outputs !== null && typeof outputs === 'object' ? (outputs as Record<string, unknown>) : {} };
  }
  return null;
}

/**
 * Read a string field off the raw `FlowRun.error` jsonb. The engine/worker
 * writes `{ type, message, … }` (redactErrorForDb), while some svc-side writers
 * use `{ errorType, errorMessage }`; accept either shape and return a string or
 * null (never leak the whole object).
 */
function readErrorField(error: unknown, primary: string, fallback: string): string | null {
  if (error === null || typeof error !== 'object') return null;
  const rec = error as Record<string, unknown>;
  const v = rec[primary] ?? rec[fallback];
  return typeof v === 'string' ? v : null;
}

/**
 * If `err` is the flow-interface 422 (`FLOW_INPUT_VALIDATION_FAILED` or
 * `FLOW_INTERFACE_SCHEMA_ERROR`) that `RunsEnqueueService.enqueue` throws before
 * any run row is created, return its field issues (possibly `[]`); otherwise
 * null so the caller re-throws into the internal-error path.
 */
function extractInputValidationIssues(err: unknown): Array<{ field: string; message: string }> | null {
  if (!(err instanceof UnprocessableEntityException)) return null;
  const resp = err.getResponse();
  if (resp === null || typeof resp !== 'object') return null;
  const code = (resp as { code?: unknown }).code;
  if (code !== 'FLOW_INPUT_VALIDATION_FAILED' && code !== 'FLOW_INTERFACE_SCHEMA_ERROR') return null;
  const errors = (resp as { errors?: unknown }).errors;
  if (!Array.isArray(errors)) return [];
  return errors.filter((e): e is { field: string; message: string } => e !== null && typeof e === 'object' && typeof (e as { field?: unknown }).field === 'string' && typeof (e as { message?: unknown }).message === 'string');
}

/** Re-exported for callers that need the terminal-outcome type without reaching into the waiter. */
export type { TerminalOutcome };
