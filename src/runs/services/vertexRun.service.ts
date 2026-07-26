import { FLOW_OUTPUTS_KIND, RunStatusENUM } from '@kineticflux/shared-dto';
import { GatewayTimeoutException, Injectable, Logger } from '@nestjs/common';
import { RunsEnqueueService } from './runsEnqueue.service.js';
import { RunTerminalWaiter } from './runTerminalWaiter.service.js';

/**
 * How long the synchronous endpoint blocks waiting for the worker before giving
 * up and handing the caller the run id to poll. Override with
 * `VERTEX_RUN_SYNC_TIMEOUT_MS`.
 *
 * 60s is deliberately generous — a single vertex can legitimately be a slow
 * HTTP call or an LLM completion — but it is BOUNDED, which is the point. A
 * blocking bridge with no deadline is a known bug class here (SVC-BUG-268): the
 * request hangs until some other layer's timeout fires, holding a Nest request
 * context and a Redis subscribe connection the whole time.
 */
const DEFAULT_SYNC_TIMEOUT_MS = 60_000;
/** Floor/ceiling so a typo'd env var can neither disable the deadline nor make it useless. */
const MIN_SYNC_TIMEOUT_MS = 1_000;
const MAX_SYNC_TIMEOUT_MS = 300_000;

/**
 * Outcome of a single-vertex test run. `status` is always terminal — a wait that
 * deadlines out throws `GatewayTimeoutException` instead of returning here.
 */
export interface VertexRunResponse {
  vertexId: string;
  /** The run row backing this execution; usable with the run-inspector endpoints. */
  flowRunId: string;
  status: RunStatusENUM;
  /** The component's output on SUCCEEDED; null on every failure status. */
  output: unknown;
  /** Type + message on a failure status; null on SUCCEEDED. */
  error: { type: string | null; message: string | null } | null;
}

/**
 * Executes one vertex of a flow and returns its output synchronously — the
 * editor's "test this node" action.
 *
 * Decision D1 (delegate-to-worker): this used to build a `Graph` on the runner's
 * `defaultRegistry` and call `Executor.runVertex` INSIDE the svc process. That
 * registry is never populated in an svc process (svc only ever consumes the
 * pure-metadata `ALL_MANIFESTS` export), so the endpoint threw "unknown
 * component type" → 500 for EVERY componentId and had almost certainly never
 * worked in a deployed environment. svc is not an execution host; the worker is
 * the single execution host.
 *
 * The route stays synchronous by reusing the same enqueue→block→shape pattern
 * the virtual-MCP-server `tools/call` dispatcher established: enqueue a run,
 * block on {@link RunTerminalWaiter} (DB-authoritative, Redis pub/sub only a
 * wake hint) up to a bounded deadline, then shape the terminal row.
 */
@Injectable()
export class VertexRunService {
  private readonly log = new Logger(VertexRunService.name);

  constructor(
    private readonly enqueue: RunsEnqueueService,
    private readonly waiter: RunTerminalWaiter,
  ) {}

  async runVertex(organizationId: string, flowId: string, vertexId: string, inputs: object, actorUserId?: string): Promise<VertexRunResponse> {
    // Every guard — flow exists / not soft-deleted / not disabled / version
    // resolvable / vertex is a component node — lives in enqueueSingleVertex,
    // so this path cannot drift from the other run-creation entry points.
    const run = await this.enqueue.enqueueSingleVertex({
      organizationId,
      flowId,
      vertexId,
      inputs,
      actorUserId,
    });

    const outcome = await this.waiter.waitForTerminal(run.flowRunId, organizationId, syncTimeoutMs());
    if (outcome.state === 'timeout') {
      this.log.warn(`single-vertex run exceeded the synchronous wait budget flowRun=${run.flowRunId} vertex=${vertexId}`);
      // The run is still executing — it is NOT cancelled. Hand back the id so
      // the caller can pick the result up from the run-inspector endpoints.
      throw new GatewayTimeoutException({
        code: 'VERTEX_RUN_TIMEOUT',
        message: 'The vertex is still running. Poll the run for its result.',
        flowRunId: run.flowRunId,
      });
    }

    if (outcome.status === RunStatusENUM.SUCCEEDED) {
      return { vertexId, flowRunId: run.flowRunId, status: outcome.status, output: extractVertexOutput(outcome.result, vertexId), error: null };
    }

    // A component that threw is a legitimate ANSWER to "test this node", not a
    // transport failure — return it as data so the editor can show the error
    // detail, rather than mapping it onto an HTTP error status.
    return {
      vertexId,
      flowRunId: run.flowRunId,
      status: outcome.status,
      output: null,
      error: { type: readErrorField(outcome.error, 'type', 'errorType'), message: readErrorField(outcome.error, 'message', 'errorMessage') },
    };
  }
}

function syncTimeoutMs(): number {
  const raw = Number(process.env.VERTEX_RUN_SYNC_TIMEOUT_MS);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_SYNC_TIMEOUT_MS;
  return Math.min(Math.max(Math.round(raw), MIN_SYNC_TIMEOUT_MS), MAX_SYNC_TIMEOUT_MS);
}

/**
 * Pull this vertex's output out of the raw `FlowRun.result` jsonb.
 *
 * The worker writes `{ outputs: <per-vertex map> }` for an ordinary run, but
 * substitutes the `{ kind: FLOW_OUTPUTS, outputs }` envelope wholesale when the
 * run halted on a `FlowReturn` terminator (runner `handler.ts`, `finalResult`).
 * A single-vertex run of a FlowReturn component hits that second shape, whose
 * `outputs` is keyed by declared output name — NOT by vertex id — so the kind
 * check has to come first or we would index it with a vertex id and return null.
 */
function extractVertexOutput(result: unknown, vertexId: string): unknown {
  if (result === null || typeof result !== 'object') return null;
  const rec = result as Record<string, unknown>;
  if (rec['kind'] === FLOW_OUTPUTS_KIND) return result;
  const outputs = rec['outputs'];
  if (outputs === null || typeof outputs !== 'object') return null;
  return (outputs as Record<string, unknown>)[vertexId] ?? null;
}

/**
 * Read a string field off the raw `FlowRun.error` jsonb. The engine/worker
 * writes `{ type, message, … }` (redactErrorForDb) while some svc-side writers
 * use `{ errorType, errorMessage }`; accept either and return a string or null
 * so the whole object never leaks out.
 */
function readErrorField(error: unknown, primary: string, fallback: string): string | null {
  if (error === null || typeof error !== 'object') return null;
  const rec = error as Record<string, unknown>;
  const v = rec[primary] ?? rec[fallback];
  return typeof v === 'string' ? v : null;
}
