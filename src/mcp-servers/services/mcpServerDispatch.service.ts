import { randomUUID } from 'node:crypto';
import { HttpException, Inject, Injectable, Logger, UnprocessableEntityException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { isUUID } from 'class-validator';
import { SpanStatusCode, trace } from '@opentelemetry/api';
import { MoreThanOrEqual, Repository } from 'typeorm';
import { FLOW_OUTPUTS_KIND, PermissionENUM, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import { FlowRun } from '@kineticflux/shared-dto/runs/flowRun.entity';
import type { McpServer } from '@kineticflux/shared-dto/mcp-server/mcpServer.entity';
import { MCP_GET_RUN_RESULT_TOOL, MCP_LIST_FLOWS_TOOL, MCP_LIST_RUNS_TOOL } from '@kineticflux/shared-dto/mcp-server/mcpServerFlow.constants';
import { evaluateUserPermissions } from '../../auth/services/permission-evaluator.js';
import { UserService } from '../../auth/services/user.service.js';
import { BudgetGateUnavailableException } from '../../budget/exceptions/budgetGateUnavailable.exception.js';
import { RunsEnqueueService } from '../../runs/services/runsEnqueue.service.js';
import { PostCommitEnqueueError } from '../../runs/exceptions/postCommitEnqueue.exception.js';
import { redactForbiddenValues, type OutputRedaction } from '../../mcp/shared/outputSecretScan.js';
import { hideInMessage } from '../../shared/hideInError.js';
import { hideSecretsInValue } from '../../assist/tools/mutation/config-secrets.js';
import type { McpActor } from '../../oauth/oauth.types.js';
import { McpServerToolsetService } from './mcpServerToolset.service.js';
import { RunTerminalWaiter, TERMINAL_STATUSES, type TerminalOutcome } from '../../runs/services/runTerminalWaiter.service.js';
import { McpServerAuditService } from './mcpServerAudit.service.js';
import type { McpToolOutcome } from '../events/mcpServer.events.js';

/**
 * Note attached when a SUCCEEDED run produced no `FlowReturn`-typed outputs. A
 * run without a `FlowReturn` terminator writes a per-vertex output map rather
 * than the `{ kind: FLOW_OUTPUTS }` envelope — there are no typed flow outputs
 * to hand back, so the tool result is `{}` plus this explanatory note.
 */
export const NO_FLOW_RETURN_NOTE = 'This flow completed successfully but has no FlowReturn (typed output) step, so it produced no tool outputs.';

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
}

/**
 * Mutable per-invocation context handed to the body running inside
 * `withToolInvocation`. The body sets `outcome` (and, where relevant,
 * `flowRunId`) as it makes progress; the wrapper reads them in its `finally` to
 * build the single audit event. `outcome` defaults to `internal_error` so a body
 * that throws before setting anything is audited as an internal error.
 */
interface ToolInvocationContext {
  outcome: McpToolOutcome;
  flowRunId?: string;
  /** The invocation's correlation id, set by `withToolInvocation` before `fn` runs — ties redaction log lines back to the single `mcp_server.tool.invoked` audit event for this call. */
  errorId: string;
}

/**
 * Program D — the `tools/call` dispatcher for virtual MCP servers (flow-as-tool)
 * plus the `kf_get_run_result` companion polling tool.
 *
 * For a `tools/call` it: authorizes the actor FIRST (a USER actor needs
 * FLOW_EXECUTE + active org membership; a CLIENT actor's OAuth binding is itself
 * the authorization, so it skips the RBAC check), resolves `toolName -> flowId`
 * through the SAME `McpServerToolsetService.resolveToolset` that `tools/list`
 * uses (no drift), enqueues a run (attributed to this server via the
 * additive `mcpServerId` enqueue param, `triggeredBy = MCP`), then blocks on the
 * hybrid `RunTerminalWaiter` up to the server's `syncTimeoutMs`. It shapes the
 * terminal outcome into an MCP tool result, or — on wait timeout — returns the
 * run id for the client to poll via `kf_get_run_result`.
 *
 * Two cross-cutting invariants (both stronger than the Assist MCP dispatcher):
 *  - EVERY outbound payload (success outputs, failure-shaped errors, companion
 *    tool bodies) is run through `redactForbiddenValues`; each offending value is
 *    replaced in place with a marker (per-field redaction) and the rest of the
 *    payload is still returned, so a single false-positive field can no longer
 *    withhold a whole legitimate result. Each redaction is logged (path +
 *    detector, never the value).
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
   * Handle a `tools/call`: authorize → resolve → enqueue → wait → shape.
   * Wrapped in `withToolInvocation` (OTel span + single finally-audit on every
   * path — including an uncaught throw).
   */
  async dispatchToolCall(actor: McpActor, server: McpServer, toolName: string, args: unknown): Promise<McpCallResult> {
    return this.withToolInvocation(toolName, actor, server, async (ctx) => {
      // Authorize BEFORE resolving anything. USER actor: FLOW_EXECUTE + active
      // org membership. CLIENT actor: the OAuth client<->server binding IS the
      // authorization — skip. The ordering is load-bearing (SVC-SEC-055): a
      // de-permissioned/org-removed user holding a still-valid access token must
      // not be able to tell a real tool (forbidden) from a nonexistent one
      // (not-found), nor trigger `resolveToolset`'s persistence side effects.
      // Matches getRunResult/listFlows/listRuns, which all deny first.
      if (actor.kind === 'user') {
        const denied = await this.denyUserActor(actor, server);
        if (denied) {
          ctx.outcome = 'forbidden';
          return denied;
        }
      }

      // Resolve toolName -> flow through the SAME derivation tools/list uses.
      const tools = await this.toolset.resolveToolset(server);
      const tool = tools.find((t) => t.toolName === toolName);
      if (!tool) {
        ctx.outcome = 'not_found';
        // -32602 (Invalid params), NOT -32601 (Method not found): the JSON-RPC
        // method `tools/call` exists — it is the `name` PARAM that names no tool.
        // Matches the MCP TS SDK, which throws InvalidParams for `Tool <n> not found`.
        return this.rpc(-32602, `unknown tool: ${toolName}`);
      }

      // Enqueue. A flow-interface 422 surfaces with NO run row created — classify
      // it and return WITHOUT waiting (there is nothing to wait on). The two 422
      // codes get DIFFERENT answers (mcp-2):
      //  - input-validation failure → -32602 invalid_params with the per-field
      //    errors (the caller can fix their arguments).
      //  - malformed-interface-schema → an INTERNAL error (not caller input), see below.
      let run: FlowRun;
      try {
        run = await this.enqueue.enqueue({
          organizationId: server.organizationId,
          flowId: tool.flowId,
          triggeredBy: RunTriggerENUM.MCP,
          actorUserId: actor.userId,
          inputs: args ?? {},
          mcpServerId: server.mcpServerId,
          autoRetry: false, // the caller waits for the result
        });
      } catch (err) {
        if (err instanceof PostCommitEnqueueError) {
          // The run exists and the reconciler starts it in some minutes. Without its id
          // the caller would call again, and the flow would run twice (svc-063-01).
          this.logger.warn(`mcp-server run ${err.flowRunId} is saved but not in the queue yet. errorId=${ctx.errorId}`);
          return this.stillRunning(ctx, err.flowRunId);
        }
        const classified = classifyEnqueueError(err);
        if (classified?.kind === 'input_validation') {
          ctx.outcome = 'invalid_params';
          return this.rpc(-32602, 'flow input validation failed', { errors: classified.errors });
        }
        if (classified?.kind === 'interface_schema') {
          // mcp-2: the FLOW's OWN interface schema is malformed — a server/authoring
          // fault the caller cannot fix by changing arguments. Answer as an INTERNAL
          // error (JSON-RPC -32603), mirroring the uncaught-throw internal path's
          // outcome + correlation errorId, rather than blaming caller input with an
          // empty `{ errors: [] }`. Surface the schema `detail` (residual-secret
          // scrubbed per SVC-SEC-056) so the fault is diagnosable without leaking.
          ctx.outcome = 'internal_error';
          const detail = classified.detail === null ? undefined : (this.scrubEmbeddedSecrets(classified.detail) as string);
          return this.rpc(-32603, 'flow interface schema error', { kind: 'internal', errorId: ctx.errorId, detail });
        }
        const refusal = refusalOf(err);
        if (refusal) {
          // No run was started, for a reason that somebody can act on: say it instead of
          // answering "internal error" (svc-073-03, svc-063-03).
          ctx.outcome = 'failed';
          return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify(this.scrubEmbeddedSecrets(refusal)) }] };
        }
        throw err;
      }
      ctx.flowRunId = run.flowRunId;

      // Block until terminal, or until the server's per-call sync budget.
      let res: TerminalOutcome;
      try {
        res = await this.waiter.waitForTerminal(run.flowRunId, server.organizationId, server.syncTimeoutMs);
      } catch (err) {
        // Only the look at the run failed. The run goes on, so the caller needs its id (svc-063-01).
        this.logger.error(`mcp-server wait for run ${run.flowRunId} failed. errorId=${ctx.errorId}`, err instanceof Error ? err.stack : String(err));
        return this.stillRunning(ctx, run.flowRunId);
      }
      if (res.state === 'timeout') return this.stillRunning(ctx, run.flowRunId);

      const shaped = this.shapeTerminal(res.status, res.result, res.error, ctx.errorId);
      ctx.outcome = shaped.outcome;
      return shaped.mcpResult;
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
    return this.withToolInvocation(MCP_GET_RUN_RESULT_TOOL, actor, server, async (ctx) => {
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
          ctx.outcome = 'forbidden';
          return denied;
        }
      }

      // Validate the id BEFORE touching the DB: a malformed value both avoids a
      // Postgres uuid cast error and is returned as the SAME opaque not-found
      // as a foreign id (never reveal whether an id exists). -32602 (Invalid
      // params) rather than -32601 (Method not found) — the tool exists; it is
      // the `runId` param that resolves to nothing. Matches the MCP TS SDK,
      // which uses InvalidParams for its own `<resource> not found` cases.
      if (!isUUID(runId)) {
        ctx.outcome = 'not_found';
        return this.rpc(-32602, 'run not found');
      }

      const row = await this.runsRead.findOne({
        where: { flowRunId: runId, organizationId: server.organizationId, mcpServerId: server.mcpServerId },
        select: { flowRunId: true, status: true, error: true, result: true },
      });
      if (!row) {
        ctx.outcome = 'not_found';
        return this.rpc(-32602, 'run not found');
      }
      ctx.flowRunId = row.flowRunId;

      if (!TERMINAL_STATUSES.has(row.status)) {
        ctx.outcome = 'running';
        return { isError: false, content: [{ type: 'text' as const, text: JSON.stringify({ runId, status: row.status }) }] };
      }

      const shaped = this.shapeTerminal(row.status, row.result, row.error, ctx.errorId);
      ctx.outcome = shaped.outcome;
      return shaped.mcpResult;
    });
  }

  /**
   * Handle `kf_list_flows`: returns the current toolset as a flat agent-readable
   * array — a complement to `tools/list` (which returns raw JSON Schema) for
   * agents that want prose summaries of available tools and their input shapes.
   */
  async listFlows(actor: McpActor, server: McpServer): Promise<McpCallResult> {
    return this.withToolInvocation(MCP_LIST_FLOWS_TOOL, actor, server, async (ctx) => {
      if (actor.kind === 'user') {
        const denied = await this.denyUserActor(actor, server);
        if (denied) {
          ctx.outcome = 'forbidden';
          return denied;
        }
      }

      const tools = await this.toolset.resolveToolset(server);
      // By its randomness the scan takes a long name for a secret, and the names are in
      // tools/list anyway. So only the description, which is free text, goes through it, and
      // names lose no more than what has the form of a credential (svc-063-02).
      const { sanitized, redactions } = redactForbiddenValues(tools.map((t) => ({ description: t.description })));
      this.recordRedactions(redactions, ctx.errorId);
      const descriptions = this.scrubEmbeddedSecrets(sanitized) as Array<{ description: string }>;
      const payload = tools.map((t, i) => ({
        toolName: t.toolName,
        description: descriptions[i].description,
        inputFields: Object.entries(t.inputSchema?.properties ?? {}).map(([name, prop]) => ({
          name,
          type: (prop as Record<string, unknown>).type as string,
          required: ((t.inputSchema?.required as string[] | undefined) ?? []).includes(name),
        })),
      }));

      ctx.outcome = 'success';
      return { isError: false, content: [{ type: 'text' as const, text: JSON.stringify(hideSecretsInValue(payload, undefined, true)) }] };
    });
  }

  /**
   * Handle `kf_list_runs`: returns the 50 most recent runs on this server
   * within the specified time window, newest-first.
   */
  async listRuns(actor: McpActor, server: McpServer, minutesAgo: number | undefined): Promise<McpCallResult> {
    return this.withToolInvocation(MCP_LIST_RUNS_TOOL, actor, server, async (ctx) => {
      if (actor.kind === 'user') {
        const denied = await this.denyUserActor(actor, server);
        if (denied) {
          ctx.outcome = 'forbidden';
          return denied;
        }
      }

      // Treat any non-finite value (NaN/±Infinity) as absent, not as something to
      // clamp: `Math.round(NaN)` survives both clamps and yields `new Date(NaN)`,
      // whose comparison would blow up in the driver. Unreachable over JSON today
      // (NaN has no JSON literal) but reachable for in-process callers.
      const requestedMinutes = typeof minutesAgo === 'number' && Number.isFinite(minutesAgo) ? minutesAgo : 60;
      const clampedMinutes = Math.min(Math.max(Math.round(requestedMinutes), 1), 1440);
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

      // Resolve flowId → toolName via the current toolset, then via the name that a flow
      // had while it was a tool: it may be off or unpublished now (svc-989-01). The
      // flowId is left for a flow whose name was given up.
      const tools = await this.toolset.resolveToolset(server);
      const toolByFlowId = new Map([...(await this.toolset.reservedNames(server)), ...tools.map((t) => [t.flowId, t.toolName] as const)]);

      const payload = rows.map((r) => {
        const entry: Record<string, unknown> = {
          runId: r.flowRunId,
          toolName: toolByFlowId.get(r.flowId) ?? r.flowId,
          status: r.status,
          enqueuedAt: r.enqueuedAt.toISOString(),
          startedAt: r.startedAt?.toISOString() ?? null,
        };
        if (r.finishedAt) entry.finishedAt = r.finishedAt.toISOString();
        return entry;
      });

      ctx.outcome = 'success';
      // Ids, states, times and names, which the scan for randomness would take for secrets (svc-063-02).
      return { isError: false, content: [{ type: 'text' as const, text: JSON.stringify(hideSecretsInValue(payload, undefined, true)) }] };
    });
  }

  /**
   * SVC-SEC-055: authorize a USER actor for a read-only surface (tools/list) with the SAME
   * live `denyUserActor` re-check every tools/call path enforces. The MCP OAuth access token
   * carries only scopes (not the RBAC permission set) and can outlive a permission
   * revocation / org removal by up to its ~1h lifetime — so without this, a de-permissioned
   * user could still enumerate the server's tools (flow names + input schemas) via tools/list
   * even though every actual call is refused. Returns a jsonRpcError `McpCallResult` on denial
   * (the controller maps it to an `McpError`), or null when authorized. A CLIENT actor's OAuth
   * client↔server binding IS its authorization — no check, matching the dispatch paths.
   */
  async authorizeReadOnly(actor: McpActor, server: McpServer): Promise<McpCallResult | null> {
    if (actor.kind === 'user') return this.denyUserActor(actor, server);
    return null;
  }

  /**
   * The one place that owns the cross-cutting scaffolding shared by all four
   * tool methods: opening/closing the OTel child span, timing, outcome tracking,
   * per-invocation `errorId` generation, error → RPC-error mapping, and the
   * EXACTLY-ONE audit event emitted from `finally` (so no branch — including an
   * uncaught throw — can skip it, and none can emit twice).
   *
   * `errorId` is a per-invocation correlation id present on EVERY audit event
   * (success and failure alike) — not just error paths — so any invocation can
   * be correlated between the audit trail and the logs; on an uncaught throw the
   * SAME id is logged and handed back to the caller in the opaque `-32000`
   * payload. The body sets `ctx.outcome` (and `ctx.flowRunId` where relevant) as
   * it progresses; anything the body throws is mapped to `internal_error` here.
   */
  private async withToolInvocation(toolName: string, actor: McpActor, server: McpServer, fn: (ctx: ToolInvocationContext) => Promise<McpCallResult>): Promise<McpCallResult> {
    return this.tracer.startActiveSpan(`mcp-server.tool.${toolName}`, async (span) => {
      const started = Date.now();
      const errorId = randomUUID();
      const ctx: ToolInvocationContext = { outcome: 'internal_error', errorId };
      try {
        return await fn(ctx);
      } catch (err) {
        this.logger.error(`mcp-server tool ${toolName} failed. errorId=${errorId}`, err instanceof Error ? err.stack : String(err));
        // Mark the span itself as failed — otherwise the swallowed throw leaves an
        // unset (i.e. "OK") status and APM shows a healthy span for a -32000.
        span.recordException(err instanceof Error ? err : new Error(String(err)));
        span.setStatus({ code: SpanStatusCode.ERROR, message: `errorId=${errorId}` });
        ctx.outcome = 'internal_error';
        return this.rpc(-32000, 'internal error', { kind: 'internal', errorId });
      } finally {
        span.setAttribute('mcp.outcome', ctx.outcome);
        span.end();
        this.audit.record({
          organizationId: server.organizationId,
          mcpServerId: server.mcpServerId,
          toolName,
          actorKind: actor.kind,
          actorId: actor.userId ?? actor.clientId,
          flowRunId: ctx.flowRunId,
          outcome: ctx.outcome,
          durationMs: Date.now() - started,
          errorId,
        });
      }
    });
  }

  /**
   * USER-actor authorization: returns a forbidden McpCallResult when the user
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
   * Shape a terminal run outcome into an MCP tool result, per-field-redacting the
   * outbound payload on every branch (offending values replaced with a marker,
   * the rest returned):
   *  - SUCCEEDED → unwrap the `{ kind: FLOW_OUTPUTS, outputs }` envelope; a run
   *    without that envelope (no FlowReturn) yields `{}` + a note.
   *  - FAILED/TIMED_OUT/CANCELLED → a `{ status, errorType, errorMessage }`
   *    envelope, flagged `isError`.
   * A secret-heuristic hit on either branch redacts ONLY the offending values
   * (never the whole payload) and logs each redaction (path + detector), tagged
   * with the invocation's `errorId` so a redaction can be tied back to its
   * `mcp_server.tool.invoked` audit event.
   */
  private shapeTerminal(status: RunStatusENUM, result: unknown, error: unknown, errorId: string): ShapedTerminal {
    if (status === RunStatusENUM.SUCCEEDED) {
      const envelope = asFlowOutputs(result);
      const outputs: Record<string, unknown> = envelope?.outputs ?? {};
      const { sanitized, redactions } = redactForbiddenValues(outputs);
      this.recordRedactions(redactions, errorId);
      const content: Array<{ type: 'text'; text: string }> = [{ type: 'text', text: JSON.stringify(this.scrubEmbeddedSecrets(sanitized)) }];
      if (!envelope) content.push({ type: 'text', text: NO_FLOW_RETURN_NOTE });
      return { mcpResult: { isError: false, content }, outcome: 'success' };
    }

    // FAILED / TIMED_OUT / CANCELLED — reduce to type + message only, then redact.
    const shapedError = {
      status,
      errorType: readErrorField(error, 'type', 'errorType'),
      errorMessage: readErrorField(error, 'message', 'errorMessage'),
    };
    const { sanitized, redactions } = redactForbiddenValues(shapedError);
    this.recordRedactions(redactions, errorId);
    return { mcpResult: { isError: true, content: [{ type: 'text', text: JSON.stringify(this.scrubEmbeddedSecrets(sanitized)) }] }, outcome: 'failed' };
  }

  /**
   * Audit each per-field redaction: one log line per redacted node carrying the
   * PATH and which detector tripped — NEVER the value — plus the invocation's
   * `errorId`, the same correlation id carried on the single
   * `mcp_server.tool.invoked` audit event for this call.
   */
  private recordRedactions(redactions: ReadonlyArray<OutputRedaction>, errorId: string): void {
    for (const r of redactions) {
      this.logger.warn(`mcp-server tool output: redacted value at path '${r.path}' (detector=${r.detector}, errorId=${errorId})`);
    }
  }

  /**
   * SVC-SEC-056: `redactForbiddenValues` withholds whole-string-secret leaves and
   * sensitive-key values, but a vendor token embedded INSIDE a larger free-text value
   * under a benign key — e.g. `errorMessage: 'auth failed for token xoxb-… retry'` — is
   * never token-split, so it returns verbatim to the FLOW_READ MCP client. Mirror the
   * run-inspector getError path: run `hideInMessage`, which also knows the password in an
   * address (svc-989-02), over every residual string
   * leaf of the already key/value-sanitized payload, isolating the embedded secret core
   * while preserving surrounding prose (and the `[withheld: …]` markers, which carry no
   * secret-shaped run). The shared `outputSecretScan` primitive has the same free-text
   * blind spot (SVC-SEC-222); hardening it once there — deferred to the run-output
   * redaction pass — would let this dispatch-boundary scrub be removed.
   */
  private scrubEmbeddedSecrets(value: unknown): unknown {
    if (typeof value === 'string') return hideInMessage(value);
    if (Array.isArray(value)) return value.map((v) => this.scrubEmbeddedSecrets(v));
    if (value !== null && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = this.scrubEmbeddedSecrets(v);
      return out;
    }
    return value;
  }

  /** The answer for a run that exists and has no end yet: its id, to ask for the result later. */
  private stillRunning(ctx: ToolInvocationContext, runId: string): McpCallResult {
    ctx.flowRunId = runId;
    ctx.outcome = 'running';
    return { isError: false, content: [{ type: 'text' as const, text: JSON.stringify({ runId, status: 'running', hint: `call ${MCP_GET_RUN_RESULT_TOOL}` }) }] };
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

/** Classified result of the flow-interface 422 `RunsEnqueueService.enqueue` may throw. */
type EnqueueErrorClassification =
  /** The CALLER's arguments failed the flow input schema — per-field, caller-actionable. */
  | { kind: 'input_validation'; errors: Array<{ field: string; message: string }> }
  /** The FLOW's OWN interface schema is malformed — a server/authoring fault, NOT caller input. */
  | { kind: 'interface_schema'; detail: string | null };

/**
 * mcp-2: Classify the flow-interface 422 that `RunsEnqueueService.enqueue` throws
 * BEFORE any run row is created. The exception carries one of TWO codes that mean
 * very different things and must NOT be conflated:
 *  - `FLOW_INPUT_VALIDATION_FAILED` — the caller's arguments failed the flow's input
 *    schema; the per-field `errors` are actionable → the caller can fix their input.
 *  - `FLOW_INTERFACE_SCHEMA_ERROR` — the flow's OWN interface schema is malformed (it
 *    carries a `detail`, NOT per-field `errors`); the caller cannot fix this by
 *    changing arguments → a server/authoring fault, never caller `invalid_params`.
 * Returns null for anything else so the caller re-throws into the internal-error path.
 * (Previously both codes were funneled to `invalid_params` with an empty `errors: []`
 * for the schema case — misleading the caller into re-editing already-valid arguments.)
 */
function classifyEnqueueError(err: unknown): EnqueueErrorClassification | null {
  if (!(err instanceof UnprocessableEntityException)) return null;
  const resp = err.getResponse();
  if (resp === null || typeof resp !== 'object') return null;
  const code = (resp as { code?: unknown }).code;
  if (code === 'FLOW_INPUT_VALIDATION_FAILED') {
    const errors = (resp as { errors?: unknown }).errors;
    return { kind: 'input_validation', errors: Array.isArray(errors) ? errors.filter(isFieldIssue) : [] };
  }
  if (code === 'FLOW_INTERFACE_SCHEMA_ERROR') {
    const detail = (resp as { detail?: unknown }).detail;
    return { kind: 'interface_schema', detail: typeof detail === 'string' ? detail : null };
  }
  return null;
}

/**
 * Why the enqueue refused to start the run: the flow is disabled, the organization is
 * suspended or has no credits, and so on. svc writes these texts for people. Null for
 * a failure of svc itself; that the credits could not be checked is no such failure.
 */
function refusalOf(err: unknown): { code: string; message: string } | null {
  if (!(err instanceof HttpException) || (err.getStatus() >= 500 && !(err instanceof BudgetGateUnavailableException))) return null;
  const body = err.getResponse() as { code?: unknown };
  return { code: typeof body.code === 'string' ? body.code : 'RUN_REFUSED', message: err.message };
}

/** Narrow one raw enqueue-error issue to the `{ field, message }` per-field shape. */
function isFieldIssue(e: unknown): e is { field: string; message: string } {
  return e !== null && typeof e === 'object' && typeof (e as { field?: unknown }).field === 'string' && typeof (e as { message?: unknown }).message === 'string';
}

/** Re-exported for callers that need the terminal-outcome type without reaching into the waiter. */
export type { TerminalOutcome };
